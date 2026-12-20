"""
All money movement on debts goes through here so the rules live in one place:

* One running debt per party: new credit for a party that already has an
  unpaid debt of the same type is added to it (matched by customer for
  receivables, else by phone, else by name).
* Payments must be > 0 and <= the outstanding balance.
* Payments are allocated to the oldest charges first, and charges that came
  from a sale/purchase push the payment back onto that sale/purchase so its
  own balance stays live.

Invariant: debt.amount == sum(charges.amount) and
           debt.amount_paid == sum(charges.amount_paid).
"""
import re
from decimal import Decimal

from django.db import transaction
from django.utils import timezone
from rest_framework.exceptions import ValidationError

from .models import Debt, DebtCharge, DebtFollowUp, DebtPayment

ZERO = Decimal('0')


def normalize_name(name):
    return ' '.join((name or '').split()).lower()


def normalize_phone(phone):
    digits = re.sub(r'\D', '', phone or '')
    # Compare on the local part so 0772123456 == +256772123456
    return digits[-9:] if len(digits) >= 9 else digits


def _same_party(debt, name, phone):
    n_new, p_new = normalize_name(name), normalize_phone(phone)
    n_old, p_old = normalize_name(debt.party_name), normalize_phone(debt.party_phone)
    if p_new and p_old:
        return p_new == p_old           # both have phones → phone decides
    return bool(n_new) and n_new == n_old


def find_open_debt(debt_type, name, phone, customer=None):
    """Oldest unpaid debt of this type for the same party, locked for update."""
    candidates = (
        Debt.objects.select_for_update()
        .filter(debt_type=debt_type)
        .exclude(status='paid')
        .order_by('created_at', 'id')
    )
    if customer is not None:
        return candidates.filter(customer=customer).first()
    for debt in candidates:
        if _same_party(debt, name, phone):
            return debt
    return None


@transaction.atomic
def add_charge(*, debt_type, party_name, party_phone='', amount, reference='',
               sale=None, purchase=None, notes='', user=None, promised_date=None,
               customer=None):
    """
    Add credit for a party. Returns (debt, merged) where merged=True means the
    amount was added to an existing open debt rather than a new one.
    """
    amount = Decimal(amount)
    if amount <= ZERO:
        raise ValidationError({'amount': 'Amount must be greater than 0.'})
    party_name = ' '.join((party_name or '').split())
    party_phone = (party_phone or '').strip()
    if not party_name:
        raise ValidationError({'party_name': 'A name is required to give credit.'})
    if debt_type == 'receivable' and customer is None:
        from apps.customers.services import find_or_create
        customer = find_or_create(party_name, party_phone, user=user)
    if customer is not None:
        party_name, party_phone = customer.name, customer.phone

    debt = find_open_debt(debt_type, party_name, party_phone, customer)
    merged = debt is not None
    if debt is None:
        debt = Debt.objects.create(
            debt_type=debt_type, party_name=party_name, party_phone=party_phone,
            customer=customer, amount=ZERO, reference=reference, notes=notes, user=user,
            promised_date=promised_date,
        )
    else:
        if party_phone and not debt.party_phone:
            debt.party_phone = party_phone
        if promised_date:
            debt.promised_date = promised_date

    DebtCharge.objects.create(
        debt=debt, amount=amount, reference=reference, sale=sale,
        purchase=purchase, notes=notes, user=user,
    )
    debt.amount += amount
    debt.update_status()
    return debt, merged


def _allocate(debt, amount, prefer_charge_id=None):
    """Spread `amount` over the debt's charges oldest-first (preferred one first).
    Returns where the money went, one entry per charge it paid towards."""
    remaining = amount
    applied = []
    charges = list(debt.charges.select_for_update().order_by('created_at', 'id'))
    charges.sort(key=lambda c: c.id != prefer_charge_id)
    for charge in charges:
        if remaining <= ZERO:
            break
        open_amt = charge.amount - charge.amount_paid
        if open_amt <= ZERO:
            continue
        take = min(open_amt, remaining)
        charge.amount_paid += take
        charge.save(update_fields=['amount_paid'])
        source = charge.sale or charge.purchase
        if source is not None:
            source.amount_paid = min(source.total_amount, source.amount_paid + take)
            source.save(update_fields=['amount_paid'])
        remaining -= take
        applied.append({
            'charge': charge.id, 'sale': charge.sale_id, 'purchase': charge.purchase_id,
            'reference': charge.reference or (source.reference if source is not None else ''),
            'amount': str(take),
        })
    return applied


@transaction.atomic
def record_payment(debt_id, amount, *, user=None, notes='', method='cash', prefer_charge_id=None,
                   paid_at=None):
    """Record a payment against a debt and deduct it from the balance.
    `paid_at` is when the money was received (default: now)."""
    debt = Debt.objects.select_for_update().get(pk=debt_id)
    amount = Decimal(amount)
    if amount <= ZERO:
        raise ValidationError({'amount': 'Payment must be greater than 0.'})
    if debt.status == 'paid' or debt.balance <= ZERO:
        raise ValidationError({'amount': 'This debt is already fully paid.'})
    if amount > debt.balance:
        raise ValidationError(
            {'amount': f'Payment {amount:,.2f} is more than the balance {debt.balance:,.2f}.'}
        )
    payment = DebtPayment.objects.create(debt=debt, amount=amount, method=method,
                                         notes=notes, user=user,
                                         paid_at=paid_at or timezone.now())
    payment.applied_to = _allocate(debt, amount, prefer_charge_id)
    payment.save(update_fields=['applied_to'])
    debt.amount_paid += amount
    debt.update_status()
    return debt, payment


@transaction.atomic
def merge_debts(keep, other):
    """Move `other`'s charges, payments and follow-ups onto `keep` and delete `other`."""
    DebtCharge.objects.filter(debt=other).update(debt=keep)
    DebtPayment.objects.filter(debt=other).update(debt=keep)
    DebtFollowUp.objects.filter(debt=other).update(debt=keep)
    keep.amount += other.amount
    keep.amount_paid += other.amount_paid
    if not keep.party_phone and other.party_phone:
        keep.party_phone = other.party_phone
    if other.promised_date and (not keep.promised_date or other.promised_date < keep.promised_date):
        keep.promised_date = other.promised_date
    other.delete()
    keep.update_status()
    return keep


@transaction.atomic
def adjust_amount(debt, new_amount, *, user=None, notes=''):
    """Change a debt's total via an audited adjustment charge."""
    debt = Debt.objects.select_for_update().get(pk=debt.pk)
    new_amount = Decimal(new_amount)
    if new_amount <= ZERO:
        raise ValidationError({'amount': 'Amount must be greater than 0.'})
    if new_amount < debt.amount_paid:
        raise ValidationError(
            {'amount': f'Amount cannot be less than what has already been paid ({debt.amount_paid:,.2f}).'}
        )
    delta = new_amount - debt.amount
    if delta:
        DebtCharge.objects.create(
            debt=debt, amount=delta, reference='ADJUSTMENT',
            notes=notes or f'Amount changed from {debt.amount} to {new_amount}', user=user,
        )
        debt.amount = new_amount
        debt.update_status()
    return debt


@transaction.atomic
def write_off_purchase(purchase, *, user=None):
    """
    Remove the unpaid part of a cancelled purchase from the supplier's debt.
    The charge is shrunk to what was already paid so later payments can't be
    allocated to it. Returns the amount written off.
    """
    written_off = ZERO
    charges = DebtCharge.objects.select_for_update().filter(purchase=purchase)
    for charge in charges:
        open_amt = charge.balance
        if open_amt <= ZERO:
            continue
        debt = Debt.objects.select_for_update().get(pk=charge.debt_id)
        charge.amount -= open_amt
        note = f'{open_amt:,.2f} written off, purchase {purchase.reference} cancelled'
        charge.notes = f'{charge.notes} — {note}' if charge.notes else note
        charge.save(update_fields=['amount', 'notes'])
        debt.amount -= open_amt
        debt.update_status()
        written_off += open_amt
    return written_off


@transaction.atomic
def credit_by_reference(debt_type, reference, amount, *, user=None, notes=''):
    """
    Reduce the debt that holds the charge for `reference` (used by returns),
    applied to that charge first.
    Recorded as a payment so it shows in history. Returns the amount applied.
    """
    charge = (
        DebtCharge.objects.select_related('debt')
        .filter(debt__debt_type=debt_type, reference=reference)
        .exclude(debt__status='paid')
        .first()
    )
    if not charge:
        return ZERO
    # Only the unpaid part of that sale/purchase can be credited; anything
    # beyond it is a cash refund, not a debt reduction.
    applied = min(Decimal(amount), charge.balance, charge.debt.balance)
    if applied > ZERO:
        record_payment(charge.debt_id, applied, user=user, notes=notes,
                       method='adjustment', prefer_charge_id=charge.id)
    return applied

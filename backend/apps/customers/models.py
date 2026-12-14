import re

from django.conf import settings
from django.db import models
from django.utils import timezone

from apps.accounts.choices import PAYMENT_METHODS


def name_key(name):
    return ' '.join((name or '').split()).lower()


def phone_key(phone):
    digits = re.sub(r'\D', '', phone or '')
    # Compare on the local part so 0772123456 == +256772123456
    return digits[-9:] if len(digits) >= 9 else digits


class Customer(models.Model):
    """
    One person or business we sell to. Sales and receivable debts point here,
    so a customer has one history and one balance however their name was typed.
    """
    name = models.CharField(max_length=200)
    phone = models.CharField(max_length=50, blank=True)
    notes = models.TextField(blank=True)
    # Most this customer may owe on credit; empty = no limit
    credit_limit = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    # Normalised copies used for matching (see services.find_or_create)
    name_key = models.CharField(max_length=200, db_index=True, editable=False)
    phone_key = models.CharField(max_length=20, db_index=True, blank=True, editable=False)
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['name']

    def save(self, *args, **kwargs):
        self.name = ' '.join((self.name or '').split())
        self.phone = (self.phone or '').strip()
        self.name_key = name_key(self.name)
        self.phone_key = phone_key(self.phone)
        super().save(*args, **kwargs)

    def __str__(self):
        return f"{self.name} ({self.phone})" if self.phone else self.name


def amount_owed(customer):
    """What the customer owes us right now, across their open debts."""
    from django.db.models import F, Sum
    from decimal import Decimal
    return customer.debts.filter(debt_type='receivable').exclude(status='paid').aggregate(
        t=Sum(F('amount') - F('amount_paid')))['t'] or Decimal('0')


class CustomerDeposit(models.Model):
    """
    Money a customer paid before taking anything (a deposit), and what became
    of it: used towards a sale, or refunded. Each row is one movement; what the
    shop still holds is deposits minus uses minus refunds.
    """
    KINDS = [
        ('deposit', 'Deposit'),
        ('used', 'Used in a sale'),
        ('refund', 'Refunded'),
    ]
    customer = models.ForeignKey(Customer, on_delete=models.PROTECT, related_name='deposits')
    kind = models.CharField(max_length=10, choices=KINDS)
    amount = models.DecimalField(max_digits=14, decimal_places=2)   # always positive
    # How the money came in or went out; blank when used in a sale
    method = models.CharField(max_length=20, choices=PAYMENT_METHODS, blank=True)
    note = models.TextField(blank=True)
    sale = models.ForeignKey('sales.Sale', on_delete=models.PROTECT, null=True, blank=True,
                             related_name='deposit_uses')
    # When the money moved (may be an earlier day than when it was entered)
    received_at = models.DateTimeField(default=timezone.now, db_index=True)
    created_at = models.DateTimeField(auto_now_add=True)
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True)

    class Meta:
        ordering = ['-received_at', '-id']

    @property
    def signed_amount(self):
        return self.amount if self.kind == 'deposit' else -self.amount

    @property
    def backdated(self):
        return timezone.localtime(self.received_at).date() < timezone.localtime(self.created_at).date()


def deposit_balance(customer):
    """What the shop still holds of this customer's deposits."""
    from django.db.models import Sum
    from decimal import Decimal
    rows = dict(customer.deposits.values_list('kind').annotate(t=Sum('amount')).values_list('kind', 't'))
    return (rows.get('deposit') or Decimal('0')) - (rows.get('used') or Decimal('0')) \
        - (rows.get('refund') or Decimal('0'))

from datetime import datetime, time

from rest_framework import status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import ValidationError
from rest_framework.response import Response
from rest_framework.permissions import IsAuthenticated
from django.db import transaction
from django.db.models import Q
from django.utils import timezone

from .models import Debt
from .serializers import DebtFollowUpSerializer, DebtSerializer, RecordPaymentSerializer
from . import services
from apps.accounts.permissions import RoleBasedPermission
from apps.accounts.audit import log


class DebtViewSet(viewsets.ModelViewSet):
    queryset = Debt.objects.prefetch_related(
        'payments__user', 'charges__user', 'charges__sale', 'charges__purchase',
        'follow_ups__user').order_by('-id')
    serializer_class = DebtSerializer
    permission_classes = [IsAuthenticated, RoleBasedPermission]
    allowed_roles = ['admin', 'manager', 'cashier']
    write_roles = ['admin', 'manager']
    open_write_actions = ['record_payment', 'add_follow_up']   # cashiers can take payments and log contact

    def _check_credit_limit(self, request, data, notes):
        """Refuse credit that takes a customer past their limit, unless the
        request ticks override_credit_limit. Returns the notes to save."""
        from apps.customers.models import Customer
        from apps.customers.services import (
            credit_limit_message, credit_limit_problem, find_existing)
        customer = find_existing(data['party_name'], data.get('party_phone', ''))
        if customer is None:
            return notes
        # create() runs in a transaction, so this lock holds until the debt is saved
        customer = Customer.objects.select_for_update().get(pk=customer.pk)
        problem = credit_limit_problem(customer, data['amount'])
        if problem is None:
            return notes
        if str(request.data.get('override_credit_limit')).lower() in ('true', '1'):
            return f"{notes}\nAllowed over credit limit by {request.user.username}.".strip()
        raise ValidationError({'credit_limit': credit_limit_message(
            customer, problem, can_override=True, what='This would add')})

    @transaction.atomic
    def create(self, request, *args, **kwargs):
        """New credit for a party with an open debt is added to that debt."""
        serializer = self.get_serializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        notes = data.get('notes', '')
        if data['debt_type'] == 'receivable':
            notes = self._check_credit_limit(request, data, notes)
        debt, merged = services.add_charge(
            debt_type=data['debt_type'],
            party_name=data['party_name'],
            party_phone=data.get('party_phone', ''),
            amount=data['amount'],
            reference=data.get('reference', ''),
            notes=notes,
            promised_date=data.get('promised_date'),
            user=request.user,
        )
        log(request, 'create', 'Debt', debt.id,
            f"{'Added' if merged else 'New debt'} {data['amount']} for {debt.party_name}")
        body = DebtSerializer(debt).data
        body['merged'] = merged
        return Response(body, status=status.HTTP_201_CREATED)

    def perform_update(self, serializer):
        debt = serializer.instance
        new_amount = serializer.validated_data.pop('amount', None)
        with transaction.atomic():
            serializer.save()
            if new_amount is not None and new_amount != debt.amount:
                services.adjust_amount(debt, new_amount, user=self.request.user)
                old = debt.amount
                debt.refresh_from_db()
                log(self.request, 'update', 'Debt', debt.id,
                    f'Amount changed {old} → {debt.amount} for {debt.party_name}')

    def perform_destroy(self, instance):
        if instance.payments.exists():
            raise ValidationError({'detail': 'This debt has payments recorded and cannot be deleted.'})
        if instance.charges.filter(Q(sale__isnull=False) | Q(purchase__isnull=False)).exists():
            raise ValidationError({'detail': 'This debt comes from a sale or purchase and cannot be deleted. Record a return instead.'})
        if instance.follow_ups.exists():
            raise ValidationError({'detail': 'This debt has follow-up notes and cannot be deleted.'})
        log(self.request, 'delete', 'Debt', instance.id,
            f'Deleted debt {instance.amount} for {instance.party_name}')
        instance.delete()

    @staticmethod
    def _paid_at(request, debt, paid_on):
        """When a payment received on an earlier day should be dated, or None
        for now. Only admins and managers may date a payment back; a day
        that's been cashed up is for admins only, like purchases and expenses."""
        today = timezone.localdate()
        if not paid_on or paid_on == today:
            return None
        if getattr(request.user, 'role', None) not in ('admin', 'manager'):
            raise ValidationError({'paid_on': 'Only an admin or manager can enter a payment for an earlier day.'})
        opened = timezone.localtime(debt.created_at).date()
        if paid_on < opened:
            raise ValidationError({'paid_on': f'This debt was only recorded on {opened}; '
                                              'the payment cannot be dated before that.'})
        from apps.cashup.services import closed_day_error
        error = closed_day_error(paid_on, request.user)
        if error:
            raise ValidationError({'paid_on': error})
        # Midday that day: the time it came in isn't known, only the date
        tz = timezone.get_current_timezone()
        return timezone.make_aware(datetime.combine(paid_on, time(12, 0)), tz)

    @action(detail=True, methods=['post'])
    def record_payment(self, request, pk=None):
        debt = self.get_object()
        serializer = RecordPaymentSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        amount = serializer.validated_data['amount']
        paid_on = serializer.validated_data.get('paid_on')
        paid_at = self._paid_at(request, debt, paid_on)
        method = serializer.validated_data['method']
        extra = amount - debt.balance
        if extra > 0 and serializer.validated_data['extra_to_deposit']:
            # More than is owed: clear the debt, the rest becomes a deposit
            if debt.debt_type != 'receivable' or debt.customer_id is None:
                raise ValidationError({'amount': 'Only a customer can keep extra money as a deposit.'})
            amount = debt.balance
        else:
            extra = 0
        prefer = None
        sale_id = serializer.validated_data.get('sale')
        if sale_id:
            prefer = debt.charges.filter(sale_id=sale_id).values_list('id', flat=True).first()
            if prefer is None:
                raise ValidationError({'sale': 'That sale is not part of this debt.'})
        with transaction.atomic():
            debt, payment = services.record_payment(
                debt.id, amount, user=request.user, method=method,
                notes=serializer.validated_data.get('notes', ''),
                paid_at=paid_at, prefer_charge_id=prefer,
            )
            if extra:
                from apps.customers.services import add_deposit
                add_deposit(debt.customer, extra, method=method, user=request.user, received_at=paid_at,
                            note=f'Extra paid with debt payment{f" ({debt.reference})" if debt.reference else ""}')
        log(request, 'payment', 'Debt', debt.id,
            f'Payment {amount} for {debt.party_name}'
            + (f' (received {paid_on})' if paid_at else '')
            + (f'; {extra} kept as deposit' if extra else ''))
        body = DebtSerializer(debt).data
        body['deposit_added'] = float(extra)
        body['applied_to'] = payment.applied_to
        return Response(body)

    @action(detail=True, methods=['post'])
    def add_follow_up(self, request, pk=None):
        """Log a contact with the party; a promised date given here becomes the debt's."""
        debt = self.get_object()
        serializer = DebtFollowUpSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        with transaction.atomic():
            follow_up = serializer.save(debt=debt, user=request.user)
            if follow_up.promised_date:
                debt.promised_date = follow_up.promised_date
                debt.save(update_fields=['promised_date'])
        log(request, 'create', 'Debt', debt.id,
            f'Follow-up ({follow_up.get_method_display()}) with {debt.party_name}')
        return Response(DebtSerializer(self.get_queryset().get(pk=debt.pk)).data,
                        status=status.HTTP_201_CREATED)

    @action(detail=False, methods=['get'])
    def promises(self, request):
        """Return debts with promised_date today or in the past (still unpaid)."""
        today = timezone.localtime().date()
        qs = self.get_queryset().filter(
            promised_date__isnull=False,
            promised_date__lte=today,
        ).exclude(status='paid').order_by('promised_date')

        overdue = qs.filter(promised_date__lt=today)
        due_today = qs.filter(promised_date=today)

        return Response({
            'overdue': DebtSerializer(overdue, many=True).data,
            'due_today': DebtSerializer(due_today, many=True).data,
            'overdue_count': overdue.count(),
            'due_today_count': due_today.count(),
            'total_due': overdue.count() + due_today.count(),
        })

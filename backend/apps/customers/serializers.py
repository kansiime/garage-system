from datetime import datetime, time

from django.utils import timezone
from rest_framework import serializers

from apps.accounts.choices import PAYMENT_METHODS

from .models import Customer, name_key, phone_key


class CustomerSerializer(serializers.ModelSerializer):
    class Meta:
        model = Customer
        fields = ['id', 'name', 'phone', 'notes', 'credit_limit', 'created_at']
        read_only_fields = ['created_at']

    def validate_name(self, value):
        value = ' '.join((value or '').split())
        if not value:
            raise serializers.ValidationError('Name is required.')
        return value

    def validate_credit_limit(self, value):
        if value is not None and value < 0:
            raise serializers.ValidationError('Credit limit cannot be negative.')
        return value

    def validate(self, attrs):
        name = attrs.get('name', getattr(self.instance, 'name', ''))
        phone = attrs.get('phone', getattr(self.instance, 'phone', ''))
        others = Customer.objects.exclude(pk=getattr(self.instance, 'pk', None))
        p = phone_key(phone)
        if p:
            clash = others.filter(phone_key=p).first()
        else:
            clash = others.filter(name_key=name_key(name), phone_key='').first()
        if clash:
            raise serializers.ValidationError({'detail': (
                f'{clash.name} already has these details. '
                'If they are the same person, merge them instead.'
            )})
        return attrs


class MergeSerializer(serializers.Serializer):
    other = serializers.PrimaryKeyRelatedField(queryset=Customer.objects.all())


class DepositSerializer(serializers.Serializer):
    """Money in (a deposit) or out (a refund) for a customer."""
    amount = serializers.DecimalField(max_digits=14, decimal_places=2, min_value=0.01)
    method = serializers.ChoiceField(choices=[m for m in PAYMENT_METHODS if m[0] != 'adjustment'],
                                     default='cash')
    note = serializers.CharField(required=False, allow_blank=True, max_length=500)
    # The day the money came in, when not today (admins and managers)
    paid_on = serializers.DateField(required=False, allow_null=True)

    def validate_paid_on(self, value):
        today = timezone.localdate()
        if not value or value == today:
            return None
        if value > today:
            raise serializers.ValidationError('The date cannot be in the future.')
        user = self.context['request'].user
        if getattr(user, 'role', None) not in ('admin', 'manager'):
            raise serializers.ValidationError('Only an admin or manager can enter money for an earlier day.')
        from apps.cashup.services import closed_day_error
        error = closed_day_error(value, user)
        if error:
            raise serializers.ValidationError(error)
        return value

    def received_at(self):
        day = self.validated_data.get('paid_on')
        if not day:
            return None
        # Midday that day: only the date is known
        return timezone.make_aware(datetime.combine(day, time(12, 0)), timezone.get_current_timezone())

from rest_framework import viewsets
from rest_framework.decorators import action
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.http import HttpResponse
from django.utils import timezone
from io import BytesIO
from reportlab.lib.pagesizes import A5
from reportlab.lib import colors
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib.units import mm
from reportlab.platypus import SimpleDocTemplate, Table, TableStyle, Paragraph, Spacer

from .models import Sale
from .serializers import SaleSerializer
from apps.accounts.permissions import RoleBasedPermission
from apps.accounts.models import GarageSettings
from apps.accounts.audit import log
from apps.debts.models import Debt
from apps.inventory.models import Product, StockMovement


class SaleViewSet(viewsets.ModelViewSet):
    queryset = Sale.objects.prefetch_related('items__product', 'debt_charges').order_by('-id')
    serializer_class = SaleSerializer
    permission_classes = [IsAuthenticated, RoleBasedPermission]
    allowed_roles = ['admin', 'manager', 'cashier']
    # Sales are never edited in place (that would desync stock and debts).
    # Mistakes are fixed with a return, or voided by an admin.
    http_method_names = ['get', 'post', 'delete', 'head', 'options']

    def perform_create(self, serializer):
        sale = serializer.save(user=self.request.user)
        log(self.request, 'create', 'Sale', sale.id,
            f'Sale {sale.reference} — {sale.total_amount}')

    def perform_destroy(self, sale):
        """Void a sale: admin only, put stock back and remove its debt charge."""
        if self.request.user.role != 'admin':
            raise PermissionDenied('Only an admin can void a sale.')
        with transaction.atomic():
            if sale.returns.exists():
                raise ValidationError({'detail': (
                    'Items from this sale have been returned. '
                    'Record a return for the rest instead of voiding it.'
                )})
            for charge in sale.debt_charges.select_related('debt'):
                if charge.amount_paid > 0:
                    raise ValidationError({'detail': (
                        'Payments have been made against this sale\'s debt. '
                        'Record a return instead of voiding it.'
                    )})
                debt = Debt.objects.select_for_update().get(pk=charge.debt_id)
                debt.amount -= charge.amount
                charge.delete()
                if debt.amount <= 0 and not debt.payments.exists() and not debt.follow_ups.exists():
                    debt.delete()
                else:
                    debt.update_status()
            for item in sale.items.select_related('product'):
                product = Product.objects.select_for_update().get(pk=item.product_id)
                product.quantity += item.quantity
                product.save(update_fields=['quantity', 'updated_at'])
                StockMovement.objects.create(
                    product=product, movement_type='in', quantity=item.quantity,
                    reference=f'VOID {sale.reference}', user=self.request.user,
                    notes='Sale voided',
                )
            # Deposit used for this sale goes back to the customer
            sale.deposit_uses.all().delete()
            log(self.request, 'delete', 'Sale', sale.id,
                f'Voided sale {sale.reference} — {sale.total_amount}')
            sale.delete()

    @action(detail=True, methods=['post'], url_path='change-payment')
    def change_payment(self, request, pk=None):
        """Admin: lower the money taken at the counter for a sale (it was
        recorded as paid but wasn't). The difference goes onto the customer's
        debt; stock is not touched."""
        from decimal import Decimal, InvalidOperation
        from apps.customers.services import find_or_create
        from apps.customers.models import name_key
        from apps.debts import services as debt_services

        if request.user.role != 'admin':
            raise PermissionDenied('Only an admin can change what was paid for a sale.')
        try:
            new_paid = Decimal(str(request.data.get('paid_at_sale', '')).replace(',', '').strip())
        except InvalidOperation:
            raise ValidationError({'paid_at_sale': 'Enter the amount the customer actually paid.'})
        reason = ' '.join(str(request.data.get('reason') or '').split())

        with transaction.atomic():
            sale = Sale.objects.select_for_update().get(pk=self.get_object().pk)
            old_paid = sale.paid_at_sale
            if new_paid < 0:
                raise ValidationError({'paid_at_sale': 'Amount paid cannot be negative.'})
            if new_paid > old_paid:
                raise ValidationError({'paid_at_sale': (
                    f'This can only lower what was paid (now {old_paid:,.0f}). '
                    'To record money received later, use Record payment in Debts.')})
            if new_paid == old_paid:
                raise ValidationError({'paid_at_sale': 'That is the same as what was paid.'})
            diff = old_paid - new_paid

            # A debt needs someone to owe it
            walk_in = ('walk-in', 'walk in', 'walkin', '')
            if sale.customer is None or name_key(sale.customer.name) in walk_in:
                name = ' '.join(str(request.data.get('customer_name') or '').split())
                phone = str(request.data.get('customer_phone') or '').strip()
                if name_key(name) in walk_in:
                    current = sale.customer_name
                    if name_key(current) not in walk_in:
                        name, phone = current, phone or sale.customer_phone
                    else:
                        raise ValidationError({'customer_name': (
                            'Enter the name of the customer who owes this.')})
                sale.customer = find_or_create(name, phone, user=request.user)
                sale.customer_name, sale.customer_phone = sale.customer.name, sale.customer.phone

            sale.paid_at_sale = new_paid
            sale.amount_paid -= diff
            sale.payment_type = ('cash' if sale.amount_paid >= sale.total_amount
                                 else 'credit' if sale.amount_paid <= 0 else 'partial')
            when = timezone.localtime().strftime('%d %b %Y %H:%M')
            note = (f'Payment changed by {request.user.username} on {when}: '
                    f'paid {old_paid:,.0f} → {new_paid:,.0f}.')
            if reason:
                note += f' Reason: {reason}'
            sale.notes = f'{sale.notes}\n{note}'.strip()
            sale.save()

            charge = sale.debt_charges.select_related('debt').first()
            if charge is not None:
                debt = Debt.objects.select_for_update().get(pk=charge.debt_id)
                charge.amount += diff
                charge.save(update_fields=['amount'])
                debt.amount += diff
                debt.update_status()
            else:
                debt, _ = debt_services.add_charge(
                    debt_type='receivable', party_name=sale.customer_name,
                    party_phone=sale.customer_phone, amount=diff, reference=sale.reference,
                    sale=sale, customer=sale.customer, user=request.user,
                    notes=f'Balance from sale {sale.reference} — {note}',
                )
                # The debt dates from the sale, not from today
                sale.debt_charges.update(created_at=sale.created_at)
            log(request, 'update', 'Sale', sale.id,
                f'Sale {sale.reference}: paid {old_paid:,.0f} → {new_paid:,.0f}'
                + (f' ({reason})' if reason else ''))
        sale = self.get_queryset().get(pk=sale.pk)
        return Response(self.get_serializer(sale).data)

    @action(detail=True, methods=['get'], url_path='receipt')
    def receipt(self, request, pk=None):
        sale = self.get_object()
        shop = GarageSettings.load()

        buffer = BytesIO()
        doc = SimpleDocTemplate(
            buffer, pagesize=A5,
            leftMargin=10 * mm, rightMargin=10 * mm,
            topMargin=10 * mm, bottomMargin=10 * mm,
        )
        styles = getSampleStyleSheet()
        elements = []

        center = ParagraphStyle('center', parent=styles['Normal'], alignment=1)
        bold_center = ParagraphStyle('bc', parent=styles['Normal'], alignment=1,
                                     fontSize=14, leading=16, fontName='Helvetica-Bold')
        small_center = ParagraphStyle('sc', parent=styles['Normal'], alignment=1,
                                      fontSize=8, textColor=colors.grey)

        elements.append(Paragraph(shop.name, bold_center))
        if shop.address:
            elements.append(Paragraph(shop.address, center))
        contact = []
        if shop.phone: contact.append(f"Tel: {shop.phone}")
        if shop.email: contact.append(shop.email)
        if contact:
            elements.append(Paragraph(" | ".join(contact), small_center))
        if shop.tin:
            elements.append(Paragraph(f"TIN: {shop.tin}", small_center))
        elements.append(Spacer(1, 4 * mm))

        meta = [
            ['Receipt #:', sale.reference],
            ['Date:', timezone.localtime(sale.created_at).strftime('%Y-%m-%d %H:%M')],
            ['Customer:', sale.customer_name or 'Walk-in'],
            ['Served by:', sale.user.username if sale.user else '-'],
        ]
        if sale.customer_phone:
            meta.insert(3, ['Phone:', sale.customer_phone])
        meta_tbl = Table(meta, colWidths=[28 * mm, None])
        meta_tbl.setStyle(TableStyle([
            ('FONTSIZE', (0, 0), (-1, -1), 9),
            ('TEXTCOLOR', (0, 0), (0, -1), colors.grey),
            ('BOTTOMPADDING', (0, 0), (-1, -1), 2),
            ('TOPPADDING', (0, 0), (-1, -1), 2),
        ]))
        elements.append(meta_tbl)
        elements.append(Spacer(1, 4 * mm))

        data = [['Item', 'Qty', 'Price', 'Amount']]
        for it in sale.items.all():
            data.append([
                it.product.name, str(it.quantity),
                f"{it.unit_price:,.0f}",
                f"{it.quantity * it.unit_price:,.0f}",
            ])
        items_tbl = Table(data, colWidths=[None, 15 * mm, 25 * mm, 30 * mm])
        items_tbl.setStyle(TableStyle([
            ('BACKGROUND', (0, 0), (-1, 0), colors.HexColor('#1e40af')),
            ('TEXTCOLOR', (0, 0), (-1, 0), colors.white),
            ('FONTNAME', (0, 0), (-1, 0), 'Helvetica-Bold'),
            ('FONTSIZE', (0, 0), (-1, -1), 9),
            ('ALIGN', (1, 0), (-1, -1), 'RIGHT'),
            ('GRID', (0, 0), (-1, -1), 0.25, colors.lightgrey),
            ('TOPPADDING', (0, 0), (-1, -1), 4),
            ('BOTTOMPADDING', (0, 0), (-1, -1), 4),
        ]))
        elements.append(items_tbl)
        elements.append(Spacer(1, 3 * mm))

        totals = [
            ['Subtotal', f"{sale.total_amount:,.0f}"],
            ['Paid', f"{sale.amount_paid:,.0f}"],
            ['Balance', f"{sale.balance:,.0f}"],
        ]
        if sale.deposit_used:
            totals.insert(1, ['From deposit', f"{sale.deposit_used:,.0f}"])
        charge = sale.debt_charges.select_related('debt').first()
        if charge and charge.debt.balance > sale.balance:
            totals.append(['Total owed (all)', f"{charge.debt.balance:,.0f}"])
        totals_tbl = Table(totals, colWidths=[None, 40 * mm])
        totals_tbl.setStyle(TableStyle([
            ('ALIGN', (1, 0), (1, -1), 'RIGHT'),
            ('FONTSIZE', (0, 0), (-1, -1), 10),
            ('FONTNAME', (0, -1), (-1, -1), 'Helvetica-Bold'),
            ('LINEABOVE', (0, -1), (-1, -1), 0.5, colors.grey),
            ('TOPPADDING', (0, 0), (-1, -1), 3),
            ('BOTTOMPADDING', (0, 0), (-1, -1), 3),
        ]))
        elements.append(totals_tbl)
        elements.append(Spacer(1, 6 * mm))

        if shop.receipt_footer:
            elements.append(Paragraph(shop.receipt_footer, small_center))

        doc.build(elements)
        buffer.seek(0)
        resp = HttpResponse(buffer.getvalue(), content_type='application/pdf')
        resp['Content-Disposition'] = f'inline; filename="receipt_{sale.reference}.pdf"'
        return resp
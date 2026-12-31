from decimal import Decimal

from rest_framework.test import APITestCase

from apps.accounts.models import User
from apps.cashup.services import day_lines
from apps.customers.models import Customer, CustomerDeposit
from apps.debts.models import Debt
from apps.inventory.models import Product
from apps.sales.models import Sale
from django.utils import timezone


class ChangePaymentTests(APITestCase):
    def setUp(self):
        self.admin = User.objects.create_user('admin', password='x', role='admin')
        self.cashier = User.objects.create_user('cash', password='x', role='cashier')
        self.oil = Product.objects.create(name='Oil', sku='OIL', cost_price=10,
                                          selling_price=100, quantity=50)
        self.client.force_authenticate(self.admin)
        self._n = 0

    def sell(self, name='', paid=100, price=100, **extra):
        self._n += 1
        res = self.client.post('/api/sales/', {
            'reference': f'SL-{self._n}', 'customer_name': name, 'amount_paid': paid,
            'items': [{'product': self.oil.id, 'quantity': 1, 'unit_price': price}], **extra,
        }, format='json')
        self.assertEqual(res.status_code, 201, res.data)
        return res.data

    def change(self, sale_id, paid, expect=200, **extra):
        res = self.client.post(f'/api/sales/{sale_id}/change-payment/',
                               {'paid_at_sale': paid, **extra}, format='json')
        self.assertEqual(res.status_code, expect, res.data)
        return res.data

    def test_paid_sale_becomes_partial_and_the_rest_is_owed(self):
        s = self.sell('Ngobi', paid=8000, price=8000)
        data = self.change(s['id'], 3000, reason='Paid only part')
        self.assertEqual(data['payment_type'], 'partial')
        self.assertEqual(data['amount_paid'], '3000.00')
        self.assertEqual(data['debt_balance'], 5000)
        debt = Debt.objects.get()
        self.assertEqual((debt.amount, debt.status, debt.party_name), (Decimal('5000'), 'open', 'Ngobi'))
        self.assertIn('8,000 → 3,000', Sale.objects.get().notes)
        self.assertEqual(self.oil.__class__.objects.get().quantity, 49)  # stock untouched
        cash = sum(l['amount'] for l in day_lines(timezone.localdate()))
        self.assertEqual(cash, Decimal('3000'))

    def test_zero_makes_it_unpaid(self):
        s = self.sell('Ann', paid=100)
        self.assertEqual(self.change(s['id'], 0)['payment_type'], 'credit')
        self.assertEqual(Debt.objects.get().amount, Decimal('100'))

    def test_partial_sale_adds_to_its_existing_debt_line(self):
        s = self.sell('Bob', paid=60)
        self.change(s['id'], 20)
        debt = Debt.objects.get()
        self.assertEqual((debt.amount, debt.charges.count()), (Decimal('80'), 1))
        self.assertEqual(debt.charges.get().amount, Decimal('80'))

    def test_walk_in_needs_a_name(self):
        s = self.sell('', paid=100)
        res = self.change(s['id'], 0, expect=400)
        self.assertIn('customer_name', res)
        self.change(s['id'], 0, expect=400, customer_name='Walk-in')
        data = self.change(s['id'], 0, customer_name='Peter', customer_phone='0772111222')
        self.assertEqual(data['customer_name'], 'Peter')
        self.assertEqual(Debt.objects.get().party_name, 'Peter')

    def test_sale_typed_as_walk_in_also_needs_a_name(self):
        s = self.sell('Walk-in', paid=100)
        self.change(s['id'], 0, expect=400)
        self.assertEqual(self.change(s['id'], 0, customer_name='Mary')['customer_name'], 'Mary')

    def test_can_only_lower(self):
        s = self.sell('Ann', paid=50)
        self.change(s['id'], 80, expect=400)
        self.change(s['id'], 50, expect=400)
        self.change(s['id'], -1, expect=400)

    def test_only_admin(self):
        s = self.sell('Ann', paid=100)
        self.client.force_authenticate(self.cashier)
        self.change(s['id'], 0, expect=403)


class VoidSaleTests(APITestCase):
    def setUp(self):
        self.admin = User.objects.create_user('admin', password='x', role='admin')
        self.oil = Product.objects.create(name='Oil', sku='OIL', cost_price=10,
                                          selling_price=100, quantity=50)
        self.client.force_authenticate(self.admin)

    def test_void_returns_stock_and_deposit(self):
        c = Customer.objects.create(name='Dan')
        CustomerDeposit.objects.create(customer=c, kind='deposit', amount=500, method='cash')
        res = self.client.post('/api/sales/', {
            'reference': 'SL-1', 'customer': c.id, 'amount_paid': 0, 'use_deposit': 100,
            'items': [{'product': self.oil.id, 'quantity': 2, 'unit_price': 50}],
        }, format='json')
        self.assertEqual(res.status_code, 201, res.data)
        res = self.client.delete(f"/api/sales/{res.data['id']}/")
        self.assertEqual(res.status_code, 204)
        self.assertEqual(Product.objects.get().quantity, 50)
        self.assertFalse(CustomerDeposit.objects.filter(kind='used').exists())
        self.assertFalse(Sale.objects.exists())

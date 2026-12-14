from decimal import Decimal
from datetime import timedelta, datetime

from django.db.models import Case, Count, DecimalField, F, Max, Sum, When
from django.db.models.functions import TruncDate
from django.http import HttpResponse
from django.utils import timezone

from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response

from apps.sales.models import Sale, SaleItem
from apps.purchases.models import Purchase
from apps.debts.models import Debt, DebtPayment
from apps.inventory.models import Product
from apps.expenses.models import Expense
from apps.returns.models import Return, ReturnItem
from apps.accounts.models import GarageSettings
from apps.customers.models import CustomerDeposit

from .pdf_generator import generate_report_pdf
from .excel_generator import generate_report_excel


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def _local_today():
    return timezone.localtime().date()


def _range_from_params(request):
    period = request.query_params.get('period', 'today')
    today = _local_today()

    if period == 'today':
        start = end = today
    elif period == 'week':
        start = today - timedelta(days=6)
        end = today
    elif period == 'month':
        start = today.replace(day=1)
        end = today
    elif period == 'last_month':
        end = today.replace(day=1) - timedelta(days=1)
        start = end.replace(day=1)
    elif period == 'year':
        start = today.replace(month=1, day=1)
        end = today
    elif period == 'custom':
        start_raw = (request.query_params.get('start') or '').strip()
        end_raw = (request.query_params.get('end') or '').strip()
        try:
            start = datetime.strptime(start_raw, '%Y-%m-%d').date() if start_raw else today
        except ValueError:
            start = today
        try:
            end = datetime.strptime(end_raw, '%Y-%m-%d').date() if end_raw else today
        except ValueError:
            end = today
        if start > end:
            start, end = end, start
    else:
        start = end = today
    return start, end


def _shop_meta():
    shop = GarageSettings.load()
    return {
        'Business': shop.name,
        'Currency': shop.currency_symbol or shop.currency_code or 'UGX',
    }


def _filter_by_local_date(qs, start, end, field='created_at'):
    tz = timezone.get_current_timezone()
    start_dt = timezone.make_aware(datetime.combine(start, datetime.min.time()), tz)
    end_dt = timezone.make_aware(
        datetime.combine(end + timedelta(days=1), datetime.min.time()), tz
    )
    return qs.filter(**{f'{field}__gte': start_dt, f'{field}__lt': end_dt})


def _filter_expenses_by_date(qs, start, end):
    return qs.filter(expense_date__gte=start, expense_date__lte=end)


def _filter_purchases_by_date(qs, start, end):
    return qs.filter(purchase_date__gte=start, purchase_date__lte=end)


def _returns_profit_lost(returns_qs):
    """Profit given back on sales returns. Returned goods go back into stock,
    so only the margin is lost. Purchase returns don't affect profit."""
    lost = ReturnItem.objects.filter(
        return_record__in=returns_qs.filter(return_type='sales'),
    ).aggregate(t=Sum(
        F('quantity') * (F('unit_price') - F('cost_price')),
        output_field=DecimalField(max_digits=14, decimal_places=2),
    ))['t']
    return lost or Decimal('0')


def _debt_payments_received(start, end):
    """Money customers paid off their debts in the range. Adjustments
    (e.g. goods returned) move no money, so they are left out."""
    return _filter_by_local_date(
        DebtPayment.objects.filter(debt__debt_type='receivable').exclude(method='adjustment'),
        start, end, field='paid_at',
    )


def _deposit_moves(start, end, kind):
    """Deposits taken ('deposit') or refunded ('refund') in the range. Money
    used from a deposit in a sale moves no cash, so it is never counted here."""
    return _filter_by_local_date(CustomerDeposit.objects.filter(kind=kind), start, end,
                                 field='received_at')


def _collection_split(sales_qs):
    """How much of the sales (and their profit) has actually been paid.

    A sale's amount_paid grows as debt payments are allocated to it, so its
    balance is what is still owed today. Profit is split in the same ratio:
    a sale half paid for has half its profit collected, half still in debts.
    """
    sales_total = paid = profit = profit_owed = Decimal('0')
    for sale in sales_qs.prefetch_related('items'):
        sale_profit = sum(
            (i.quantity * (i.unit_price - i.cost_price) for i in sale.items.all()),
            Decimal('0'),
        )
        sales_total += sale.total_amount
        paid += min(sale.amount_paid, sale.total_amount)
        profit += sale_profit
        owed = max(sale.total_amount - sale.amount_paid, Decimal('0'))
        if sale.total_amount > 0 and owed > 0:
            profit_owed += sale_profit * owed / sale.total_amount
    profit_owed = profit_owed.quantize(Decimal('0.01'))
    return {
        'sales': float(sales_total),
        'collected': float(paid),
        'still_owed': float(sales_total - paid),
        'profit': float(profit),
        'profit_collected': float(profit - profit_owed),
        'profit_in_debts': float(profit_owed),
    }


def _daily_money_in(start, end):
    """Sales and debt payments received for every day in the range
    (days with nothing are included, so gaps show)."""
    tz = timezone.get_current_timezone()
    daily = {start + timedelta(days=n): {'sales': Decimal('0'), 'paid_at_sale': Decimal('0'),
                                         'debt_payments': Decimal('0'), 'debt_payments_count': 0,
                                         'expenses': Decimal('0'), 'deposits': Decimal('0')}
             for n in range((end - start).days + 1)}
    sales = _filter_by_local_date(Sale.objects.all(), start, end)
    for sale in sales.only('created_at', 'total_amount', 'paid_at_sale'):
        day = daily[timezone.localtime(sale.created_at, tz).date()]
        day['sales'] += sale.total_amount
        day['paid_at_sale'] += sale.paid_at_sale
    for row in _expenses_paid(start, end).values('expense_date').annotate(t=Sum('amount')):
        daily[row['expense_date']]['expenses'] += row['t']
    for pay in _debt_payments_received(start, end).only('paid_at', 'amount'):
        day = daily[timezone.localtime(pay.paid_at, tz).date()]
        day['debt_payments'] += pay.amount
        day['debt_payments_count'] += 1
    for kind, sign in (('deposit', 1), ('refund', -1)):
        for d in _deposit_moves(start, end, kind).only('received_at', 'amount'):
            daily[timezone.localtime(d.received_at, tz).date()]['deposits'] += sign * d.amount
    return [
        {'date': d.strftime('%Y-%m-%d'), 'sales': float(v['sales']),
         'paid_at_sale': float(v['paid_at_sale']),
         'debt_payments': float(v['debt_payments']),
         'debt_payments_count': v['debt_payments_count'],
         'expenses': float(v['expenses']),
         'deposits': float(v['deposits']),
         'net_cash': float(v['paid_at_sale'] + v['debt_payments'] + v['deposits'] - v['expenses'])}
        for d, v in daily.items()
    ]


def _period_trend(start, end):
    """Sales, profit and debts paid per day, or per month when the range is
    longer than about two months (so a year is 12 bars, not 365)."""
    tz = timezone.get_current_timezone()
    monthly = (end - start).days > 62
    key = (lambda d: d.replace(day=1)) if monthly else (lambda d: d)
    buckets = {}
    d = start
    while d <= end:
        buckets.setdefault(key(d), {'total': Decimal('0'), 'profit': Decimal('0'),
                                    'debt_payments': Decimal('0')})
        d += timedelta(days=1)
    items = SaleItem.objects.filter(
        sale__in=_filter_by_local_date(Sale.objects.all(), start, end)).select_related('sale')
    for i in items:
        b = buckets[key(timezone.localtime(i.sale.created_at, tz).date())]
        b['total'] += i.quantity * i.unit_price
        b['profit'] += i.quantity * (i.unit_price - i.cost_price)
    for pay in _debt_payments_received(start, end).only('paid_at', 'amount'):
        buckets[key(timezone.localtime(pay.paid_at, tz).date())]['debt_payments'] += pay.amount
    return {
        'unit': 'month' if monthly else 'day',
        'points': [{'date': k.strftime('%Y-%m-%d'), 'total': float(v['total']),
                    'profit': float(v['profit']), 'debt_payments': float(v['debt_payments'])}
                   for k, v in buckets.items()],
    }


def _expenses_paid(start, end):
    """Expenses that actually took money out (bought on credit = not yet)."""
    return _filter_expenses_by_date(Expense.objects.all(), start, end).exclude(payment_method='credit')


def _cash_flow(start, end):
    """Money actually received (paid at the counter + debts paid) minus
    expenses paid, for the range. Matches how Cash-up counts these lines."""
    sales_paid = _filter_by_local_date(Sale.objects.all(), start, end) \
        .aggregate(t=Sum('paid_at_sale'))['t'] or Decimal('0')
    debts_paid = _debt_payments_received(start, end).aggregate(t=Sum('amount'))['t'] or Decimal('0')
    expenses = _expenses_paid(start, end).aggregate(t=Sum('amount'))['t'] or Decimal('0')
    taken = _deposit_moves(start, end, 'deposit').aggregate(t=Sum('amount'))['t'] or Decimal('0')
    refunded = _deposit_moves(start, end, 'refund').aggregate(t=Sum('amount'))['t'] or Decimal('0')
    deposits = taken - refunded
    return {
        'paid_at_sale': float(sales_paid),
        'debts_paid': float(debts_paid),
        # Deposits taken minus deposits refunded
        'deposits': float(deposits),
        'deposits_taken': float(taken),
        'deposits_refunded': float(refunded),
        'money_in': float(sales_paid + debts_paid + taken),
        'expenses_paid': float(expenses),
        'net_cash': float(sales_paid + debts_paid + deposits - expenses),
    }


def _deposits_held():
    """Deposit money the shop holds now, and for how many customers."""
    signed = Case(When(kind='deposit', then=F('amount')), default=-F('amount'),
                  output_field=DecimalField(max_digits=14, decimal_places=2))
    rows = CustomerDeposit.objects.values('customer').annotate(held=Sum(signed)).filter(held__gt=0)
    return {'total': sum((r['held'] for r in rows), Decimal('0')), 'customers': len(rows)}


def _active_purchases():
    # Cancelled purchases were never delivered, so they don't count as spend
    return Purchase.objects.exclude(status='cancelled')


# ---------------------------------------------------------------------------
# Dashboard summary
# ---------------------------------------------------------------------------
@api_view(['GET'])
@permission_classes([IsAuthenticated])
def dashboard_summary(request):
    """Figures for the period picked on the dashboard (default today), plus
    balances as they stand now. Totals are summed in the database so the
    number of queries doesn't grow with the number of sales."""
    start, end = _range_from_params(request)
    sales = _filter_by_local_date(Sale.objects.all(), start, end)
    totals = sales.aggregate(total=Sum('total_amount'), count=Count('id'))
    sales_total = totals['total'] or Decimal('0')
    profit = SaleItem.objects.filter(sale__in=sales).aggregate(t=Sum(
        F('quantity') * (F('unit_price') - F('cost_price')),
        output_field=DecimalField(max_digits=14, decimal_places=2),
    ))['t'] or Decimal('0')
    expenses = _filter_expenses_by_date(Expense.objects.all(), start, end) \
        .aggregate(t=Sum('amount'))['t'] or Decimal('0')
    returns_lost = _returns_profit_lost(_filter_by_local_date(Return.objects.all(), start, end))
    debt_paid = _debt_payments_received(start, end).aggregate(t=Sum('amount'), n=Count('id'))
    purchases = _filter_purchases_by_date(_active_purchases(), start, end) \
        .aggregate(t=Sum('total_amount'))['t'] or Decimal('0')

    selected = {
        'start': str(start), 'end': str(end),
        'sales': {'total': float(sales_total), 'profit': float(profit), 'count': totals['count']},
        'debt_payments': {'total': float(debt_paid['t'] or Decimal('0')), 'count': debt_paid['n']},
        'expenses': float(expenses),
        'returns_profit_lost': float(returns_lost),
        'net_profit': float(profit - expenses - returns_lost),
        'purchases': float(purchases),
        'collection': _collection_split(sales),
        'cash': _cash_flow(start, end),
        'trend': _period_trend(start, end),
    }

    open_balance = Sum(F('amount') - F('amount_paid'))
    receivables = Debt.objects.filter(debt_type='receivable').exclude(status='paid') \
        .aggregate(t=open_balance, n=Count('id'))
    payables = Debt.objects.filter(debt_type='payable').exclude(status='paid') \
        .aggregate(t=open_balance, n=Count('id'))
    stock_value = Product.objects.aggregate(t=Sum(
        F('quantity') * F('cost_price'),
        output_field=DecimalField(max_digits=16, decimal_places=2),
    ))['t'] or Decimal('0')
    low_qs = Product.objects.filter(quantity__lte=F('reorder_level'))
    shop = GarageSettings.load()
    held = _deposits_held()

    return Response({
        'selected': selected,
        'receivables': float(receivables['t'] or Decimal('0')),
        'receivables_count': receivables['n'],
        'payables': float(payables['t'] or Decimal('0')),
        'payables_count': payables['n'],
        'deposits_held': float(held['total']),
        'deposits_held_count': held['customers'],
        'stock_value': float(stock_value),
        'low_stock': low_qs.count(),
        'low_stock_items': list(low_qs.values('id', 'name', 'sku', 'quantity', 'reorder_level')[:10]),
        'currency': shop.currency_symbol or shop.currency_code or 'UGX',
        'business_name': shop.name,
    })


# ---------------------------------------------------------------------------
# Rich reports overview
# ---------------------------------------------------------------------------
@api_view(['GET'])
@permission_classes([IsAuthenticated])
def reports_overview(request):
    start, end = _range_from_params(request)
    shop = GarageSettings.load()
    currency = shop.currency_symbol or shop.currency_code or 'UGX'

    sales_qs = _filter_by_local_date(Sale.objects.all(), start, end)
    # Fetched once with their product; reused below instead of re-querying
    items_qs = list(SaleItem.objects.filter(sale__in=sales_qs).select_related('product'))
    purchases_qs = _filter_purchases_by_date(_active_purchases(), start, end)
    debts_qs = _filter_by_local_date(Debt.objects.all(), start, end)
    expenses_qs = _filter_expenses_by_date(Expense.objects.all(), start, end)
    returns_qs = _filter_by_local_date(Return.objects.all(), start, end)

    total_sales = sales_qs.aggregate(t=Sum('total_amount'))['t'] or Decimal('0')
    debt_payments_qs = _debt_payments_received(start, end)
    debt_payments_total = debt_payments_qs.aggregate(t=Sum('amount'))['t'] or Decimal('0')
    daily_money_in = _daily_money_in(start, end)

    total_purchases = purchases_qs.aggregate(t=Sum('total_amount'))['t'] or Decimal('0')

    revenue_dec = sum((i.quantity * i.unit_price for i in items_qs), Decimal('0'))
    cost_dec = sum((i.quantity * i.cost_price for i in items_qs), Decimal('0'))
    gross_profit_dec = revenue_dec - cost_dec

    total_expenses_dec = expenses_qs.aggregate(t=Sum('amount'))['t'] or Decimal('0')
    total_returns_dec = returns_qs.aggregate(t=Sum('total_amount'))['t'] or Decimal('0')
    returns_profit_lost_dec = _returns_profit_lost(returns_qs)
    net_profit_dec = gross_profit_dec - total_expenses_dec - returns_profit_lost_dec

    total_sales_f = float(total_sales)
    total_purchases_f = float(total_purchases)
    collection = _collection_split(sales_qs)
    revenue_f = float(revenue_dec)
    cost_f = float(cost_dec)
    gross_profit_f = float(gross_profit_dec)
    total_expenses_f = float(total_expenses_dec)
    total_returns_f = float(total_returns_dec)
    net_profit_f = float(net_profit_dec)

    count = sales_qs.count()
    gross_margin = round((gross_profit_f / revenue_f * 100) if revenue_f else 0, 1)
    net_margin = round((net_profit_f / revenue_f * 100) if revenue_f else 0, 1)
    average_sale = round(total_sales_f / count, 0) if count else 0

    trend = (
        sales_qs.annotate(day=TruncDate('created_at', tzinfo=timezone.get_current_timezone()))
        .values('day')
        .annotate(total=Sum('total_amount'), count=Count('id'))
        .order_by('day')
    )
    sales_trend = [
        {'date': t['day'].strftime('%Y-%m-%d'),
         'total': float(t['total'] or Decimal('0')),
         'count': t['count']}
        for t in trend
    ]

    product_map = {}
    for i in items_qs:
        key = i.product.name
        if key not in product_map:
            product_map[key] = {'name': key, 'qty': 0,
                                'revenue': Decimal('0'), 'cost': Decimal('0')}
        product_map[key]['qty'] += i.quantity
        product_map[key]['revenue'] += i.quantity * i.unit_price
        product_map[key]['cost'] += i.quantity * i.cost_price

    top_products = sorted(product_map.values(), key=lambda x: x['revenue'], reverse=True)[:10]
    top_products = [
        {'name': p['name'], 'qty': p['qty'],
         'revenue': float(p['revenue']), 'cost': float(p['cost']),
         'profit': float(p['revenue'] - p['cost'])}
        for p in top_products
    ]

    payment_mix_raw = (
        sales_qs.values('payment_type')
        .annotate(count=Count('id'), total=Sum('total_amount'))
        .order_by('-total')
    )
    payment_mix = [
        {'type': p['payment_type'], 'count': p['count'],
         'total': float(p['total'] or Decimal('0'))}
        for p in payment_mix_raw
    ]

    def _sum_by_type(t):
        r = sales_qs.filter(payment_type=t).aggregate(
            total=Sum('total_amount'), count=Count('id'))
        return {'total': float(r['total'] or Decimal('0')), 'count': r['count'] or 0}

    cash_stats = _sum_by_type('cash')
    credit_stats = _sum_by_type('credit')
    partial_stats = _sum_by_type('partial')

    customer_map = {}
    for s in sales_qs:
        name = (s.customer_name or '').strip() or 'Walk-in'
        if name not in customer_map:
            customer_map[name] = {
                'name': name, 'phone': s.customer_phone or '',
                'count': 0, 'total': Decimal('0'),
                'balance': Decimal('0'), 'last_visit': s.created_at,
            }
        customer_map[name]['count'] += 1
        customer_map[name]['total'] += s.total_amount
        customer_map[name]['balance'] += s.balance
        if s.created_at > customer_map[name]['last_visit']:
            customer_map[name]['last_visit'] = s.created_at
            if s.customer_phone:
                customer_map[name]['phone'] = s.customer_phone

    top_customers = sorted(customer_map.values(), key=lambda x: x['total'], reverse=True)[:10]
    top_customers = [
        {'name': c['name'], 'phone': c['phone'], 'count': c['count'],
         'total': float(c['total']), 'balance': float(c['balance']),
         'last_visit': timezone.localtime(c['last_visit']).strftime('%Y-%m-%d')}
        for c in top_customers
    ]

    categories = {}
    for p in Product.objects.select_related('category'):
        cat = p.category.name if p.category else 'Uncategorised'
        if cat not in categories:
            categories[cat] = {'category': cat, 'value': Decimal('0'),
                               'products': 0, 'qty': 0}
        categories[cat]['value'] += p.stock_value
        categories[cat]['qty'] += p.quantity
        categories[cat]['products'] += 1
    stock_by_category = [
        {'category': c['category'], 'value': float(c['value']),
         'qty': c['qty'], 'products': c['products']}
        for c in categories.values()
    ]

    expenses_by_category_map = {}
    for e in expenses_qs.select_related('category'):
        cat = e.category.name if e.category else 'Uncategorised'
        if cat not in expenses_by_category_map:
            expenses_by_category_map[cat] = {'category': cat, 'total': Decimal('0'), 'count': 0}
        expenses_by_category_map[cat]['total'] += e.amount
        expenses_by_category_map[cat]['count'] += 1
    expenses_by_category = sorted(
        [{'category': k, 'total': float(v['total']), 'count': v['count']}
         for k, v in expenses_by_category_map.items()],
        key=lambda x: x['total'], reverse=True,
    )

    returns_sales = returns_qs.filter(return_type='sales')
    returns_purchase = returns_qs.filter(return_type='purchase')

    returns_by_type = [
        {'type': 'Sales Returns',
         'total': float(returns_sales.aggregate(t=Sum('total_amount'))['t'] or Decimal('0')),
         'count': returns_sales.count()},
        {'type': 'Purchase Returns',
         'total': float(returns_purchase.aggregate(t=Sum('total_amount'))['t'] or Decimal('0')),
         'count': returns_purchase.count()},
    ]

    returns_by_product_map = {}
    for r in returns_qs.prefetch_related('items__product'):
        for item in r.items.all():
            name = item.product.name
            if name not in returns_by_product_map:
                returns_by_product_map[name] = {'name': name, 'qty': 0, 'total': Decimal('0')}
            returns_by_product_map[name]['qty'] += item.quantity
            returns_by_product_map[name]['total'] += item.quantity * item.unit_price
    returns_by_product = sorted(
        [{'name': k, 'qty': v['qty'], 'total': float(v['total'])}
         for k, v in returns_by_product_map.items()],
        key=lambda x: x['total'], reverse=True,
    )[:10]

    total_receivable = float(
        sum((d.balance for d in debts_qs if d.debt_type == 'receivable'), Decimal('0'))
    )
    total_payable = float(
        sum((d.balance for d in debts_qs if d.debt_type == 'payable'), Decimal('0'))
    )

    return Response({
        'business_name': shop.name,
        'currency': currency,
        'period': {'start': str(start), 'end': str(end)},
        'kpis': {
            'total_sales': total_sales_f,
            'debt_payments_received': float(debt_payments_total),
            'cash': _cash_flow(start, end),
            'sales_collected': collection['collected'],
            'sales_still_owed': collection['still_owed'],
            'profit_collected': collection['profit_collected'],
            'profit_in_debts': collection['profit_in_debts'],
            # Net profit counting only profit that has actually been paid
            'net_profit_received': collection['profit_collected']
                - total_expenses_f - float(returns_profit_lost_dec),
            'debt_payments_count': debt_payments_qs.count(),
            'total_purchases': total_purchases_f,
            'total_profit': gross_profit_f,
            'gross_profit': gross_profit_f,
            'total_expenses': total_expenses_f,
            'total_returns': total_returns_f,
            'returns_profit_lost': float(returns_profit_lost_dec),
            'net_profit': net_profit_f,
            'gross_margin': gross_margin,
            'net_margin': net_margin,
            'transaction_count': count,
            'average_sale': average_sale,
            'receivables': total_receivable,
            'payables': total_payable,
            'stock_value': float(
                sum((p.stock_value for p in Product.objects.all()), Decimal('0'))
            ),
        },
        'cash_vs_credit': {'cash': cash_stats, 'credit': credit_stats, 'partial': partial_stats},
        'sales_trend': sales_trend,
        'daily_money_in': daily_money_in,
        'top_products': top_products,
        'top_customers': top_customers,
        'payment_mix': payment_mix,
        'stock_by_category': stock_by_category,
        'expenses_by_category': expenses_by_category,
        'returns_by_type': returns_by_type,
        'returns_by_product': returns_by_product,
    })


# ---------------------------------------------------------------------------
# Detailed reports (PDF / Excel / JSON)
# ---------------------------------------------------------------------------
def _respond(request, title, headers, rows, summary):
    """
    Query param: 'output' = 'json' | 'pdf' | 'excel'
    (renamed from 'format' to avoid DRF's built-in ?format= negotiation)
    """
    output = request.query_params.get('output', 'json')
    if output == 'pdf':
        buf = generate_report_pdf(title, headers, rows, summary)
        resp = HttpResponse(buf.getvalue(), content_type='application/pdf')
        resp['Content-Disposition'] = f'attachment; filename="{title.replace(" ", "_")}.pdf"'
        return resp
    elif output == 'excel':
        buf = generate_report_excel(title, headers, rows, summary)
        resp = HttpResponse(
            buf.getvalue(),
            content_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        )
        resp['Content-Disposition'] = f'attachment; filename="{title.replace(" ", "_")}.xlsx"'
        return resp
    return Response({'title': title, 'headers': headers, 'rows': rows, 'summary': summary})


@api_view(['GET'])
@permission_classes([IsAuthenticated])
def sales_report(request):
    start, end = _range_from_params(request)
    sales = _filter_by_local_date(Sale.objects.all(), start, end).order_by('-created_at')
    headers = ['Reference', 'Date', 'Customer', 'Payment', 'Total', 'Paid', 'Balance']
    rows = [[s.reference,
             timezone.localtime(s.created_at).strftime('%Y-%m-%d %H:%M'),
             s.customer_name or '-', s.payment_type,
             float(s.total_amount), float(s.amount_paid), float(s.balance)]
            for s in sales]
    total = float(sales.aggregate(t=Sum('total_amount'))['t'] or Decimal('0'))
    collection = _collection_split(sales)
    debt_paid = _debt_payments_received(start, end).aggregate(t=Sum('amount'))['t'] or Decimal('0')
    summary = {**_shop_meta(), 'Total Sales': total, 'Transactions': sales.count(),
               'Sales Paid': collection['collected'],
               'Sales Still Owed': collection['still_owed'],
               'Debt Payments Received': float(debt_paid)}
    return _respond(request, f"Sales Report ({start} to {end})", headers, rows, summary)


@api_view(['GET'])
@permission_classes([IsAuthenticated])
def purchases_report(request):
    start, end = _range_from_params(request)
    purchases = (_filter_purchases_by_date(Purchase.objects.all(), start, end)
                 .select_related('supplier').order_by('-purchase_date', '-created_at'))
    headers = ['Reference', 'Date', 'Supplier', 'Status', 'Total', 'Paid', 'Balance']
    rows = [[p.reference,
             p.purchase_date.strftime('%Y-%m-%d'),
             p.supplier.name if p.supplier else '-', p.status,
             float(p.total_amount), float(p.amount_paid),
             0.0 if p.status == 'cancelled' else float(p.balance)]
            for p in purchases]
    active = purchases.exclude(status='cancelled')
    summary = {**_shop_meta(),
               'Total Purchases': float(active.aggregate(t=Sum('total_amount'))['t'] or Decimal('0')),
               'Count': active.count(),
               'Cancelled': purchases.count() - active.count()}
    return _respond(request, f"Purchases Report ({start} to {end})", headers, rows, summary)


@api_view(['GET'])
@permission_classes([IsAuthenticated])
def stock_report(request):
    products = list(Product.objects.select_related('category').order_by('name'))
    headers = ['SKU', 'Name', 'Category', 'Qty', 'Cost Price', 'Selling Price', 'Stock Value']
    rows = [[p.sku, p.name, p.category.name if p.category else '-',
             p.quantity, float(p.cost_price), float(p.selling_price),
             float(p.stock_value)] for p in products]
    summary = {**_shop_meta(),
               'Total Products': len(products),
               'Total Stock Value': float(sum((p.stock_value for p in products), Decimal('0')))}
    return _respond(request, "Stock Report", headers, rows, summary)


@api_view(['GET'])
@permission_classes([IsAuthenticated])
def debts_report(request):
    start, end = _range_from_params(request)
    debts = _filter_by_local_date(Debt.objects.all(), start, end)
    headers = ['Date', 'Type', 'Party', 'Amount', 'Paid', 'Balance', 'Status']
    rows = [[timezone.localtime(d.created_at).strftime('%Y-%m-%d'),
             d.get_debt_type_display(), d.party_name,
             float(d.amount), float(d.amount_paid), float(d.balance), d.status]
            for d in debts]
    summary = {**_shop_meta(),
               'Total Receivables': float(sum((d.balance for d in debts if d.debt_type == 'receivable'), Decimal('0'))),
               'Total Payables': float(sum((d.balance for d in debts if d.debt_type == 'payable'), Decimal('0')))}
    return _respond(request, f"Debts Report ({start} to {end})", headers, rows, summary)


@api_view(['GET'])
@permission_classes([IsAuthenticated])
def profit_report(request):
    start, end = _range_from_params(request)
    sales = _filter_by_local_date(Sale.objects.all(), start, end)
    items = list(SaleItem.objects.filter(sale__in=sales).select_related('product'))
    expenses = _filter_expenses_by_date(Expense.objects.all(), start, end)
    returns = _filter_by_local_date(Return.objects.all(), start, end)

    revenue_dec = sum((i.quantity * i.unit_price for i in items), Decimal('0'))
    cost_dec = sum((i.quantity * i.cost_price for i in items), Decimal('0'))
    gross_dec = revenue_dec - cost_dec
    expenses_dec = expenses.aggregate(t=Sum('amount'))['t'] or Decimal('0')
    returns_dec = returns.aggregate(t=Sum('total_amount'))['t'] or Decimal('0')
    returns_lost_dec = _returns_profit_lost(returns)
    net_dec = gross_dec - expenses_dec - returns_lost_dec

    headers = ['Product', 'Qty Sold', 'Revenue', 'Cost', 'Gross Profit']
    rows = []
    product_map = {}
    for i in items:
        pname = i.product.name
        if pname not in product_map:
            product_map[pname] = {'qty': 0, 'rev': Decimal('0'), 'cost': Decimal('0')}
        product_map[pname]['qty'] += i.quantity
        product_map[pname]['rev'] += i.quantity * i.unit_price
        product_map[pname]['cost'] += i.quantity * i.cost_price
    for name, v in product_map.items():
        rows.append([name, v['qty'], float(v['rev']), float(v['cost']),
                     float(v['rev'] - v['cost'])])

    summary = {**_shop_meta(),
               'Revenue': float(revenue_dec),
               'Cost of Goods': float(cost_dec),
               'Gross Profit': float(gross_dec),
               'Total Expenses': float(expenses_dec),
               'Total Returns': float(returns_dec),
               'Profit Lost on Returns': float(returns_lost_dec),
               'Net Profit': float(net_dec)}
    collection = _collection_split(sales)
    summary.update({
        'Profit Received': collection['profit_collected'],
        'Profit Still in Debts': collection['profit_in_debts'],
        'Net Profit Received': collection['profit_collected']
            - float(expenses_dec) - float(returns_lost_dec),
    })
    return _respond(request, f"Profit Report ({start} to {end})", headers, rows, summary)


@api_view(['GET'])
@permission_classes([IsAuthenticated])
def money_in_report(request):
    start, end = _range_from_params(request)
    days = _daily_money_in(start, end)
    headers = ['Date', 'Sales', 'Paid at Sale', 'Debts Paid', 'Deposits', 'Expenses Paid', 'Net Cash']
    rows = [[d['date'], d['sales'], d['paid_at_sale'], d['debt_payments'], d['deposits'],
             d['expenses'], d['net_cash']]
            for d in reversed(days)]
    total = lambda k: sum(d[k] for d in days)
    summary = {**_shop_meta(),
               'Total Sales': total('sales'),
               'Paid at Sale': total('paid_at_sale'),
               'Debts Paid': total('debt_payments'),
               'Debt Payments': total('debt_payments_count'),
               'Deposits (taken - refunded)': total('deposits'),
               'Expenses Paid': total('expenses'),
               'Net Cash (paid at sale + debts paid + deposits - expenses)': total('net_cash')}
    return _respond(request, f"Daily Cash ({start} to {end})",
                    headers, rows, summary)


@api_view(['GET'])
@permission_classes([IsAuthenticated])
def expenses_report(request):
    start, end = _range_from_params(request)
    expenses = _filter_expenses_by_date(Expense.objects.all(), start, end) \
        .select_related('category').order_by('-expense_date')
    headers = ['Date', 'Description', 'Category', 'Method', 'Reference', 'Amount']
    rows = [[e.expense_date.strftime('%Y-%m-%d'), e.description,
             e.category.name if e.category else '-',
             e.get_payment_method_display(), e.reference or '-', float(e.amount)]
            for e in expenses]
    total = float(expenses.aggregate(t=Sum('amount'))['t'] or Decimal('0'))
    summary = {**_shop_meta(), 'Total Expenses': total, 'Count': expenses.count()}
    return _respond(request, f"Expenses Report ({start} to {end})", headers, rows, summary)


@api_view(['GET'])
@permission_classes([IsAuthenticated])
def returns_report(request):
    start, end = _range_from_params(request)
    returns = _filter_by_local_date(Return.objects.all(), start, end).order_by('-created_at')
    headers = ['Reference', 'Date', 'Type', 'Party', 'Resolution', 'Original Ref', 'Total']
    rows = [[r.reference,
             timezone.localtime(r.created_at).strftime('%Y-%m-%d %H:%M'),
             r.get_return_type_display(), r.party_name or '-',
             r.get_resolution_display(), r.original_reference or '-',
             float(r.total_amount)]
            for r in returns]
    total = float(returns.aggregate(t=Sum('total_amount'))['t'] or Decimal('0'))
    sales_returns = returns.filter(return_type='sales')
    purchase_returns = returns.filter(return_type='purchase')
    summary = {**_shop_meta(),
               'Total Returns Value': total,
               'Sales Returns': sales_returns.count(),
               'Sales Returns Value': float(sales_returns.aggregate(t=Sum('total_amount'))['t'] or Decimal('0')),
               'Purchase Returns': purchase_returns.count(),
               'Purchase Returns Value': float(purchase_returns.aggregate(t=Sum('total_amount'))['t'] or Decimal('0'))}
    return _respond(request, f"Returns Report ({start} to {end})", headers, rows, summary)



@api_view(['GET'])
@permission_classes([IsAuthenticated])
def product_movement(request):
    """
    Stock velocity report.
    Returns fast-movers, slow-movers, and dead-stock for a given period.
    """
    start, end = _range_from_params(request)
    shop = GarageSettings.load()
    currency = shop.currency_symbol or shop.currency_code or 'UGX'

    # All sales in the period
    sales_qs = _filter_by_local_date(Sale.objects.all(), start, end)
    items = SaleItem.objects.filter(sale__in=sales_qs).select_related('product', 'sale')

    # Aggregate per product: quantity sold, revenue, cost, last sold date
    product_stats = {}   # product_id -> dict
    for item in items:
        pid = item.product_id
        if pid not in product_stats:
            product_stats[pid] = {
                'id': pid,
                'name': item.product.name,
                'sku': item.product.sku,
                'qty_sold': 0,
                'revenue': Decimal('0'),
                'cost': Decimal('0'),
                'last_sold': item.sale.created_at,
            }
        product_stats[pid]['qty_sold'] += item.quantity
        product_stats[pid]['revenue'] += item.quantity * item.unit_price
        product_stats[pid]['cost'] += item.quantity * item.cost_price
        if item.sale.created_at > product_stats[pid]['last_sold']:
            product_stats[pid]['last_sold'] = item.sale.created_at

    # All products (including those with no sales this period = dead stock)
    all_products = list(Product.objects.select_related('category'))
    product_ids_with_sales = set(product_stats.keys())

    # Compute "days since last sold" globally — for dead stock, use the product's
    # last ever sale (or its creation date if never sold)
    last_ever_sold = {
        row['product_id']: row['last']
        for row in SaleItem.objects.values('product_id').annotate(last=Max('sale__created_at'))
    }

    today = _local_today()

    def days_since(dt):
        if not dt:
            return None
        return (today - timezone.localtime(dt).date()).days

    # Build movement rows
    movers = []
    for p in all_products:
        stat = product_stats.get(p.id)
        if stat:
            qty = stat['qty_sold']
            revenue = stat['revenue']
            cost = stat['cost']
            last_sold = stat['last_sold']
        else:
            qty = 0
            revenue = Decimal('0')
            cost = Decimal('0')
            last_sold = last_ever_sold.get(p.id)

        movers.append({
            'id': p.id,
            'name': p.name,
            'sku': p.sku,
            'category': p.category.name if p.category else None,
            'qty_sold': qty,
            'revenue': float(revenue),
            'profit': float(revenue - cost),
            'current_stock': p.quantity,
            'reorder_level': p.reorder_level,
            'stock_value': float(p.stock_value),
            'last_sold': timezone.localtime(last_sold).strftime('%Y-%m-%d') if last_sold else None,
            'days_since_last_sale': days_since(last_sold),
            'status': (
                'dead' if qty == 0
                else 'fast' if qty >= 10  # rough heuristic — tune per business
                else 'normal'
            ),
        })

    # Fast movers — sort by qty desc, top 10
    fast_movers = sorted(
        [m for m in movers if m['qty_sold'] > 0],
        key=lambda m: (-m['qty_sold'], m['name']),  # ties in name order
    )[:10]

    # Slow movers — sort by qty asc (but with at least 1 sale)
    slow_movers = sorted(
        [m for m in movers if m['qty_sold'] > 0],
        key=lambda m: (m['qty_sold'], m['name']),
    )[:10]

    # Dead stock — zero sales in period
    dead_stock = sorted(
        [m for m in movers if m['qty_sold'] == 0],
        key=lambda m: (-m['stock_value'], m['name']),
    )[:20]

    # Summary KPIs
    total_products = len(movers)
    active_products = len(product_ids_with_sales)
    dead_count = total_products - active_products
    total_dead_value = sum(
        m['stock_value'] for m in movers if m['qty_sold'] == 0
    )

    return Response({
        'business_name': shop.name,
        'currency': currency,
        'period': {'start': str(start), 'end': str(end)},
        'summary': {
            'total_products': total_products,
            'active_products': active_products,
            'dead_products': dead_count,
            'dead_stock_value': float(total_dead_value),
        },
        'fast_movers': fast_movers,
        'slow_movers': slow_movers,
        'dead_stock': dead_stock,
        'all_products': movers,
    })

'use client';
import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import ProtectedRoute from '@/components/ProtectedRoute';
import ProductPicker from '@/components/ProductPicker';
import Pagination from '@/components/Pagination';
import api, { apiError } from '@/lib/api';
import { formatMoney, localDate } from '@/lib/format';
import { usePagination } from '@/lib/usePagination';
import { useToast } from '@/components/Toast';
import { openWhatsApp, renderTemplate, DEFAULT_TEMPLATES } from '@/lib/whatsapp';
import { useUser, can } from '@/lib/useUser';
import { PAYMENT_METHODS, methodLabel } from '@/lib/paymentMethods';
import CustomerNameInput from '@/components/CustomerNameInput';
import CreditLimitWarning from '@/components/CreditLimitWarning';
import { Ban, MessageCircle, Pencil, Receipt, TriangleAlert, Wallet, X } from 'lucide-react';
import { useCreditCheck, creditPosition } from '@/lib/useCreditCheck';

const todayISO = () => {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

export default function SalesPage() {
  const toast = useToast();
  const user = useUser();
  const [sales, setSales] = useState([]);
  const [products, setProducts] = useState([]);
  const [settings, setSettings] = useState({});
  const [currency, setCurrency] = useState('UGX');
  const [form, setForm] = useState({
    reference: '', customer: null, customer_name: '', customer_phone: '',
    payment_type: 'cash', payment_method: 'cash', amount_paid: '', notes: '', sale_date: '',
    override_credit_limit: false,
  });
  const [items, setItems] = useState([{ product: '', quantity: 1, unit_price: 0 }]);
  const [error, setError] = useState('');
  // Balance and credit limit of the customer picked from the list
  const [pickedCustomer, setPickedCustomer] = useState(null);
  const [saving, setSaving] = useState(false);
  const [selected, setSelected] = useState(null);
  // Admin fixing a saved sale: { mode: 'pay' | 'void', paid, name, phone, reason, error, saving }
  const [fix, setFix] = useState(null);
  const showProfit = can.viewInventoryCost(user);

  // Filters
  const [search, setSearch] = useState('');
  const [filterPayment, setFilterPayment] = useState('all');
  const [filterStatus, setFilterStatus] = useState('all');
  const [filterStart, setFilterStart] = useState('');
  const [filterEnd, setFilterEnd] = useState('');

  const openFix = (mode) => setFix({
    mode, paid: '', name: '', phone: '', reason: '', error: '', saving: false,
  });

  const saveFix = async () => {
    setFix((f) => ({ ...f, saving: true, error: '' }));
    try {
      if (fix.mode === 'void') {
        await api.delete(`/sales/${selected.id}/`);
        toast.success(`Sale ${selected.reference} voided. Items are back in stock.`);
        setSelected(null);
      } else {
        const { data } = await api.post(`/sales/${selected.id}/change-payment/`, {
          paid_at_sale: fix.paid, reason: fix.reason,
          customer_name: fix.name, customer_phone: fix.phone,
        });
        toast.success(`${data.reference} is now ${data.payment_type === 'credit' ? 'unpaid' : 'part paid'}; `
          + `${money(data.debt_balance)} is in ${data.customer_name}'s debts.`);
        setSelected(data);
      }
      setFix(null);
      load();
    } catch (err) {
      setFix((f) => ({ ...f, saving: false, error: apiError(err, 'Could not save the change.') }));
    }
  };

  const load = async () => {
    const [s, p, gs] = await Promise.all([
      api.get('/sales/'),
      api.get('/inventory/products/'),
      api.get('/auth/settings/'),
    ]);
    setSales(s.data);
    setProducts(p.data);
    setSettings(gs.data);
    setCurrency(gs.data.currency_symbol || 'UGX');
  };
  useEffect(() => { load(); }, []);

  // Opened from a link such as /sales?sale=12 — show that sale's details
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('sale');
    if (!id) return;
    api.get(`/sales/${id}/`)
      .then((res) => setSelected(res.data))
      .catch((err) => toast.error(apiError(err, 'Could not open that sale.')));
    // eslint-disable-next-line
  }, []);

  // Opened from a customer's page (/sales?customer=12) to use their deposit
  useEffect(() => {
    const cid = new URLSearchParams(window.location.search).get('customer');
    if (!cid) return;
    api.get(`/customers/${cid}/`).then(({ data: c }) => {
      setPickedCustomer({ id: c.id, name: c.name, phone: c.phone, balance: c.summary.outstanding, credit_limit: c.credit_limit });
      setForm((f) => ({ ...f, customer: c.id, customer_name: c.name, customer_phone: c.phone || '' }));
    }).catch(() => {});
    // eslint-disable-next-line
  }, []);

  const addItem = () => setItems([...items, { product: '', quantity: 1, unit_price: 0 }]);
  const removeItem = (i) => setItems(items.filter((_, idx) => idx !== i));
  const updateItem = (i, field, value) => {
    const copy = [...items];
    copy[i][field] = value;
    if (field === 'product') {
      const p = products.find((x) => x.id === parseInt(value));
      if (p) copy[i].unit_price = parseFloat(p.selling_price);
    }
    setItems(copy);
  };
  const total = items.reduce((s, i) => s + (i.quantity || 0) * (i.unit_price || 0), 0);

  // Money the customer paid earlier (a deposit) can pay for this sale
  const lookup = useCreditCheck(form.customer_name, form.customer_phone, true);
  const held = lookup?.deposit || 0;
  const [useDeposit, setUseDeposit] = useState(true);
  const depositUse = held > 0 && useDeposit ? Math.min(held, total) : 0;
  const due = total - depositUse;   // what's left to pay now or owe

  // Auto-fill amount_paid based on payment type
  useEffect(() => {
    if (form.payment_type === 'cash') {
      setForm((f) => ({ ...f, amount_paid: due.toString() }));
    } else if (form.payment_type === 'credit') {
      setForm((f) => ({ ...f, amount_paid: '0' }));
    }
    // eslint-disable-next-line
  }, [form.payment_type, due]);

  const generateRef = () => {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `SL-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  };

  const resetForm = () => {
    setPickedCustomer(null);
    setUseDeposit(true);
    setForm({
      reference: generateRef(), customer: null, customer_name: '', customer_phone: '',
      payment_type: 'cash', payment_method: 'cash', amount_paid: '', notes: '', sale_date: '',
    override_credit_limit: false,
    });
    setItems([{ product: '', quantity: 1, unit_price: 0 }]);
  };
  useEffect(() => { resetForm(); }, []);

  const unpaidNow = Math.max(0, due - (parseFloat(form.amount_paid) || 0));
  // A typed (not picked) name is looked up so the warning shows before saving
  const typedCustomer = useCreditCheck(form.customer_name, form.customer_phone,
    !form.customer && form.payment_type !== 'cash');
  const creditCheck = form.payment_type === 'cash' ? null
    : creditPosition(pickedCustomer || typedCustomer, unpaidNow);

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    if (items.some((i) => !i.product || i.quantity <= 0)) {
      const msg = 'Please pick a product and quantity for every line.';
      setError(msg);
      toast.error(msg);
      return;
    }
    const paid = parseFloat(form.amount_paid || 0);
    if (form.payment_type === 'cash' && paid < due) {
      const msg = `Cash sales must be fully paid. ${depositUse ? 'Left to pay' : 'Total'} is ${money(due)}, amount paid is ${money(paid)}.`;
      setError(msg);
      toast.error(msg);
      return;
    }
    if (form.payment_type === 'credit' && paid > 0) {
      const msg = 'Credit sales should have Amount Paid = 0. Use Partial for part payments.';
      setError(msg);
      toast.error(msg);
      return;
    }
    if (form.payment_type === 'partial' && due > 0 && (paid <= 0 || paid >= due)) {
      const msg = `Partial payments must be greater than 0 and less than ${depositUse ? 'what is left to pay' : 'the total'}.`;
      setError(msg);
      toast.error(msg);
      return;
    }
    if (paid > due && form.payment_type !== 'cash') {
      const msg = `Amount paid (${money(paid)}) is more than ${depositUse ? 'what is left to pay' : 'the total'} (${money(due)}).`;
      setError(msg);
      toast.error(msg);
      return;
    }
    if (paid < due && !form.customer_name.trim()) {
      const msg = 'Enter the customer name — the unpaid balance will be recorded as their debt.';
      setError(msg);
      toast.error(msg);
      return;
    }

    setSaving(true);
    try {
      const res = await api.post('/sales/', {
        ...form,
        sale_date: (can.backdateSales(user) && form.sale_date) || null,
        // Cash handed over beyond the total is change, not payment
        amount_paid: Math.min(paid, due),
        use_deposit: depositUse,
        items: items.map((i) => ({
          product: parseInt(i.product),
          quantity: parseInt(i.quantity),
          unit_price: parseFloat(i.unit_price),
        })),
      });
      const sale = res.data;
      if (parseFloat(sale.balance) > 0) {
        toast.success(sale.debt_merged
          ? `Sale saved. ${money(sale.balance)} added to ${sale.customer_name}'s debt — now owes ${money(sale.customer_total_debt)}.`
          : `Sale saved. ${money(sale.balance)} recorded as debt for ${sale.customer_name}.`);
      } else if (depositUse) {
        toast.success(`Sale saved — ${money(depositUse)} taken from ${sale.customer_name}'s deposit, ${money(held - depositUse)} left.`);
      } else {
        toast.success(`Sale saved — ${money(total)}`);
      }
      resetForm();
      load();
    } catch (err) {
      const msg = apiError(err, 'Could not save sale.');
      setError(msg);
      toast.error(msg);
    } finally { setSaving(false); }
  };

  const printReceipt = async (saleId) => {
    try {
      const res = await api.get(`/sales/${saleId}/receipt/`, { responseType: 'blob' });
      const url = window.URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
      window.open(url, '_blank');
      toast.success('Receipt opened');
    } catch {
      toast.error('Could not generate receipt.');
    }
  };

  const sendReceiptWhatsApp = (sale) => {
    if (!sale.customer_phone) {
      toast.warning('This sale has no customer phone number.');
      return;
    }
    const template = settings.whatsapp_template_receipt || DEFAULT_TEMPLATES.sale_receipt;
    const message = renderTemplate(template, {
      name: sale.customer_name || 'customer',
      reference: sale.reference,
      date: new Date(sale.created_at).toLocaleDateString(),
      amount: money(sale.total_amount),
      paid: money(sale.amount_paid),
      balance: money(sale.balance),
      business: settings.name || 'our garage',
    });
    openWhatsApp(sale.customer_phone, message);
    toast.success(`Opening WhatsApp for ${sale.customer_name || 'customer'}…`);
  };

  const money = (n) => formatMoney(n, currency);
  const badgeClass = (status) => {
    if (status === 'paid') return 'badge badge-green';
    if (status === 'partial') return 'badge badge-amber';
    return 'badge badge-red';
  };

  // Filtering
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sales.filter((s) => {
      const day = localDate(s.created_at);
      if (filterStart && day < filterStart) return false;
      if (filterEnd && day > filterEnd) return false;
      if (filterPayment !== 'all' && s.payment_type !== filterPayment) return false;
      const debtBal = parseFloat(s.debt_balance || 0);
      const liveStatus =
        s.debt_status === 'paid' || (debtBal <= 0)
          ? 'paid'
          : s.debt_status === 'partial'
            ? 'partial'
            : 'unpaid';
      if (filterStatus !== 'all' && liveStatus !== filterStatus) return false;
      if (!q) return true;
      return (
        (s.reference || '').toLowerCase().includes(q) ||
        (s.customer_name || '').toLowerCase().includes(q) ||
        (s.customer_phone || '').toLowerCase().includes(q)
      );
    });
  }, [sales, search, filterPayment, filterStatus, filterStart, filterEnd]);
  const filteredTotal = filtered.reduce((s, x) => s + parseFloat(x.total_amount || 0), 0);
  const filtering = search || filterPayment !== 'all' || filterStatus !== 'all' || filterStart || filterEnd;
  const clearFilters = () => {
    setSearch(''); setFilterPayment('all'); setFilterStatus('all');
    setFilterStart(''); setFilterEnd('');
  };

  const pg = usePagination(filtered, 10);

  return (
    <ProtectedRoute>
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-slate-900">Sales</h1>
        <p className="text-sm text-slate-500 mt-1">
          Record new sales and print or WhatsApp receipts. Click a sale to see what was sold.
        </p>
      </div>

      {error && (
        <div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg">{error}</div>
      )}

      <form onSubmit={submit} className="card mb-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <p className="card-title !mb-0">New Sale</p>
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">Ref</span>
            <input aria-label="Reference" value={form.reference} required
              onChange={(e) => setForm({ ...form, reference: e.target.value })}
              className="!w-52 !py-1.5 !text-sm font-mono text-slate-600 bg-slate-50" />
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-4">
          <div><label>Customer Name{form.payment_type !== 'cash' && ' *'}</label>
            <CustomerNameInput
              placeholder={form.payment_type === 'cash' ? 'Walk-in' : 'Required for credit'}
              required={form.payment_type !== 'cash'} value={form.customer_name}
              picked={!!form.customer}
              onType={(text) => { setPickedCustomer(null); setForm({ ...form, customer: null, customer_name: text, override_credit_limit: false }); }}
              onPick={(c) => { setPickedCustomer(c); setForm({ ...form, customer: c.id, customer_name: c.name, customer_phone: c.phone || '', override_credit_limit: false }); }}
              onClear={() => { setPickedCustomer(null); setForm({ ...form, customer: null, customer_name: '', customer_phone: '', override_credit_limit: false }); }} /></div>
          <div><label>Customer Phone</label>
            <input maxLength={60} placeholder="Optional" value={form.customer_phone} readOnly={!!form.customer}
              title={form.customer ? 'Change the phone on the Customers page' : undefined}
              onChange={(e) => setForm({ ...form, customer_phone: e.target.value })} /></div>
          <div><label>Payment Type</label>
            <select value={form.payment_type} onChange={(e) => setForm({ ...form, payment_type: e.target.value })}>
              <option value="cash">Cash (full payment)</option>
              <option value="credit">Credit (unpaid)</option>
              <option value="partial">Partial (some paid)</option>
            </select></div>
          <div><label>Amount Paid</label>
            <input type="number" step="0.01" min="0" placeholder="0" value={form.amount_paid}
              onChange={(e) => setForm({ ...form, amount_paid: e.target.value })} /></div>
          {form.payment_type !== 'credit' && (
            <div><label>Paid By</label>
              <select value={form.payment_method} onChange={(e) => setForm({ ...form, payment_method: e.target.value })}>
                {PAYMENT_METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select></div>
          )}
          <div><label>Notes</label>
            <input placeholder="Optional" value={form.notes}
              onChange={(e) => setForm({ ...form, notes: e.target.value })} /></div>
          {can.backdateSales(user) && (
            <div><label>Sale Date <span className="text-slate-400 font-normal">(blank = now)</span></label>
              <input type="date" max={todayISO()} value={form.sale_date}
                onChange={(e) => setForm({ ...form, sale_date: e.target.value })} /></div>
          )}
        </div>

        {can.backdateSales(user) && form.sale_date && form.sale_date !== todayISO() && (
          <div className="mb-4 p-3 rounded-lg bg-blue-50 border border-blue-200 text-sm text-blue-800">
            This sale will be recorded on <b>{new Date(form.sale_date + 'T00:00').toLocaleDateString()}</b>, not today.
          </div>
        )}

        {held > 0 && (
          <div className="mb-4 p-3 rounded-lg border bg-emerald-50 border-emerald-200 text-sm text-emerald-800 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <Wallet className="w-5 h-5 mt-0.5 shrink-0 text-emerald-600" />
              <div>
                <p className="font-semibold">{lookup.name} has {money(held)} on deposit</p>
                {lookup.last_deposit && (
                  <p className="text-emerald-700">
                    Last paid {new Date(`${lookup.last_deposit.date}T00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}
                    {lookup.last_deposit.note ? ` · ${lookup.last_deposit.note}` : ''}
                  </p>
                )}
              </div>
            </div>
            <label className="!normal-case !tracking-normal !text-sm !font-semibold !text-emerald-800 !mb-0 flex items-center gap-2">
              <input type="checkbox" className="!w-auto !min-h-0" checked={useDeposit}
                onChange={(e) => setUseDeposit(e.target.checked)} />
              Use it for this sale
            </label>
          </div>
        )}

        {form.payment_type !== 'cash' && due > 0 && (
          <div className="mb-4 p-3 rounded-lg bg-amber-50 border border-amber-200 text-sm text-amber-800">
            <b>Balance owed:</b> {money(Math.max(0, due - (parseFloat(form.amount_paid) || 0)))}
            {' '}— will be added to {form.customer_name.trim() || 'the customer'}&apos;s debt
            {' '}(combined with any balance they already owe).
          </div>
        )}

        <CreditLimitWarning position={creditCheck} money={money}
          canOverride={can.editCustomers(user)} override={form.override_credit_limit}
          onOverride={(v) => setForm({ ...form, override_credit_limit: v })} />

        <div className="border-t border-slate-100 pt-4">
          <div className="flex items-center justify-between mb-2">
            <p className="text-sm font-semibold text-slate-700">Items</p>
            <button type="button" onClick={addItem} className="btn btn-secondary btn-sm">+ Add item</button>
          </div>
          <div className="space-y-2">
            {items.map((it, i) => {
              const selected = products.find((p) => p.id === parseInt(it.product));
              const outOfStock = selected && it.quantity > selected.quantity;
              return (
                <div key={i} className="grid grid-cols-12 gap-2 items-end">
                  <div className="col-span-12 md:col-span-5">
                    <label className="md:hidden">Product</label>
                    <ProductPicker products={products} value={it.product} currency={currency}
                      onChange={(id, product) => {
                        updateItem(i, 'product', id);
                        if (product) updateItem(i, 'unit_price', parseFloat(product.selling_price));
                      }} />
                  </div>
                  <div className="col-span-4 md:col-span-2"><label className="md:hidden">Qty</label>
                    <input type="number" min="1" value={it.quantity}
                      onChange={(e) => updateItem(i, 'quantity', parseInt(e.target.value) || 0)} required /></div>
                  <div className="col-span-4 md:col-span-2"><label className="md:hidden">Unit Price</label>
                    <input type="number" step="0.01" value={it.unit_price}
                      onChange={(e) => updateItem(i, 'unit_price', parseFloat(e.target.value) || 0)} required /></div>
                  <div className="col-span-3 md:col-span-2 text-right"><label className="md:hidden">Subtotal</label>
                    <p className="py-2 text-sm font-semibold">{money((it.quantity || 0) * (it.unit_price || 0))}</p></div>
                  <div className="col-span-1 flex justify-end">
                    {items.length > 1 && (
                      <button type="button" className="btn btn-danger btn-sm" onClick={() => removeItem(i)} aria-label="Remove item"><X /></button>
                    )}
                  </div>
                  {outOfStock && (
                    <div className="col-span-12 text-xs text-red-600 flex items-center gap-1">
                      <TriangleAlert className="w-3.5 h-3.5" /> Only {selected.quantity} in stock for {selected.name}.
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <div className="mt-5 pt-4 border-t border-slate-100 flex flex-wrap justify-between items-center gap-3">
          <div>
            <p className="text-xs text-slate-500 uppercase font-semibold">Total</p>
            <p className="text-2xl font-bold text-slate-900">{money(total)}</p>
            {depositUse > 0 && (
              <div className="text-sm mt-2 space-y-0.5 min-w-[15rem]">
                <div className="flex justify-between gap-6"><span className="text-slate-500">From deposit</span>
                  <b className="text-emerald-700">− {money(depositUse)}</b></div>
                <div className="flex justify-between gap-6"><span className="text-slate-500">To pay now</span>
                  <b>{money(due)}</b></div>
                <div className="flex justify-between gap-6"><span className="text-slate-500">Deposit left after</span>
                  <b>{money(held - depositUse)}</b></div>
              </div>
            )}
          </div>
          <div className="flex gap-2">
            <button type="button" className="btn btn-secondary" onClick={resetForm}>Clear</button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save Sale'}
            </button>
          </div>
        </div>
      </form>

      {/* Filters */}
      <div className="card mb-4">
        <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
          <div><label>From</label>
            <input type="date" value={filterStart} onChange={(e) => setFilterStart(e.target.value)} /></div>
          <div><label>To</label>
            <input type="date" value={filterEnd} onChange={(e) => setFilterEnd(e.target.value)} /></div>
          <div className="col-span-2"><label>Search</label>
            <input placeholder="Reference, customer name, or phone…"
              value={search} onChange={(e) => setSearch(e.target.value)} /></div>
          <div><label>Payment</label>
            <select value={filterPayment} onChange={(e) => setFilterPayment(e.target.value)}>
              <option value="all">All payments</option>
              <option value="cash">Cash</option>
              <option value="credit">Credit</option>
              <option value="partial">Partial</option>
            </select></div>
          <div><label>Status</label>
            <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}>
              <option value="all">All statuses</option>
              <option value="paid">Paid</option>
              <option value="partial">Partial</option>
              <option value="unpaid">Unpaid</option>
            </select></div>
        </div>
        <div className="mt-3 flex justify-between items-center flex-wrap gap-2">
          <p className="text-sm text-slate-600">
            {filtered.length} sale{filtered.length !== 1 && 's'} — total <b className="text-slate-900">{money(filteredTotal)}</b>
          </p>
          {filtering && (
            <button onClick={clearFilters} className="btn btn-secondary btn-sm">Reset filters</button>
          )}
        </div>
      </div>

      <div className="table-scroll stack">
        <table>
          <thead>
            <tr>
              <th>Reference</th><th>Date</th><th>Customer</th><th>Payment</th>
              <th className="text-right">Total</th>
              <th className="text-right">Paid</th>
              <th className="text-right">Balance</th>
              <th>Status</th><th>Debt</th><th></th>
            </tr>
          </thead>
          <tbody>
            {pg.pageItems.length === 0 && (
              <tr><td colSpan={10} className="text-center text-slate-400 py-8">
                {filtering
                  ? 'No sales match your filters.'
                  : 'No sales recorded yet.'}
              </td></tr>
            )}
            {pg.pageItems.map((s) => {
              const debtBal = parseFloat(s.debt_balance || 0);
              let liveStatus;
              if (s.debt_status === 'paid' || (debtBal === 0 && parseFloat(s.balance) > 0 && s.debt_status === 'settled')) {
                liveStatus = 'paid';
              } else if (debtBal > 0 && s.debt_status === 'partial') {
                liveStatus = 'partial';
              } else if (debtBal > 0) {
                liveStatus = 'unpaid';
              } else {
                liveStatus = 'paid';
              }

              return (
                <tr key={s.id} className="cursor-pointer hover:bg-slate-50" onClick={() => setSelected(s)}>
                  <td className="font-mono text-xs">{s.reference}</td>
                  <td className="whitespace-nowrap">{new Date(s.created_at).toLocaleString()}</td>
                  <td>{s.customer_name || 'Walk-in'}</td>
                  <td className="capitalize">{s.payment_type}</td>
                  <td className="text-right font-medium">{money(s.total_amount)}</td>
                  <td className="text-right phone-hide">{money(s.amount_paid)}</td>
                  <td className={`text-right ${parseFloat(s.balance) > 0 ? 'text-red-600 font-semibold' : ''}`}>
                    {money(s.balance)}
                  </td>
                  <td><span className={badgeClass(liveStatus)}>{liveStatus}</span></td>
                  <td className="phone-hide">
                    {debtBal > 0 ? (
                      <Link href={`/debts?search=${encodeURIComponent(s.reference)}&pay_sale=${s.id}`}
                        className="badge badge-red hover:bg-red-200" onClick={(e) => e.stopPropagation()}>
                        {money(debtBal)} owed
                      </Link>
                    ) : (
                      <span className="badge badge-green">settled</span>
                    )}
                  </td>
                  <td className="text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                    <button className="btn btn-secondary btn-sm mr-1"
                      onClick={() => printReceipt(s.id)} title="Open printable receipt" aria-label="Open printable receipt">
                      <Receipt />
                    </button>
                    {s.customer_phone && (
                      <button className="btn btn-success btn-sm"
                        onClick={() => sendReceiptWhatsApp(s)} title="Send receipt via WhatsApp" aria-label="Send receipt via WhatsApp">
                        <MessageCircle />
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <Pagination page={pg.page} totalPages={pg.totalPages} goTo={pg.setPage}
        startIndex={pg.startIndex} endIndex={pg.endIndex}
        totalItems={filtered.length} label="sales" />

      {selected && (() => {
        const debtBal = parseFloat(selected.debt_balance || 0);
        const profit = selected.items.reduce((sum, it) => sum + parseFloat(it.profit || 0), 0);
        return (
        <div className="modal-overlay fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4"
          onClick={() => setSelected(null)}>
          <div className="modal-box bg-white rounded-xl shadow-xl max-w-2xl w-full p-6"
            onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-4 mb-4">
              <div>
                <h3 className="text-lg font-bold font-mono">{selected.reference}</h3>
                <p className="text-sm text-slate-500">
                  {selected.customer
                    ? <Link href={`/customers/${selected.customer}`} className="text-blue-700 hover:underline">{selected.customer_name}</Link>
                    : (selected.customer_name || 'Walk-in')}
                  {selected.customer_phone && ` · ${selected.customer_phone}`}
                  {' · '}{new Date(selected.created_at).toLocaleString()}
                </p>
              </div>
              <span className="badge badge-gray capitalize">{selected.payment_type}</span>
            </div>

            <div className="table-scroll mb-4">
              <table>
                <thead>
                  <tr>
                    <th>Product</th>
                    <th className="text-right hidden sm:table-cell">Qty</th>
                    <th className="text-right hidden sm:table-cell">Unit Price</th>
                    <th className="text-right">Subtotal</th>
                    {showProfit && <th className="text-right">Profit</th>}
                  </tr>
                </thead>
                <tbody>
                  {selected.items.map((it) => (
                    <tr key={it.id}>
                      <td>
                        {it.product_name}
                        <div className="sm:hidden text-xs text-slate-500">{it.quantity} × {money(it.unit_price)}</div>
                      </td>
                      <td className="text-right hidden sm:table-cell">{it.quantity}</td>
                      <td className="text-right hidden sm:table-cell">{money(it.unit_price)}</td>
                      <td className="text-right font-medium">{money(it.subtotal)}</td>
                      {showProfit && <td className="text-right text-slate-600">{money(it.profit)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="grid grid-cols-3 gap-3 mb-4 text-center">
              <div className="rounded-lg bg-slate-50 p-3">
                <p className="text-xs text-slate-500">Total</p>
                <p className="font-semibold">{money(selected.total_amount)}</p>
              </div>
              <div className="rounded-lg bg-green-50 p-3">
                <p className="text-xs text-slate-500">Paid</p>
                <p className="font-semibold text-green-700">{money(selected.amount_paid)}</p>
                {parseFloat(selected.deposit_used) > 0 && (
                  <p className="text-xs text-emerald-700 mt-0.5">{money(selected.deposit_used)} from deposit</p>
                )}
              </div>
              <div className="rounded-lg bg-red-50 p-3">
                <p className="text-xs text-slate-500">Balance</p>
                <p className="font-semibold text-red-600">{money(selected.balance)}</p>
              </div>
            </div>

            {showProfit && (
              <p className="text-sm text-slate-600 mb-2"><b>Profit on this sale:</b> {money(profit)}</p>
            )}
            {parseFloat(selected.paid_at_sale) > 0 && (
              <p className="text-sm text-slate-600 mb-2">
                <b>Paid at sale:</b> {money(selected.paid_at_sale)} by {methodLabel(selected.payment_method)}
              </p>
            )}
            {selected.notes && (
              <p className="text-sm text-slate-600 mb-2 whitespace-pre-line"><b>Notes:</b> {selected.notes}</p>
            )}
            {debtBal > 0 && (
              <div className="mt-3 p-3 rounded-lg bg-red-50 border border-red-200 flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm text-red-700">
                  {money(debtBal)} still owed on this sale.
                </p>
                <Link href={`/debts?search=${encodeURIComponent(selected.reference)}&pay_sale=${selected.id}`}
                  className="btn btn-primary btn-sm">
                  Record payment in Debts
                </Link>
              </div>
            )}

            {can.fixSales(user) && (
              <div className="mt-4 pt-3 border-t border-slate-200 flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold uppercase tracking-wide text-slate-500 mr-auto">Fix this sale</span>
                {parseFloat(selected.paid_at_sale) > 0 && (
                  <button className="btn btn-secondary btn-sm" onClick={() => openFix('pay')}>
                    <Pencil /> Change payment
                  </button>
                )}
                <button className="btn btn-secondary btn-sm !text-red-600 hover:!bg-red-50 hover:!border-red-300"
                  onClick={() => openFix('void')}>
                  <Ban /> Void sale
                </button>
              </div>
            )}

            <div className="modal-actions mt-5 flex flex-wrap justify-end gap-2">
              <button className="btn btn-secondary" onClick={() => printReceipt(selected.id)}><Receipt /> Receipt</button>
              {selected.customer_phone && (
                <button className="btn btn-success" onClick={() => sendReceiptWhatsApp(selected)}><MessageCircle /> WhatsApp</button>
              )}
              <button className="btn btn-secondary" onClick={() => setSelected(null)}>Close</button>
            </div>
          </div>
        </div>
        );
      })()}

      {selected && fix && (() => {
        const total = parseFloat(selected.total_amount);
        const paidNow = parseFloat(selected.paid_at_sale);
        const fromDeposit = parseFloat(selected.deposit_used || 0);
        const already = parseFloat(selected.amount_paid) - paidNow - fromDeposit; // paid later via debts
        const newPaid = fix.paid === '' ? null : parseFloat(fix.paid);
        const valid = newPaid !== null && !Number.isNaN(newPaid) && newPaid >= 0 && newPaid < paidNow;
        const moved = valid ? paidNow - newPaid : 0;
        const owedAfter = total - (newPaid ?? paidNow) - fromDeposit - already;
        const owedNow = parseFloat(selected.debt_balance || 0);
        const walkIn = !selected.customer || /^\s*walk[\s-]?in\s*$/i.test(selected.customer_name || '');
        const day = new Date(selected.created_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
        const close = () => !fix.saving && setFix(null);
        return (
        <div className="modal-overlay fixed inset-0 bg-black/50 z-[60] flex items-center justify-center p-4" onClick={close}>
          <div className="modal-box bg-white rounded-xl shadow-xl max-w-md w-full p-6" onClick={(e) => e.stopPropagation()}>
            {fix.mode === 'void' ? (<>
              <h3 className="text-lg font-bold mb-1 text-red-700">Void sale {selected.reference}?</h3>
              <p className="text-sm text-slate-500 mb-4">
                {selected.customer_name || 'Walk-in'} · {day} · {money(total)}
              </p>
              <ul className="text-sm text-slate-700 space-y-1.5 mb-4 list-disc pl-5">
                <li>These go back into stock: {selected.items.map((it) => `${it.quantity} × ${it.product_name}`).join(', ')}.</li>
                {paidNow > 0 && <li>{money(paidNow)} is taken off the money received on {day}.</li>}
                {owedNow > 0 && <li>The {money(owedNow)} owed on it is removed from {selected.customer_name}&apos;s debts.</li>}
                {fromDeposit > 0 && <li>{money(fromDeposit)} goes back to {selected.customer_name}&apos;s deposit.</li>}
                <li>The sale is removed from the list. This cannot be undone.</li>
              </ul>
              <p className="text-sm text-slate-600 mb-1">If it was entered wrongly, enter it again after voiding.</p>
            </>) : (<>
              <h3 className="text-lg font-bold mb-1">Change payment</h3>
              <p className="text-sm text-slate-500 mb-4">
                {selected.reference} · {selected.customer_name || 'Walk-in'} · total <b>{money(total)}</b>
              </p>
              <div className="rounded-lg bg-slate-50 p-3 text-sm mb-4">
                Recorded as paid at the counter: <b>{money(paidNow)}</b> by {methodLabel(selected.payment_method)}
                {fromDeposit > 0 && <div className="text-slate-500">Plus {money(fromDeposit)} from deposit (not changed)</div>}
              </div>
              <div className="mb-1"><label>What the customer actually paid</label>
                <input type="number" min="0" step="0.01" autoFocus value={fix.paid}
                  placeholder={`Less than ${money(paidNow)}`}
                  onChange={(e) => setFix({ ...fix, paid: e.target.value, error: '' })} /></div>
              <button type="button" className="text-sm text-blue-700 hover:underline mb-3"
                onClick={() => setFix({ ...fix, paid: '0', error: '' })}>
                Nothing — make it unpaid
              </button>
              {walkIn && (
                <div className="grid grid-cols-2 gap-3 mb-3">
                  <div><label>Who owes it?</label>
                    <input value={fix.name} maxLength={200} placeholder="Customer name"
                      onChange={(e) => setFix({ ...fix, name: e.target.value })} /></div>
                  <div><label>Phone</label>
                    <input value={fix.phone} maxLength={60} placeholder="Optional"
                      onChange={(e) => setFix({ ...fix, phone: e.target.value })} /></div>
                </div>
              )}
              <div className="mb-3"><label>Reason</label>
                <input value={fix.reason} placeholder="e.g. Customer paid only part, will bring the rest"
                  onChange={(e) => setFix({ ...fix, reason: e.target.value })} /></div>
              {valid && (
                <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 space-y-1">
                  <p>The sale becomes <b>{newPaid === 0 && fromDeposit === 0 && already <= 0 ? 'Unpaid' : 'Partial'}</b>.</p>
                  <p><b>{money(moved)}</b> is added to {walkIn ? (fix.name.trim() || 'the customer') : selected.customer_name}&apos;s debts
                    {owedAfter > moved && <> (owed on this sale: {money(owedAfter)})</>}.</p>
                  <p>Money received on {day} goes down by {money(moved)}. Stock does not change.</p>
                </div>
              )}
              {newPaid !== null && !valid && fix.paid !== '' && (
                <p className="text-sm text-red-600">Enter an amount from 0 up to less than {money(paidNow)}.</p>
              )}
            </>)}
            {fix.error && <p className="mt-3 text-sm text-red-600">{fix.error}</p>}
            <div className="modal-actions mt-5 flex justify-end gap-2">
              <button className="btn btn-secondary" onClick={close} disabled={fix.saving}>Cancel</button>
              {fix.mode === 'void' ? (
                <button className="btn btn-danger" onClick={saveFix} disabled={fix.saving}>
                  {fix.saving ? 'Voiding…' : 'Void sale'}
                </button>
              ) : (
                <button className="btn btn-primary" onClick={saveFix}
                  disabled={fix.saving || !valid || (walkIn && !fix.name.trim())}>
                  {fix.saving ? 'Saving…' : valid ? `Save — ${money(moved)} owed` : 'Save'}
                </button>
              )}
            </div>
          </div>
        </div>
        );
      })()}
    </ProtectedRoute>
  );
}
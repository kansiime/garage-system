'use client';
import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import ProtectedRoute from '@/components/ProtectedRoute';
import Pagination from '@/components/Pagination';
import api, { apiError } from '@/lib/api';
import { formatMoney } from '@/lib/format';
import { usePagination } from '@/lib/usePagination';
import { useUser, can } from '@/lib/useUser';
import { useToast } from '@/components/Toast';
import CreditLimitWarning from '@/components/CreditLimitWarning';
import SidePanel from '@/components/SidePanel';
import { Bell, History, MessageCircle, Pencil, Plus, StickyNote, Trash2 } from 'lucide-react';
import { useCreditCheck, creditPosition } from '@/lib/useCreditCheck';
import { openWhatsApp, renderTemplate, DEFAULT_TEMPLATES } from '@/lib/whatsapp';
import { PAYMENT_METHODS } from '@/lib/paymentMethods';

const pad2 = (n) => String(n).padStart(2, '0');
// Local yyyy-mm-dd (toISOString would give the UTC date)
function localISO(value) {
  const d = value ? new Date(value) : new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
const todayISO = () => localISO();

const emptyFollowUp = (fields = {}) => ({
  contacted_on: todayISO(), method: 'call', note: '', promised_date: '', ...fields,
});

export default function DebtsPage() {
  const user = useUser();
  const toast = useToast();
  const canEdit = can.editDebts(user);
  const canPay = can.recordPayment(user);

  const [debts, setDebts] = useState([]);
  const [promises, setPromises] = useState({ overdue: [], due_today: [], total_due: 0 });
  const [currency, setCurrency] = useState('UGX');
  const [settings, setSettings] = useState({});
  const [form, setForm] = useState({
    debt_type: 'receivable', party_name: '', party_phone: '',
    amount: '', reference: '', notes: '', promised_date: '', override_credit_limit: false,
  });
  const [filterType, setFilterType] = useState('all');
  const [filterStatus, setFilterStatus] = useState('unpaid');
  const [search, setSearch] = useState('');
  const [paymentModal, setPaymentModal] = useState(null);
  const [editModal, setEditModal] = useState(null);
  const [historyDebt, setHistoryDebt] = useState(null);
  const [historyTab, setHistoryTab] = useState('money');
  const [followUp, setFollowUp] = useState(emptyFollowUp());
  const [savingFollowUp, setSavingFollowUp] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [newOpen, setNewOpen] = useState(false);

  const load = async () => {
    const [d, p, gs] = await Promise.all([
      api.get('/debts/'),
      api.get('/debts/promises/'),
      api.get('/auth/settings/'),
    ]);
    setDebts(d.data);
    setPromises(p.data);
    setSettings(gs.data);
    setCurrency(gs.data.currency_symbol || 'UGX');
  };
  useEffect(() => { load(); }, []);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const q = params.get('search');
      if (q) { setSearch(q); setFilterStatus('all'); }
    }
  }, []);

  // Came from a sale's "Record payment in Debts": open the payment for that sale
  const [paySaleOpened, setPaySaleOpened] = useState(false);
  useEffect(() => {
    if (paySaleOpened || !debts.length || !canPay || typeof window === 'undefined') return;
    setPaySaleOpened(true);
    const saleId = parseInt(new URLSearchParams(window.location.search).get('pay_sale'), 10);
    if (!saleId) return;
    const d = debts.find((x) => x.status !== 'paid'
      && (x.charges || []).some((c) => c.sale === saleId && parseFloat(c.balance) > 0));
    const charge = d && d.charges.find((c) => c.sale === saleId);
    if (d) {
      setPaymentModal({ debt: d, amount: String(parseFloat(charge.balance)), method: 'cash', notes: '',
        paid_on: todayISO(), sale: saleId });
    }
  }, [paySaleOpened, debts, canPay]);

  const money = (n) => formatMoney(n, currency);
  const debtCustomer = useCreditCheck(form.party_name, form.party_phone, form.debt_type === 'receivable');
  const debtCredit = form.debt_type === 'receivable'
    ? creditPosition(debtCustomer, parseFloat(form.amount) || 0) : null;

  const submit = async (e) => {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const res = await api.post('/debts/', {
        ...form,
        amount: parseFloat(form.amount),
        promised_date: form.promised_date || null,
      });
      toast.success(res.data.merged
        ? `${money(form.amount)} added to ${res.data.party_name}'s existing debt — balance now ${money(res.data.balance)}`
        : `Debt recorded for ${res.data.party_name}`);
      setForm({ debt_type: 'receivable', party_name: '', party_phone: '',
        amount: '', reference: '', notes: '', promised_date: '', override_credit_limit: false });
      setNewOpen(false);
      load();
    } catch (err) {
      const msg = apiError(err, 'Could not save debt.');
      setError(msg);
      toast.error(msg);
    } finally { setSaving(false); }
  };

  const saveEdit = async (e) => {
    e.preventDefault();
    try {
      await api.patch(`/debts/${editModal.id}/`, {
        party_name: editModal.party_name,
        party_phone: editModal.party_phone,
        amount: parseFloat(editModal.amount),
        reference: editModal.reference,
        notes: editModal.notes,
        promised_date: editModal.promised_date || null,
      });
      toast.success('Debt updated');
      setEditModal(null);
      load();
    } catch (err) {
      toast.error(apiError(err, 'Could not update debt.'));
    }
  };

  const deleteDebt = async (id) => {
    if (!confirm('Delete this debt? This cannot be undone.')) return;
    try {
      await api.delete(`/debts/${id}/`);
      toast.success('Debt deleted');
      load();
    } catch (err) {
      toast.error(apiError(err, 'Could not delete debt.'));
    }
  };

  const recordPayment = async (e) => {
    e.preventDefault();
    try {
      const owedNow = parseFloat(paymentModal.debt.balance);
      const typed = parseFloat(paymentModal.amount);
      const canKeep = paymentModal.debt.debt_type === 'receivable' && !!paymentModal.debt.customer;
      const keepExtra = typed > owedNow && (paymentModal.extra || (canKeep ? 'deposit' : 'change')) === 'deposit';
      const res = await api.post(`/debts/${paymentModal.debt.id}/record_payment/`, {
        amount: keepExtra ? typed : Math.min(typed, owedNow),
        ...(keepExtra ? { extra_to_deposit: true } : {}),
        ...(paymentModal.sale ? { sale: paymentModal.sale } : {}),
        method: paymentModal.method,
        notes: paymentModal.notes,
        ...(paymentModal.paid_on && paymentModal.paid_on !== todayISO() ? { paid_on: paymentModal.paid_on } : {}),
      });
      const left = parseFloat(res.data.balance);
      const dated = paymentModal.paid_on && paymentModal.paid_on !== todayISO()
        ? ` for ${new Date(`${paymentModal.paid_on}T00:00:00`).toLocaleDateString()}` : '';
      const added = parseFloat(res.data.deposit_added) || 0;
      const went = (res.data.applied_to || []).map((a) => a.reference).filter(Boolean);
      const where = went.length ? ` · applied to ${went.join(', ')}` : '';
      const paidOff = Math.min(typed, owedNow);
      toast.success(added > 0
        ? `Debt fully paid${dated} — ${money(added)} kept as a deposit for ${paymentModal.debt.party_name}`
        : left > 0
          ? `Payment of ${money(paidOff)} recorded${dated}${where} — ${money(left)} still owed`
          : typed > owedNow
            ? `Debt fully paid${dated} — give back ${money(typed - owedNow)} as change`
            : `Payment of ${money(paidOff)} recorded${dated}${where} — debt fully paid`);
      setPaymentModal(null);
      load();
    } catch (err) {
      toast.error(apiError(err, 'Could not record payment.'));
    }
  };

  const openHistory = (debt, tab, followUpFields) => {
    setHistoryDebt(debt);
    setHistoryTab(tab);
    setFollowUp(emptyFollowUp(followUpFields));
  };

  // Send the reminder, then leave the note ready to save as a record of it
  const remindAndLog = (debt) => {
    sendWhatsApp(debt, debt.promise_status === 'due_today' ? 'due_today' : 'debt');
    openHistory(debt, 'notes', {
      method: 'whatsapp',
      note: `Sent WhatsApp reminder for balance of ${money(debt.balance)}.`,
    });
  };

  const saveFollowUp = async (e) => {
    e.preventDefault();
    setSavingFollowUp(true);
    try {
      const res = await api.post(`/debts/${historyDebt.id}/add_follow_up/`, {
        ...followUp,
        promised_date: followUp.promised_date || null,
      });
      toast.success(followUp.promised_date
        ? `Follow-up saved — promised date set to ${followUp.promised_date}`
        : 'Follow-up saved');
      setHistoryDebt(res.data);
      setFollowUp(emptyFollowUp());
      load();
    } catch (err) {
      toast.error(apiError(err, 'Could not save follow-up.'));
    } finally { setSavingFollowUp(false); }
  };

  // WhatsApp helpers
  const getTemplate = (which) => {
    if (which === 'due_today' && settings.whatsapp_template_promise_today) {
      return settings.whatsapp_template_promise_today;
    }
    if (settings.whatsapp_template_debt) return settings.whatsapp_template_debt;
    return DEFAULT_TEMPLATES.debt_reminder;
  };

  const sendWhatsApp = (debt, templateKey = 'debt') => {
    if (!debt.party_phone) {
      toast.warning(`${debt.party_name} has no phone number on file.`);
      return;
    }
    const template = templateKey === 'due_today'
      ? getTemplate('due_today')
      : getTemplate('debt');

    const message = renderTemplate(template, {
      name: debt.party_name,
      amount: money(debt.balance),
      business: settings.name || 'our garage',
      promised_date: debt.promised_date || 'soon',
    });

    openWhatsApp(debt.party_phone, message);
  };

  const sendBulkWhatsApp = () => {
    const list = [...promises.overdue, ...promises.due_today];
    if (list.length === 0) {
      toast.info('No overdue or due-today promises to remind.');
      return;
    }
    const withPhone = list.filter((d) => d.party_phone);
    if (withPhone.length === 0) {
      toast.warning('None of the debtors have phone numbers on file.');
      return;
    }
    if (!confirm(`Open WhatsApp for ${withPhone.length} debtor(s)? Each opens in a new tab.`)) return;

    withPhone.forEach((d, i) => {
      // Stagger to avoid browser popup blocking
      setTimeout(() => sendWhatsApp(d, d.promise_status === 'due_today' ? 'due_today' : 'debt'), i * 600);
    });
    toast.info(`Opening ${withPhone.length} WhatsApp window(s)…`);
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return debts.filter((d) => {
      if (filterType !== 'all' && d.debt_type !== filterType) return false;
      if (filterStatus === 'unpaid' ? d.status === 'paid'
        : filterStatus !== 'all' && d.status !== filterStatus) return false;
      if (!q) return true;
      return (
        d.party_name.toLowerCase().includes(q) ||
        (d.party_phone || '').toLowerCase().includes(q) ||
        (d.reference || '').toLowerCase().includes(q) ||
        (d.charges || []).some((c) => (c.reference || '').toLowerCase().includes(q))
      );
    });
  }, [debts, filterType, filterStatus, search]);

  const pg = usePagination(filtered, 10);

  const stats = useMemo(() => {
    const rec = debts.filter((d) => d.debt_type === 'receivable');
    const pay = debts.filter((d) => d.debt_type === 'payable');
    const sum = (arr) => arr.reduce((s, d) => s + parseFloat(d.balance || 0), 0);
    return { receivable: sum(rec), payable: sum(pay), openCount: debts.filter((d) => d.status !== 'paid').length };
  }, [debts]);

  const badgeClass = (s) => {
    if (s === 'paid') return 'badge badge-green';
    if (s === 'partial') return 'badge badge-amber';
    return 'badge badge-red';
  };

  const promiseBadge = (s) => {
    if (s === 'overdue') return <span className="badge badge-red ml-1">Overdue</span>;
    if (s === 'due_today') return <span className="badge badge-amber ml-1">Due today</span>;
    return null;
  };

  return (
    <ProtectedRoute>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div className="flex-1 min-w-[16rem]">
          <h1 className="text-2xl font-bold text-slate-900">Debts</h1>
          <p className="text-sm text-slate-500 mt-1">
            <b>Receivables</b> — money owed to you. <b>Payables</b> — money you owe.
          </p>
        </div>
        {canEdit && (
          <button type="button" className="btn btn-primary" onClick={() => { setError(''); setNewOpen(true); }}>
            <Plus /> New debt
          </button>
        )}
      </div>

      {/* Promise banner */}
      {promises.total_due > 0 && (
        <div className="mb-6 p-4 rounded-lg bg-amber-50 border border-amber-200">
          <div className="flex items-start gap-3 flex-wrap">
            <span className="w-9 h-9 rounded-full bg-amber-100 text-amber-700 flex items-center justify-center shrink-0"><Bell className="w-5 h-5" /></span>
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-amber-900">
                {promises.total_due} payment promise{promises.total_due !== 1 && 's'} need attention
              </p>
              {promises.overdue.length > 0 && (
                <p className="text-sm text-amber-800 mt-1">
                  <b className="text-red-700">{promises.overdue.length} overdue</b> —{' '}
                  {promises.overdue.slice(0, 3).map((d) => d.party_name).join(', ')}
                  {promises.overdue.length > 3 && ` +${promises.overdue.length - 3} more`}
                </p>
              )}
              {promises.due_today.length > 0 && (
                <p className="text-sm text-amber-800 mt-1">
                  <b>{promises.due_today.length} due today</b> —{' '}
                  {promises.due_today.slice(0, 3).map((d) => d.party_name).join(', ')}
                  {promises.due_today.length > 3 && ` +${promises.due_today.length - 3} more`}
                </p>
              )}
            </div>
            <button
              onClick={sendBulkWhatsApp}
              className="btn btn-success whitespace-nowrap w-full sm:w-auto"
            >
              <MessageCircle /> WhatsApp all
            </button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-3 gap-3 sm:gap-4 mb-6">
        <div className="stat-card amber col-span-2 md:col-span-1">
          <p className="stat-label">Total Receivables</p>
          <p className="stat-value">{money(stats.receivable)}</p>
        </div>
        <div className="stat-card red">
          <p className="stat-label">Total Payables</p>
          <p className="stat-value">{money(stats.payable)}</p>
        </div>
        <div className="stat-card">
          <p className="stat-label">Unpaid Debts</p>
          <p className="stat-value">{stats.openCount}</p>
        </div>
      </div>

      <SidePanel open={canEdit && newOpen} onClose={() => setNewOpen(false)} title="Record new debt"
        subtitle="If this person already has an unpaid debt (same phone, or same name), the amount is added to it.">
        <form onSubmit={submit}>
          {error && (<div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg">{error}</div>)}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div><label>Type</label>
              <select value={form.debt_type} onChange={(e) => setForm({ ...form, debt_type: e.target.value })}>
                <option value="receivable">Receivable (owed to us)</option>
                <option value="payable">Payable (we owe)</option>
              </select></div>
            <div><label>Party Name</label>
              <input value={form.party_name} onChange={(e) => setForm({ ...form, party_name: e.target.value })} required autoFocus /></div>
            <div><label>Phone</label>
              <input maxLength={60} value={form.party_phone} onChange={(e) => setForm({ ...form, party_phone: e.target.value })} /></div>
            <div><label>Amount</label>
              <input type="number" step="0.01" min="0" value={form.amount}
                onChange={(e) => setForm({ ...form, amount: e.target.value })} required /></div>
            <div><label>Reference</label>
              <input value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} /></div>
            <div><label>Promised Payment Date</label>
              <input type="date" value={form.promised_date}
                onChange={(e) => setForm({ ...form, promised_date: e.target.value })} /></div>
            <div className="sm:col-span-2"><label>Notes</label>
              <textarea rows={2} value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
                placeholder="Any details about this debt…" /></div>
          </div>
          <div className="mt-4">
            <CreditLimitWarning position={debtCredit} money={money} verb="This adds"
              canOverride override={form.override_credit_limit}
              onOverride={(v) => setForm({ ...form, override_credit_limit: v })} />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn btn-secondary" onClick={() => setNewOpen(false)}>Cancel</button>
            <button className="btn btn-primary" disabled={saving}>{saving ? 'Saving…' : 'Add Debt'}</button>
          </div>
        </form>
      </SidePanel>

      <div className="card mb-4">
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="col-span-2"><label>Search</label>
            <input placeholder="Name, phone, or reference…"
              value={search} onChange={(e) => setSearch(e.target.value)} /></div>
          <div><label>Type</label>
            <select value={filterType} onChange={(e) => setFilterType(e.target.value)}>
              <option value="all">All</option>
              <option value="receivable">Receivables</option>
              <option value="payable">Payables</option>
            </select></div>
          <div><label>Status</label>
            <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}>
              <option value="unpaid">Unpaid (open + partial)</option>
              <option value="all">All</option>
              <option value="open">Open (nothing paid)</option>
              <option value="partial">Partial</option>
              <option value="paid">Paid</option>
            </select></div>
        </div>
      </div>

      <div className="table-scroll stack">
        <table>
          <thead>
            <tr>
              <th>Date</th><th>Type</th><th>Party</th>
              <th className="text-right">Amount</th>
              <th className="text-right">Paid</th>
              <th className="text-right">Balance</th>
              <th>Status</th><th></th>
            </tr>
          </thead>
          <tbody>
            {pg.pageItems.length === 0 && (
              <tr><td colSpan={8} className="text-center text-slate-400 py-8">No debts match your filters.</td></tr>
            )}
            {pg.pageItems.map((d) => {
              const balance = parseFloat(d.balance || 0);
              return (
                <tr key={d.id}>
                  <td className="whitespace-nowrap text-sm text-slate-600">{new Date(d.created_at).toLocaleDateString()}</td>
                  <td><span className={d.debt_type === 'receivable' ? 'badge badge-amber' : 'badge badge-red'}>{d.debt_type}</span></td>
                  <td>
                    <div className="font-medium">
                      {d.customer
                        ? <Link href={`/customers/${d.customer}`} className="hover:underline">{d.party_name}</Link>
                        : d.party_name}
                    </div>
                    {d.party_phone && <div className="text-xs text-slate-500">{d.party_phone}</div>}
                    {d.follow_ups?.length > 0 && (
                      <div className="text-xs text-slate-400" title={d.follow_ups[0].note}>
                        Last contact {d.follow_ups[0].contacted_on}
                      </div>
                    )}
                  </td>
                  <td className="text-right whitespace-nowrap">{money(d.amount)}</td>
                  <td className="text-right whitespace-nowrap phone-hide">{money(d.amount_paid)}</td>
                  <td className={`text-right font-semibold whitespace-nowrap ${balance > 0 ? 'text-red-600' : 'text-slate-500'}`}>{money(balance)}</td>
                  <td className="whitespace-nowrap">
                    <span className={badgeClass(d.status)}>{d.status}</span>
                    {d.promised_date && d.status !== 'paid' && (
                      <div className="text-xs text-slate-500 mt-1" title="Promised payment date">
                        Promised {d.promised_date}{promiseBadge(d.promise_status)}
                      </div>
                    )}
                  </td>
                  <td className="text-right">
                    <div className="inline-flex flex-wrap justify-end gap-1 max-w-[220px]">
                    {d.party_phone && d.status !== 'paid' && (
                      <button className="btn btn-success btn-sm"
                        onClick={() => remindAndLog(d)}
                        title="Send WhatsApp reminder" aria-label="Send WhatsApp reminder">
                        <MessageCircle />
                      </button>
                    )}
                    <button className="btn btn-secondary btn-sm" onClick={() => openHistory(d, 'notes')}
                      title="Follow-up notes" aria-label="Follow-up notes">
                      <StickyNote />{d.follow_ups?.length > 0 && d.follow_ups.length}
                    </button>
                    <button className="btn btn-secondary btn-sm" onClick={() => openHistory(d, 'money')}
                      title="Credit & payment history" aria-label="History">
                      <History />
                    </button>
                    {canPay && d.status !== 'paid' && (
                      <button className="btn btn-primary btn-sm"
                        onClick={() => setPaymentModal({ debt: d, amount: '', method: 'cash', notes: '', paid_on: todayISO() })}>
                        Record payment
                      </button>
                    )}
                    {canEdit && (
                      <button className="btn btn-secondary btn-sm"
                        onClick={() => setEditModal({
                          id: d.id,
                          debt_type: d.debt_type,
                          party_name: d.party_name,
                          party_phone: d.party_phone || '',
                          amount: d.amount,
                          reference: d.reference || '',
                          notes: d.notes || '',
                          promised_date: d.promised_date || '',
                        })} title="Edit debt" aria-label="Edit debt">
                        <Pencil />
                      </button>
                    )}
                    {canEdit && (
                      <button className="btn btn-secondary btn-sm text-red-600 hover:!bg-red-50 hover:!border-red-300" onClick={() => deleteDebt(d.id)}
                        title="Delete debt" aria-label="Delete debt"><Trash2 /></button>
                    )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <Pagination page={pg.page} totalPages={pg.totalPages} goTo={pg.setPage}
        startIndex={pg.startIndex} endIndex={pg.endIndex}
        totalItems={filtered.length} label="debts" />

      {paymentModal && (() => {
        const owed = parseFloat(paymentModal.debt.balance);
        const paying = parseFloat(paymentModal.amount) || 0;
        const left = owed - paying;
        const canKeep = paymentModal.debt.debt_type === 'receivable' && !!paymentModal.debt.customer;
        const plan = planPayment(paymentModal.debt, Math.min(paying, owed), paymentModal.sale);
        const forSale = paymentModal.sale
          && (paymentModal.debt.charges || []).find((c) => c.sale === paymentModal.sale);
        const extraChoice = paymentModal.extra || (canKeep ? 'deposit' : 'change');
        return (
        <div className="modal-overlay fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="modal-box bg-white rounded-xl shadow-xl max-w-lg w-full p-6">
            <h3 className="text-lg font-bold mb-1">Record Payment</h3>
            <p className="text-sm text-slate-500 mb-4">
              {paymentModal.debt.party_name} — balance <b>{money(owed)}</b>
            </p>
            <div className="mb-4">
              <DebtHistory debt={paymentModal.debt} money={money} compact />
            </div>
            {forSale && (
              <div className="mb-3 rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm flex flex-wrap items-center justify-between gap-2">
                <span className="text-blue-900">Paying for sale <b>{forSale.reference}</b> first
                  {' '}({money(forSale.balance)} owed on it)</span>
                <button type="button" className="text-blue-700 hover:underline"
                  onClick={() => setPaymentModal({ ...paymentModal, sale: null })}>
                  Pay oldest first instead
                </button>
              </div>
            )}
            <form onSubmit={recordPayment}>
              <div className="mb-1"><label>Amount being paid now</label>
                <input type="number" step="0.01" min="0.01"
                  placeholder={`Any amount — balance is ${money(owed)}`}
                  value={paymentModal.amount}
                  onChange={(e) => setPaymentModal({ ...paymentModal, amount: e.target.value })}
                  required autoFocus /></div>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm">
                <button type="button" className="text-blue-700 hover:underline text-left"
                  onClick={() => setPaymentModal({ ...paymentModal, amount: String(owed) })}>
                  Pay full balance ({money(owed)})
                </button>
                {paying > 0 && (
                  left < 0
                    ? <span className="text-amber-700 font-semibold">{money(-left)} more than the balance</span>
                    : <span className="text-slate-600">Remaining after this: <b>{money(left)}</b></span>
                )}
              </div>
              {plan.length > 0 && (
                <div className="mb-3 rounded-lg border border-slate-200 p-3 text-sm">
                  <p className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-1.5">This payment goes to</p>
                  {plan.map((a) => (
                    <div key={a.charge} className="flex flex-wrap justify-between gap-x-3 py-0.5">
                      <span>
                        <b>{a.reference || 'Credit'}</b>
                        <span className="text-slate-500"> · {new Date(a.date).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}</span>
                      </span>
                      <span className="tabular-nums">
                        {money(a.amount)}{' '}
                        <span className={a.leftAfter > 0 ? 'text-slate-500' : 'text-green-700 font-medium'}>
                          {a.leftAfter > 0 ? `(${money(a.leftAfter)} left on it)` : '(paid off)'}
                        </span>
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {paying > 0 && left < 0 && (
                <div className="mb-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
                  <p className="font-semibold text-amber-900 mb-2">What happens to the extra {money(-left)}?</p>
                  {canKeep && (
                    <label className="!flex items-start gap-2 !mb-1.5 !normal-case !tracking-normal !text-sm !font-normal !text-slate-800 cursor-pointer">
                      <input type="radio" className="!w-auto mt-0.5" name="extra" checked={extraChoice === 'deposit'}
                        onChange={() => setPaymentModal({ ...paymentModal, extra: 'deposit' })} />
                      <span>Keep it as a deposit for <b>{paymentModal.debt.party_name}</b>
                        <span className="block text-xs text-slate-600">They can use it on their next purchase, or you can refund it later.</span></span>
                    </label>
                  )}
                  <label className="!flex items-start gap-2 !mb-0 !normal-case !tracking-normal !text-sm !font-normal !text-slate-800 cursor-pointer">
                    <input type="radio" className="!w-auto mt-0.5" name="extra" checked={extraChoice === 'change'}
                      onChange={() => setPaymentModal({ ...paymentModal, extra: 'change' })} />
                    <span>Give it back now as change
                      <span className="block text-xs text-slate-600">Only {money(owed)} is recorded as paid.</span></span>
                  </label>
                </div>
              )}
              {can.editDebts(user) && (() => {
                const earlier = paymentModal.paid_on && paymentModal.paid_on < todayISO();
                return (
                  <div className="mb-3">
                    <label>Date received</label>
                    <div className="flex flex-wrap items-center gap-2">
                      <input type="date" className="!w-auto" value={paymentModal.paid_on || todayISO()}
                        max={todayISO()} min={localISO(paymentModal.debt.created_at)}
                        onChange={(e) => setPaymentModal({ ...paymentModal, paid_on: e.target.value || todayISO() })} />
                      {earlier && (
                        <button type="button" className="text-sm text-blue-700 hover:underline"
                          onClick={() => setPaymentModal({ ...paymentModal, paid_on: todayISO() })}>
                          Use today
                        </button>
                      )}
                    </div>
                    {earlier && (
                      <p className="text-xs text-amber-700 mt-1">
                        Counted in reports and cash-up for {new Date(`${paymentModal.paid_on}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}, not today.
                      </p>
                    )}
                  </div>
                );
              })()}
              <div className="mb-4 grid grid-cols-1 md:grid-cols-3 gap-3">
                <div><label>Paid By</label>
                  <select value={paymentModal.method}
                    onChange={(e) => setPaymentModal({ ...paymentModal, method: e.target.value })}>
                    {PAYMENT_METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                  </select></div>
                <div className="md:col-span-2"><label>Notes</label>
                  <input placeholder="e.g. Transaction ID, paid by brother…" value={paymentModal.notes}
                    onChange={(e) => setPaymentModal({ ...paymentModal, notes: e.target.value })} /></div>
              </div>
              <div className="modal-actions flex justify-end gap-2">
                <button type="button" className="btn btn-secondary" onClick={() => setPaymentModal(null)}>Cancel</button>
                <button type="submit" className="btn btn-primary" disabled={paying <= 0}>
                  {paying <= 0 ? 'Save Payment'
                    : left < 0 && extraChoice === 'deposit'
                      ? `Save ${money(owed)} + ${money(-left)} deposit`
                      : `Save Payment of ${money(Math.min(paying, owed))}`}
                </button>
              </div>
            </form>
          </div>
        </div>
        );
      })()}

      {historyDebt && (
        <div className="modal-overlay fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4"
          onClick={() => setHistoryDebt(null)}>
          <div className="modal-box bg-white rounded-xl shadow-xl max-w-2xl w-full p-6" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-4 mb-4">
              <div>
                <h3 className="text-lg font-bold">{historyDebt.party_name}</h3>
                <p className="text-sm text-slate-500">
                  {historyDebt.party_phone || 'No phone'} · {historyDebt.debt_type}
                </p>
              </div>
              <span className={badgeClass(historyDebt.status)}>{historyDebt.status}</span>
            </div>
            <div className="grid grid-cols-3 gap-3 mb-4 text-center">
              <div className="rounded-lg bg-slate-50 p-3">
                <p className="text-xs text-slate-500">Total credit</p>
                <p className="font-semibold">{money(historyDebt.amount)}</p>
              </div>
              <div className="rounded-lg bg-green-50 p-3">
                <p className="text-xs text-slate-500">Paid</p>
                <p className="font-semibold text-green-700">{money(historyDebt.amount_paid)}</p>
              </div>
              <div className="rounded-lg bg-red-50 p-3">
                <p className="text-xs text-slate-500">Balance</p>
                <p className="font-semibold text-red-600">{money(historyDebt.balance)}</p>
              </div>
            </div>
            <div className="flex gap-1 mb-3 border-b border-slate-200">
              {[['money', 'Credit & payments'], ['notes', `Follow-up notes (${historyDebt.follow_ups?.length || 0})`]].map(([key, label]) => (
                <button key={key} type="button" onClick={() => setHistoryTab(key)}
                  className={`px-3 py-2 text-sm -mb-px border-b-2 ${historyTab === key
                    ? 'border-blue-600 text-blue-700 font-semibold'
                    : 'border-transparent text-slate-500 hover:text-slate-700'}`}>
                  {label}
                </button>
              ))}
            </div>
            {historyTab === 'money' ? (
              <DebtHistory debt={historyDebt} money={money} canOpenPurchases={canEdit} />
            ) : (
              <>
                {canPay && (
                  <form onSubmit={saveFollowUp} className="mb-4 p-3 rounded-lg bg-slate-50 border border-slate-200">
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                      <div><label>Date contacted</label>
                        <input type="date" max={todayISO()} value={followUp.contacted_on}
                          onChange={(e) => setFollowUp({ ...followUp, contacted_on: e.target.value })} required /></div>
                      <div><label>How</label>
                        <select value={followUp.method}
                          onChange={(e) => setFollowUp({ ...followUp, method: e.target.value })}>
                          <option value="call">Phone call</option>
                          <option value="whatsapp">WhatsApp</option>
                          <option value="sms">SMS</option>
                          <option value="visit">In person</option>
                          <option value="other">Other</option>
                        </select></div>
                      <div><label>New promised date</label>
                        <input type="date" min={todayISO()} value={followUp.promised_date}
                          onChange={(e) => setFollowUp({ ...followUp, promised_date: e.target.value })} /></div>
                      <div className="md:col-span-3"><label>What was said</label>
                        <textarea rows={2} value={followUp.note} required
                          onChange={(e) => setFollowUp({ ...followUp, note: e.target.value })}
                          placeholder="e.g. Called, he said he will pay half on Friday…" /></div>
                    </div>
                    <div className="mt-3 flex items-center justify-between gap-2">
                      <p className="text-xs text-slate-500">Saved notes cannot be changed or deleted.</p>
                      <button className="btn btn-primary btn-sm" disabled={savingFollowUp || !followUp.note.trim()}>
                        {savingFollowUp ? 'Saving…' : 'Save Note'}
                      </button>
                    </div>
                  </form>
                )}
                <FollowUpList followUps={historyDebt.follow_ups || []} />
              </>
            )}
            <div className="modal-actions mt-5 flex justify-end gap-2">
              {canPay && historyDebt.status !== 'paid' && (
                <button className="btn btn-primary" onClick={() => {
                  setPaymentModal({ debt: historyDebt, amount: '', method: 'cash', notes: '', paid_on: todayISO() });
                  setHistoryDebt(null);
                }}>Record Payment</button>
              )}
              <button className="btn btn-secondary" onClick={() => setHistoryDebt(null)}>Close</button>
            </div>
          </div>
        </div>
      )}

      {editModal && (
        <div className="modal-overlay fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="modal-box bg-white rounded-xl shadow-xl max-w-lg w-full p-6">
            <h3 className="text-lg font-bold mb-4">Edit Debt</h3>
            <form onSubmit={saveEdit}>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div><label>Type</label>
                  <select value={editModal.debt_type} disabled title="Debt type cannot be changed">
                    <option value="receivable">Receivable</option>
                    <option value="payable">Payable</option>
                  </select></div>
                <div><label>Party Name</label>
                  <input value={editModal.party_name}
                    onChange={(e) => setEditModal({ ...editModal, party_name: e.target.value })} required /></div>
                <div><label>Phone</label>
                  <input maxLength={60} value={editModal.party_phone}
                    onChange={(e) => setEditModal({ ...editModal, party_phone: e.target.value })} /></div>
                <div><label>Amount</label>
                  <input type="number" step="0.01" value={editModal.amount}
                    onChange={(e) => setEditModal({ ...editModal, amount: e.target.value })} required /></div>
                <div><label>Reference</label>
                  <input value={editModal.reference}
                    onChange={(e) => setEditModal({ ...editModal, reference: e.target.value })} /></div>
                <div><label>Promised Payment Date</label>
                  <input type="date" value={editModal.promised_date}
                    onChange={(e) => setEditModal({ ...editModal, promised_date: e.target.value })} /></div>
                <div className="md:col-span-2"><label>Notes</label>
                  <textarea rows={4} value={editModal.notes}
                    onChange={(e) => setEditModal({ ...editModal, notes: e.target.value })}
                    placeholder="Payment terms, contact history, etc." /></div>
              </div>
              <div className="modal-actions mt-5 flex justify-end gap-2">
                <button type="button" className="btn btn-secondary" onClick={() => setEditModal(null)}>Cancel</button>
                <button type="submit" className="btn btn-primary">Save Changes</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </ProtectedRoute>
  );
}

function FollowUpList({ followUps }) {
  if (followUps.length === 0) return <p className="text-sm text-slate-400">No follow-ups recorded yet.</p>;
  return (
    <ul className="max-h-[40vh] overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
      {followUps.map((f) => (
        <li key={f.id} className="px-3 py-2 text-sm">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">{f.contacted_on} · {f.method_display}</span>
            {f.promised_date && <span className="badge badge-amber">Promised {f.promised_date}</span>}
          </div>
          <p className="mt-1 whitespace-pre-wrap text-slate-700">{f.note}</p>
          <p className="mt-1 text-xs text-slate-400">
            Logged {new Date(f.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
            {f.recorded_by && ` by ${f.recorded_by}`}
          </p>
        </li>
      ))}
    </ul>
  );
}

// Credits and payments in date order, with the balance after each line.
// Debts from before the history existed may carry money paid at the time of
// sale that has no payment record; that shows as one "Paid at sale" line.
// Where a payment will go: the chosen sale first, then the oldest credit first
// (the same order the server uses).
function planPayment(debt, amount, saleId) {
  const open = (debt.charges || [])
    .filter((c) => parseFloat(c.balance) > 0)
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at) || a.id - b.id)
    .sort((a, b) => (b.sale === saleId && !!saleId) - (a.sale === saleId && !!saleId));
  let left = amount;
  const plan = [];
  for (const c of open) {
    if (left <= 0) break;
    const take = Math.min(parseFloat(c.balance), left);
    plan.push({ charge: c.id, reference: c.reference, date: c.created_at, amount: take,
      leftAfter: parseFloat(c.balance) - take });
    left -= take;
  }
  return plan;
}

function buildHistory(debt) {
  const charges = (debt.charges || []).map((c) => ({
    key: `c-${c.id}`, date: c.created_at, change: parseFloat(c.amount),
    label: parseFloat(c.amount) < 0 ? 'Amount reduced' : 'Credit given',
    detail: [c.reference, c.notes].filter(Boolean).join(' — '),
    sourceNotes: c.source_notes || '',
    sale: c.sale, purchase: c.purchase,
    by: c.recorded_by,
    chargeLeft: parseFloat(c.amount) > 0 ? parseFloat(c.balance) : null,
  }));
  const payments = (debt.payments || []).map((p) => ({
    key: `p-${p.id}`, date: p.paid_at || p.created_at, change: -parseFloat(p.amount),
    label: p.method === 'adjustment' ? 'Return credited' : `Payment · ${p.method_display}`,
    detail: [p.notes, p.backdated && `entered ${new Date(p.created_at).toLocaleDateString()}`]
      .filter(Boolean).join(' · '),
    by: p.recorded_by, dateOnly: p.backdated,
    applied: p.applied_to || [],
  }));
  const recorded = payments.reduce((t, p) => t - p.change, 0);
  const unrecorded = parseFloat(debt.amount_paid) - recorded;
  const rows = [...charges, ...payments];
  if (unrecorded > 0.004) {
    const first = charges.length ? charges[0].date : debt.created_at;
    rows.push({ key: 'upfront', date: first, change: -unrecorded,
      label: 'Paid at sale', detail: 'Paid when the debt was recorded', by: '', after: true });
  }
  rows.sort((a, b) => new Date(a.date) - new Date(b.date) || (a.after ? 1 : 0) - (b.after ? 1 : 0));
  let running = 0;
  return rows.map((r) => ({ ...r, balance: (running += r.change) }));
}

function DebtHistory({ debt, money, compact = false, canOpenPurchases = false }) {
  const rows = buildHistory(debt);
  if (rows.length === 0) return <p className="text-sm text-slate-400">No history yet.</p>;
  return (
    <div className={`overflow-y-auto border border-slate-200 rounded-lg ${compact ? 'max-h-48' : 'max-h-[55vh]'}`}>
      <table className="w-full text-sm">
        <thead className="bg-slate-50 sticky top-0">
          <tr>
            <th className="text-left px-3 py-2 hidden sm:table-cell">Date</th>
            <th className="text-left px-3 py-2">Entry</th>
            <th className="text-right px-3 py-2">Amount</th>
            <th className="text-right px-3 py-2 hidden sm:table-cell">Balance</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map((r) => (
            <tr key={r.key}>
              <td className="px-3 py-2 whitespace-nowrap text-slate-600 hidden sm:table-cell">
                {new Date(r.date).toLocaleDateString()}
                {!compact && !r.dateOnly && <div className="text-xs text-slate-400">{new Date(r.date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>}
              </td>
              <td className="px-3 py-2 [overflow-wrap:anywhere]">
                <div className="font-medium">{r.label}</div>
                <div className="sm:hidden text-xs text-slate-400">
                  {new Date(r.date).toLocaleDateString()}
                  {!compact && !r.dateOnly && ` · ${new Date(r.date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}
                </div>
                {!compact && (r.detail || r.by) && (
                  <div className="text-xs text-slate-500">
                    {r.detail}{r.detail && r.by && ' · '}{r.by && `by ${r.by}`}
                  </div>
                )}
                {!compact && r.chargeLeft !== null && r.chargeLeft !== undefined && (
                  <div className={`text-xs mt-0.5 font-medium ${r.chargeLeft > 0 ? 'text-red-700' : 'text-green-700'}`}>
                    {r.chargeLeft > 0 ? `Still owed on this: ${money(r.chargeLeft)}` : 'Paid off'}
                  </div>
                )}
                {!compact && r.applied?.length > 0 && (
                  <div className="text-xs text-slate-700 mt-0.5">
                    Applied to {r.applied.map((a, i) => (
                      <span key={a.charge}>{i > 0 && ', '}<b>{a.reference || 'credit'}</b> {money(a.amount)}</span>
                    ))}
                  </div>
                )}
                {!compact && r.sourceNotes && (
                  <div className="text-xs text-slate-700 mt-0.5 flex items-start gap-1"><StickyNote className="w-3.5 h-3.5 mt-px shrink-0 text-slate-400" />{r.sourceNotes}</div>
                )}
                {!compact && r.sale && (
                  <Link href={`/sales?sale=${r.sale}`} className="text-xs text-blue-700 hover:underline">
                    View sale →
                  </Link>
                )}
                {!compact && r.purchase && canOpenPurchases && (
                  <Link href={`/purchases?purchase=${r.purchase}`} className="text-xs text-blue-700 hover:underline">
                    View purchase →
                  </Link>
                )}
              </td>
              <td className={`px-3 py-2 text-right whitespace-nowrap ${r.change > 0 ? 'text-red-600' : 'text-green-700'}`}>
                {r.change > 0 ? '+' : '−'}{money(Math.abs(r.change))}
                <div className="sm:hidden text-xs text-slate-500">Balance <b className="text-slate-800">{money(r.balance)}</b></div>
              </td>
              <td className="px-3 py-2 text-right whitespace-nowrap font-semibold hidden sm:table-cell">{money(r.balance)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}


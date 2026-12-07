'use client';
import Link from 'next/link';
import { useRouter, usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeftRight, Banknote, Building2, ChartColumn, ChevronsUpDown, HandCoins, KeyRound,
  LayoutDashboard, LogOut, Menu, Moon, Sun, Package, Scale, Settings, ShieldCheck, ShoppingBag,
  Truck, Undo2, Users, Wallet, Wrench, X,
} from 'lucide-react';
import api from '@/lib/api';
import { can } from '@/lib/useUser';
import ChangePasswordModal from '@/components/ChangePasswordModal';

/** Menu sections; links a role can't use are left out, and so is an empty section. */
function sections(user, dueCount) {
  return [
    { links: [{ href: '/dashboard', label: 'Dashboard', Icon: LayoutDashboard, show: true }] },
    {
      title: 'Sell',
      links: [
        { href: '/sales', label: 'Sales', Icon: ShoppingBag, show: true },
        { href: '/customers', label: 'Customers', Icon: Users, show: true },
        { href: '/debts', label: 'Debts', Icon: HandCoins, show: true, badge: dueCount },
        { href: '/returns', label: 'Returns', Icon: Undo2, show: can.createReturns(user) || can.editDebts(user) },
      ],
    },
    {
      title: 'Stock',
      links: [
        { href: '/inventory', label: 'Inventory', Icon: Package, show: true },
        { href: '/purchases', label: 'Purchases', Icon: Truck, show: true },
        { href: '/suppliers', label: 'Suppliers', Icon: Building2, show: can.viewSuppliers(user) },
        { href: '/product-movement', label: 'Movement', Icon: ArrowLeftRight, show: can.viewExpenses(user) },
      ],
    },
    {
      title: 'Money',
      links: [
        { href: '/cashup', label: 'Cash-up', Icon: Wallet, show: can.cashUp(user) },
        { href: '/expenses', label: 'Expenses', Icon: Banknote, show: can.viewExpenses(user) },
        { href: '/reconciliation', label: 'Reconciliation', Icon: Scale, show: can.reconcile(user) },
        { href: '/reports', label: 'Reports', Icon: ChartColumn, show: can.editDebts(user) || can.viewExpenses(user) },
      ],
    },
    {
      title: 'Admin',
      links: [{ href: '/users', label: 'Users & audit log', Icon: ShieldCheck, show: can.manageUsers(user) }],
    },
  ]
    .map((s) => ({ ...s, links: s.links.filter((l) => l.show) }))
    .filter((s) => s.links.length);
}

function BrandMark({ size = 'w-9 h-9' }) {
  return (
    <div className={`${size} rounded-xl flex items-center justify-center text-white shrink-0 shadow-sm`}
      style={{ background: 'linear-gradient(135deg, #1e40af, #2563eb 50%, #0d9488)' }}>
      <Wrench className="w-[55%] h-[55%]" strokeWidth={2.25} />
    </div>
  );
}

/**
 * The app's frame: a sidebar on large screens, a top bar with a slide-out
 * menu on phones and tablets. Wraps every signed-in page.
 */
export default function AppShell({ children }) {
  const router = useRouter();
  const pathname = usePathname();
  const [user, setUser] = useState(null);
  const [brand, setBrand] = useState('Garage MS');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);
  const [dueCount, setDueCount] = useState(0);

  useEffect(() => {
    const u = localStorage.getItem('user');
    if (u) setUser(JSON.parse(u));
    api.get('/auth/settings/').then((r) => setBrand(r.data.name || 'Garage MS')).catch(() => {});
  }, []);

  // Debts promised for today or overdue; refreshed every minute and on navigation
  useEffect(() => {
    const fetchPromises = () => {
      api.get('/debts/promises/')
        .then((r) => setDueCount(r.data?.total_due || 0))
        .catch(() => {});
    };
    fetchPromises();
    const t = setInterval(fetchPromises, 60000);
    return () => clearInterval(t);
  }, [pathname]);

  useEffect(() => { setDrawerOpen(false); }, [pathname]);

  // On phones, list tables show each row as a card; every cell needs its
  // column heading as a label (data-label), kept up to date as rows change.
  useEffect(() => {
    let frame = 0;
    const label = () => {
      frame = 0;
      document.querySelectorAll('.table-scroll.stack table').forEach((t) => {
        const heads = [...t.querySelectorAll('thead th')].map((th) => th.textContent.trim());
        t.querySelectorAll('tbody tr').forEach((tr) => {
          [...tr.children].forEach((td, i) => {
            const want = td.colSpan > 1 ? '' : (heads[i] || '');
            if (td.getAttribute('data-label') !== want) td.setAttribute('data-label', want);
            // Cells with nothing in them ('—') are left off the phone cards
            const empty = ['', '—'].includes(td.textContent.trim()) && !td.querySelector('button, a, input');
            if (empty !== td.hasAttribute('data-empty')) td.toggleAttribute('data-empty', empty);
          });
        });
      });
    };
    const obs = new MutationObserver(() => { if (!frame) frame = requestAnimationFrame(label); });
    obs.observe(document.body, { childList: true, subtree: true });
    label();
    return () => { obs.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, []);

  const logout = () => {
    localStorage.removeItem('access_token');
    localStorage.removeItem('refresh_token');
    localStorage.removeItem('user');
    router.push('/login');
  };

  const nav = (
    <SidebarContent brand={brand} user={user} pathname={pathname}
      groups={sections(user, dueCount)} onLogout={logout} onPassword={() => setPwOpen(true)} />
  );

  return (
    <div className="min-h-screen bg-slate-50 lg:pl-64">
      {pwOpen && <ChangePasswordModal onClose={() => setPwOpen(false)} />}

      {/* Large screens: fixed sidebar */}
      <aside className="hidden lg:flex fixed inset-y-0 left-0 z-40 w-64 flex-col bg-white border-r border-slate-200">
        {nav}
      </aside>

      {/* Phones and tablets: top bar + slide-out menu */}
      <header className="lg:hidden sticky top-0 z-40 flex items-center gap-3 h-14 px-3 bg-white/95 backdrop-blur border-b border-slate-200">
        <button type="button" onClick={() => setDrawerOpen(true)} aria-label="Open menu"
          className="relative p-2 -ml-1 rounded-lg text-slate-700 hover:bg-slate-100">
          <Menu className="w-5 h-5" />
          {dueCount > 0 && (
            <span className="absolute top-1 right-1 w-2 h-2 rounded-full bg-red-500 ring-2 ring-white" />
          )}
        </button>
        <Link href="/dashboard" className="flex items-center gap-2 min-w-0">
          <BrandMark size="w-8 h-8" />
          <span className="font-semibold text-slate-900 truncate">{brand}</span>
        </Link>
      </header>
      {drawerOpen && (
        <div className="lg:hidden fixed inset-0 z-50">
          <div className="absolute inset-0 bg-slate-900/40" onClick={() => setDrawerOpen(false)} />
          <aside className="absolute inset-y-0 left-0 w-72 max-w-[85vw] flex flex-col bg-white shadow-xl animate-[slideIn_.18s_ease-out]">
            <button type="button" onClick={() => setDrawerOpen(false)} aria-label="Close menu"
              className="absolute top-4 right-3 p-1.5 rounded-lg text-slate-500 hover:bg-slate-100">
              <X className="w-5 h-5" />
            </button>
            {nav}
          </aside>
        </div>
      )}

      <main className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto">{children}</main>
    </div>
  );
}

function SidebarContent({ brand, user, pathname, groups, onLogout, onPassword }) {
  const isActive = (href) => pathname === href || pathname?.startsWith(`${href}/`);
  return (
    <>
      <Link href="/dashboard" className="flex items-center gap-3 px-5 h-16 shrink-0 pr-12 lg:pr-5">
        <BrandMark />
        <span className="font-bold text-slate-900 leading-tight line-clamp-2">{brand}</span>
      </Link>

      <nav className="flex-1 overflow-y-auto px-3 pb-4">
        {groups.map((g, i) => (
          <div key={g.title || i} className={i ? 'mt-5' : 'mt-1'}>
            {g.title && (
              <p className="px-3 mb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">{g.title}</p>
            )}
            {g.links.map(({ href, label, Icon, badge }) => {
              const active = isActive(href);
              return (
                <Link key={href} href={href} aria-current={active ? 'page' : undefined}
                  className={`group flex items-center gap-3 px-3 py-2 rounded-lg text-sm transition-colors ${
                    active ? 'bg-blue-50 text-blue-700 font-semibold'
                      : 'text-slate-600 font-medium hover:bg-slate-100 hover:text-slate-900'}`}>
                  <Icon className={`w-[18px] h-[18px] shrink-0 ${active ? 'text-blue-600' : 'text-slate-400 group-hover:text-slate-600'}`}
                    strokeWidth={active ? 2.25 : 2} />
                  <span className="flex-1 truncate">{label}</span>
                  {badge > 0 && (
                    <span title="Promised payments due today or overdue"
                      className="min-w-[20px] h-5 px-1.5 rounded-full bg-red-500 text-white text-[11px] font-bold flex items-center justify-center">
                      {badge > 99 ? '99+' : badge}
                    </span>
                  )}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>

      <UserMenu user={user} onLogout={onLogout} onPassword={onPassword} />
    </>
  );
}

function UserMenu({ user, onLogout, onPassword }) {
  const [open, setOpen] = useState(false);
  const [dark, setDark] = useState(false);
  const ref = useRef(null);
  useEffect(() => { setDark(document.documentElement.classList.contains('dark')); }, []);
  const toggleTheme = () => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle('dark', next);
    try { localStorage.setItem('theme', next ? 'dark' : 'light'); } catch { /* ignore */ }
  };
  useEffect(() => {
    const onClick = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, []);
  const item = 'w-full flex items-center gap-2.5 px-3 py-2 text-sm rounded-md';
  return (
    <div ref={ref} className="relative p-3 border-t border-slate-200">
      {open && (
        <div className="absolute bottom-full left-3 right-3 mb-2 p-1 bg-white border border-slate-200 rounded-lg shadow-lg">
          <Link href="/settings" onClick={() => setOpen(false)} className={`${item} text-slate-700 hover:bg-slate-50`}>
            <Settings className="w-4 h-4 text-slate-400" /> Settings
          </Link>
          <button type="button" onClick={toggleTheme} className={`${item} text-slate-700 hover:bg-slate-50`}>
            {dark ? <Sun className="w-4 h-4 text-slate-400" /> : <Moon className="w-4 h-4 text-slate-400" />}
            {dark ? 'Light mode' : 'Dark mode'}
          </button>
          <button type="button" onClick={() => { setOpen(false); onPassword(); }}
            className={`${item} text-slate-700 hover:bg-slate-50`}>
            <KeyRound className="w-4 h-4 text-slate-400" /> Change password
          </button>
          <button type="button" onClick={onLogout} className={`${item} text-red-600 hover:bg-red-50`}>
            <LogOut className="w-4 h-4" /> Log out
          </button>
        </div>
      )}
      <button type="button" onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center gap-3 px-2 py-2 rounded-lg hover:bg-slate-100 text-left">
        <div className="w-8 h-8 rounded-full bg-blue-600 text-white text-sm font-bold flex items-center justify-center shrink-0">
          {user?.username?.[0]?.toUpperCase() || '?'}
        </div>
        <div className="flex-1 min-w-0 leading-tight">
          <p className="text-sm font-semibold text-slate-900 truncate">{user?.username || 'User'}</p>
          <p className="text-xs text-slate-500 capitalize">{user?.role}</p>
        </div>
        <ChevronsUpDown className="w-4 h-4 text-slate-400" />
      </button>
    </div>
  );
}

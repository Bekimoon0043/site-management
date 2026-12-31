import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { L } from '../../lib/i18n';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { Check, ChevronRight, ChevronsUpDown, HardHat, Keyboard, LogOut, Menu as MenuIcon, Monitor, Moon, PanelLeftClose, PanelLeftOpen, Pin, PinOff, Search, Sun } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { isExternalRole, ROLE_LABELS } from '../../lib/contract';
import { setPref, usePrefs, type Theme } from '../../lib/prefs';
import { useNavCounts } from '../../lib/approvals';
import { GROUPS, HOME_GROUPS, NAV, navFor, type NavItem } from '../../nav';
import { useAsync } from '../../lib/hooks';
import { loadMyModules } from '../design/data';
import { Popover } from '../Popover';
import { Modal, ConfirmHost } from '../Dialog';
import { StepUpHost } from '../Mfa';
import { Toaster } from '../toast';
import { Notifications } from './Notifications';
import { HoldStrip } from '../project/HoldStrip';

const CommandPalette = lazy(() => import('./CommandPalette').then((m) => ({ default: m.CommandPalette })));

const isTyping = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
};

function readJson<T>(k: string): T | null {
  try { const v = localStorage.getItem(k); return v ? (JSON.parse(v) as T) : null; } catch { return null; }
}
function writeJson(k: string, v: unknown) {
  try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ }
}

function initials(name: string) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase()).join('') || '?';
}

/** App chrome: 48px top bar, collapsible grouped sidebar with badges, palette, toasts, confirm host, global shortcuts. */
export function Shell({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const prefs = usePrefs();
  const nav = useNavigate();
  const loc = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);
  const [projOpen, setProjOpen] = useState(false);
  const counts = useNavCounts(auth.projectId, auth.can, auth.profile?.role);
  // External accounts: the modules the admin granted on this project add their pages (same cache key as App.tsx).
  const ext = isExternalRole(auth.profile?.role);
  const me = auth.profile?.id ?? '';
  const modules = useAsync(() => loadMyModules(auth.projectId ?? '', me), [auth.projectId, me], { key: 'my-modules', enabled: ext && !!auth.projectId && !!me });
  const items = navFor(auth.profile?.role, auth.can, modules.data ?? []);
  const gPressed = useRef(0);

  useEffect(() => { setMenuOpen(false); }, [loc.pathname]);

  // Global shortcuts. Never single letters while typing.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((p) => !p); return; }
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target) || document.querySelector('dialog[open]')) return;
      if (e.key === '/') {
        const s = document.querySelector<HTMLInputElement>('[data-page-search]');
        if (s) { e.preventDefault(); s.focus(); }
        return;
      }
      if (e.key === '?') { setHelp(true); return; }
      const now = Date.now();
      if (e.key === 'g') { gPressed.current = now; return; }
      if (now - gPressed.current < 1200) {
        gPressed.current = 0;
        const k = e.key.toLowerCase();
        if (k === 'p') { setProjOpen(true); return; }
        const target = items.find((n) => n.key === k);
        if (target) { e.preventDefault(); nav(target.to); }
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [items, nav]);

  const name = auth.profile?.full_name || auth.profile?.email || '';
  const countFor = (k?: string) => (k && counts.data ? (counts.data as unknown as Record<string, number>)[k] ?? 0 : 0);

  // Sidebar: pinned favourites + collapsible groups, remembered per user in this browser.
  const uid = auth.profile?.id ?? 'anon';
  const sideItems = items.filter((n) => n.sidebar !== false);
  const [pins, setPins] = useState<string[]>([]);
  const [closed, setClosed] = useState<Set<string>>(new Set());
  useEffect(() => {
    const p = readJson<string[]>(`sc.navPins.${uid}`);
    setPins(Array.isArray(p) ? p : []);
    const c = readJson<string[]>(`sc.navGroups2.${uid}`);
    // First visit with a long menu: open only the groups this role works in most (Today + its own area).
    const home: string[] = HOME_GROUPS[auth.profile?.role ?? 'admin'] ?? ['Today'];
    setClosed(new Set(Array.isArray(c) ? c : sideItems.length > 18 ? GROUPS.filter((g) => !home.includes(g)) : []));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);
  const toggleGroup = (g: string) => setClosed((s) => {
    const n = new Set(s);
    if (n.has(g)) n.delete(g); else n.add(g);
    writeJson(`sc.navGroups2.${uid}`, [...n]);
    return n;
  });
  const togglePin = (to: string) => setPins((p) => {
    const n = p.includes(to) ? p.filter((x) => x !== to) : [...p, to].slice(-8);
    writeJson(`sc.navPins.${uid}`, n);
    return n;
  });
  const pinnedItems = pins.map((to) => sideItems.find((n) => n.to === to)).filter((n): n is NavItem => !!n);
  const isHere = (to: string) => (to === '/' ? loc.pathname === '/' : loc.pathname === to || loc.pathname.startsWith(`${to}/`));
  const navRow = (n: NavItem, where: 'pin' | 'group' = 'group') => {
    const c = countFor(n.count);
    const I = n.icon;
    const pinned = pins.includes(n.to);
    return (
      <div className="nav-row" key={`${where}:${n.to}`}>
        {/* exact match when another item lives under this path (e.g. /schedule vs /schedule/import) */}
        <NavLink to={n.to} end={n.to === '/' || items.some((o) => o.to.startsWith(`${n.to}/`))} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}
          title={prefs.sidebarCollapsed ? `${L(n.label)}${c ? ` (${c})` : ''}` : undefined}
          onMouseEnter={() => void n.load()} onFocus={() => void n.load()}>
          <I size={16} aria-hidden />
          <span className="label">{L(n.label)}</span>
          {c > 0 && <span className={`nav-count${n.count === 'store' ? ' hot' : ''}`} aria-label={`${c} waiting`}>{c > 99 ? '99+' : c}</span>}
        </NavLink>
        <button type="button" className={`nav-pin${pinned ? ' on' : ''}`} onClick={() => togglePin(n.to)}
          aria-label={pinned ? `Unpin ${n.label}` : `Pin ${n.label}`} title={pinned ? 'Unpin' : 'Pin to the top'}>
          {pinned ? <PinOff size={13} /> : <Pin size={13} />}
        </button>
      </div>
    );
  };

  return (
    <div className={`shell${prefs.sidebarCollapsed ? ' collapsed' : ''}${menuOpen ? ' menu-open' : ''}`}>
      <a href="#main" className="sr-only">{L('Skip to content')}</a>
      <header className="topbar no-print">
        <button className="icon-btn menu-btn" onClick={() => setMenuOpen((o) => !o)} aria-label={L('Menu')} aria-expanded={menuOpen}><MenuIcon size={18} /></button>
        <Link to="/" className="brand" title={auth.companyName}>
          <span className="brand-mark" aria-hidden><HardHat size={16} /></span>
          <span className="brand-name">{auth.companyName}</span>
        </Link>
        <span className="topbar-sep" aria-hidden />
        <ProjectSwitcher open={projOpen} onOpenChange={setProjOpen} />
        <button className="search-trigger" onClick={() => setPalette(true)} aria-label={L('Search or jump to (Ctrl K)')}>
          <Search size={15} aria-hidden /><span className="label">{L('Search or jump to…')}</span><span className="kbd">{L('Ctrl K')}</span>
        </button>
        <div className="spacer" />
        <Notifications />
        <UserMenu name={name} onShortcuts={() => setHelp(true)} />
      </header>

      <div className="sidebar-backdrop" onClick={() => setMenuOpen(false)} />
      <nav className="sidebar no-print" aria-label={L('Main')}>
        <div className="sidebar-scroll">
          {pinnedItems.length > 0 && (
            <div className="nav-group">
              <div className="nav-group-label">{L('Pinned')}</div>
              {pinnedItems.map((n) => navRow(n, 'pin'))}
            </div>
          )}
          {GROUPS.map((g) => {
            const list = sideItems.filter((n) => n.group === g);
            if (!list.length) return null;
            const isOpen = prefs.sidebarCollapsed || !closed.has(g) || list.some((n) => isHere(n.to));
            const waiting = list.reduce((s, n) => s + countFor(n.count), 0);
            return (
              <div className="nav-group" key={g}>
                <button type="button" className="nav-group-label nav-group-toggle" aria-expanded={isOpen} onClick={() => toggleGroup(g)}>
                  <ChevronRight size={12} aria-hidden className="chev" /><span className="grow">{L(g)}</span>
                  {!isOpen && waiting > 0 && <span className="nav-count" aria-label={`${waiting} waiting`}>{waiting > 99 ? '99+' : waiting}</span>}
                </button>
                {isOpen && list.map((n) => navRow(n))}
              </div>
            );
          })}
        </div>
        <div className="sidebar-foot">
          <button className="icon-btn collapse-toggle" onClick={() => setPref('sidebarCollapsed', !prefs.sidebarCollapsed)}
            aria-label={prefs.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={prefs.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
            {prefs.sidebarCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>
          <button className="icon-btn" onClick={() => setPref('theme', nextTheme(prefs.theme))} aria-label={`Theme: ${prefs.theme}`} title={`Theme: ${prefs.theme}`}>
            <ThemeIcon t={prefs.theme} />
          </button>
          <button className="icon-btn" onClick={() => setHelp(true)} aria-label={L('Keyboard shortcuts')} title="Keyboard shortcuts (?)"><Keyboard size={16} /></button>
        </div>
      </nav>

      <main className="content" id="main"><HoldStrip />{children}</main>

      {palette && <Suspense fallback={null}><CommandPalette onClose={() => setPalette(false)} onSwitchProject={() => setProjOpen(true)} onShortcuts={() => setHelp(true)} /></Suspense>}
      {help && <ShortcutsHelp onClose={() => setHelp(false)} />}
      <Toaster />
      <ConfirmHost />
      <StepUpHost />
    </div>
  );
}

const nextTheme = (t: Theme): Theme => (t === 'system' ? 'light' : t === 'light' ? 'dark' : 'system');
function ThemeIcon({ t }: { t: Theme }) {
  return t === 'dark' ? <Moon size={16} /> : t === 'light' ? <Sun size={16} /> : <Monitor size={16} />;
}

function ProjectSwitcher({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const auth = useAuth();
  const nav = useNavigate();
  const [q, setQ] = useState('');
  let recent: string[] = [];
  try { recent = JSON.parse(localStorage.getItem('sc.recentProjects') ?? '[]') as string[]; } catch { /* ignore */ }
  const pick = (id: string) => {
    auth.setProjectId(id);
    try { localStorage.setItem('sc.recentProjects', JSON.stringify([id, ...recent.filter((x) => x !== id)].slice(0, 4))); } catch { /* ignore */ }
    onOpenChange(false);
    setQ('');
  };
  const term = q.toLowerCase();
  const list = auth.projects.filter((p) => !term || p.code.toLowerCase().includes(term) || p.name.toLowerCase().includes(term));
  const rec = !term ? recent.map((id) => auth.projects.find((p) => p.id === id)).filter((p): p is NonNullable<typeof p> => !!p && p.id !== auth.projectId).slice(0, 3) : [];
  const row = (p: (typeof auth.projects)[number]) => (
    <button key={p.id} className={`menu-item${p.id === auth.projectId ? ' active' : ''}`} onClick={() => pick(p.id)}>
      <span className="code strong">{p.code}</span><span className="grow muted">{p.name}</span>{p.id === auth.projectId && <Check size={14} />}
    </button>
  );
  return (
    <Popover open={open} onOpenChange={onOpenChange} trigger={(p) => (
      <button className="project-btn" {...p} aria-label={L('Switch project (G P)')} title="Switch project (G P)">
        {auth.project ? <><span className="code">{auth.project.code}</span><span className="name">{auth.project.name}</span></> : <span className="muted">{L('No project')}</span>}
        <ChevronsUpDown size={14} aria-hidden />
      </button>
    )}>
      {() => (
        <div style={{ width: 320 }}>
          <div className="popover-search"><input autoFocus placeholder={L('Find project…')} value={q} onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && list[0]) pick(list[0].id); }} aria-label={L('Find project')} /></div>
          <div className="menu popover-scroll">
            {rec.length > 0 && <><div className="menu-label">{L('Recent')}</div>{rec.map(row)}<div className="menu-sep" /></>}
            <div className="menu-label">{L('All projects')}</div>
            {list.map(row)}
            {!list.length && <div className="muted small-text" style={{ padding: 8 }}>{L('No project matches.')}</div>}
            {auth.can('mr.approve') && <><div className="menu-sep" /><button className="menu-item" onClick={() => { onOpenChange(false); nav('/setup'); }}>{L('Manage projects…')}</button></>}
          </div>
        </div>
      )}
    </Popover>
  );
}

function UserMenu({ name, onShortcuts }: { name: string; onShortcuts: () => void }) {
  const auth = useAuth();
  const prefs = usePrefs();
  const themes: { t: Theme; label: string }[] = [{ t: 'system', label: 'System' }, { t: 'light', label: 'Light' }, { t: 'dark', label: 'Dark' }];
  return (
    <Popover align="right" trigger={(p) => <button className="avatar-btn" aria-label={L('Account menu')} {...p}><span className="avatar">{initials(name)}</span></button>}>
      {(close) => (
        <div style={{ width: 260 }}>
          <div className="menu-head">
            <div className="strong truncate">{name}</div>
            <div className="muted small-text">{auth.profile ? ROLE_LABELS[auth.profile.role] : ''}</div>
          </div>
          <div className="menu">
            <div className="menu-label">{L('Theme')}</div>
            {themes.map((x) => (
              <button key={x.t} className="menu-item" onClick={() => setPref('theme', x.t)}>
                <ThemeIcon t={x.t} /><span className="grow">{x.label}</span>{prefs.theme === x.t && <Check size={14} />}
              </button>
            ))}
            <div className="menu-label">{L('Density')}</div>
            {(['compact', 'default', 'comfortable'] as const).map((d) => (
              <button key={d} className="menu-item" onClick={() => setPref('density', d)}>
                <span className="grow" style={{ textTransform: 'capitalize' }}>{d}</span>{prefs.density === d && <Check size={14} />}
              </button>
            ))}
            <div className="menu-sep" />
            <button className="menu-item" onClick={() => { close(); onShortcuts(); }}><Keyboard size={16} /><span className="grow">{L('Keyboard shortcuts')}</span><kbd>?</kbd></button>
            <button className="menu-item" onClick={() => { close(); void auth.signOut(); }}><LogOut size={16} /><span className="grow">{L('Sign out')}</span></button>
          </div>
        </div>
      )}
    </Popover>
  );
}

function K({ k }: { k: string[] }) {
  return <dt>{k.map((x) => <kbd key={x}>{x}</kbd>)}</dt>;
}

function ShortcutsHelp({ onClose }: { onClose: () => void }) {
  const goKeys = NAV.filter((n) => n.key);
  return (
    <Modal title="Keyboard shortcuts" onClose={onClose}>
      <dl className="kbd-list">
        <K k={['Ctrl', 'K']} /><dd>{L('Command palette — jump to pages, records and actions')}</dd>
        <K k={['/']} /><dd>{L('Focus the page search')}</dd>
        {goKeys.map((n) => <span key={n.to} style={{ display: 'contents' }}><K k={['G', n.key!.toUpperCase()]} /><dd>Go to {n.label}</dd></span>)}
        <K k={['G', 'P']} /><dd>{L('Switch project')}</dd>
        <K k={['↑', '↓']} /><dd>Move between table rows (also J / K)</dd>
        <K k={['Enter']} /><dd>{L('Open the focused row')}</dd>
        <K k={['Space']} /><dd>Select the focused row (also X)</dd>
        <K k={['A']} /><dd>{L('Approvals inbox: approve')}</dd>
        <K k={['R']} /><dd>Approvals inbox: return / reject (asks for a comment)</dd>
        <K k={['Esc']} /><dd>{L('Close a panel or dialog')}</dd>
      </dl>
    </Modal>
  );
}

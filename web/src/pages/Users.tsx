import { L } from '../lib/i18n';
import { useMemo, useState } from 'react';
import { ClipboardList, KeyRound, Pencil, Plus, ShieldCheck, UserCheck, UserX } from 'lucide-react';
import { RoleMatrix } from '../components/admin/AdminTools';
import { AccessReview, ExpiringAccess, Offboarding, ProjectAccess, RoleRequests, type AccessProfile } from '../components/admin/AccessTabs';
import { useAuth } from '../lib/auth';
import { invalidateLookups, useAsync } from '../lib/hooks';
import { adminUsers as adminUsersRaw, check, supabase } from '../lib/supabase';
import { withStepUp } from '../components/Mfa';
import { invalidateAfterWrite } from '../lib/query';
import { ROLE_LABELS, type AppRole, type Profile } from '../lib/contract';
import { useUrlFilters } from '../lib/url';
import { Badge, DataTable, Drawer, ErrorBanner, Field, FilterBar, FilterSelect, Modal, Page, SearchInput, Tabs, confirm, toast, useBusy, useHashTab } from '../components/ui';

const ROLES = Object.keys(ROLE_LABELS) as AppRole[];
// User management may ask for the authenticator code first (two-factor step-up).
const adminUsers = (body: Record<string, unknown>) => withStepUp(() => adminUsersRaw(body));
const PASSWORD_MIN = 10;
const TABS = ['people', 'projects', 'review', 'expiring'] as const;
type Member = { project_id: string; user_id: string; starts_on: string | null; ends_on: string | null; revoked_at: string | null };
const today = () => new Date().toISOString().slice(0, 10);
// Open appointment today (same rule as app.window_open in the database).
const isOpen = (m: Member) => !m.revoked_at && (!m.starts_on || m.starts_on <= today()) && (!m.ends_on || m.ends_on >= today());
// Same rules as supabase/functions/_shared/user-admin-policy.js (the server enforces them).
const SITE_ROLES: AppRole[] = ['store_keeper', 'site_engineer', 'office_engineer', 'security', 'client'];
const MANAGEABLE: Partial<Record<AppRole, AppRole[]>> = { admin: ROLES, manager: [...SITE_ROLES, 'procurement'], coordinator: SITE_ROLES };

export function Users() {
  const auth = useAuth();
  const isAdmin = auth.profile?.role === 'admin';
  const manageable = (auth.profile?.role && MANAGEABLE[auth.profile.role]) || [];
  const canManage = (p: Profile) => p.id === auth.profile?.id || manageable.includes(p.role);
  const [tab, setTab] = useHashTab(TABS, 'people');
  const q = useAsync(async () => {
    const [profiles, members] = await Promise.all([
      supabase.from('profiles').select('*').order('full_name').then(check),
      supabase.from('project_members').select('project_id, user_id, starts_on, ends_on, revoked_at').then(check),
    ]);
    return { profiles: profiles as AccessProfile[], members: (members as Member[]).filter(isOpen) };
  }, [], { key: 'users' });
  const [f, setF, { active, clear }] = useUrlFilters({ role: '', status: 'active', project: '', q: '' });
  const [editing, setEditing] = useState<Profile | 'new' | null>(null);
  const [pwFor, setPwFor] = useState<Profile | null>(null);
  const [leaving, setLeaving] = useState<AccessProfile | null>(null);
  const [matrix, setMatrix] = useState(false);
  const { busy, error, run } = useBusy();

  const projCode = useMemo(() => new Map(auth.projects.map((p) => [p.id, p.code])), [auth.projects]);
  const projectsOf = (id: string) => (q.data?.members ?? []).filter((m) => m.user_id === id).map((m) => projCode.get(m.project_id) ?? '').filter(Boolean);
  const term = f.q.toLowerCase();
  const rows = (q.data?.profiles ?? []).filter((p) => (!f.role || p.role === f.role) && (!f.status || (f.status === 'active') === p.is_active)
    && (!f.project || (q.data?.members ?? []).some((m) => m.user_id === p.id && m.project_id === f.project))
    && (!term || [p.full_name, p.email, p.phone].some((v) => (v ?? '').toLowerCase().includes(term))));

  const setActive = async (list: Profile[], value: boolean) => {
    const targets = list.filter((p) => p.id !== auth.profile?.id && p.is_active !== value && canManage(p));
    if (!targets.length) return;
    const who = targets.length === 1 ? (targets[0].full_name || targets[0].email || 'this user') : `${targets.length} users`;
    if (!(await confirm({ title: `${value ? 'Reactivate' : 'Deactivate'} ${who}?`, body: value ? undefined : <p className="muted mb-0">They are signed out on every device straight away.{isAdmin ? ' Check what is waiting on them first (inbox button in their row).' : ''}</p>, confirm: value ? 'Reactivate' : 'Deactivate', danger: !value }))) return;
    void run(async () => {
      for (const p of targets) await adminUsers({ action: 'set_active', user_id: p.id, is_active: value });
      invalidateAfterWrite({ lookups: true });
      toast.success(`${who} ${value ? 'reactivated' : 'deactivated'}`);
    });
  };

  return (
    <Page title="Users" subtitle="Accounts, roles, who works on which project — and for how long"
      actions={<>
        <button onClick={() => setMatrix(true)}><ShieldCheck size={14} aria-hidden />{L('Role permissions')}</button>
        {tab === 'people' && <button className="primary" onClick={() => setEditing('new')}><Plus size={14} aria-hidden />{L('New user')}</button>}
      </>}>
      <RoleRequests profiles={q.data?.profiles ?? []} onDecided={() => { q.reload(); invalidateLookups(); }} />
      <Tabs value={tab} onChange={setTab} label="Users sections" tabs={[
        { key: 'people', label: 'People' }, { key: 'projects', label: 'Projects & roles' },
        ...(isAdmin ? [{ key: 'review' as const, label: 'Access review' }] : []), { key: 'expiring', label: 'Expiring' }]} />
      {tab === 'people' && <p className="muted small-text mt-2 mb-0">Everyone with an account. Click a person to change their role or projects; the checklist button shows what they still hold before they leave.</p>}
      <div className="mt-3">
      {tab === 'projects' ? <ProjectAccess profiles={q.data?.profiles ?? []} />
        : tab === 'review' && isAdmin ? <AccessReview profiles={q.data?.profiles ?? []} />
        : tab === 'expiring' ? <ExpiringAccess />
        : <>
      <ErrorBanner error={error ?? q.error} onRetry={q.reload} />
      <FilterBar active={active} onClear={clear}>
        <SearchInput value={f.q} onChange={(v) => setF('q', v)} placeholder={L('Name, email, phone')} />
        <FilterSelect label="Role" value={f.role} onChange={(v) => setF('role', v)} options={ROLES.map((r) => ({ value: r, label: ROLE_LABELS[r] }))} />
        <FilterSelect label="Project" value={f.project} onChange={(v) => setF('project', v)} options={auth.projects.map((p) => ({ value: p.id, label: p.code }))} />
        <FilterSelect label="Status" value={f.status} onChange={(v) => setF('status', v)} options={[{ value: 'active', label: 'Active' }, { value: 'inactive', label: 'Deactivated' }]} />
      </FilterBar>
      <DataTable rows={rows} loading={!q.data} exportName="users" urlKey="" stickyFirst filtered={active > 0} onClearFilters={clear}
        onRowClick={(p) => { if (canManage(p)) setEditing(p); }}
        selectable bulkActions={(sel, clearSel) => (
          <>
            <button className="small" onClick={() => { void setActive(sel, false); clearSel(); }}><UserX size={14} aria-hidden />{L('Deactivate')}</button>
            <button className="small" onClick={() => { void setActive(sel, true); clearSel(); }}><UserCheck size={14} aria-hidden />{L('Reactivate')}</button>
          </>
        )}
        empty={{ title: 'No users yet', action: <button className="primary small" onClick={() => setEditing('new')}>{L('New user')}</button> }}
        columns={[
          { key: 'full_name', label: 'Name', render: (p) => <div><div className="strong">{p.full_name || '—'}</div><div className="muted small-text">{p.email ?? p.phone}</div></div> },
          { key: 'phone', label: 'Phone', hidden: true },
          { key: 'email', label: 'Email', hidden: true },
          { key: 'role', label: 'Role', value: (p) => ROLE_LABELS[p.role], render: (p) => <Badge tone={p.role === 'admin' ? 'primary' : 'neutral'} icon={null} label={ROLE_LABELS[p.role]} /> },
          { key: 'projects', label: 'Projects', value: (p) => projectsOf(p.id).join(', '), render: (p) => {
            const list = projectsOf(p.id);
            return list.length ? <span className="badges">{list.slice(0, 3).map((c) => <span className="chip" key={c}>{c}</span>)}{list.length > 3 && <span className="chip">+{list.length - 3}</span>}</span> : <span className="muted-dash">—</span>;
          } },
          { key: 'is_active', label: 'Status', value: (p) => (p.is_active ? 'Active' : 'Deactivated'), render: (p) => <Badge value={p.is_active ? 'active' : 'inactive'} /> },
          { key: 'access_expires_on', label: 'Account ends', value: (p) => p.access_expires_on ?? '', render: (p) => (p.access_expires_on
            ? <Badge tone={p.access_expires_on < today() ? 'danger' : 'warning'} icon={null} label={p.access_expires_on < today() ? `Ended ${p.access_expires_on}` : `Until ${p.access_expires_on}`} />
            : <span className="muted-dash">—</span>) },
          { key: '_a', label: '', noExport: true, align: 'right', sortable: false, render: (p) => {
            const locked = !canManage(p);
            return (
              <div className="row end">
                <button className="icon-btn sm" title="Edit" aria-label={L('Edit user')} disabled={locked} onClick={() => setEditing(p)}><Pencil size={14} /></button>
                <button className="icon-btn sm" title="Reset password" aria-label={L('Reset password')} disabled={locked} onClick={() => setPwFor(p)}><KeyRound size={14} /></button>
                <button className="icon-btn sm" title="Before they leave: what they hold and pending work" aria-label={L('Offboarding checklist')} disabled={locked || p.id === auth.profile?.id} onClick={() => setLeaving(p)}><ClipboardList size={14} /></button>
                <button className="icon-btn sm" title={p.is_active ? 'Deactivate' : 'Reactivate'} aria-label={p.is_active ? 'Deactivate' : 'Reactivate'}
                  disabled={busy || p.id === auth.profile?.id || locked} onClick={() => void setActive([p], !p.is_active)}>{p.is_active ? <UserX size={14} /> : <UserCheck size={14} />}</button>
              </div>
            );
          } },
        ]} />
      {editing && <UserDialog user={editing === 'new' ? null : editing} manageable={manageable}
        memberOf={editing === 'new' ? [] : (q.data?.members ?? []).filter((m) => m.user_id === editing.id).map((m) => m.project_id)}
        onClose={() => setEditing(null)} onDone={() => { toast.success(editing === 'new' ? 'User created' : 'User saved'); setEditing(null); invalidateAfterWrite(); invalidateLookups(); }} />}
      {pwFor && <PasswordDialog user={pwFor} onClose={() => setPwFor(null)} />}
      {leaving && <Offboarding user={leaving} profiles={q.data?.profiles ?? []} onClose={() => setLeaving(null)}
        onDeactivate={() => { const u = leaving; setLeaving(null); void setActive([u], false); }} />}
        </>}
      </div>
      {matrix && <RoleMatrix onClose={() => setMatrix(false)} />}
    </Page>
  );
}

function UserDialog({ user, manageable, memberOf, onClose, onDone }: { user: AccessProfile | null; manageable: AppRole[]; memberOf: string[]; onClose: () => void; onDone: () => void }) {
  const auth = useAuth();
  const [form, setForm] = useState({
    full_name: user?.full_name ?? '', email: user?.email ?? '', phone: user?.phone ?? '', role: (user?.role ?? 'site_engineer') as AppRole, password: '',
    access_expires_on: user?.access_expires_on ?? '', reason: '',
  });
  const isAdmin = auth.profile?.role === 'admin';
  const self = !!user && user.id === auth.profile?.id;
  const adminGrant = !!user && form.role === 'admin' && user.role !== 'admin';
  const canEndDate = isAdmin && !self && form.role !== 'admin';
  const [projects, setProjects] = useState<string[]>(user ? memberOf : auth.projectId ? [auth.projectId] : []);
  const { busy, error, run } = useBusy();
  // Nobody changes their own role; others only get roles the caller may give.
  const roles = user && user.id === auth.profile?.id ? [user.role] : ROLES.filter((r) => manageable.includes(r) && (!!user || r !== 'admin'));

  const save = () => run(async () => {
    if (!form.full_name.trim()) throw new Error('Full name is required');
    if (!user) {
      if (!form.email.trim() && !form.phone.trim()) throw new Error('Email or phone is required');
      if (form.password.length < PASSWORD_MIN) throw new Error(`Password must be at least ${PASSWORD_MIN} characters`);
      if (form.role === 'admin') throw new Error('Create the account with another role, then ask for administrator access');
      const r = await adminUsers({ action: 'create', email: form.email.trim() || undefined, phone: form.phone.trim() || undefined, password: form.password,
        full_name: form.full_name.trim(), role: form.role, project_ids: projects }) as { user_id?: string };
      if (canEndDate && form.access_expires_on && r?.user_id) await adminUsers({ action: 'update', user_id: r.user_id, access_expires_on: form.access_expires_on });
    } else {
      if (adminGrant && form.reason.trim().length < 3) throw new Error('Give the reason for making this person an administrator');
      const r = await adminUsers({ action: 'update', user_id: user.id, full_name: form.full_name.trim(), role: form.role, phone: form.phone.trim() || undefined,
        ...(canEndDate && (form.access_expires_on || null) !== (user.access_expires_on ?? null) ? { access_expires_on: form.access_expires_on || null } : {}),
        ...(adminGrant ? { reason: form.reason.trim() } : {}) }) as { pending_request?: string | null };
      if (r?.pending_request) toast.info(L('Sent for approval — a second administrator must approve the administrator role'));
      // Project assignments (FR-ACC-04): appointments keep their history — removing ends access with a reason.
      const add = projects.filter((p) => !memberOf.includes(p));
      const remove = memberOf.filter((p) => !projects.includes(p) && auth.projects.some((x) => x.id === p));
      for (const p of add) check(await supabase.rpc('set_appointment', { p: { project_id: p, user_id: user.id } }));
      for (const p of remove) check(await supabase.rpc('end_appointment', { p: { project_id: p, user_id: user.id, reason: 'Removed from the project in Users' } }));
    }
    onDone();
  });

  return (
    <Drawer title={user ? `Edit ${user.full_name || user.email}` : 'New user'} onClose={onClose} footer={<>
      <button onClick={onClose}>{L('Cancel')}</button>
      <button className="primary" disabled={busy} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</button>
    </>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label="Full name" required><input value={form.full_name} onChange={(e) => setForm({ ...form, full_name: e.target.value })} /></Field>
        <Field label="Email" hint={user ? 'Email cannot be changed here' : 'Email or phone required'}>
          <input type="email" value={form.email} disabled={!!user} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        </Field>
        <Field label="Phone" hint="International format, e.g. +2519…"><input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></Field>
        <Field label="Role" required>
          <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as AppRole })}>
            {roles.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
          </select>
        </Field>
        {adminGrant && <Field label="Why do they need administrator access?" required hint="A second administrator must approve it before it applies">
          <input value={form.reason} maxLength={500} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></Field>}
        {canEndDate && <Field label="Account ends" hint="For temporary staff and consultants: the account stops working after this day">
          <input type="date" min={today()} value={form.access_expires_on} onChange={(e) => setForm({ ...form, access_expires_on: e.target.value })} /></Field>}
        {!user && <Field label="Initial password" required hint={`At least ${PASSWORD_MIN} characters; ask the user to change it`}><input type="text" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /></Field>}
      </div>
      <h3>{L('Projects')}</h3>
      <p className="muted small-text">{L('Role limits, read-only access and end dates per project are on the Projects & roles tab.')}</p>
      {!auth.projects.length && <div className="muted">{L('You are not a member of any project.')}</div>}
      {auth.projects.map((p) => (
        <label key={p.id} className="row" style={{ marginBottom: 6 }}>
          <input type="checkbox" checked={projects.includes(p.id)} onChange={(e) => setProjects(e.target.checked ? [...projects, p.id] : projects.filter((x) => x !== p.id))} />
          <span className="strong">{p.code}</span> <span className="muted">{p.name}</span>
        </label>
      ))}
    </Drawer>
  );
}

function PasswordDialog({ user, onClose }: { user: Profile; onClose: () => void }) {
  const [pw, setPw] = useState('');
  const [done, setDone] = useState(false);
  const { busy, error, run } = useBusy();
  return (
    <Modal title={`Reset password — ${user.full_name || user.email}`} onClose={onClose} footer={<>
      <button onClick={onClose}>{done ? 'Close' : 'Cancel'}</button>
      {!done && <button className="primary" disabled={busy || pw.length < PASSWORD_MIN} onClick={() => void run(async () => { await adminUsers({ action: 'reset_password', user_id: user.id, password: pw }); setDone(true); })}>{L('Set password')}</button>}
    </>}>
      <ErrorBanner error={error} />
      {done ? <div className="banner ok" role="status">{L('Password updated. Share it with the user securely.')}</div> : (
        <Field label="New password" hint={`At least ${PASSWORD_MIN} characters`}><input type="text" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus /></Field>
      )}
    </Modal>
  );
}

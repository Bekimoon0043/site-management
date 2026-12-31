import { L } from '../../lib/i18n';
// Users page, access sections (migration 20261230000060_access_scoped.sql):
//   Projects & roles  appointments per project — role limit, read-only, start/end dates, ending access with a reason
//   Effective access  what one person can actually see and do on a project, and why
//   Access review     the administrator confirms or revokes every live grant, with a record of the outcome
//   Expiring          accounts, appointments and design folder grants ending soon
//   Offboarding       what someone still holds before they leave, and handing their pending work to someone else
//   Role requests     administrator grants waiting for a second person
import { useMemo, useState } from 'react';
import { Check, CircleSlash, Eye, LogOut, Pencil, Plus, ShieldCheck, UserX, X } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { date, dateTime } from '../../lib/format';
import { ROLE_LABELS, isExternalRole, type AppRole, type Profile } from '../../lib/contract';
import { check, supabase } from '../../lib/supabase';
import { invalidateAfterWrite } from '../../lib/query';
import { Badge, Banner, Card, DataTable, Drawer, Empty, ErrorBanner, Field, FilterBar, FilterSelect, Loading, ReasonModal, confirm, toast, useBusy, type Tone } from '../ui';
import { PendingItems } from './AdminTools';
import './access.css';

export type AccessProfile = Profile & { access_expires_on?: string | null };

const rpc = async <T,>(fn: string, args: Record<string, unknown>): Promise<T> => {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data as T;
};
const label = (r?: string | null) => (r ? ROLE_LABELS[r as AppRole] ?? r.replace(/_/g, ' ') : '—');
const today = () => new Date().toISOString().slice(0, 10);

const STATUS: Record<string, { tone: Tone; text: string }> = {
  active: { tone: 'success', text: 'Active' },
  not_started: { tone: 'info', text: 'Not started' },
  expired: { tone: 'warning', text: 'Expired' },
  ended: { tone: 'neutral', text: 'Ended' },
};

/** Roles a person may be limited to on one project: same side of the internal/external fence, never admin or client. */
export function limitOptions(account: AppRole): AppRole[] {
  if (account === 'admin' || account === 'client') return [];
  return (Object.keys(ROLE_LABELS) as AppRole[]).filter((r) => r !== account && r !== 'admin' && r !== 'client'
    && isExternalRole(r) === isExternalRole(account));
}

// ---------------------------------------------------------------------------
// Projects & roles
// ---------------------------------------------------------------------------
interface MatrixRow {
  user_id: string; full_name: string; email: string | null; account_role: AppRole; is_active: boolean; account_expires_on: string | null;
  project_id: string; project_code: string; project_name: string; project_role: AppRole | null; access_level: 'full' | 'read_only';
  starts_on: string | null; ends_on: string | null; status: string; design_grants: number; modules: string[];
}

export function ProjectAccess({ profiles }: { profiles: AccessProfile[] }) {
  const auth = useAuth();
  const [projectId, setProjectId] = useState(auth.projectId ?? auth.projects[0]?.id ?? '');
  const [showEnded, setShowEnded] = useState('');
  const canPreview = auth.profile?.role === 'admin' || auth.profile?.role === 'manager';
  const q = useAsync(() => (projectId ? rpc<MatrixRow[]>('access_matrix', { p_project: projectId }) : Promise.resolve([])), [projectId], { key: 'access-matrix' });
  const [editing, setEditing] = useState<MatrixRow | 'new' | null>(null);
  const [ending, setEnding] = useState<MatrixRow | null>(null);
  const [preview, setPreview] = useState<MatrixRow | null>(null);
  const rows = (q.data ?? []).filter((r) => showEnded === 'all' || r.status !== 'ended');
  const project = auth.projects.find((p) => p.id === projectId);

  return (
    <>
      <p className="muted mb-2">Who works on each project, how long, and with how much access. A role limit or read-only access only takes away —
        nobody gets more on a project than their account role allows.</p>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <FilterBar active={showEnded ? 1 : 0} onClear={() => setShowEnded('')}>
        <FilterSelect label="Project" value={projectId} onChange={(v) => setProjectId(v)} options={auth.projects.map((p) => ({ value: p.id, label: `${p.code} · ${p.name}` }))} />
        <FilterSelect label="Show" value={showEnded} onChange={setShowEnded} options={[{ value: 'all', label: 'Include ended' }]} />
        <div className="spacer" />
        <button className="primary small" disabled={!projectId} onClick={() => setEditing('new')}><Plus size={14} aria-hidden />{L('Add person')}</button>
      </FilterBar>
      <DataTable rows={rows} loading={!q.data} rowKey={(r) => r.user_id} exportName={`access-${project?.code ?? 'project'}`} urlKey="pa"
        empty={{ title: 'Nobody on this project yet', action: <button className="primary small" onClick={() => setEditing('new')}>{L('Add person')}</button> }}
        columns={[
          { key: 'full_name', label: 'Person', render: (r) => <div><div className="strong">{r.full_name || r.email}</div><div className="muted small-text">{r.email}</div></div> },
          { key: 'account_role', label: 'Account role', value: (r) => label(r.account_role) },
          { key: 'project_role', label: 'On this project', value: (r) => (r.project_role ? `Limited to ${label(r.project_role)}` : 'Full role'),
            render: (r) => (r.project_role ? <Badge tone="warning" icon={null} label={`Limited to ${label(r.project_role)}`} /> : <span className="muted">{L('Full role')}</span>) },
          { key: 'access_level', label: 'Access', value: (r) => (r.access_level === 'read_only' ? 'Read only' : 'Can edit'),
            render: (r) => (r.access_level === 'read_only' ? <Badge tone="info" icon={null} label="Read only" /> : <span className="muted">{L('Can edit')}</span>) },
          { key: 'starts_on', label: 'From', value: (r) => date(r.starts_on) },
          { key: 'ends_on', label: 'Until', value: (r) => (r.ends_on ? date(r.ends_on) : 'No end date') },
          { key: 'status', label: 'Status', value: (r) => STATUS[r.status]?.text ?? r.status,
            render: (r) => <Badge tone={STATUS[r.status]?.tone ?? 'neutral'} icon={null} label={STATUS[r.status]?.text ?? r.status} /> },
          { key: 'design_grants', label: 'Design folders', hidden: true },
          { key: 'modules', label: 'Modules', hidden: true, value: (r) => r.modules.join(', ') },
          { key: '_a', label: '', noExport: true, align: 'right', sortable: false, render: (r) => (
            <div className="row end">
              {canPreview && <button className="icon-btn sm" title="What can they do here?" aria-label={L('Preview access')} onClick={() => setPreview(r)}><Eye size={14} /></button>}
              <button className="icon-btn sm" title="Change access" aria-label={L('Change access')} disabled={r.user_id === auth.profile?.id} onClick={() => setEditing(r)}><Pencil size={14} /></button>
              {r.status !== 'ended' && <button className="icon-btn sm" title="End access" aria-label={L('End access')} disabled={r.user_id === auth.profile?.id} onClick={() => setEnding(r)}><LogOut size={14} /></button>}
            </div>
          ) },
        ]} />
      {editing && <AppointmentDrawer projectId={projectId} row={editing === 'new' ? null : editing}
        candidates={profiles.filter((p) => p.is_active && p.role !== 'admin' && !(q.data ?? []).some((r) => r.user_id === p.id && r.status !== 'ended'))}
        onClose={() => setEditing(null)} onDone={() => { setEditing(null); q.reload(); invalidateAfterWrite({ lookups: true }); }} />}
      {ending && <ReasonModal title={`End ${ending.full_name}'s access to ${ending.project_code}?`} label="Why is access ending?" confirm="End access" danger
        onClose={() => setEnding(null)}
        onSubmit={async (reason) => {
          await rpc('end_appointment', { p: { project_id: projectId, user_id: ending.user_id, reason } });
          toast.success(L('Access ended — the record is kept'));
          setEnding(null); q.reload(); invalidateAfterWrite({ lookups: true });
        }}>
        <p className="muted">They lose access to {ending.project_code} straight away. Earlier records keep their name. Check the offboarding list on the People tab for tools, cash and reviews they still hold.</p>
      </ReasonModal>}
      {preview && <EffectiveAccess userId={preview.user_id} projectId={projectId} name={preview.full_name} onClose={() => setPreview(null)} />}
    </>
  );
}

function AppointmentDrawer({ projectId, row, candidates, onClose, onDone }: {
  projectId: string; row: MatrixRow | null; candidates: AccessProfile[]; onClose: () => void; onDone: () => void;
}) {
  const [userId, setUserId] = useState(row?.user_id ?? '');
  const account = (row?.account_role ?? candidates.find((c) => c.id === userId)?.role) as AppRole | undefined;
  const [form, setForm] = useState({
    project_role: row?.project_role ?? '', access_level: row?.access_level ?? 'full',
    starts_on: row?.starts_on ?? '', ends_on: row?.ends_on ?? '', note: '',
  });
  const { busy, error, run } = useBusy();
  const options = account ? limitOptions(account) : [];
  const save = () => run(async () => {
    if (!userId) throw new Error('Choose a person');
    if (form.starts_on && form.ends_on && form.ends_on < form.starts_on) throw new Error('The end date is before the start date');
    await rpc('set_appointment', { p: { project_id: projectId, user_id: userId, ...form, project_role: form.project_role || null } });
    toast.success(row ? 'Access updated' : 'Added to the project');
    onDone();
  });
  return (
    <Drawer title={row ? `Access — ${row.full_name}` : 'Add a person to this project'} onClose={onClose}
      subtitle={row ? `${label(row.account_role)} account · ${row.project_code}` : undefined}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        {!row && (
          <Field label="Person" required>
            <select value={userId} onChange={(e) => setUserId(e.target.value)}>
              <option value="">{L('Choose…')}</option>
              {candidates.map((c) => <option key={c.id} value={c.id}>{c.full_name || c.email} — {label(c.role)}</option>)}
            </select>
          </Field>
        )}
        <Field label="Role on this project" hint={options.length ? 'Pick a role to limit what they can do here. They never get more than their account role.' : 'This account cannot be limited to another role.'}>
          <select value={form.project_role} disabled={!options.length} onChange={(e) => setForm({ ...form, project_role: e.target.value as AppRole })}>
            <option value="">Full {account ? label(account) : 'account'} role</option>
            {options.map((r) => <option key={r} value={r}>Limited to {label(r)}</option>)}
          </select>
        </Field>
        <Field label="Access">
          <div className="segmented" role="radiogroup" aria-label={L('Access')}>
            {(['full', 'read_only'] as const).map((v) => (
              <button key={v} type="button" role="radio" aria-checked={form.access_level === v} className={form.access_level === v ? 'active' : ''}
                onClick={() => setForm({ ...form, access_level: v })}>{v === 'full' ? 'Can edit' : 'Read only'}</button>
            ))}
          </div>
        </Field>
        <Field label="From" hint="Leave empty to start now"><input type="date" value={form.starts_on} onChange={(e) => setForm({ ...form, starts_on: e.target.value })} /></Field>
        <Field label="Until" hint="Access stops after this day. Empty = no end date"><input type="date" min={today()} value={form.ends_on} onChange={(e) => setForm({ ...form, ends_on: e.target.value })} /></Field>
        <Field label="Note" hint="e.g. contract reference or reason for the limit"><input value={form.note} maxLength={500} onChange={(e) => setForm({ ...form, note: e.target.value })} /></Field>
      </div>
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Effective access preview
// ---------------------------------------------------------------------------
interface Effective {
  full_name: string; account_role: AppRole; is_active: boolean; account_expires_on: string | null; account_live: boolean; external: boolean;
  appointment: null | { project_role: AppRole | null; access_level: string; starts_on: string | null; ends_on: string | null; status: string; revoke_reason: string | null };
  effective_role: AppRole | null;
  capabilities: Record<string, boolean>;
  design_folders: { folder_id: string; name: string; level: string }[];
}
const CAPS: [string, string][] = [
  ['internal_records', 'Project records (stock, requests, diaries…)'], ['write', 'Create and change records'], ['prices', 'Prices'],
  ['commercial', 'Commercial figures (RFI costs, budgets)'], ['payments', 'Payments, payroll, subcontract certificates'],
  ['workforce', 'Workers and time cards'], ['contract_securities', 'Bonds and guarantees'], ['project_participant', 'Messages and Design section'],
  ['drawings_module', 'Drawings register (external accounts)'],
];

export function EffectiveAccess({ userId, projectId, name, onClose }: { userId: string; projectId: string; name: string; onClose: () => void }) {
  const q = useAsync(() => rpc<Effective>('effective_access', { p_user: userId, p_project: projectId }), [userId, projectId], { key: 'effective-access' });
  const e = q.data;
  const why = !e ? '' : !e.account_live ? (e.is_active ? `The account ended on ${date(e.account_expires_on)}.` : 'The account is deactivated.')
    : !e.appointment && e.account_role !== 'admin' ? 'They are not on this project.'
    : e.appointment && e.appointment.status !== 'active' ? `Their access to this project is ${STATUS[e.appointment.status]?.text.toLowerCase()}${e.appointment.revoke_reason ? ` (${e.appointment.revoke_reason})` : ''}.`
    : '';
  return (
    <Drawer size="lg" title={`What ${name} can do here`} onClose={onClose}
      subtitle="Worked out with the same rules the database uses for every request.">
      <ErrorBanner error={q.error} onRetry={q.reload} />
      {!e ? <Loading lines={6} /> : (
        <>
          <div className="access-kv mb-3">
            <div><div className="muted small-text">{L('Account role')}</div><div className="strong">{label(e.account_role)}</div></div>
            <div><div className="muted small-text">{L('On this project')}</div><div className="strong">{e.effective_role ? label(e.effective_role) : 'No access'}</div></div>
            <div><div className="muted small-text">{L('Access')}</div><div className="strong">{e.appointment?.access_level === 'read_only' ? 'Read only' : e.effective_role ? 'Can edit' : '—'}</div></div>
            <div><div className="muted small-text">{L('Until')}</div><div className="strong">{e.appointment?.ends_on ? date(e.appointment.ends_on) : e.account_expires_on ? date(e.account_expires_on) : 'No end date'}</div></div>
          </div>
          {why && <Banner tone="warn">{why}</Banner>}
          {e.appointment?.project_role && <Banner tone="info">Limited to {label(e.appointment.project_role)}: they get only what both {label(e.account_role)} and {label(e.appointment.project_role)} may do.</Banner>}
          <Card title="Can see and do" flush>
            <ul className="access-list">
              {CAPS.filter(([k]) => k !== 'drawings_module' || e.external).map(([k, text]) => (
                <li key={k} className={e.capabilities[k] ? 'yes' : 'no'}>
                  {e.capabilities[k] ? <Check size={14} aria-label={L('Yes')} /> : <X size={14} aria-label={L('No')} />} {text}
                </li>
              ))}
            </ul>
          </Card>
          <Card title="Design folders" flush>
            {!e.design_folders.length ? <Empty inline>{L('No design folders on this project.')}</Empty> : (
              <DataTable rows={e.design_folders} rowKey={(r) => r.folder_id} exportName={`design-access-${name}`}
                columns={[{ key: 'name', label: 'Folder' }, { key: 'level', label: 'Level', render: (r) => (r.level === 'none' ? <span className="muted">{L('No access')}</span> : <Badge tone="primary" icon={null} label={r.level} />) }]} />
            )}
          </Card>
          <p className="small-text muted">{L('Approvals inbox and price visibility follow the account role. A read-only or ended appointment still blocks them.')}</p>
        </>
      )}
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Access review
// ---------------------------------------------------------------------------
interface Review { id: string; title: string; started_at: string; closed_at: string | null; note: string | null }
interface ReviewItem { id: string; user_id: string; project_id: string | null; kind: string; description: string; outcome: string | null; note: string | null; decided_at: string | null }
const KIND: Record<string, string> = { account: 'Account', appointment: 'Project', design_folder: 'Design folder', module: 'Module' };

export function AccessReview({ profiles }: { profiles: AccessProfile[] }) {
  const auth = useAuth();
  const q = useAsync(async () => check(await supabase.from('access_reviews').select('*').order('started_at', { ascending: false })) as Review[], [], { key: 'access-reviews' });
  const open = q.data?.find((r) => !r.closed_at) ?? null;
  const [viewing, setViewing] = useState<string | null>(null);
  const { busy, error, run } = useBusy();
  const id = viewing ?? open?.id ?? null;
  const start = () => run(async () => {
    const r = await rpc<{ id: string; items: number }>('start_access_review', { p: { title: `Access review ${today()}` } });
    toast.success(`Review started — ${r.items} grants to check`);
    setViewing(r.id); q.reload();
  });
  return (
    <>
      <p className="muted mb-2">Go through every live grant — accounts, project access, design folders and modules — and confirm or revoke it.
        Each decision is recorded with who made it and why.</p>
      <ErrorBanner error={error ?? q.error} onRetry={q.reload} />
      {!q.data ? <Loading lines={3} /> : !open && !viewing ? (
        <Empty title="No review in progress" icon={<ShieldCheck size={28} className="empty-icon" aria-hidden />}
          action={<button className="primary" disabled={busy} onClick={() => void start()}>{L('Start a review')}</button>}>
          {q.data.length ? `Last review closed ${date(q.data[0].closed_at)}.` : 'Run one every few months, and when a project or contract ends.'}
        </Empty>
      ) : null}
      {id && <ReviewItems reviewId={id} profiles={profiles} meId={auth.profile?.id ?? ''} closed={!!q.data?.find((r) => r.id === id)?.closed_at}
        onClosed={() => { setViewing(null); q.reload(); }} />}
      {!!q.data?.filter((r) => r.closed_at).length && (
        <Card title="Past reviews" flush>
          <DataTable rows={q.data.filter((r) => r.closed_at)} exportName="access-reviews" onRowClick={(r) => setViewing(r.id)}
            columns={[{ key: 'title', label: 'Review' }, { key: 'started_at', label: 'Started', value: (r) => date(r.started_at) },
              { key: 'closed_at', label: 'Closed', value: (r) => date(r.closed_at) }, { key: 'note', label: 'Note' }]} />
        </Card>
      )}
    </>
  );
}

function ReviewItems({ reviewId, profiles, meId, closed, onClosed }: { reviewId: string; profiles: AccessProfile[]; meId: string; closed: boolean; onClosed: () => void }) {
  const auth = useAuth();
  const q = useAsync(async () => check(await supabase.from('access_review_items').select('*').eq('review_id', reviewId)) as ReviewItem[], [reviewId], { key: 'access-review-items' });
  const [revoking, setRevoking] = useState<ReviewItem | null>(null);
  const [filter, setFilter] = useState('open');
  const { busy, error, run } = useBusy();
  const who = useMemo(() => new Map(profiles.map((p) => [p.id, p])), [profiles]);
  const code = (id: string | null) => (id ? auth.projects.find((p) => p.id === id)?.code ?? '' : '');
  const items = q.data ?? [];
  const left = items.filter((i) => !i.outcome).length;
  const rows = items.filter((i) => filter === 'all' || (filter === 'open' ? !i.outcome : i.outcome === filter));
  const confirmAll = (list: ReviewItem[]) => run(async () => {
    for (const i of list.filter((x) => !x.outcome)) await rpc('decide_access_review_item', { p: { item_id: i.id, outcome: 'confirmed' } });
    q.reload();
  });
  const close = () => run(async () => {
    await rpc('close_access_review', { p: { id: reviewId } });
    toast.success(L('Review closed'));
    onClosed();
  });
  return (
    <Card title={closed ? 'Review results' : 'Review in progress'} sub={`${items.length - left} of ${items.length} decided`}
      actions={!closed && <button className="primary small" disabled={busy || left > 0} title={left ? 'Decide every item first' : undefined} onClick={() => void close()}>{L('Close review')}</button>}>
      <ErrorBanner error={error ?? q.error} onRetry={q.reload} />
      <FilterBar active={filter !== 'open' ? 1 : 0} onClear={() => setFilter('open')}>
        <FilterSelect label="Show" value={filter} onChange={setFilter} options={[{ value: 'open', label: 'To decide' }, { value: 'confirmed', label: 'Confirmed' }, { value: 'revoked', label: 'Revoked' }, { value: 'all', label: 'All' }]} />
      </FilterBar>
      <DataTable rows={rows} loading={!q.data} exportName="access-review" urlKey="ar" selectable={!closed}
        bulkActions={(sel, clearSel) => <button className="small" disabled={busy} onClick={() => { void confirmAll(sel); clearSel(); }}><Check size={14} aria-hidden />{L('Confirm selected')}</button>}
        empty={{ title: filter === 'open' ? 'Everything is decided' : 'Nothing here' }}
        columns={[
          { key: 'user', label: 'Person', value: (i) => who.get(i.user_id)?.full_name ?? '', render: (i) => <div><div className="strong">{who.get(i.user_id)?.full_name ?? '—'}</div><div className="muted small-text">{label(who.get(i.user_id)?.role)}</div></div> },
          { key: 'kind', label: 'Grant', value: (i) => KIND[i.kind] ?? i.kind },
          { key: 'project', label: 'Project', value: (i) => code(i.project_id) },
          { key: 'description', label: 'Details', render: (i) => <span style={{ whiteSpace: 'normal' }}>{i.description}</span> },
          { key: 'outcome', label: 'Decision', value: (i) => i.outcome ?? '', render: (i) => (i.outcome
            ? <span><Badge tone={i.outcome === 'confirmed' ? 'success' : 'danger'} icon={null} label={i.outcome === 'confirmed' ? 'Confirmed' : 'Revoked'} />{i.note && <span className="muted small-text"> {i.note}</span>}</span>
            : <span className="muted">{L('To decide')}</span>) },
          { key: '_a', label: '', noExport: true, align: 'right', sortable: false, render: (i) => (closed || i.outcome ? null : (
            <div className="row end">
              <button className="small" disabled={busy} onClick={() => void run(async () => { await rpc('decide_access_review_item', { p: { item_id: i.id, outcome: 'confirmed' } }); q.reload(); })}><Check size={14} aria-hidden />{L('Keep')}</button>
              <button className="small danger" disabled={busy || i.user_id === meId} onClick={() => setRevoking(i)}><CircleSlash size={14} aria-hidden />{L('Revoke')}</button>
            </div>
          )) },
        ]} />
      {revoking && <ReasonModal title="Revoke this access?" label="Reason" confirm="Revoke" danger onClose={() => setRevoking(null)}
        onSubmit={async (note) => {
          await rpc('decide_access_review_item', { p: { item_id: revoking.id, outcome: 'revoked', note } });
          toast.success(L('Access revoked'));
          setRevoking(null); q.reload(); invalidateAfterWrite({ lookups: true });
        }}>
        <p className="muted">{who.get(revoking.user_id)?.full_name}: {revoking.description}.{revoking.kind === 'account' ? ' The account is deactivated.' : ''}</p>
      </ReasonModal>}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Expiring access
// ---------------------------------------------------------------------------
interface Expiring { kind: string; user_id: string; full_name: string; account_role: AppRole; project_id: string | null; project_code: string | null; description: string; ends_on: string; days_left: number }

export function ExpiringAccess() {
  const [days, setDays] = useState('30');
  const q = useAsync(() => rpc<Expiring[]>('expiring_access', { p_days: Number(days) }), [days], { key: 'expiring-access' });
  return (
    <>
      <p className="muted mb-2">Access that ends soon. The person and the administrators get a reminder 7 days before and on the last day.
        To extend, change the end date on the Projects & roles tab (or the account in People).</p>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <FilterBar active={days !== '30' ? 1 : 0} onClear={() => setDays('30')}>
        <FilterSelect label="Within" value={days} onChange={setDays} options={[{ value: '7', label: '7 days' }, { value: '30', label: '30 days' }, { value: '90', label: '90 days' }]} />
      </FilterBar>
      <DataTable rows={q.data ?? []} loading={!q.data} rowKey={(r) => `${r.kind}:${r.user_id}:${r.project_id ?? ''}:${r.description}`} exportName="expiring-access" urlKey="ex"
        empty={{ title: 'Nothing ends soon' }}
        columns={[
          { key: 'full_name', label: 'Person', render: (r) => <div><div className="strong">{r.full_name}</div><div className="muted small-text">{label(r.account_role)}</div></div> },
          { key: 'description', label: 'What ends' },
          { key: 'ends_on', label: 'Last day', value: (r) => date(r.ends_on) },
          { key: 'days_left', label: 'Days left', align: 'right', render: (r) => <Badge tone={r.days_left <= 0 ? 'danger' : r.days_left <= 7 ? 'warning' : 'neutral'} icon={null}
            label={r.days_left < 0 ? 'Ended' : r.days_left === 0 ? 'Today' : `${r.days_left}`} /> },
        ]} />
    </>
  );
}

// ---------------------------------------------------------------------------
// Administrator grants waiting for a second person
// ---------------------------------------------------------------------------
interface RoleRequest { id: string; user_id: string; from_role: AppRole; to_role: AppRole; reason: string; requested_by: string; requested_at: string; status: string }

export function RoleRequests({ profiles, onDecided }: { profiles: AccessProfile[]; onDecided: () => void }) {
  const auth = useAuth();
  const me = auth.profile;
  const q = useAsync(async () => check(await supabase.from('role_change_requests').select('*').eq('status', 'pending').order('requested_at')) as RoleRequest[],
    [], { key: 'role-requests' });
  const { busy, error, run } = useBusy();
  const name = (id: string) => profiles.find((p) => p.id === id)?.full_name ?? '—';
  if (!q.data?.length || !me || (me.role !== 'admin' && me.role !== 'manager')) return null;
  const decide = (r: RoleRequest, approve: boolean) => run(async () => {
    if (approve && !(await confirm({ title: `Make ${name(r.user_id)} an administrator?`, body: <p className="muted mb-0">Administrators can see and change everything, on every project.</p>, confirm: 'Approve' }))) return;
    await rpc('decide_role_change', { p: { id: r.id, approve } });
    toast.success(approve ? 'Approved — the role is changed' : r.requested_by === me.id ? 'Request cancelled' : 'Request rejected');
    q.reload(); onDecided();
  });
  return (
    <div className="mb-3">
      <ErrorBanner error={error} />
      {q.data.map((r) => {
        const mine = r.requested_by === me.id;
        return (
          <Banner key={r.id} tone="attention" action={<div className="row">
            {!mine && r.user_id !== me.id && <button className="small primary" disabled={busy} onClick={() => void decide(r, true)}>{L('Approve')}</button>}
            {r.user_id !== me.id && <button className="small" disabled={busy} onClick={() => void decide(r, false)}>{mine ? 'Cancel request' : 'Reject'}</button>}
          </div>}>
            <span className="strong">{name(r.user_id)}</span>: {label(r.from_role)} → {label(r.to_role)} · asked by {name(r.requested_by)} {dateTime(r.requested_at)} · “{r.reason}”
            {mine && <span className="muted"> {L('— a second administrator must approve it.')}</span>}
          </Banner>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Offboarding: what someone still holds, and handing over their pending work
// ---------------------------------------------------------------------------
interface Checklist {
  role: AppRole; clear: boolean;
  tools: { id: string; project_id: string; tag: string; name: string; due_on: string | null }[];
  petty_cash: { id: string; project_id: string; name: string; float_amount: number | null }[];
  open_requests: { id: string; project_id: string; number: string; status: string }[];
  custody?: { project_id: string; material: string; uom: string; qty: number }[];
  design_reviews: { id: string; project_id: string; number: string; status: string; due_date: string | null }[];
  delegations: { id: string; project_id: string | null; doc_type: string; valid_to: string; direction: 'from' | 'to' }[];
  sole_approver: { project_id: string; role: string }[];
  appointments: { project_id: string; code: string; name: string; ends_on: string | null }[];
}

export function Offboarding({ user, profiles, onClose, onDeactivate }: { user: AccessProfile; profiles: AccessProfile[]; onClose: () => void; onDeactivate?: () => void }) {
  const auth = useAuth();
  const isAdmin = auth.profile?.role === 'admin';
  const q = useAsync(() => rpc<Checklist>('offboarding_checklist', { p_user: user.id, p_project: null }), [user.id], { key: 'offboarding' });
  const [to, setTo] = useState('');
  const [reason, setReason] = useState('');
  const [inbox, setInbox] = useState(false);
  const { busy, error, run } = useBusy();
  const code = (id: string | null) => (id ? auth.projects.find((p) => p.id === id)?.code ?? '' : 'All projects');
  const c = q.data;
  const handover = () => run(async () => {
    if (!to) throw new Error('Choose who takes over');
    if (reason.trim().length < 3) throw new Error('Give the reason');
    const r = await rpc<{ review_steps_moved: number; review_steps_skipped: number; delegations_closed: number }>('handover_pending_work', { p: { from_user: user.id, to_user: to, reason } });
    toast.success(`Handed over: ${r.review_steps_moved} design reviews${r.review_steps_skipped ? ` (${r.review_steps_skipped} need a reviewer with review access)` : ''}, ${r.delegations_closed} delegations closed`);
    q.reload();
  });
  const section = <T,>(title: string, list: T[], render: (x: T) => string, hint?: string) => (
    <li className={list.length ? 'no' : 'yes'}>
      {list.length ? <X size={14} aria-hidden /> : <Check size={14} aria-hidden />}
      <span className="strong">{title}</span>{' '}
      {list.length ? <span>{list.map(render).join(' · ')}{hint && <span className="muted"> — {hint}</span>}</span> : <span className="muted">none</span>}
    </li>
  );
  return (
    <Drawer size="lg" title={`Before ${user.full_name || user.email} leaves`} onClose={onClose}
      subtitle="Things they still hold or are expected to do. Clear them, or hand them to someone else, before deactivating."
      footer={<>
        {isAdmin && <button onClick={() => setInbox(true)}>{L('Their approvals inbox')}</button>}
        <div className="spacer" />
        <button onClick={onClose}>{L('Close')}</button>
        {onDeactivate && user.is_active && <button className="danger" disabled={busy} onClick={onDeactivate}><UserX size={14} aria-hidden />{L('Deactivate')}</button>}
      </>}>
      <ErrorBanner error={error ?? q.error} onRetry={q.reload} />
      {!c ? <Loading lines={6} /> : (
        <>
          {c.clear ? <Banner tone="ok">{L('Nothing is held by this person. They can be deactivated without leaving anything behind.')}</Banner>
            : <Banner tone="warn">{(() => {
                const open = [c.tools, c.petty_cash, c.custody ?? [], c.open_requests, c.design_reviews, c.delegations, c.sole_approver].filter((l) => l.length).length;
                return `${7 - open} of 7 checks are clear. Sort out the ${open} marked ✗ below, then deactivate.`;
              })()}</Banner>}
          <ul className="access-list mb-3">
            {section('Tools', c.tools, (t) => `${t.tag} ${t.name} (${code(t.project_id)})`, 'return them in Tools')}
            {section('Petty cash', c.petty_cash, (f) => `${f.name} (${code(f.project_id)})${f.float_amount != null ? ` ${Number(f.float_amount).toLocaleString()}` : ''}`, 'settle and close the float in Finance')}
            {section('Materials held on site', c.custody ?? [], (m) => `${m.material} ${Number(m.qty).toLocaleString()} ${m.uom} (${code(m.project_id)})`, 'use, return or hand them over in Site custody')}
            {section('Open material requests', c.open_requests, (m) => `${m.number} ${m.status}`, 'submit, cancel or let a colleague continue them')}
            {section('Design reviews to do', c.design_reviews, (s) => `${s.number}${s.due_date ? ` due ${date(s.due_date)}` : ''}`)}
            {section('Delegations', c.delegations, (d) => `${d.direction === 'from' ? 'to someone' : 'from someone'} · ${d.doc_type} until ${date(d.valid_to)}`)}
            {section('Only approver', c.sole_approver, (s) => `${code(s.project_id)} (${label(s.role)})`, 'add another person with this role first')}
          </ul>
          <Card title="Hand over pending work" sub="Moves their design review steps to the new person and closes their delegations. Recorded in the audit log.">
            <div className="form-grid">
              <Field label="Takes over" required>
                <select value={to} onChange={(e) => setTo(e.target.value)}>
                  <option value="">{L('Choose…')}</option>
                  {profiles.filter((p) => p.is_active && p.id !== user.id).map((p) => <option key={p.id} value={p.id}>{p.full_name || p.email} — {label(p.role)}</option>)}
                </select>
              </Field>
              <Field label="Reason" required><input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder={L('e.g. leaving the company 31 Jan')} /></Field>
            </div>
            <button className="primary" disabled={busy || !to} onClick={() => void handover()}>{L('Hand over')}</button>
          </Card>
          {!!c.appointments.length && (
            <p className="small-text muted">On {c.appointments.map((a) => a.code).join(', ')}. Deactivating ends their sessions on every device; to remove only one project, end the access on the Projects &amp; roles tab.</p>
          )}
        </>
      )}
      {inbox && <PendingItems user={user} onClose={() => setInbox(false)} />}
    </Drawer>
  );
}

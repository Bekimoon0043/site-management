// /labour — labour administration (spec M17, migration 20261230000080_labour_admin.sql):
//   Leave      — leave & absence; approved leave blocks the gate, time cards and rosters on those days
//   Roster     — who each crew expects on a day, compared with time cards and gate checks
//   Corrections— supplementary pay or recovery after a payroll is paid (payment roles only; never edits the paid payroll)
//   Requests   — site administration requests: transport, accommodation, welfare, PPE
import { useMemo, useState } from 'react';
import { CheckCheck, Plus } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { date, dateTime, money, num } from '../../lib/format';
import { rosterStatus, type RosterWorker } from '../../lib/contract-workforce';
import {
  CORRECTION_KIND_LABELS, CORRECTION_STATUS_LABELS, LEAVE_STATUS_LABELS, LEAVE_TYPES, LEAVE_TYPE_LABELS, ROSTER_EXCEPTION_LABELS,
  SETTLE_METHOD_LABELS, SITE_REQUEST_CATEGORIES, SITE_REQUEST_CATEGORY_LABELS, SITE_REQUEST_STATUS_LABELS, canLabour,
  type CorrectionKind, type CorrectionStatus, type LeaveStatus, type LeaveType, type PayrollCorrection, type RosterException,
  type SettleMethod, type SiteAdminRequest, type SiteRequestCategory, type SiteRequestStatus, type WorkerLeave,
} from '../../lib/contract-labour';
import {
  Badge, Banner, Card, DataTable, Drawer, Empty, ErrorBanner, Field, FilterBar, FilterSelect, Kpi, Page, ReasonModal, Tabs, toast, useBusy, useHashTab, type Tone,
} from '../../components/ui';
import { addDays, etToday, loadCrews, loadRoster, type CrewWithMembers } from '../../components/workforce/data';
import {
  labourRpc, loadCorrections, loadLeave, loadPaidPayrolls, loadPayLines, loadRosters, loadSiteRequests, rosterCompare,
} from '../../components/labour/data';
import '../../components/workforce/workforce.css';

import { L, L as tx } from '../../lib/i18n';
const TABS = ['leave', 'roster', 'corrections', 'requests'] as const;
export const LEAVE_TONE: Record<LeaveStatus, Tone> = { requested: 'warning', approved: 'success', rejected: 'danger', cancelled: 'neutral' };
export const CORRECTION_TONE: Record<CorrectionStatus, Tone> = { submitted: 'warning', approved: 'info', settled: 'success', rejected: 'danger', cancelled: 'neutral' };
export const REQUEST_TONE: Record<SiteRequestStatus, Tone> = { open: 'warning', approved: 'info', in_progress: 'primary', done: 'success', rejected: 'danger', cancelled: 'neutral' };
const EXC_TONE: Record<RosterException, Tone> = { absent: 'danger', unplanned: 'warning', overtime: 'warning', no_gate: 'warning', on_leave: 'info' };

export function LabourAdmin() {
  const auth = useAuth();
  const projectId = useProjectId();
  const role = auth.profile?.role;
  const workforce = canLabour(role, 'leave.request') || role === 'finance';
  const tabs = [
    ...(workforce ? [{ key: 'leave' as const, label: L('Leave') }, { key: 'roster' as const, label: L('Roster vs actual') }] : []),
    ...(canLabour(role, 'correction.view') ? [{ key: 'corrections' as const, label: L('Pay corrections') }] : []),
    { key: 'requests' as const, label: L('Site requests') },
  ];
  const [tab, setTab] = useHashTab(TABS, workforce ? 'leave' : 'requests');
  const current = tabs.some((t) => t.key === tab) ? tab : tabs[0].key;
  const roster = useAsync(() => (workforce ? loadRoster(projectId) : Promise.resolve([] as RosterWorker[])), [projectId, workforce], { key: 'worker-roster' });
  if (!canLabour(role, 'request.raise')) return <Page title={L('Leave & roster')}><Empty title={L('No access')}>{L('Leave, rosters and site requests are for site and office staff.')}</Empty></Page>;
  return (
    <Page title={L('Leave & roster')} subtitle={L('Worker leave, who each crew expects each day, pay corrections and site requests')}>
      <Tabs value={current} onChange={setTab} tabs={tabs} />
      <div className="mt-3">
        <ErrorBanner error={roster.error} onRetry={roster.reload} />
        {current === 'leave' ? <Leave roster={roster.data ?? []} />
          : current === 'roster' ? <Roster roster={roster.data ?? []} />
          : current === 'corrections' ? <Corrections roster={roster.data ?? []} />
          : <Requests />}
      </div>
    </Page>
  );
}

const workerLabel = (roster: RosterWorker[], id: string) => { const w = roster.find((x) => x.id === id); return w ? `${w.badge_no ?? ''} ${w.full_name}`.trim() : '…'; };

// ---------------------------------------------------------------------------
// Leave
// ---------------------------------------------------------------------------
function Leave({ roster }: { roster: RosterWorker[] }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const q = useAsync(() => loadLeave(projectId), [projectId], { key: 'worker-leave' });
  const [status, setStatus] = useState<LeaveStatus | ''>('');
  const [open, setOpen] = useState<WorkerLeave | 'new' | null>(null);
  const t0 = etToday();
  const rows = (q.data ?? []).filter((l) => !status || l.status === status);
  const onLeave = (q.data ?? []).filter((l) => l.status === 'approved' && l.from_date <= t0 && l.to_date >= t0);
  const upcoming = (q.data ?? []).filter((l) => l.status === 'approved' && l.from_date > t0 && l.from_date <= addDays(t0, 14));
  return (
    <div className="stack">
      <div className="kpis">
        <Kpi label={L('To decide')} value={String((q.data ?? []).filter((l) => l.status === 'requested').length)} />
        <Kpi label={L('On leave today')} value={String(onLeave.length)} />
        <Kpi label={L('Starting in 14 days')} value={String(upcoming.length)} />
      </div>
      <FilterBar right={canLabour(auth.profile?.role, 'leave.request') ? <button className="primary" onClick={() => setOpen('new')}><Plus size={14} aria-hidden />{L('Record leave')}</button> : undefined}>
        <FilterSelect label={L('Status')} value={status} onChange={setStatus} options={(Object.keys(LEAVE_STATUS_LABELS) as LeaveStatus[]).map((s) => ({ value: s, label: tx(LEAVE_STATUS_LABELS[s]) }))} />
      </FilterBar>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <Card flush>
        <DataTable rows={rows} rowKey={(r) => r.id} loading={!q.data} onRowClick={setOpen} exportName="leave" filtered={!!status}
          empty={{ title: L('No leave recorded'), body: tx('Use "Record leave" for annual, sick or unpaid leave. Once approved, the worker is kept off the gate, time cards and rosters for those days.') }}
          columns={[
            { key: 'number', label: L('No.'), id: true },
            { key: 'worker', label: L('Worker'), value: (r) => workerLabel(roster, r.worker_id) },
            { key: 'leave_type', label: L('Kind'), value: (r) => tx(LEAVE_TYPE_LABELS[r.leave_type]) },
            { key: 'from_date', label: L('Dates'), value: (r) => r.from_date,
              render: (r) => <div className="nowrap">{r.from_date === r.to_date ? date(r.from_date) : `${date(r.from_date)} → ${date(r.to_date)}`}<div className="muted small-text">{r.days} {tx(Number(r.days) === 1 ? 'day' : 'days')}</div></div> },
            { key: 'status', label: L('Status'), value: (r) => r.status, render: (r) => <Badge tone={LEAVE_TONE[r.status]} label={tx(LEAVE_STATUS_LABELS[r.status])} icon={null} /> },
            { key: 'by', label: L('Recorded by'), value: (r) => lk.data?.person(r.requested_by) ?? '' },
          ]} />
      </Card>
      {open && <LeaveDrawer key={open === 'new' ? 'new' : open.id} leave={open === 'new' ? null : open} roster={roster}
        onClose={() => setOpen(null)} onDone={() => { setOpen(null); q.reload(); }} />}
    </div>
  );
}

export function LeaveDrawer({ leave, roster, onClose, onDone }: { leave: WorkerLeave | null; roster: RosterWorker[]; onClose: () => void; onDone: () => void }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const role = auth.profile?.role;
  const me = auth.profile?.id;
  const editable = !leave || (leave.status === 'requested' && (leave.requested_by === me || canLabour(role, 'leave.decide')));
  const canDecide = !!leave && leave.status === 'requested' && canLabour(role, 'leave.decide') && (leave.requested_by !== me || role === 'admin');
  const canCancel = !!leave && ((leave.status === 'requested' && (leave.requested_by === me || canLabour(role, 'leave.decide')))
    || (leave.status === 'approved' && canLabour(role, 'leave.decide')));
  const [f, setF] = useState({ worker: leave?.worker_id ?? '', type: (leave?.leave_type ?? 'annual') as LeaveType, from: leave?.from_date ?? etToday(),
    to: leave?.to_date ?? etToday(), reason: leave?.reason ?? '' });
  const [modal, setModal] = useState<'reject' | 'cancel' | null>(null);
  const { busy, error, run } = useBusy();
  const days = Math.max(0, Math.round((new Date(f.to).getTime() - new Date(f.from).getTime()) / 86400_000) + 1);
  const save = () => void run(async () => {
    const r = await labourRpc('save_leave', { id: leave?.id ?? crypto.randomUUID(), project_id: projectId, worker_id: f.worker, leave_type: f.type,
      from_date: f.from, to_date: f.to, reason: f.reason || undefined });
    toast.success(`${String(r.number)} ${tx('sent for a decision')}${r.time_cards ? ` — note: time card ${String(r.time_cards)} is on those days` : ''}`); onDone();
  });
  const approve = () => void run(async () => {
    const r = await labourRpc('leave_action', { leave_id: leave!.id, action: 'approve' });
    toast.success(`${leave!.number} ${tx('approved')}${r.time_cards ? ` — check time card ${String(r.time_cards)} on those days` : ''}`); onDone();
  });
  const active = roster.filter((w) => w.status === 'active' || w.id === f.worker);
  return (
    <Drawer onClose={onClose} title={leave ? `${leave.number} · ${workerLabel(roster, leave.worker_id)}` : L('Record leave')}
      subtitle={leave ? <Badge tone={LEAVE_TONE[leave.status]} label={tx(LEAVE_STATUS_LABELS[leave.status])} icon={null} /> : L('The office approves it; the worker is then off the gate, time cards and rosters for those days')}
      footer={<div className="row" style={{ flexWrap: 'wrap' }}>
        {editable && <button className="primary" disabled={busy || !f.worker || days < 1} onClick={save}>{busy && <span className="spinner" />}{leave ? tx('Save') : L('Send for a decision')}</button>}
        {canDecide && <><button className="primary" disabled={busy} onClick={approve}><CheckCheck size={14} aria-hidden />{L('Approve')}</button>
          <button disabled={busy} onClick={() => setModal('reject')}>{L('Reject…')}</button></>}
        {canCancel && <button className="ghost" disabled={busy} onClick={() => setModal('cancel')}>{L('Cancel leave…')}</button>}
      </div>}>
      <div className="stack">
        <ErrorBanner error={error} />
        {leave?.decision_comment && <Banner tone="info">“{leave.decision_comment}”</Banner>}
        <fieldset disabled={!editable} className="form-grid" style={{ border: 0, padding: 0, margin: 0 }}>
          <Field label={L('Worker')} required wide><select value={f.worker} onChange={(e) => setF({ ...f, worker: e.target.value })}>
            <option value="">{L('Choose a worker…')}</option>{active.map((w) => <option key={w.id} value={w.id}>{w.badge_no} · {w.full_name}{w.trade_name ? ` (${w.trade_name})` : ''}</option>)}</select></Field>
          <Field label={L('Kind')} required><select value={f.type} onChange={(e) => setF({ ...f, type: e.target.value as LeaveType })}>
            {LEAVE_TYPES.map((t) => <option key={t} value={t}>{tx(LEAVE_TYPE_LABELS[t])}</option>)}</select></Field>
          <Field label={L('Days')} hint={L('Counted from the dates')}><input value={days ? String(days) : '—'} readOnly /></Field>
          <Field label={L('First day')} required><input type="date" value={f.from} min={addDays(etToday(), -30)} onChange={(e) => e.target.value && setF({ ...f, from: e.target.value, to: f.to < e.target.value ? e.target.value : f.to })} /></Field>
          <Field label={L('Last day')} required><input type="date" value={f.to} min={f.from} onChange={(e) => e.target.value && setF({ ...f, to: e.target.value })} /></Field>
          <Field label={L('Reason')} wide required={f.type === 'other'} hint={f.type === 'sick' ? L('Keep medical details short — only workforce staff see this') : undefined}>
            <input value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>
        </fieldset>
        {leave && <p className="muted small-text">{L('Recorded by')}{' '}{lk.data?.person(leave.requested_by)} · {dateTime(leave.created_at)}
          {leave.decided_by ? ` · ${tx('decided by')} ${lk.data?.person(leave.decided_by)} ${dateTime(leave.decided_at)}` : ''}</p>}
      </div>
      {modal && <ReasonModal title={`${modal === 'reject' ? 'Reject' : 'Cancel'} ${leave!.number}`} label={modal === 'reject' ? L('Why is it rejected') : L('Why is it cancelled')}
        required={modal === 'reject' || leave!.status === 'approved'} danger={modal === 'reject'} onClose={() => setModal(null)}
        onSubmit={async (comment) => { await labourRpc('leave_action', { leave_id: leave!.id, action: modal, comment }); setModal(null); toast.success(`${leave!.number} ${modal === 'reject' ? 'rejected' : 'cancelled'}`); onDone(); }} />}
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Roster vs actual
// ---------------------------------------------------------------------------
function Roster({ roster }: { roster: RosterWorker[] }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const [day, setDay] = useState(etToday());
  const crews = useAsync(() => loadCrews(projectId), [projectId], { key: 'crews' });
  const plans = useAsync(() => loadRosters(projectId, day), [projectId, day], { key: 'crew-rosters' });
  const cmp = useAsync(() => rosterCompare(projectId, day), [projectId, day], { key: 'roster-compare' });
  const [plan, setPlan] = useState<CrewWithMembers | null>(null);
  const [only, setOnly] = useState<RosterException | ''>('');
  const canPlan = canLabour(auth.profile?.role, 'roster.plan');
  const c = cmp.data;
  const rows = (c?.rows ?? []).filter((r) => !only || r.exceptions.includes(only));
  const reload = () => { plans.reload(); cmp.reload(); };
  return (
    <div className="stack">
      <FilterBar right={<span className="muted small-text">{c ? (c.gate_in_use ? L('Gate checks in use this day') : L('No gate checks this day')) : ''}</span>}>
        <Field label={L('Day')}><input type="date" value={day} min={addDays(etToday(), -60)} max={addDays(etToday(), 14)} onChange={(e) => e.target.value && setDay(e.target.value)} /></Field>
        <FilterSelect label={L('Show')} value={only} onChange={setOnly} allLabel="Everyone"
          options={(Object.keys(ROSTER_EXCEPTION_LABELS) as RosterException[]).map((k) => ({ value: k, label: tx(ROSTER_EXCEPTION_LABELS[k]) }))} />
      </FilterBar>
      <div className="kpis">
        <Kpi label={L('Planned')} value={c ? String(c.counts.planned) : '…'} />
        <Kpi label={L('Worked')} value={c ? String(c.counts.worked) : '…'} />
        <Kpi label={L('Absent')} value={c ? String(c.counts.absent) : '…'} status={c?.counts.absent ? 'warning' : undefined} />
        {(() => { const other = c ? c.counts.unplanned + c.counts.overtime + c.counts.no_gate : 0;
          return <Kpi label={L('Other things to check')} value={c ? String(other) : '…'} status={other ? 'warning' : undefined}
            hint={c ? `${c.counts.unplanned} ${tx('not planned')} · ${c.counts.overtime} ${tx('overtime off roster')} · ${c.counts.no_gate} ${tx('not seen at gate')}` : undefined} />; })()}
      </div>
      <Card title={L('Crews this day')} sub={canPlan ? L('Click a crew to tick who it expects. Foremen can also do this on the phone, offline.') : undefined} flush>
        <ErrorBanner error={crews.error ?? plans.error} onRetry={reload} />
        <DataTable rows={(crews.data ?? []).filter((x) => x.is_active)} rowKey={(r) => r.id} loading={!crews.data || !plans.data} onRowClick={canPlan ? setPlan : undefined}
          empty={{ title: L('No crews yet'), body: tx('Create crews on the Time cards page first.') }}
          columns={[
            { key: 'name', label: L('Crew'), id: true },
            { key: 'members', label: L('Members'), align: 'right', value: (r) => r.members.length },
            { key: 'planned', label: L('Planned this day'), align: 'right', value: (r) => plans.data?.find((p) => p.crew_id === r.id)?.workers ?? 0,
              render: (r) => { const p = plans.data?.find((x) => x.crew_id === r.id); return p ? `${p.workers} ${tx(p.workers === 1 ? 'worker' : 'workers')}` : <span className="muted">{canPlan ? L('Not planned — click to plan') : L('Not planned')}</span>; } },
          ]} />
      </Card>
      <Card title={`${tx('Plan vs actual')} · ${date(day)}`} flush>
        <ErrorBanner error={cmp.error} onRetry={cmp.reload} />
        <DataTable rows={rows} rowKey={(r) => r.worker_id} loading={!c} exportName={`roster-${day}`} filtered={!!only}
          empty={{ title: L('Nobody planned or on a time card this day'), body: tx('Plan a crew above, or record time cards — the comparison fills in automatically.') }}
          columns={[
            { key: 'full_name', label: L('Worker'), value: (r) => `${r.full_name} ${r.badge_no ?? ''}`,
              render: (r) => <div>{r.full_name}{r.badge_no && <div className="muted small-text">{r.badge_no}</div>}</div> },
            { key: 'planned_crew', label: L('Planned'), value: (r) => r.planned_crew ?? '', render: (r) => r.planned_crew ?? <span className="muted">—</span> },
            { key: 'time_card', label: L('Time card'), value: (r) => r.time_card ?? '',
              render: (r) => (r.time_card ? `${r.time_card} · ${Number(r.day_value) === 1 ? 'full' : 'half'} day${Number(r.ot_hours) ? ` · ${num(r.ot_hours, 1)} h OT` : ''}` : <span className="muted">—</span>) },
            { key: 'gate_at', label: L('Gate'), value: (r) => r.gate_at ?? '', render: (r) => (r.gate_at ? dateTime(r.gate_at).split(' ').slice(-1)[0] : <span className="muted">—</span>) },
            { key: 'exceptions', label: L('Check'), value: (r) => r.exceptions.join(' '),
              render: (r) => (r.exceptions.length ? <span className="row" style={{ flexWrap: 'wrap', gap: 4 }}>{r.exceptions.map((x) => <Badge key={x} tone={EXC_TONE[x]} label={x === 'on_leave' && r.leave ? `${tx(LEAVE_TYPE_LABELS[r.leave.type])} (${r.leave.number})` : tx(ROSTER_EXCEPTION_LABELS[x])} icon={null} />)}</span>
                : r.leave ? <Badge tone="info" label={`${tx(LEAVE_TYPE_LABELS[r.leave.type])} (${r.leave.number})`} icon={null} /> : <span className="muted">OK</span>) },
          ]} />
      </Card>
      {plan && <RosterDrawer crew={plan} day={day} roster={roster} existing={plans.data?.find((p) => p.crew_id === plan.id) ?? null}
        onClose={() => setPlan(null)} onDone={() => { setPlan(null); reload(); }} />}
    </div>
  );
}

function RosterDrawer({ crew, day, roster, existing, onClose, onDone }: {
  crew: CrewWithMembers; day: string; roster: RosterWorker[]; existing: (Awaited<ReturnType<typeof loadRosters>>[number]) | null; onClose: () => void; onDone: () => void;
}) {
  const projectId = useProjectId();
  const [sel, setSel] = useState<Record<string, string>>(() => existing
    ? Object.fromEntries(existing.lines.map((l) => [l.worker_id, Number(l.planned_ot_hours) ? String(Number(l.planned_ot_hours)) : '']))
    : Object.fromEntries(crew.members.filter((m) => roster.some((w) => w.id === m && rosterStatus(w, day) === 'allowed')).map((m) => [m, ''])));
  const { busy, error, run } = useBusy();
  const listed = useMemo(() => {
    const ids = new Set([...crew.members, ...Object.keys(sel)]);
    return roster.filter((w) => ids.has(w.id) || w.status === 'active')
      .sort((a, b) => Number(ids.has(b.id)) - Number(ids.has(a.id)) || (a.badge_no ?? '').localeCompare(b.badge_no ?? ''));
  }, [roster, crew, sel]);
  const save = () => void run(async () => {
    const r = await labourRpc('save_roster', { id: existing?.id ?? crypto.randomUUID(), project_id: projectId, crew_id: crew.id, work_date: day,
      lines: Object.entries(sel).map(([worker_id, ot]) => ({ worker_id, planned_ot_hours: Number(ot || 0) })) });
    toast.success(`${crew.name}: ${String(r.workers)} ${tx('planned for')} ${date(day)}`); onDone();
  });
  return (
    <Drawer size="lg" onClose={onClose} title={`${crew.name} · ${date(day)}`} subtitle={L('Tick who the crew expects; add overtime only if it is approved in advance')}
      footer={<div className="row"><button className="primary" disabled={busy} onClick={save}>{busy && <span className="spinner" />}{L('Save roster')}</button>
        <span className="muted small-text">{Object.keys(sel).length} planned</span></div>}>
      <ErrorBanner error={error} />
      <div className="table-wrap"><div className="table-scroll" style={{ maxHeight: '60vh' }}><table className="wf-lines">
        <thead><tr><th /><th>{L('Badge')}</th><th>{L('Name')}</th><th>{L('Trade')}</th><th className="right">{L('Approved OT h')}</th></tr></thead>
        <tbody>{listed.map((w) => {
          const s = rosterStatus(w, day);
          const v = sel[w.id];
          return (
            <tr key={w.id}>
              <td><input type="checkbox" aria-label={`${w.full_name} ${tx('planned')}`} disabled={s !== 'allowed' && v === undefined} checked={v !== undefined}
                onChange={(e) => setSel((x) => { const n = { ...x }; if (e.target.checked) n[w.id] = ''; else delete n[w.id]; return n; })} /></td>
              <td>{w.badge_no}</td><td>{w.full_name}{s !== 'allowed' && <span className="muted small-text">{' '}{L('· not allowed on site')}</span>}</td><td>{w.trade_name ?? ''}</td>
              <td className="num">{v !== undefined ? <input type="number" min={0} max={12} step={0.5} style={{ width: 64 }} value={v} onChange={(e) => setSel({ ...sel, [w.id]: e.target.value })} /> : ''}</td>
            </tr>
          );
        })}</tbody>
      </table></div></div>
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Payroll corrections
// ---------------------------------------------------------------------------
function Corrections({ roster }: { roster: RosterWorker[] }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const q = useAsync(() => loadCorrections(projectId), [projectId], { key: 'payroll-corrections' });
  const payrolls = useAsync(() => loadPaidPayrolls(projectId), [projectId], { key: 'paid-payrolls' });
  const [status, setStatus] = useState<CorrectionStatus | ''>('');
  const [open, setOpen] = useState<PayrollCorrection | 'new' | null>(null);
  const rows = (q.data ?? []).filter((c) => !status || c.status === status);
  const prNo = (id: string) => payrolls.data?.find((p) => p.id === id)?.number ?? '…';
  const sum = (k: CorrectionKind) => (q.data ?? []).filter((c) => c.kind === k && ['approved', 'settled'].includes(c.status)).reduce((s, c) => s + Number(c.amount), 0);
  return (
    <div className="stack">
      <Banner tone="info">{L('A paid payroll is never edited. Pay a missed day, or take back an overpayment, with a correction linked to the original payroll — another person approves it and finance settles it.')}</Banner>
      <div className="kpis">
        <Kpi label={L('To approve')} value={String((q.data ?? []).filter((c) => c.status === 'submitted').length)} />
        <Kpi label={L('To settle')} value={String((q.data ?? []).filter((c) => c.status === 'approved').length)} />
        <Kpi label={L('Supplementary (approved)')} value={money(sum('supplementary'))} />
        <Kpi label={L('Recovered (approved)')} value={money(sum('recovery'))} />
      </div>
      <FilterBar right={canLabour(auth.profile?.role, 'correction.prepare') ? <button className="primary" onClick={() => setOpen('new')}><Plus size={14} aria-hidden />{L('New correction')}</button> : undefined}>
        <FilterSelect label={L('Status')} value={status} onChange={setStatus} options={(Object.keys(CORRECTION_STATUS_LABELS) as CorrectionStatus[]).map((s) => ({ value: s, label: tx(CORRECTION_STATUS_LABELS[s]) }))} />
      </FilterBar>
      <ErrorBanner error={q.error ?? payrolls.error} onRetry={() => { q.reload(); payrolls.reload(); }} />
      <Card flush>
        <DataTable rows={rows} rowKey={(r) => r.id} loading={!q.data} onRowClick={setOpen} exportName="payroll-corrections" filtered={!!status}
          empty={{ title: L('No pay corrections'), body: tx('Corrections are only for payrolls that are already paid.') }}
          columns={[
            { key: 'number', label: L('No.'), id: true },
            { key: 'worker', label: L('Worker'), value: (r) => workerLabel(roster, r.worker_id),
              render: (r) => <div>{workerLabel(roster, r.worker_id)}<div className="muted small-text">{L('Payroll')}{' '}{prNo(r.payroll_id)}</div></div> },
            { key: 'kind', label: L('Kind'), value: (r) => tx(CORRECTION_KIND_LABELS[r.kind]) },
            { key: 'net', label: L('Net'), align: 'right', value: (r) => Number(r.net),
              render: (r) => <div>{money(r.kind === 'recovery' ? -r.net : r.net)}<div className="muted small-text">gross {money(r.kind === 'recovery' ? -r.amount : r.amount)}</div></div> },
            { key: 'status', label: L('Status'), value: (r) => r.status, render: (r) => <Badge tone={CORRECTION_TONE[r.status]} label={tx(CORRECTION_STATUS_LABELS[r.status])} icon={null} /> },
            { key: 'reason', label: L('Reason') },
          ]} />
      </Card>
      {open && <CorrectionDrawer key={open === 'new' ? 'new' : open.id} correction={open === 'new' ? null : open} roster={roster}
        onClose={() => setOpen(null)} onDone={() => { setOpen(null); q.reload(); }} />}
    </div>
  );
}

export function CorrectionDrawer({ correction, roster, onClose, onDone }: { correction: PayrollCorrection | null; roster: RosterWorker[]; onClose: () => void; onDone: () => void }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const role = auth.profile?.role;
  const me = auth.profile?.id;
  const payrolls = useAsync(() => loadPaidPayrolls(projectId), [projectId], { key: 'paid-payrolls' });
  const [f, setF] = useState({ payroll: correction?.payroll_id ?? '', worker: correction?.worker_id ?? '', kind: (correction?.kind ?? 'supplementary') as CorrectionKind,
    day: correction?.work_date ?? '', days: correction ? String(Number(correction.days) || '') : '1', ot: correction ? String(Number(correction.ot_hours) || '') : '',
    amount: correction ? String(Number(correction.amount)) : '', reason: correction?.reason ?? '' });
  const lines = useAsync(() => (f.payroll ? loadPayLines(f.payroll) : Promise.resolve([])), [f.payroll], { key: 'payroll-lines' });
  const [settle, setSettle] = useState({ method: 'bank_transfer' as SettleMethod, ref: '', date: etToday() });
  const [modal, setModal] = useState<'reject' | 'cancel' | null>(null);
  const { busy, error, run } = useBusy();
  const editable = canLabour(role, 'correction.prepare') && (!correction || correction.status === 'submitted');
  const canApprove = !!correction && correction.status === 'submitted' && canLabour(role, 'correction.approve') && correction.prepared_by !== me;
  const canSettle = !!correction && correction.status === 'approved' && canLabour(role, 'correction.settle');
  const pr = payrolls.data?.find((p) => p.id === f.payroll);
  const line = lines.data?.find((l) => l.worker_id === f.worker);
  const rate = Number(line?.daily_rate ?? 0);
  const est = Math.round((Number(f.days || 0) * rate + Number(f.ot || 0) * (rate / 8) * Number(pr?.ot_multiplier ?? 1.25)) * 100) / 100;
  const workers = f.kind === 'recovery' ? (lines.data ?? []).map((l) => l.worker_id) : roster.map((w) => w.id);
  const save = () => void run(async () => {
    const r = await labourRpc('save_payroll_correction', { id: correction?.id ?? crypto.randomUUID(), project_id: projectId, payroll_id: f.payroll, worker_id: f.worker,
      kind: f.kind, work_date: f.day || null, days: Number(f.days || 0), ot_hours: Number(f.ot || 0), amount: f.amount ? Number(f.amount) : null, reason: f.reason });
    toast.success(`${String(r.number)} ${tx('sent for approval — net')} ${money(r.net)}`); onDone();
  });
  const act = (action: 'approve' | 'settle') => void run(async () => {
    await labourRpc('payroll_correction_action', { correction_id: correction!.id, action,
      ...(action === 'settle' ? { settle_method: settle.method, settle_ref: settle.ref || undefined, settle_date: settle.date } : {}) });
    toast.success(`${correction!.number} ${action === 'approve' ? 'approved — labour cost posted' : 'settled'}`); onDone();
  });
  return (
    <Drawer onClose={onClose} title={correction ? `${correction.number} · ${workerLabel(roster, correction.worker_id)}` : L('New pay correction')}
      subtitle={correction ? <Badge tone={CORRECTION_TONE[correction.status]} label={tx(CORRECTION_STATUS_LABELS[correction.status])} icon={null} /> : L('For a payroll that is already paid')}
      footer={<div className="row" style={{ flexWrap: 'wrap' }}>
        {editable && <button className="primary" disabled={busy || !f.payroll || !f.worker || !f.reason.trim()} onClick={save}>{busy && <span className="spinner" />}{correction ? tx('Save') : L('Send for approval')}</button>}
        {canApprove && <><button className="primary" disabled={busy} onClick={() => act('approve')}><CheckCheck size={14} aria-hidden />{L('Approve')}</button>
          <button disabled={busy} onClick={() => setModal('reject')}>{L('Reject…')}</button></>}
        {editable && correction && <button className="ghost" disabled={busy} onClick={() => setModal('cancel')}>{L('Cancel…')}</button>}
        {canSettle && <button className="primary" disabled={busy} onClick={() => act('settle')}>{L('Record settlement')}</button>}
      </div>}>
      <div className="stack">
        <ErrorBanner error={error ?? payrolls.error} />
        {correction?.decision_comment && <Banner tone="info">“{correction.decision_comment}”</Banner>}
        <fieldset disabled={!editable} className="form-grid" style={{ border: 0, padding: 0, margin: 0 }}>
          <Field label={L('Paid payroll')} required wide><select value={f.payroll} onChange={(e) => setF({ ...f, payroll: e.target.value, worker: '' })}>
            <option value="">{L('Choose…')}</option>{(payrolls.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.number} · {date(p.period_from)} – {date(p.period_to)}</option>)}</select></Field>
          <Field label={L('Kind')} required><select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as CorrectionKind, worker: '' })}>
            {(Object.keys(CORRECTION_KIND_LABELS) as CorrectionKind[]).map((k) => <option key={k} value={k}>{tx(CORRECTION_KIND_LABELS[k])}</option>)}</select></Field>
          <Field label={L('Worker')} required><select value={f.worker} onChange={(e) => setF({ ...f, worker: e.target.value })}>
            <option value="">{L('Choose…')}</option>{workers.map((id) => <option key={id} value={id}>{workerLabel(roster, id)}</option>)}</select></Field>
          {f.kind === 'supplementary' && <>
            <Field label={L('Day (optional)')} hint={L('Inside the payroll period')}><input type="date" value={f.day} min={pr?.period_from} max={pr?.period_to} onChange={(e) => setF({ ...f, day: e.target.value })} /></Field>
            <Field label={L('Days to pay')}><input type="number" min={0} step={0.5} value={f.days} onChange={(e) => setF({ ...f, days: e.target.value })} /></Field>
            <Field label={L('Overtime hours')}><input type="number" min={0} step={0.5} value={f.ot} onChange={(e) => setF({ ...f, ot: e.target.value })} /></Field>
          </>}
          <Field label={f.kind === 'recovery' ? L('Amount to recover (gross)') : L('Amount (gross)')} required={f.kind === 'recovery'}
            hint={f.kind === 'supplementary' ? (rate ? `${tx('Leave empty to use')} ${money(est)} (${tx('daily rate')} ${money(rate)})` : L('Leave empty to work it out from the daily rate')) : line ? `${tx('Paid gross on this payroll')}: ${money(line.gross)}` : undefined}>
            <input type="number" min={0} step={0.01} value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
          <Field label={L('Reason')} required wide><input value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} placeholder={L('e.g. Day missed on the time card of 12 Dec')} /></Field>
        </fieldset>
        {correction && <dl className="kv">
          <dt>{L('Gross')}</dt><dd>{money(correction.amount)}</dd><dt>{L('Tax (')}{num(correction.tax_pct, 0)} %)</dt><dd>{money(correction.tax)}</dd>
          <dt>{L('Net')}{' '}{correction.kind === 'recovery' ? L('to recover') : L('to pay')}</dt><dd><strong>{money(correction.net)}</strong></dd>
          {correction.settle_method && <><dt>{L('Settled')}</dt><dd>{tx(SETTLE_METHOD_LABELS[correction.settle_method])} {correction.settle_ref ?? ''} · {date(correction.settle_date)}</dd></>}
        </dl>}
        {canSettle && <Card title={L('Settlement')}><div className="form-grid">
          <Field label={L('How')} required><select value={settle.method} onChange={(e) => setSettle({ ...settle, method: e.target.value as SettleMethod })}>
            {(Object.keys(SETTLE_METHOD_LABELS) as SettleMethod[]).filter((m) => m !== 'next_payroll' || correction!.kind === 'recovery').map((m) => <option key={m} value={m}>{tx(SETTLE_METHOD_LABELS[m])}</option>)}</select></Field>
          <Field label={L('Date')} required><input type="date" value={settle.date} max={etToday()} onChange={(e) => setSettle({ ...settle, date: e.target.value })} /></Field>
          <Field label={L('Reference')} required={settle.method === 'bank_transfer' || settle.method === 'cheque'} wide><input value={settle.ref} onChange={(e) => setSettle({ ...settle, ref: e.target.value })} /></Field>
        </div></Card>}
        {correction && <p className="muted small-text">{L('Prepared by')}{' '}{lk.data?.person(correction.prepared_by)} · {dateTime(correction.created_at)}
          {correction.approved_by ? ` · ${correction.status === 'rejected' ? 'rejected' : 'approved'} by ${lk.data?.person(correction.approved_by)}` : ''}
          {correction.settled_by ? ` · ${tx('settled by')} ${lk.data?.person(correction.settled_by)}` : ''}</p>}
      </div>
      {modal && <ReasonModal title={`${modal === 'reject' ? 'Reject' : 'Cancel'} ${correction!.number}`} label={L('Why')} required={modal === 'reject'} danger={modal === 'reject'}
        onClose={() => setModal(null)}
        onSubmit={async (comment) => { await labourRpc('payroll_correction_action', { correction_id: correction!.id, action: modal, comment }); setModal(null); toast.success(`${correction!.number} ${modal === 'reject' ? 'rejected' : 'cancelled'}`); onDone(); }} />}
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Site administration requests
// ---------------------------------------------------------------------------
function Requests() {
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const q = useAsync(() => loadSiteRequests(projectId), [projectId], { key: 'site-requests' });
  const [status, setStatus] = useState<SiteRequestStatus | ''>('');
  const [cat, setCat] = useState<SiteRequestCategory | ''>('');
  const [open, setOpen] = useState<SiteAdminRequest | 'new' | null>(null);
  const t0 = etToday();
  const live = (q.data ?? []).filter((r) => ['open', 'approved', 'in_progress'].includes(r.status));
  const rows = (q.data ?? []).filter((r) => (!status || r.status === status) && (!cat || r.category === cat));
  return (
    <div className="stack">
      <div className="kpis">
        <Kpi label={L('To decide')} value={String(live.filter((r) => r.status === 'open').length)} />
        <Kpi label={L('Being handled')} value={String(live.filter((r) => r.status !== 'open').length)} />
        <Kpi label={L('Overdue')} value={String(live.filter((r) => r.needed_by && r.needed_by < t0).length)} status={live.some((r) => r.needed_by && r.needed_by < t0) ? 'warning' : undefined} />
      </div>
      <FilterBar right={<button className="primary" onClick={() => setOpen('new')}><Plus size={14} aria-hidden />{L('New request')}</button>}>
        <FilterSelect label={L('Status')} value={status} onChange={setStatus} options={(Object.keys(SITE_REQUEST_STATUS_LABELS) as SiteRequestStatus[]).map((s) => ({ value: s, label: tx(SITE_REQUEST_STATUS_LABELS[s]) }))} />
        <FilterSelect label={L('For')} value={cat} onChange={setCat} options={SITE_REQUEST_CATEGORIES.map((c) => ({ value: c, label: tx(SITE_REQUEST_CATEGORY_LABELS[c]) }))} />
      </FilterBar>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <Card flush>
        <DataTable rows={rows} rowKey={(r) => r.id} loading={!q.data} onRowClick={setOpen} exportName="site-requests" filtered={!!status || !!cat}
          empty={{ title: L('No site requests'), body: tx('Ask for transport, accommodation, welfare items or PPE — the coordinator decides and names who handles it.') }}
          columns={[
            { key: 'number', label: L('No.'), id: true },
            { key: 'category', label: L('For'), value: (r) => tx(SITE_REQUEST_CATEGORY_LABELS[r.category]) },
            { key: 'title', label: L('What'), render: (r) => <>{r.priority === 'urgent' && <Badge tone="danger" label={L('Urgent')} icon={null} />} {r.title}{r.qty ? ` × ${num(r.qty, 0)}` : ''}</> },
            { key: 'needed_by', label: L('Needed by'), value: (r) => r.needed_by ?? '', render: (r) => (r.needed_by ? <span className={r.needed_by < t0 && ['open', 'approved', 'in_progress'].includes(r.status) ? 'wf-bad' : ''}>{date(r.needed_by)}</span> : '—') },
            { key: 'owner', label: L('Handled by'), value: (r) => (r.owner_id ? lk.data?.person(r.owner_id) ?? '' : '') },
            { key: 'status', label: L('Status'), value: (r) => r.status, render: (r) => <Badge tone={REQUEST_TONE[r.status]} label={tx(SITE_REQUEST_STATUS_LABELS[r.status])} icon={null} /> },
            { key: 'by', label: L('Asked by'), value: (r) => lk.data?.person(r.requested_by) ?? '' },
          ]} />
      </Card>
      {open && <SiteRequestDrawer key={open === 'new' ? 'new' : open.id} request={open === 'new' ? null : open}
        onClose={() => setOpen(null)} onDone={() => { setOpen(null); q.reload(); }} />}
    </div>
  );
}

export function SiteRequestDrawer({ request, onClose, onDone }: { request: SiteAdminRequest | null; onClose: () => void; onDone: () => void }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const role = auth.profile?.role;
  const me = auth.profile?.id;
  const mgr = canLabour(role, 'request.decide');
  const editable = !request || (request.status === 'open' && (request.requested_by === me || mgr));
  const canDecide = !!request && request.status === 'open' && mgr && (request.requested_by !== me || role === 'admin');
  const handler = !!request && ['approved', 'in_progress'].includes(request.status) && (request.owner_id === me || mgr);
  const [f, setF] = useState({ category: (request?.category ?? 'ppe') as SiteRequestCategory, title: request?.title ?? '', details: request?.details ?? '',
    qty: request?.qty != null ? String(Number(request.qty)) : '', needed: request?.needed_by ?? '', urgent: request?.priority === 'urgent' });
  const [owner, setOwner] = useState(request?.owner_id ?? '');
  const [modal, setModal] = useState<'reject' | 'cancel' | 'done' | null>(null);
  const { busy, error, run } = useBusy();
  const staff = (lk.data?.profiles ?? []).filter((p) => p.is_active && !['client', 'architect', 'consultant', 'supervisor'].includes(p.role));
  const save = () => void run(async () => {
    const r = await labourRpc('save_site_request', { id: request?.id ?? crypto.randomUUID(), project_id: projectId, category: f.category, title: f.title,
      details: f.details || undefined, qty: f.qty ? Number(f.qty) : null, needed_by: f.needed || null, priority: f.urgent ? 'urgent' : 'normal' });
    toast.success(`${String(r.number)} ${tx('sent to the coordinator')}`); onDone();
  });
  const act = (action: 'approve' | 'start' | 'assign') => void run(async () => {
    await labourRpc('site_request_action', { request_id: request!.id, action, owner_id: owner || undefined });
    toast.success(`${request!.number} ${action === 'approve' ? 'approved' : action === 'start' ? 'in progress' : 'reassigned'}`); onDone();
  });
  return (
    <Drawer onClose={onClose} title={request ? `${request.number} · ${request.title}` : L('New site request')}
      subtitle={request ? <Badge tone={REQUEST_TONE[request.status]} label={tx(SITE_REQUEST_STATUS_LABELS[request.status])} icon={null} /> : L('Transport, accommodation, welfare or PPE for the site')}
      footer={<div className="row" style={{ flexWrap: 'wrap' }}>
        {editable && <button className="primary" disabled={busy || !f.title.trim()} onClick={save}>{busy && <span className="spinner" />}{request ? tx('Save') : L('Send request')}</button>}
        {canDecide && <><button className="primary" disabled={busy} onClick={() => act('approve')}><CheckCheck size={14} aria-hidden />{L('Approve')}</button>
          <button disabled={busy} onClick={() => setModal('reject')}>{L('Reject…')}</button></>}
        {handler && request!.status === 'approved' && <button disabled={busy} onClick={() => act('start')}>{L('Start')}</button>}
        {handler && <button className="primary" disabled={busy} onClick={() => setModal('done')}>{L('Mark done…')}</button>}
        {mgr && request && ['approved', 'in_progress'].includes(request.status) && owner && owner !== request.owner_id && <button disabled={busy} onClick={() => act('assign')}>{L('Reassign')}</button>}
        {editable && request && <button className="ghost" disabled={busy} onClick={() => setModal('cancel')}>{L('Cancel request…')}</button>}
      </div>}>
      <div className="stack">
        <ErrorBanner error={error} />
        {request?.decision_comment && <Banner tone="info">“{request.decision_comment}”</Banner>}
        {request?.done_note && <Banner tone="ok">{L('Done: “')}{request.done_note}”</Banner>}
        <fieldset disabled={!editable} className="form-grid" style={{ border: 0, padding: 0, margin: 0 }}>
          <Field label={L('For')} required><select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value as SiteRequestCategory })}>
            {SITE_REQUEST_CATEGORIES.map((c) => <option key={c} value={c}>{tx(SITE_REQUEST_CATEGORY_LABELS[c])}</option>)}</select></Field>
          <Field label={L('Needed by')}><input type="date" value={f.needed} min={etToday()} onChange={(e) => setF({ ...f, needed: e.target.value })} /></Field>
          <Field label={L('What is needed')} required wide><input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder={L('e.g. Safety boots size 42')} /></Field>
          <Field label={L('Quantity')}><input type="number" min={0} value={f.qty} onChange={(e) => setF({ ...f, qty: e.target.value })} /></Field>
          <Field label={L('Urgent')} check><input type="checkbox" checked={f.urgent} onChange={(e) => setF({ ...f, urgent: e.target.checked })} /></Field>
          <Field label={L('Details')} wide><textarea rows={3} value={f.details} onChange={(e) => setF({ ...f, details: e.target.value })} /></Field>
        </fieldset>
        {(canDecide || (mgr && request && ['approved', 'in_progress'].includes(request.status))) && (
          <Field label={L('Who handles it')} hint={L('Defaults to you when you approve')}><select value={owner} onChange={(e) => setOwner(e.target.value)}>
            <option value="">—</option>{staff.map((p) => <option key={p.id} value={p.id}>{p.full_name ?? p.email}</option>)}</select></Field>)}
        {request && <p className="muted small-text">{L('Asked by')}{' '}{lk.data?.person(request.requested_by)} · {dateTime(request.created_at)}
          {request.owner_id ? ` · ${tx('handled by')} ${lk.data?.person(request.owner_id)}` : ''}{request.done_at ? ` · ${tx('done')} ${dateTime(request.done_at)}` : ''}</p>}
      </div>
      {modal && <ReasonModal title={`${modal === 'reject' ? 'Reject' : modal === 'cancel' ? 'Cancel' : 'Close'} ${request!.number}`}
        label={modal === 'done' ? L('What was done (optional)') : tx('Why')} required={modal === 'reject'} danger={modal === 'reject'} onClose={() => setModal(null)}
        onSubmit={async (comment) => { await labourRpc('site_request_action', { request_id: request!.id, action: modal, comment }); setModal(null); toast.success(`${request!.number} ${modal === 'done' ? 'done' : modal === 'reject' ? 'rejected' : 'cancelled'}`); onDone(); }} />}
    </Drawer>
  );
}


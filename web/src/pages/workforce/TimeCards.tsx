// /time-cards — crew time cards: recorded on site (phone, offline) or here, approved by the office, then loaded into
// the payroll attendance. Shows GPS outside the site and workers not checked at the gate (ghost-worker controls),
// crews, and crew man-days per task. Migration 20261223000040_workforce.sql.
import { useMemo, useState } from 'react';
import { CheckCheck, MapPinOff, Plus, ShieldQuestion } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { date, dateTime, num } from '../../lib/format';
import {
  SITE_STATUS_LABELS, TIME_CARD_STATUS_LABELS, canWorkforce, rosterStatus, type RosterWorker, type TimeCardStatus,
} from '../../lib/contract-workforce';
import { Attachments } from '../../components/Attachments';
import {
  Badge, Banner, Card, DataTable, Drawer, Empty, ErrorBanner, Field, FilterBar, FilterSelect, Kpi, Page, ReasonModal, Tabs, toast, useBusy, useHashTab, type Tone,
} from '../../components/ui';
import {
  addDays, etToday, loadCrews, loadRoster, loadScansOn, loadTaskCrewDays, loadTaskOptions, loadTimeCards, wfRpc,
  type CrewWithMembers, type TaskOpt, type TimeCardWithLines,
} from '../../components/workforce/data';
import { SITE_TONE } from './Workers';
import '../../components/workforce/workforce.css';

import { L, L as tx } from '../../lib/i18n';
const TABS = ['cards', 'crews', 'productivity'] as const;
export const TC_TONE: Record<TimeCardStatus, Tone> = { submitted: 'warning', approved: 'success', returned: 'danger' };

export function TimeCards() {
  const auth = useAuth();
  const projectId = useProjectId();
  const role = auth.profile?.role;
  const [tab, setTab] = useHashTab(TABS, 'cards');
  const roster = useAsync(() => loadRoster(projectId), [projectId], { key: 'worker-roster' });
  const crews = useAsync(() => loadCrews(projectId), [projectId], { key: 'crews' });
  const tasks = useAsync(() => loadTaskOptions(projectId), [projectId], { key: 'task-options', staleTime: 5 * 60_000 });
  if (!canWorkforce(role, 'register.view')) return <Page title={L('Time cards')}><Empty title={L('No access')}>{L('Time cards are for site and office staff.')}</Empty></Page>;
  return (
    <Page title={L('Time cards')} subtitle={L('Who worked today, crew by crew — approved cards fill the payroll attendance without typing it again')}>
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'cards', label: L('Time cards') }, { key: 'crews', label: L('Crews') }, { key: 'productivity', label: L('Man-days by task') }]} />
      <div className="mt-3">
        <ErrorBanner error={roster.error ?? crews.error} onRetry={() => { roster.reload(); crews.reload(); }} />
        {tab === 'crews' ? <Crews crews={crews.data} roster={roster.data ?? []} tasks={tasks.data ?? []} reload={crews.reload} />
          : tab === 'productivity' ? <Productivity tasks={tasks.data ?? []} />
          : <Cards roster={roster.data ?? []} crews={crews.data ?? []} tasks={tasks.data ?? []} />}
      </div>
    </Page>
  );
}

function Cards({ roster, crews, tasks }: { roster: RosterWorker[]; crews: CrewWithMembers[]; tasks: TaskOpt[] }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const [from, setFrom] = useState(addDays(etToday(), -6));
  const [to, setTo] = useState(etToday());
  const [status, setStatus] = useState<TimeCardStatus | ''>('');
  const q = useAsync(() => loadTimeCards(projectId, from, to), [projectId, from, to], { key: 'time-cards' });
  const [open, setOpen] = useState<TimeCardWithLines | 'new' | null>(null);
  const rows = (q.data ?? []).filter((c) => !status || c.status === status);
  const crewName = (id: string | null) => crews.find((c) => c.id === id)?.name ?? 'No crew';
  const taskName = (id: string | null) => { const t = tasks.find((x) => x.id === id); return t ? `${t.wbs ? `${t.wbs} ` : ''}${t.name}` : '—'; };
  const today = (q.data ?? []).filter((c) => c.work_date === etToday());
  return (
    <div className="stack">
      <div className="kpis">
        <Kpi label={L('To approve')} value={String((q.data ?? []).filter((c) => c.status === 'submitted').length)} />
        <Kpi label={L('Workers today')} value={String(today.reduce((s, c) => s + c.workers, 0))} />
        <Kpi label={L('Man-days in period')} value={num((q.data ?? []).reduce((s, c) => s + Number(c.man_days), 0), 1)} />
        <Kpi label={L('Recorded off site')} value={String((q.data ?? []).filter((c) => c.gps_outside).length)} status={(q.data ?? []).some((c) => c.gps_outside) ? 'warning' : undefined} />
      </div>
      <FilterBar right={canWorkforce(auth.profile?.role, 'timecard.record') ? <button className="primary" onClick={() => setOpen('new')}><Plus size={14} aria-hidden />{L('New time card')}</button> : undefined}>
        <Field label={L('From')}><input type="date" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} /></Field>
        <Field label={L('To')}><input type="date" value={to} min={from} max={etToday()} onChange={(e) => e.target.value && setTo(e.target.value)} /></Field>
        <FilterSelect label={L('Status')} value={status} onChange={setStatus} options={(['submitted', 'approved', 'returned'] as TimeCardStatus[]).map((s) => ({ value: s, label: tx(TIME_CARD_STATUS_LABELS[s]) }))} />
      </FilterBar>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <Card flush>
        <DataTable rows={rows} rowKey={(r) => r.id} loading={!q.data} onRowClick={setOpen} exportName="time-cards" filtered={!!status}
          empty={{ title: L('No time cards in this period'), body: tx('Site engineers record crew time cards on the phone (Safety & plant → Crew time cards), even offline.') }}
          columns={[
            { key: 'number', label: L('Card'), id: true },
            { key: 'work_date', label: L('Day'), render: (r) => date(r.work_date) },
            { key: 'crew', label: L('Crew'), value: (r) => crewName(r.crew_id) },
            { key: 'task', label: L('Task'), value: (r) => taskName(r.task_id) },
            { key: 'workers', label: L('Workers'), align: 'right' },
            { key: 'man_days', label: L('Man-days'), align: 'right', value: (r) => Number(r.man_days), render: (r) => num(r.man_days, 1) },
            { key: 'ot_hours', label: L('OT h'), align: 'right', value: (r) => Number(r.ot_hours), render: (r) => (Number(r.ot_hours) ? num(r.ot_hours, 1) : '—') },
            { key: 'gps', label: 'GPS', value: (r) => (r.gps_outside ? 'outside' : r.gps_lat ? 'on site' : 'none'),
              render: (r) => (r.gps_outside ? <span className="wf-flag"><MapPinOff size={14} aria-hidden />{L('Off site')}</span> : r.gps_lat ? 'On site' : <span className="muted">{L('No GPS')}</span>) },
            { key: 'status', label: L('Status'), value: (r) => r.status, render: (r) => <Badge tone={TC_TONE[r.status]} label={tx(TIME_CARD_STATUS_LABELS[r.status])} icon={null} /> },
            { key: 'by', label: L('Recorded by'), value: (r) => lk.data?.person(r.recorded_by) ?? '' },
          ]} />
      </Card>
      {open && <CardDrawer key={open === 'new' ? 'new' : open.id} card={open === 'new' ? null : open} roster={roster} crews={crews} tasks={tasks}
        onClose={() => setOpen(null)} onDone={() => { setOpen(null); q.reload(); }} />}
    </div>
  );
}

function CardDrawer({ card, roster, crews, tasks, onClose, onDone }: {
  card: TimeCardWithLines | null; roster: RosterWorker[]; crews: CrewWithMembers[]; tasks: TaskOpt[]; onClose: () => void; onDone: () => void;
}) {
  const auth = useAuth();
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const role = auth.profile?.role;
  const mine = !card || card.recorded_by === auth.profile?.id;
  const editable = canWorkforce(role, 'timecard.record') && (!card || (card.status !== 'approved' && (mine || canWorkforce(role, 'timecard.approve'))));
  const canApprove = !!card && card.status === 'submitted' && canWorkforce(role, 'timecard.approve') && (card.recorded_by !== auth.profile?.id || role === 'admin');
  const [day, setDay] = useState(card?.work_date ?? etToday());
  const [crewId, setCrewId] = useState(card?.crew_id ?? '');
  const [taskId, setTaskId] = useState(card?.task_id ?? '');
  const [note, setNote] = useState(card?.note ?? '');
  const [sel, setSel] = useState<Record<string, { day: 0.5 | 1; ot: string }>>(() =>
    Object.fromEntries((card?.lines ?? []).map((l) => [l.worker_id, { day: Number(l.day_value) as 0.5 | 1, ot: Number(l.ot_hours) ? String(Number(l.ot_hours)) : '' }])));
  const [ret, setRet] = useState(false);
  const scans = useAsync(() => loadScansOn(projectId, day), [projectId, day], { key: 'gate-scans-day' });
  const scanned = new Set((scans.data ?? []).map((s) => s.worker_id));
  const { busy, error, run } = useBusy();
  const crew = crews.find((c) => c.id === crewId);
  const pickCrew = (id: string) => {
    setCrewId(id);
    const c = crews.find((x) => x.id === id);
    if (c) {
      if (!taskId && c.default_task_id) setTaskId(c.default_task_id);
      if (!Object.keys(sel).length) setSel(Object.fromEntries(c.members.filter((m) => roster.some((w) => w.id === m && rosterStatus(w, day) === 'allowed')).map((m) => [m, { day: 1, ot: '' }])));
    }
  };
  const listed = useMemo(() => {
    const ids = new Set([...(crew?.members ?? []), ...Object.keys(sel)]);
    const rows = roster.filter((w) => w.status === 'active' || ids.has(w.id));
    return rows.sort((a, b) => Number(ids.has(b.id)) - Number(ids.has(a.id)) || (a.badge_no ?? '').localeCompare(b.badge_no ?? ''));
  }, [roster, crew, sel]);
  const save = () => void run(async () => {
    const r = await wfRpc('save_time_card', { id: card?.id ?? crypto.randomUUID(), project_id: projectId, crew_id: crewId || null, work_date: day, task_id: taskId || null,
      note: note || undefined, lines: Object.entries(sel).map(([worker_id, v]) => ({ worker_id, day_value: v.day, ot_hours: Number(v.ot || 0) })) });
    toast.success(`${String(r.number)} ${tx('sent for approval')}`); onDone();
  });
  const approve = () => void run(async () => { await wfRpc('time_card_action', { time_card_id: card!.id, action: 'approve' }); toast.success(`${card!.number} ${tx('approved')}`); onDone(); });
  const workerOf = (id: string) => roster.find((w) => w.id === id);
  const manDays = Object.values(sel).reduce((s, v) => s + v.day, 0);
  return (
    <Drawer size="lg" onClose={onClose} title={card ? `${card.number} · ${date(card.work_date)}` : L('New time card')}
      subtitle={card ? <Badge tone={TC_TONE[card.status]} label={tx(TIME_CARD_STATUS_LABELS[card.status])} icon={null} /> : L('Tick who worked; half day or full day, overtime hours')}
      footer={<div className="row" style={{ flexWrap: 'wrap' }}>
        {editable && <button className="primary" disabled={busy || !Object.keys(sel).length} onClick={save}>{busy && <span className="spinner" />}{card ? L('Save & resubmit') : L('Submit for approval')}</button>}
        {canApprove && <><button className="primary" disabled={busy} onClick={approve}><CheckCheck size={14} aria-hidden />{L('Approve')}</button>
          <button disabled={busy} onClick={() => setRet(true)}>{L('Return…')}</button></>}
        <span className="muted small-text">{Object.keys(sel).length}{' '}{L('workers ·')}{' '}{num(manDays, 1)} man-days</span>
      </div>}>
      <div className="stack">
        <ErrorBanner error={error} />
        {card?.return_comment && <Banner tone="warn">{L('Returned: “')}{card.return_comment}”</Banner>}
        {card?.gps_outside && <Banner tone="warn">{L('Recorded')}{' '}{card.gps_lat != null ? <a href={`https://www.openstreetmap.org/?mlat=${card.gps_lat}&mlon=${card.gps_lng}#map=17/${card.gps_lat}/${card.gps_lng}`} target="_blank" rel="noreferrer noopener">{L('outside the site boundary')}</a> : L('outside the site')}{' '}{L('— check with the recorder before approving.')}</Banner>}
        <fieldset disabled={!editable} className="form-grid" style={{ border: 0, padding: 0, margin: 0 }}>
          <Field label={L('Day')} required><input type="date" value={day} max={etToday()} min={addDays(etToday(), -7)} onChange={(e) => e.target.value && setDay(e.target.value)} /></Field>
          <Field label={L('Crew')}><select value={crewId} onChange={(e) => pickCrew(e.target.value)}>
            <option value="">{L('No crew (individual workers)')}</option>{crews.filter((c) => c.is_active || c.id === crewId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
          <Field label={L('Task')} wide><select value={taskId} onChange={(e) => setTaskId(e.target.value)}>
            <option value="">—</option>{tasks.map((t) => <option key={t.id} value={t.id}>{t.wbs ? `${t.wbs} ` : ''}{t.name}</option>)}</select></Field>
          <Field label={L('Note')} wide><input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
        </fieldset>
        <Card title={L('Workers')} sub={editable ? L('Only workers allowed on site can be ticked (inducted, with the certificates their trade needs).') : undefined} flush>
          <div className="table-wrap"><div className="table-scroll" style={{ maxHeight: '50vh' }}><table className="wf-lines">
            <thead><tr><th /><th>{L('Badge')}</th><th>{L('Name')}</th><th>{L('Trade')}</th><th>{L('Day')}</th><th className="right">{L('OT h')}</th><th>{L('Gate')}</th></tr></thead>
            <tbody>
              {(editable ? listed : (card?.lines ?? []).map((l) => workerOf(l.worker_id)).filter(Boolean) as RosterWorker[]).map((w) => {
                const s = rosterStatus(w, day);
                const v = sel[w.id];
                return (
                  <tr key={w.id}>
                    <td><input type="checkbox" aria-label={`${w.full_name} ${tx('worked')}`} disabled={!editable || (s !== 'allowed' && !v)} checked={!!v}
                      onChange={(e) => setSel((x) => { const n = { ...x }; if (e.target.checked) n[w.id] = { day: 1, ot: '' }; else delete n[w.id]; return n; })} /></td>
                    <td>{w.badge_no}</td>
                    <td>{w.full_name}{s !== 'allowed' && <> <Badge tone={SITE_TONE[s]} label={tx(SITE_STATUS_LABELS[s])} icon={null} /></>}</td>
                    <td>{w.trade_name ?? ''}</td>
                    <td>{v ? <select value={v.day} disabled={!editable} onChange={(e) => setSel({ ...sel, [w.id]: { ...v, day: Number(e.target.value) as 0.5 | 1 } })}>
                      <option value={1}>{L('Full')}</option><option value={0.5}>{L('Half')}</option></select> : ''}</td>
                    <td className="num">{v ? <input type="number" min={0} max={12} step={0.5} style={{ width: 64 }} disabled={!editable} value={v.ot}
                      onChange={(e) => setSel({ ...sel, [w.id]: { ...v, ot: e.target.value } })} /> : ''}</td>
                    <td>{v && (scanned.has(w.id) ? <span className="muted">{L('Checked')}</span> : <span className="wf-flag" title={L('Not checked at the gate that day')}><ShieldQuestion size={14} aria-hidden />{L('Not seen')}</span>)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table></div></div>
        </Card>
        {card && <Card title={L('Crew photo & sheet')}><Attachments entityType="time_card" entityId={card.id} canAdd={editable} kinds={['photo', 'document']} emptyText={L('No photo attached.')} /></Card>}
        {card && <p className="muted small-text">{L('Recorded by')}{' '}{lk.data?.person(card.recorded_by)} · {dateTime(card.captured_at ?? card.created_at)}
          {card.approved_by ? ` · ${tx('approved by')} ${lk.data?.person(card.approved_by)} ${dateTime(card.approved_at)}` : ''}</p>}
      </div>
      {ret && <ReasonModal title={`${tx('Return')} ${card!.number}`} label={L('What needs correcting')} onClose={() => setRet(false)}
        onSubmit={async (comment) => { await wfRpc('time_card_action', { time_card_id: card!.id, action: 'return', comment }); setRet(false); toast.success(L('Returned to the recorder')); onDone(); }} />}
    </Drawer>
  );
}

function Crews({ crews, roster, tasks, reload }: { crews?: CrewWithMembers[]; roster: RosterWorker[]; tasks: TaskOpt[]; reload: () => void }) {
  const auth = useAuth();
  const edit = canWorkforce(auth.profile?.role, 'timecard.record');
  const [open, setOpen] = useState<CrewWithMembers | 'new' | null>(null);
  const name = (id: string | null) => roster.find((w) => w.id === id)?.full_name ?? '—';
  return (
    <Card flush title={L('Crews')} actions={edit ? <button className="primary small" onClick={() => setOpen('new')}><Plus size={14} aria-hidden />{L('New crew')}</button> : undefined}>
      <DataTable rows={crews ?? []} rowKey={(r) => r.id} loading={!crews} onRowClick={edit ? setOpen : undefined} exportName="crews"
        empty={{ title: L('No crews yet'), body: tx('A crew (e.g. "Block crew A") lets the foreman tick the usual workers in seconds.') }}
        columns={[
          { key: 'name', label: L('Crew'), id: true },
          { key: 'leader', label: L('Leader'), value: (r) => name(r.leader_worker_id) },
          { key: 'members', label: L('Members'), align: 'right', value: (r) => r.members.length },
          { key: 'task', label: L('Usual task'), value: (r) => tasks.find((t) => t.id === r.default_task_id)?.name ?? '—' },
          { key: 'is_active', label: L('Active'), value: (r) => (r.is_active ? 'Yes' : 'No') },
        ]} />
      {open && <CrewDrawer crew={open === 'new' ? null : open} roster={roster} tasks={tasks} onClose={() => setOpen(null)} onDone={() => { setOpen(null); reload(); }} />}
    </Card>
  );
}

function CrewDrawer({ crew, roster, tasks, onClose, onDone }: { crew: CrewWithMembers | null; roster: RosterWorker[]; tasks: TaskOpt[]; onClose: () => void; onDone: () => void }) {
  const projectId = useProjectId();
  const [f, setF] = useState({ name: crew?.name ?? '', leader: crew?.leader_worker_id ?? '', task: crew?.default_task_id ?? '', active: crew?.is_active ?? true });
  const [members, setMembers] = useState<string[]>(crew?.members ?? []);
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    await wfRpc('save_crew', { id: crew?.id ?? crypto.randomUUID(), project_id: projectId, name: f.name, leader_worker_id: f.leader || null, default_task_id: f.task || null,
      is_active: f.active, member_ids: members });
    toast.success(L('Crew saved')); onDone();
  });
  const active = roster.filter((w) => w.status === 'active' || members.includes(w.id));
  return (
    <Drawer onClose={onClose} title={crew ? crew.name : L('New crew')} footer={<button className="primary" disabled={busy || !f.name.trim()} onClick={save}>{busy && <span className="spinner" />}{L('Save crew')}</button>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={L('Name')} required><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={L('Block crew A')} /></Field>
        <Field label={L('Leader')}><select value={f.leader} onChange={(e) => setF({ ...f, leader: e.target.value })}><option value="">—</option>
          {active.map((w) => <option key={w.id} value={w.id}>{w.badge_no} · {w.full_name}</option>)}</select></Field>
        <Field label={L('Usual task')} wide><select value={f.task} onChange={(e) => setF({ ...f, task: e.target.value })}><option value="">—</option>
          {tasks.map((t) => <option key={t.id} value={t.id}>{t.wbs ? `${t.wbs} ` : ''}{t.name}</option>)}</select></Field>
        <Field label={L('Active')} check><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /></Field>
      </div>
      <h3>{L('Members (')}{members.length})</h3>
      <div className="check-list">
        {active.map((w) => <label key={w.id}><input type="checkbox" checked={members.includes(w.id)}
          onChange={(e) => setMembers(e.target.checked ? [...members, w.id] : members.filter((m) => m !== w.id))} />{w.badge_no} · {w.full_name} <span className="muted">{w.trade_name}</span></label>)}
      </div>
    </Drawer>
  );
}

function Productivity({ tasks }: { tasks: TaskOpt[] }) {
  const projectId = useProjectId();
  const [from, setFrom] = useState(addDays(etToday(), -27));
  const [to, setTo] = useState(etToday());
  const q = useAsync(() => loadTaskCrewDays(projectId, from, to), [projectId, from, to], { key: 'task-crew-days' });
  const byTask = useMemo(() => {
    const m = new Map<string, { task_id: string; days: number; man_days: number; ot: number; peak: number }>();
    for (const r of q.data ?? []) {
      const x = m.get(r.task_id) ?? { task_id: r.task_id, days: 0, man_days: 0, ot: 0, peak: 0 };
      x.days += 1; x.man_days += Number(r.man_days); x.ot += Number(r.ot_hours); x.peak = Math.max(x.peak, r.workers);
      m.set(r.task_id, x);
    }
    return [...m.values()].sort((a, b) => b.man_days - a.man_days);
  }, [q.data]);
  const task = (id: string) => { const t = tasks.find((x) => x.id === id); return t ? `${t.wbs ? `${t.wbs} ` : ''}${t.name}` : id; };
  return (
    <div className="stack">
      <FilterBar>
        <Field label={L('From')}><input type="date" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} /></Field>
        <Field label={L('To')}><input type="date" value={to} min={from} max={etToday()} onChange={(e) => e.target.value && setTo(e.target.value)} /></Field>
      </FilterBar>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <Card flush title={L('Crew man-days by task')} sub={L('From time cards (approved and waiting). Compare with the quantities reported in daily progress for output per man-day.')}>
        <DataTable rows={byTask} rowKey={(r) => r.task_id} loading={!q.data} exportName="man-days-by-task"
          empty={{ title: L('No crew time on tasks'), body: tx('Pick the task on time cards to see where the labour goes.') }}
          columns={[
            { key: 'task', label: L('Task'), value: (r) => task(r.task_id) },
            { key: 'days', label: L('Days worked'), align: 'right' },
            { key: 'man_days', label: L('Man-days'), align: 'right', render: (r) => num(r.man_days, 1) },
            { key: 'avg', label: L('Avg crew'), align: 'right', value: (r) => r.man_days / r.days, render: (r) => num(r.man_days / r.days, 1) },
            { key: 'peak', label: L('Largest crew'), align: 'right' },
            { key: 'ot', label: L('OT hours'), align: 'right', render: (r) => num(r.ot, 1) },
          ]} />
      </Card>
    </div>
  );
}

// Stop-work register (20261230000040_safety.sql): anyone raises a stop on the whole site, a block, level, zone, element or
// schedule task. It takes effect at once; anyone may ask to lift it; the safety officer / coordinator / manager lifts it.
import { useState } from 'react';
import { OctagonX } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import type { Lookups } from '../../lib/hooks';
import { dateTime } from '../../lib/format';
import {
  STOP_CATEGORY_LABELS, STOP_SCOPE_LABELS, STOP_STATUS_LABELS, canSafety, stopInForce,
  type StopCategory, type StopScope, type StopWorkOrder,
} from '../../lib/contract-safety';
import { Attachments } from '../Attachments';
import { Badge, Banner, Card, DataTable, Drawer, ErrorBanner, Field, toast, useBusy, type Tone } from '../ui';
import { safetyRpc, stopTarget, type TaskOption } from './data';

import { L as tx } from '../../lib/i18n';
export const STOP_TONE: Record<StopWorkOrder['status'], Tone> = { active: 'danger', lift_requested: 'warning', lifted: 'success', cancelled: 'neutral' };

/** Red band listing every stop in force — shown on top of the safety page. */
export function StopsInForce({ rows, L, tasks, onOpen }: { rows: StopWorkOrder[]; L: Lookups; tasks: TaskOption[]; onOpen: (s: StopWorkOrder) => void }) {
  const live = rows.filter(stopInForce);
  if (!live.length) return null;
  return (
    <div className="safety-stop-band" role="alert">
      <OctagonX size={22} aria-hidden />
      <div className="grow">
        <strong>{live.length === 1 ? tx("Work is stopped") : `${live.length} ${tx("stop-work orders in force")}`}</strong>
        <ul>
          {live.map((s) => (
            <li key={s.id}>
              <button type="button" className="link-btn" onClick={() => onOpen(s)}>{s.number}</button>{' '}
              {stopTarget(s, L, tasks)}{s.location_text ? ` (${s.location_text})` : ''} — {s.reason}
              {s.status === 'lift_requested' && <> · <em>{tx("lift requested")}</em></>}
            </li>
          ))}
        </ul>
        <span className="small-text">{tx("No progress, material issues or permits on these areas until a safety officer, the coordinator or the manager lifts the stop.")}</span>
      </div>
    </div>
  );
}

export function StopWorkList({ rows, error, reload, L, tasks, hse, onNew, onOpen }: {
  rows?: StopWorkOrder[]; error: string | null | undefined; reload: () => void; L: Lookups; tasks: TaskOption[]; hse: boolean;
  onNew: () => void; onOpen: (s: StopWorkOrder) => void;
}) {
  const auth = useAuth();
  return (
    <Card flush title={tx("Stop-work orders")} sub={hse ? tx("You can lift stops on this project") : tx("Anyone can stop unsafe work with the red button above — it takes effect straight away")}>
      <ErrorBanner error={error} onRetry={reload} />
      <DataTable rows={rows ?? []} rowKey={(r) => r.id} loading={!rows} onRowClick={onOpen} exportName="stop-work-orders"
        empty={{ title: tx("No stop-work orders"), body: tx("If you see danger, press Stop work. Progress and material issues on that area are blocked until the safety officer lifts it."), action: canSafety(auth.profile?.role, 'stop.raise') ? <button className="danger" onClick={onNew}><OctagonX size={14} aria-hidden />{tx("Stop work")}</button> : undefined }}
        columns={[
          { key: 'number', label: tx("No."), id: true },
          { key: 'raised_at', label: tx("Raised"), value: (r) => r.raised_at, render: (r) => dateTime(r.raised_at) },
          { key: 'where', label: tx("Stopped"), value: (r) => stopTarget(r, L, tasks), render: (r) => <>{stopTarget(r, L, tasks)}{r.location_text ? <span className="muted"> · {r.location_text}</span> : null}</> },
          { key: 'reason', label: tx("Why"), render: (r) => <span title={r.reason}>{r.reason.slice(0, 80)}</span> },
          { key: 'status', label: tx("Status"), value: (r) => r.status, render: (r) => <Badge tone={STOP_TONE[r.status]} label={tx(STOP_STATUS_LABELS[r.status])} icon={null} /> },
          { key: 'by', label: tx("Raised by"), value: (r) => L.person(r.raised_by) },
        ]} />
    </Card>
  );
}

export function RaiseStopDrawer({ L, tasks, onClose, onSaved }: { L: Lookups; tasks: TaskOption[]; onClose: () => void; onSaved: () => void }) {
  const projectId = useProjectId();
  const [id] = useState(() => crypto.randomUUID());
  const [f, setF] = useState({
    scope: 'element' as StopScope, block_id: '', level_id: '', zone_id: '', element_id: '', task_id: '', location_text: '',
    category: 'unsafe_condition' as StopCategory, reason: '', restart_conditions: '',
  });
  const { busy, error, run } = useBusy();
  const target = { project: 'x', block: f.block_id, level: f.level_id, zone: f.zone_id, element: f.element_id, task: f.task_id }[f.scope];
  const save = () => void run(async () => {
    const r = await safetyRpc('raise_stop_work', {
      id, project_id: projectId, scope: f.scope, block_id: f.block_id || undefined, level_id: f.level_id || undefined, zone_id: f.zone_id || undefined,
      element_id: f.element_id || undefined, task_id: f.task_id || undefined, location_text: f.location_text || undefined, category: f.category,
      reason: f.reason, restart_conditions: f.restart_conditions || undefined,
    });
    toast.success(`${String(r.number)} — ${tx("work is stopped and the site team is alerted")}`);
    onSaved();
  });
  return (
    <Drawer onClose={onClose} title={tx("Stop work")} subtitle={tx("Takes effect straight away. Make the area safe and keep people out.")}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={tx("What to stop")} required>
          <select value={f.scope} onChange={(e) => setF({ ...f, scope: e.target.value as StopScope })}>
            {(Object.keys(STOP_SCOPE_LABELS) as StopScope[]).map((k) => <option key={k} value={k}>{tx(STOP_SCOPE_LABELS[k])}</option>)}
          </select>
        </Field>
        {f.scope === 'block' && <Field label={tx("Block")} required><select value={f.block_id} onChange={(e) => setF({ ...f, block_id: e.target.value })}>
          <option value="">{tx("Choose…")}</option>{L.blocks.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}</select></Field>}
        {f.scope === 'level' && <Field label={tx("Level")} required><select value={f.level_id} onChange={(e) => setF({ ...f, level_id: e.target.value })}>
          <option value="">{tx("Choose…")}</option>{L.levels.map((l) => <option key={l.id} value={l.id}>{L.block(l.block_id)} · {l.name || l.code}</option>)}</select></Field>}
        {f.scope === 'zone' && <Field label={tx("Zone")} required><select value={f.zone_id} onChange={(e) => setF({ ...f, zone_id: e.target.value })}>
          <option value="">{tx("Choose…")}</option>{L.zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}</select></Field>}
        {f.scope === 'element' && <Field label={tx("Element")} required><select value={f.element_id} onChange={(e) => setF({ ...f, element_id: e.target.value })}>
          <option value="">{tx("Choose…")}</option>{L.elements.map((x) => <option key={x.id} value={x.id}>{L.element(x.id)}</option>)}</select></Field>}
        {f.scope === 'task' && <Field label={tx("Schedule task")} required><select value={f.task_id} onChange={(e) => setF({ ...f, task_id: e.target.value })}>
          <option value="">{tx("Choose…")}</option>{tasks.map((t) => <option key={t.id} value={t.id}>{t.wbs ? `${t.wbs} · ` : ''}{t.name}</option>)}</select></Field>}
        <Field label={tx("Exact place")}><input value={f.location_text} onChange={(e) => setF({ ...f, location_text: e.target.value })} placeholder={tx("Grid, stair, east edge…")} /></Field>
        <Field label={tx("Type")}>
          <select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value as StopCategory })}>
            {(Object.keys(STOP_CATEGORY_LABELS) as StopCategory[]).map((k) => <option key={k} value={k}>{tx(STOP_CATEGORY_LABELS[k])}</option>)}
          </select>
        </Field>
        <Field label={tx("Why work must stop")} required wide><textarea rows={3} value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} placeholder={tx("e.g. No edge protection on the slab edge")} /></Field>
        <Field label={tx("What must be done before restart")} wide><input value={f.restart_conditions} onChange={(e) => setF({ ...f, restart_conditions: e.target.value })} placeholder={tx("e.g. Guard rails all round, checked by the safety officer")} /></Field>
      </div>
      {f.scope === 'project' && <Banner tone="warn">{tx("This stops all progress, material issues and permits on the whole site.")}</Banner>}
      <div className="row mt-2">
        <button className="danger" disabled={busy || !f.reason.trim() || !target} onClick={save}>{busy && <span className="spinner" />}{tx("Stop work now")}</button>
      </div>
      <p className="muted small-text">{tx("Add photos after saving.")}</p>
    </Drawer>
  );
}

export function StopDrawer({ stop, L, tasks, hse, onClose, onSaved }: {
  stop: StopWorkOrder; L: Lookups; tasks: TaskOption[]; hse: boolean; onClose: () => void; onSaved: () => void;
}) {
  const projectId = useProjectId();
  const [note, setNote] = useState('');
  const { busy, error, run } = useBusy();
  const live = stopInForce(stop);
  const act = (action: 'request_lift' | 'lift' | 'decline' | 'cancel') => void run(async () => {
    await safetyRpc('stop_work_action', { stop_id: stop.id, action, note });
    toast.success({ request_lift: tx("Lifting requested — the safety officer is notified"), lift: tx("Stop lifted — work may restart"), decline: tx("The stop stays in force"), cancel: tx("Stop cancelled") }[action]);
    onSaved();
  });
  return (
    <Drawer size="lg" onClose={onClose} title={`${stop.number} · ${stopTarget(stop, L, tasks)}`}
      subtitle={<Badge tone={STOP_TONE[stop.status]} label={tx(STOP_STATUS_LABELS[stop.status])} icon={null} />}>
      <ErrorBanner error={error} />
      <dl className="kv">
        <dt>{tx("Stopped")}</dt><dd>{stopTarget(stop, L, tasks)}{stop.location_text ? ` · ${stop.location_text}` : ''}</dd>
        <dt>{tx("Why")}</dt><dd>{stop.reason}</dd>
        <dt>{tx("Type")}</dt><dd>{tx(STOP_CATEGORY_LABELS[stop.category])}</dd>
        {stop.restart_conditions && <><dt>{tx("Before restart")}</dt><dd>{stop.restart_conditions}</dd></>}
        <dt>{tx("Raised")}</dt><dd>{dateTime(stop.raised_at)} by {L.person(stop.raised_by)}</dd>
        {stop.lift_requested_at && <><dt>{tx("Lift requested")}</dt><dd>{dateTime(stop.lift_requested_at)} by {L.person(stop.lift_requested_by)} — {stop.lift_request_note}</dd></>}
        {stop.decided_note && <><dt>{tx("Last decision")}</dt><dd>{stop.decided_note}</dd></>}
        {stop.lifted_at && <><dt>{stop.status === 'cancelled' ? tx("Cancelled") : tx("Lifted")}</dt><dd>{dateTime(stop.lifted_at)} by {L.person(stop.lifted_by)} — {stop.lift_note}</dd></>}
      </dl>
      <Card title={tx("Photos")}><Attachments entityType="stop_work" entityId={stop.id} projectId={projectId} canAdd={live} /></Card>
      {live && (
        <Card title={hse ? tx("Decide") : tx("Ask to restart")} sub={hse ? tx("Lift only after checking the area yourself") : tx("Say what was fixed; the safety officer checks and lifts it")}>
          <Field label={hse ? tx("What you checked") : tx("What was fixed")} required wide>
            <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          <div className="row mt-2" style={{ flexWrap: 'wrap' }}>
            {hse && <button className="primary" disabled={busy || !note.trim()} onClick={() => act('lift')}>{tx("Lift — work may restart")}</button>}
            {hse && stop.status === 'lift_requested' && <button disabled={busy || !note.trim()} onClick={() => act('decline')}>{tx("Keep stopped")}</button>}
            {!hse && stop.status === 'active' && <button className="primary" disabled={busy || !note.trim()} onClick={() => act('request_lift')}>{tx("Ask to lift")}</button>}
            {hse && <button disabled={busy || !note.trim()} onClick={() => act('cancel')}>{tx("Cancel (raised by mistake)")}</button>}
          </div>
          {!hse && stop.status === 'lift_requested' && <p className="muted small-text mb-0">{tx("Lifting is requested — waiting for the safety officer.")}</p>}
        </Card>
      )}
    </Drawer>
  );
}

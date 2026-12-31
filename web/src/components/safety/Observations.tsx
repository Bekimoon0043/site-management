// Safety observations and site safety walks (20261230000040_safety.sql).
import { useState } from 'react';
import { Eye, Plus } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import type { Lookups } from '../../lib/hooks';
import { date, dateTime, num } from '../../lib/format';
import {
  OBSERVATION_KIND_LABELS, OBSERVATION_STATUS_LABELS, PRIORITY_LABELS, WALK_CHECKLIST, canSafety,
  type ActionPriority, type ObservationKind, type SafetyObservation, type SafetyWalk, type WalkItem, type WalkResult,
} from '../../lib/contract-safety';
import { Attachments } from '../Attachments';
import { Badge, Card, DataTable, Drawer, ErrorBanner, Field, toast, useBusy, type Tone } from '../ui';
import { addDays, etToday } from '../site/data';
import { safetyRpc } from './data';

import { L as tx } from '../../lib/i18n';
const OBS_TONE: Record<SafetyObservation['status'], Tone> = { open: 'warning', action: 'info', closed: 'success' };
const RISK_TONE: Record<ActionPriority, Tone> = { low: 'neutral', medium: 'warning', high: 'danger' };

export function ObservationsList({ rows, error, reload, L, onNew, onOpen }: {
  rows?: SafetyObservation[]; error: string | null | undefined; reload: () => void; L: Lookups; onNew: () => void; onOpen: (o: SafetyObservation) => void;
}) {
  const auth = useAuth();
  return (
    <Card flush title={tx("Safety observations")} sub={tx("Unsafe acts and conditions spotted on site — and good practice worth repeating")}
      actions={canSafety(auth.profile?.role, 'observation.report') ? <button className="primary small" onClick={onNew}><Eye size={14} aria-hidden />{tx("Report observation")}</button> : undefined}>
      <ErrorBanner error={error} onRetry={reload} />
      <DataTable rows={rows ?? []} rowKey={(r) => r.id} loading={!rows} onRowClick={onOpen} exportName="safety-observations"
        empty={{ title: tx("No observations yet"), body: tx("A quick photo of an unsafe condition is often enough to fix it before someone is hurt.") }}
        columns={[
          { key: 'number', label: tx("No."), id: true },
          { key: 'observed_at', label: tx("When"), value: (r) => r.observed_at, render: (r) => dateTime(r.observed_at) },
          { key: 'kind', label: tx("Type"), value: (r) => r.kind, render: (r) => tx(OBSERVATION_KIND_LABELS[r.kind]) },
          { key: 'risk', label: tx("Risk"), value: (r) => r.risk, render: (r) => (r.kind === 'good_practice' ? '—' : <Badge tone={RISK_TONE[r.risk]} label={tx(PRIORITY_LABELS[r.risk])} icon={null} />) },
          { key: 'description', label: tx("What"), render: (r) => <span title={r.description}>{r.description.slice(0, 80)}{r.location_text ? <span className="muted"> · {r.location_text}</span> : null}</span> },
          { key: 'status', label: tx("Status"), value: (r) => r.status, render: (r) => <Badge tone={OBS_TONE[r.status]} label={tx(OBSERVATION_STATUS_LABELS[r.status])} icon={null} /> },
          { key: 'by', label: tx("Reported by"), value: (r) => L.person(r.reported_by) },
        ]} />
    </Card>
  );
}

export function ObservationDrawer({ obs, L, hse, onClose, onSaved, onOpenAction }: {
  obs: SafetyObservation | null; L: Lookups; hse: boolean; onClose: () => void; onSaved: () => void; onOpenAction: (id: string) => void;
}) {
  const projectId = useProjectId();
  const [id] = useState(() => obs?.id ?? crypto.randomUUID());
  const [f, setF] = useState({ kind: 'unsafe_condition' as ObservationKind, risk: 'medium' as ActionPriority, description: '', location_text: '', immediate_action: '' });
  const [fu, setFu] = useState({ note: '', owner: '', due_date: addDays(etToday(), 3) });
  const { busy, error, run } = useBusy();
  const report = () => void run(async () => {
    const r = await safetyRpc('report_observation', { id, project_id: projectId, kind: f.kind, risk: f.kind === 'good_practice' ? 'low' : f.risk,
      description: f.description, location_text: f.location_text || undefined, immediate_action: f.immediate_action || undefined });
    toast.success(`${String(r.number)} ${tx("reported")}${f.kind === 'good_practice' ? '' : ` — ${tx("the safety officer is notified")}`}`);
    onSaved();
  });
  const follow = (action: 'close' | 'to_action') => void run(async () => {
    const r = await safetyRpc('observation_action', { observation_id: id, action, note: fu.note || undefined, owner: fu.owner || undefined, due_date: fu.due_date || undefined });
    toast.success(action === 'close' ? tx("Observation closed") : tx("Corrective action opened"));
    onSaved();
    if (action === 'to_action' && r.action_id) onOpenAction(String(r.action_id));
  });
  if (!obs) {
    return (
      <Drawer onClose={onClose} title={tx("Report a safety observation")} subtitle={tx("Takes a minute — add a photo after saving")}>
        <ErrorBanner error={error} />
        <div className="form-grid">
          <Field label={tx("Type")} required>
            <select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as ObservationKind })}>
              {(Object.keys(OBSERVATION_KIND_LABELS) as ObservationKind[]).map((k) => <option key={k} value={k}>{tx(OBSERVATION_KIND_LABELS[k])}</option>)}
            </select>
          </Field>
          {f.kind !== 'good_practice' && (
            <Field label={tx("Risk")}>
              <select value={f.risk} onChange={(e) => setF({ ...f, risk: e.target.value as ActionPriority })}>
                {(Object.keys(PRIORITY_LABELS) as ActionPriority[]).map((k) => <option key={k} value={k}>{tx(PRIORITY_LABELS[k])}</option>)}
              </select>
            </Field>
          )}
          <Field label={tx("What you saw")} required wide><textarea rows={3} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
          <Field label={tx("Where")}><input value={f.location_text} onChange={(e) => setF({ ...f, location_text: e.target.value })} placeholder={tx("Block, level, grid")} /></Field>
          <Field label={tx("What you did straight away")}><input value={f.immediate_action} onChange={(e) => setF({ ...f, immediate_action: e.target.value })} placeholder={tx("Told the crew, barricaded…")} /></Field>
        </div>
        <div className="row mt-2"><button className="primary" disabled={busy || !f.description.trim()} onClick={report}>{busy && <span className="spinner" />}{tx("Report")}</button></div>
      </Drawer>
    );
  }
  return (
    <Drawer size="lg" onClose={onClose} title={`${obs.number} · ${tx(OBSERVATION_KIND_LABELS[obs.kind])}`}
      subtitle={<Badge tone={OBS_TONE[obs.status]} label={tx(OBSERVATION_STATUS_LABELS[obs.status])} icon={null} />}>
      <ErrorBanner error={error} />
      <dl className="kv">
        <dt>{tx("What")}</dt><dd>{obs.description}</dd>
        <dt>{tx("Where")}</dt><dd>{obs.location_text ?? '—'}</dd>
        {obs.kind !== 'good_practice' && <><dt>{tx("Risk")}</dt><dd>{tx(PRIORITY_LABELS[obs.risk])}</dd></>}
        {obs.immediate_action && <><dt>{tx("Done straight away")}</dt><dd>{obs.immediate_action}</dd></>}
        <dt>{tx("Reported")}</dt><dd>{dateTime(obs.observed_at)} by {L.person(obs.reported_by)}</dd>
        {obs.closed_at && <><dt>{tx("Closed")}</dt><dd>{dateTime(obs.closed_at)} by {L.person(obs.closed_by)} — {obs.close_note}</dd></>}
      </dl>
      {obs.action_id && <p><button className="link-btn" onClick={() => onOpenAction(obs.action_id!)}>{tx("Open the corrective action →")}</button></p>}
      <Card title={tx("Photos")}><Attachments entityType="safety_observation" entityId={obs.id} projectId={projectId} canAdd={obs.status !== 'closed'} /></Card>
      {hse && obs.status === 'open' && (
        <Card title={tx("Follow up")} sub={tx("Close it if it is already fixed, or give someone the job")}>
          <div className="form-grid">
            <Field label={tx("Note")} wide><input value={fu.note} onChange={(e) => setFu({ ...fu, note: e.target.value })} placeholder={tx("How it was dealt with")} /></Field>
            <Field label={tx("Action owner")}>
              <select value={fu.owner} onChange={(e) => setFu({ ...fu, owner: e.target.value })}>
                <option value="">{tx("Not assigned")}</option>{L.profiles.map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}
              </select>
            </Field>
            <Field label={tx("Due")}><input type="date" value={fu.due_date} onChange={(e) => setFu({ ...fu, due_date: e.target.value })} /></Field>
          </div>
          <div className="row mt-2" style={{ flexWrap: 'wrap' }}>
            <button className="primary" disabled={busy} onClick={() => follow('to_action')}>{tx("Open corrective action")}</button>
            <button disabled={busy || !fu.note.trim()} onClick={() => follow('close')}>{tx("Close — already fixed")}</button>
          </div>
        </Card>
      )}
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Safety walks
// ---------------------------------------------------------------------------
export function WalksList({ rows, error, reload, L, onNew, onOpen }: {
  rows?: SafetyWalk[]; error: string | null | undefined; reload: () => void; L: Lookups; onNew: () => void; onOpen: (w: SafetyWalk) => void;
}) {
  const auth = useAuth();
  return (
    <Card flush title={tx("Safety walks")} sub={tx("Walk the site with the checklist — every issue becomes a corrective action")}
      actions={canSafety(auth.profile?.role, 'walk.record') ? <button className="primary small" onClick={onNew}><Plus size={14} aria-hidden />{tx("Start a safety walk")}</button> : undefined}>
      <ErrorBanner error={error} onRetry={reload} />
      <DataTable rows={rows ?? []} rowKey={(r) => r.id} loading={!rows} onRowClick={onOpen} exportName="safety-walks"
        empty={{ title: tx("No safety walks yet"), body: tx("A weekly walk with the checklist finds most hazards before they hurt anyone.") }}
        columns={[
          { key: 'walk_date', label: tx("Date"), value: (r) => r.walk_date, render: (r) => date(r.walk_date) },
          { key: 'number', label: tx("No."), id: true },
          { key: 'area', label: tx("Area"), value: (r) => r.area ?? '' },
          { key: 'score', label: tx("Score"), align: 'right', value: (r) => Number(r.score_pct ?? 0), render: (r) => (r.score_pct == null ? '—' : `${num(Number(r.score_pct), 0)}%`) },
          { key: 'issues', label: tx("Issues"), align: 'right', value: (r) => r.issue_count, render: (r) => (r.issue_count ? <Badge tone="warning" label={String(r.issue_count)} icon={null} /> : '0') },
          { key: 'by', label: tx("Walked by"), value: (r) => L.person(r.created_by) },
        ]} />
    </Card>
  );
}

export function WalkDrawer({ walk, onClose, onSaved }: { walk: SafetyWalk | null; onClose: () => void; onSaved: () => void }) {
  const auth = useAuth();
  const projectId = useProjectId();
  const [id] = useState(() => walk?.id ?? crypto.randomUUID());
  const editable = !walk || walk.created_by === auth.profile?.id;
  const [area, setArea] = useState(walk?.area ?? '');
  const [day, setDay] = useState(walk?.walk_date ?? etToday());
  const [notes, setNotes] = useState(walk?.notes ?? '');
  const [items, setItems] = useState<WalkItem[]>(walk?.items ?? WALK_CHECKLIST.map((text) => ({ text, result: 'ok' as WalkResult })));
  const [extra, setExtra] = useState('');
  const { busy, error, run } = useBusy();
  const issues = items.filter((i) => i.result === 'issue').length;
  const set = (k: number, patch: Partial<WalkItem>) => setItems(items.map((x, i) => (i === k ? { ...x, ...patch } : x)));
  const save = () => void run(async () => {
    const r = await safetyRpc('save_safety_walk', { id, project_id: projectId, walk_date: day, area: area || undefined, items, notes: notes || undefined });
    toast.success(`${String(r.number)} ${tx("saved")}${!walk && Number(r.issues) ? ` — ${String(r.issues)} ${tx("corrective action(s) opened")}` : ''}`);
    onSaved();
  });
  return (
    <Drawer size="lg" onClose={onClose} title={walk ? `${walk.number} ${tx("· safety walk")}` : tx("Safety walk")}
      subtitle={walk ? `${date(walk.walk_date)}${walk.area ? ` · ${walk.area}` : ''}` : tx("Mark each item; describe every issue")}>
      <ErrorBanner error={error} />
      <fieldset disabled={!editable} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="form-grid">
          <Field label={tx("Date")} required><input type="date" value={day} max={etToday()} onChange={(e) => setDay(e.target.value)} /></Field>
          <Field label={tx("Area")}><input value={area} onChange={(e) => setArea(e.target.value)} placeholder={tx("Block A, levels 1–4")} /></Field>
        </div>
        <Card title={tx("Checklist")} sub={`${items.length} ${tx("items ·")} ${issues} issue${issues === 1 ? '' : 's'}`}>
          <div className="safety-walk-list">
            {items.map((it, k) => (
              <div key={k} className="safety-walk-item">
                <span>{it.text}</span>
                <span className="safety-walk-choice" role="group" aria-label={it.text}>
                  {(['ok', 'issue', 'na'] as WalkResult[]).map((r) => (
                    <button key={r} type="button" className={`small${it.result === r ? ` on-${r}` : ''}`} aria-pressed={it.result === r} onClick={() => set(k, { result: r })}>
                      {r === 'ok' ? 'OK' : r === 'issue' ? tx("Issue") : 'N/A'}
                    </button>
                  ))}
                </span>
                {it.result === 'issue' && <input className="note" value={it.note ?? ''} onChange={(e) => set(k, { note: e.target.value })} placeholder={tx("What is wrong and where")} />}
              </div>
            ))}
          </div>
          {editable && !walk && (
            <div className="row mt-2">
              <input value={extra} onChange={(e) => setExtra(e.target.value)} placeholder={tx("Add an item")} />
              <button type="button" className="small" disabled={!extra.trim()} onClick={() => { setItems([...items, { text: extra.trim(), result: 'ok' }]); setExtra(''); }}>{tx("Add")}</button>
            </div>
          )}
        </Card>
        <Field label={tx("Notes")} wide><input value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
      </fieldset>
      {editable && <div className="row mt-2"><button className="primary" disabled={busy || !items.length} onClick={save}>{busy && <span className="spinner" />}{walk ? tx("Save") : `${tx("Save walk")}${issues ? ` and open ${issues} action${issues === 1 ? '' : 's'}` : ''}`}</button></div>}
      {walk && <Card title={tx("Photos")}><Attachments entityType="safety_walk" entityId={walk.id} projectId={projectId} canAdd={editable} /></Card>}
    </Drawer>
  );
}

// Corrective-action register (20261230000040_safety.sql): owner → done (with evidence) → verified by someone else.
import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import type { Lookups } from '../../lib/hooks';
import { date, dateTime } from '../../lib/format';
import {
  ACTION_SOURCE_LABELS, ACTION_STATUS_LABELS, PRIORITY_LABELS, actionOverdue, canSafety,
  type ActionPriority, type ActionSource, type HseAction,
} from '../../lib/contract-safety';
import { Attachments } from '../Attachments';
import { Badge, Banner, Card, DataTable, Drawer, ErrorBanner, Field, Tabs, toast, useBusy, type Tone } from '../ui';
import { etToday } from '../site/data';
import { safetyRpc } from './data';

import { L as tx } from '../../lib/i18n';
const TONE: Record<HseAction['status'], Tone> = { open: 'warning', done: 'info', verified: 'success', cancelled: 'neutral' };
const PRI_TONE: Record<ActionPriority, Tone> = { low: 'neutral', medium: 'warning', high: 'danger' };
type Filter = 'mine' | 'open' | 'all';

export function ActionsList({ rows, error, reload, L, onNew, onOpen }: {
  rows?: HseAction[]; error: string | null | undefined; reload: () => void; L: Lookups; onNew: () => void; onOpen: (a: HseAction) => void;
}) {
  const auth = useAuth();
  const me = auth.profile?.id;
  const today = etToday();
  const [filter, setFilter] = useState<Filter>('open');
  const shown = (rows ?? []).filter((a) => filter === 'all' ? true : filter === 'mine' ? a.owner === me && a.status === 'open' : a.status === 'open' || a.status === 'done');
  return (
    <Card flush title={tx("Corrective actions")} sub={tx("From incidents, observations, safety walks and stop-work — each with an owner and a due date")}
      actions={canSafety(auth.profile?.role, 'action.create') ? <button className="primary small" onClick={onNew}><Plus size={14} aria-hidden />{tx("New action")}</button> : undefined}>
      <div className="safety-filter">
        <Tabs variant="segmented" value={filter} onChange={setFilter} label={tx("Show")}
          tabs={[{ key: 'mine', label: tx("Mine") }, { key: 'open', label: tx("Open") }, { key: 'all', label: tx("All") }]} />
      </div>
      <ErrorBanner error={error} onRetry={reload} />
      <DataTable rows={shown} rowKey={(r) => r.id} loading={!rows} onRowClick={onOpen} exportName="hse-actions"
        empty={{ title: filter === 'mine' ? tx("Nothing assigned to you") : tx("No corrective actions"), body: tx("Actions open from observations, safety walks and incident investigations.") }}
        columns={[
          { key: 'number', label: tx("No."), id: true },
          { key: 'title', label: tx("Action"), render: (r) => <span title={r.description ?? r.title}>{r.title}</span> },
          { key: 'source', label: tx("From"), value: (r) => r.source_type, render: (r) => tx(ACTION_SOURCE_LABELS[r.source_type]) },
          { key: 'priority', label: tx("Priority"), value: (r) => r.priority, render: (r) => <Badge tone={PRI_TONE[r.priority]} label={tx(PRIORITY_LABELS[r.priority])} icon={null} /> },
          { key: 'owner', label: tx("Owner"), value: (r) => (r.owner ? L.person(r.owner) : ''), render: (r) => (r.owner ? L.person(r.owner) : <span className="muted">{tx("Not assigned")}</span>) },
          { key: 'due', label: tx("Due"), value: (r) => r.due_date ?? '', render: (r) => (r.due_date ? <span className={actionOverdue(r, today) ? 'safety-overdue' : undefined}>{date(r.due_date)}{actionOverdue(r, today) ? tx(" · overdue") : ''}</span> : '—') },
          { key: 'status', label: tx("Status"), value: (r) => r.status, render: (r) => <Badge tone={actionOverdue(r, today) ? 'danger' : TONE[r.status]} label={tx(ACTION_STATUS_LABELS[r.status])} icon={null} /> },
        ]} />
    </Card>
  );
}

export function ActionDrawer({ action, L, hse, source, onClose, onSaved }: {
  action: HseAction | null; L: Lookups; hse: boolean; source?: { type: ActionSource; id: string; title?: string }; onClose: () => void; onSaved: () => void;
}) {
  const auth = useAuth();
  const projectId = useProjectId();
  const me = auth.profile?.id;
  const [id] = useState(() => action?.id ?? crypto.randomUUID());
  const editable = !action || (action.status === 'open' && (action.created_by === me || hse));
  const [f, setF] = useState({
    title: action?.title ?? source?.title ?? '', description: action?.description ?? '', priority: (action?.priority ?? 'medium') as ActionPriority,
    owner: action?.owner ?? '', due_date: action?.due_date ?? '',
  });
  const [note, setNote] = useState('');
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    const r = await safetyRpc('save_hse_action', { id, project_id: projectId, title: f.title, description: f.description || undefined, priority: f.priority,
      owner: f.owner || undefined, due_date: f.due_date || undefined, source_type: action?.source_type ?? source?.type ?? 'other', source_id: action?.source_id ?? source?.id });
    toast.success(`${String(r.number)} ${tx("saved")}${f.owner && f.owner !== me ? ` — ${tx("the owner is notified")}` : ''}`);
    onSaved();
  });
  const act = (a: 'done' | 'verify' | 'reopen' | 'cancel') => void run(async () => {
    await safetyRpc('hse_action_update', { action_id: id, action: a, note: note || undefined });
    toast.success({ done: tx("Reported done — waiting for verification"), verify: tx("Verified and closed"), reopen: tx("Reopened"), cancel: tx("Cancelled") }[a]);
    onSaved();
  });
  const isOwner = !!action && action.owner === me;
  const canDone = action?.status === 'open' && (isOwner || hse);
  const canVerify = action?.status === 'done' && (hse || action.created_by === me) && (action.done_by ?? action.owner) !== me;
  return (
    <Drawer size="lg" onClose={onClose} title={action ? `${action.number} · ${action.title}` : tx("New corrective action")}
      subtitle={action ? <Badge tone={TONE[action.status]} label={tx(ACTION_STATUS_LABELS[action.status])} icon={null} /> : source ? `${tx("From")} ${tx(ACTION_SOURCE_LABELS[source.type]).toLowerCase()}` : undefined}>
      <ErrorBanner error={error} />
      <fieldset disabled={!editable} className="form-grid" style={{ border: 0, padding: 0, margin: 0 }}>
        <Field label={tx("What must be done")} required wide><input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></Field>
        <Field label={tx("Details")} wide><textarea rows={2} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        <Field label={tx("Owner")}>
          <select value={f.owner} onChange={(e) => setF({ ...f, owner: e.target.value })}>
            <option value="">{tx("Not assigned")}</option>{L.profiles.map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}
          </select>
        </Field>
        <Field label={tx("Due")}><input type="date" value={f.due_date} onChange={(e) => setF({ ...f, due_date: e.target.value })} /></Field>
        <Field label={tx("Priority")}>
          <select value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value as ActionPriority })}>
            {(Object.keys(PRIORITY_LABELS) as ActionPriority[]).map((k) => <option key={k} value={k}>{tx(PRIORITY_LABELS[k])}</option>)}
          </select>
        </Field>
      </fieldset>
      {editable && <div className="row mt-2"><button className="primary" disabled={busy || !f.title.trim()} onClick={save}>{busy && <span className="spinner" />}{action ? tx("Save") : tx("Create action")}</button></div>}
      {action && (
        <>
          <dl className="kv mt-3">
            <dt>{tx("From")}</dt><dd>{tx(ACTION_SOURCE_LABELS[action.source_type])}</dd>
            <dt>{tx("Raised")}</dt><dd>{dateTime(action.created_at)} by {L.person(action.created_by)}</dd>
            {action.done_at && <><dt>{tx("Done")}</dt><dd>{dateTime(action.done_at)} by {L.person(action.done_by)} — {action.done_note}</dd></>}
            {action.verified_at && <><dt>{action.status === 'cancelled' ? tx("Cancelled") : tx("Verified")}</dt><dd>{dateTime(action.verified_at)} by {L.person(action.verified_by)}{action.verify_note ? ` — ${action.verify_note}` : ''}</dd></>}
            {action.status === 'open' && action.verify_note && <><dt>{tx("Reopened")}</dt><dd>{action.verify_note}</dd></>}
          </dl>
          <Card title={tx("Evidence photos")}><Attachments entityType="hse_action" entityId={action.id} projectId={projectId} canAdd={action.status === 'open' || action.status === 'done'} /></Card>
          {(canDone || canVerify || (hse && action.status !== 'verified' && action.status !== 'cancelled')) && (
            <Card title={canVerify ? tx("Verify") : canDone ? tx("Report done") : tx("Manage")}>
              <Field label={canVerify ? tx("Checked on site (or what is still missing)") : canDone ? tx("What was done") : tx("Note")} wide>
                <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
              </Field>
              <div className="row mt-2" style={{ flexWrap: 'wrap' }}>
                {canDone && <button className="primary" disabled={busy || !note.trim()} onClick={() => act('done')}>{tx("Mark done")}</button>}
                {canVerify && <button className="primary" disabled={busy} onClick={() => act('verify')}>{tx("Verify and close")}</button>}
                {canVerify && <button disabled={busy || !note.trim()} onClick={() => act('reopen')}>{tx("Reopen")}</button>}
                {hse && action.status !== 'verified' && action.status !== 'cancelled' && <button disabled={busy || !note.trim()} onClick={() => act('cancel')}>{tx("Cancel action")}</button>}
              </div>
              {action.status === 'done' && (action.done_by ?? action.owner) === me && <Banner tone="info">{tx("Someone else verifies your work.")}</Banner>}
            </Card>
          )}
        </>
      )}
    </Drawer>
  );
}

// Approvals inbox (kind 'site_ops'): stop-work orders to lift, corrective actions to do / verify, observations to follow up
// (app.safety_approvals_for, 20261230000040_safety.sql).
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import { useAsync, type Lookups } from '../../lib/hooks';
import type { PlanQueueRow } from '../../lib/approvals';
import { date, dateTime } from '../../lib/format';
import {
  ACTION_SOURCE_LABELS, ACTION_STATUS_LABELS, OBSERVATION_KIND_LABELS, PRIORITY_LABELS, STOP_CATEGORY_LABELS, STOP_STATUS_LABELS,
  type HseAction, type SafetyObservation, type StopWorkOrder,
} from '../../lib/contract-safety';
import { Badge, ErrorBanner, Loading, ReasonModal } from '../ui';
import { loadOne, safetyRpc } from './data';

import { L as tx } from '../../lib/i18n';
interface Props { row: PlanQueueRow; L: Lookups; onDone: (msg: string) => void; onActions: (a: { approve?: () => void; reject?: () => void }) => void }

export const SAFETY_ENTITY_TYPES = new Set(['stop_work', 'hse_action', 'safety_observation']);

export function SafetyPreview(props: Props) {
  if (props.row.entity_type === 'stop_work') return <StopPreview {...props} />;
  if (props.row.entity_type === 'hse_action') return <ActionPreview {...props} />;
  return <ObservationPreview {...props} />;
}

const Wait = ({ error, reload }: { error: string | null | undefined; reload: () => void }) =>
  <div className="inbox-preview-body">{error ? <ErrorBanner error={error} onRetry={reload} /> : <Loading lines={5} />}</div>;

function StopPreview({ row, L, onDone, onActions }: Props) {
  const q = useAsync(() => loadOne<StopWorkOrder>('stop_work_orders', row.entity_id), [row.entity_id, row.status], { key: 'stop-work' });
  const [dlg, setDlg] = useState<'lift' | 'decline' | null>(null);
  const s = q.data;
  useEffect(() => { onActions(s && (s.status === 'active' || s.status === 'lift_requested') ? { approve: () => setDlg('lift'), reject: s.status === 'lift_requested' ? () => setDlg('decline') : undefined } : {}); });
  if (!s) return <Wait error={q.error} reload={q.reload} />;
  return (
    <div className="inbox-preview-body">
      <div className="inbox-preview-head">
        <h2><Link to="/safety#stops">{s.number}{' '}{tx("· stop-work")}{' '}<ExternalLink size={14} aria-hidden /></Link></h2>
        <div className="meta"><Badge tone={s.status === 'active' ? 'danger' : 'warning'} label={tx(STOP_STATUS_LABELS[s.status])} icon={null} />{' '}{tx("· raised by")}{' '}{L.person(s.raised_by)} {dateTime(s.raised_at)}</div>
      </div>
      <dl className="kv">
        <dt>{tx("Where")}</dt><dd>{s.location_text ?? (s.scope === 'project' ? tx("Whole site") : s.scope)}</dd>
        <dt>{tx("Why")}</dt><dd>{s.reason}</dd>
        <dt>{tx("Type")}</dt><dd>{tx(STOP_CATEGORY_LABELS[s.category])}</dd>
        {s.restart_conditions && <><dt>{tx("Before restart")}</dt><dd>{s.restart_conditions}</dd></>}
        {s.lift_request_note && <><dt>{tx("Lift requested")}</dt><dd>{s.lift_request_note} — {L.person(s.lift_requested_by)}</dd></>}
      </dl>
      <p className="muted small-text">{tx("Approve lifts the stop — only after checking the area yourself.")}</p>
      {dlg && <ReasonModal title={dlg === 'lift' ? `${tx("Lift")} ${s.number}` : `${tx("Keep")} ${s.number} ${tx("in force")}`} label={dlg === 'lift' ? tx("What you checked on site") : tx("What is still unsafe")}
        onClose={() => setDlg(null)} onSubmit={async (note) => {
          await safetyRpc('stop_work_action', { stop_id: s.id, action: dlg, note }); setDlg(null);
          onDone(dlg === 'lift' ? `${s.number} lifted — work may restart` : `${s.number} stays in force`);
        }} />}
    </div>
  );
}

function ActionPreview({ row, L, onDone, onActions }: Props) {
  const q = useAsync(() => loadOne<HseAction>('hse_actions', row.entity_id), [row.entity_id, row.status], { key: 'hse-action' });
  const [dlg, setDlg] = useState<'done' | 'reopen' | null>(null);
  const a = q.data;
  const verify = row.actions.includes('verify');
  useEffect(() => {
    if (!a) return onActions({});
    onActions(verify && a.status === 'done'
      ? { approve: () => void safetyRpc('hse_action_update', { action_id: a.id, action: 'verify' }).then(() => onDone(`${a.number} verified`)), reject: () => setDlg('reopen') }
      : a.status === 'open' ? { approve: () => setDlg('done') } : {});
  });
  if (!a) return <Wait error={q.error} reload={q.reload} />;
  return (
    <div className="inbox-preview-body">
      <div className="inbox-preview-head">
        <h2><Link to="/safety#actions">{a.number} · {a.title} <ExternalLink size={14} aria-hidden /></Link></h2>
        <div className="meta"><Badge tone={a.priority === 'high' ? 'danger' : 'warning'} label={tx(PRIORITY_LABELS[a.priority])} icon={null} /> · {tx(ACTION_STATUS_LABELS[a.status])}{' '}{tx("· from")}{' '}{tx(ACTION_SOURCE_LABELS[a.source_type]).toLowerCase()}</div>
      </div>
      <dl className="kv">
        {a.description && <><dt>{tx("Details")}</dt><dd>{a.description}</dd></>}
        <dt>{tx("Owner")}</dt><dd>{a.owner ? L.person(a.owner) : tx("Not assigned")}</dd>
        <dt>{tx("Due")}</dt><dd>{a.due_date ? date(a.due_date) : '—'}</dd>
        {a.done_note && <><dt>{tx("Done")}</dt><dd>{a.done_note} — {L.person(a.done_by)}</dd></>}
      </dl>
      <p className="muted small-text">{verify ? tx("Approve verifies it on site; reject reopens it with what is missing.") : tx("Approve reports it done (add evidence photos on the Safety page).")}</p>
      {dlg && <ReasonModal title={dlg === 'done' ? `${a.number} done` : `${tx("Reopen")} ${a.number}`} label={dlg === 'done' ? tx("What was done") : tx("What is still missing")}
        onClose={() => setDlg(null)} onSubmit={async (note) => {
          await safetyRpc('hse_action_update', { action_id: a.id, action: dlg, note }); setDlg(null);
          onDone(dlg === 'done' ? `${a.number} reported done` : `${a.number} reopened`);
        }} />}
    </div>
  );
}

function ObservationPreview({ row, L, onActions }: Props) {
  const q = useAsync(() => loadOne<SafetyObservation>('safety_observations', row.entity_id), [row.entity_id, row.status], { key: 'safety-observation' });
  useEffect(() => { onActions({}); });
  const o = q.data;
  if (!o) return <Wait error={q.error} reload={q.reload} />;
  return (
    <div className="inbox-preview-body">
      <div className="inbox-preview-head">
        <h2><Link to="/safety#observations">{o.number} · {tx(OBSERVATION_KIND_LABELS[o.kind])} <ExternalLink size={14} aria-hidden /></Link></h2>
        <div className="meta"><Badge tone={o.risk === 'high' ? 'danger' : 'warning'} label={`${tx(PRIORITY_LABELS[o.risk])} risk`} icon={null} />{' '}{tx("· reported by")}{' '}{L.person(o.reported_by)} {dateTime(o.observed_at)}</div>
      </div>
      <dl className="kv">
        <dt>{tx("What")}</dt><dd>{o.description}</dd>
        <dt>{tx("Where")}</dt><dd>{o.location_text ?? '—'}</dd>
        {o.immediate_action && <><dt>{tx("Done straight away")}</dt><dd>{o.immediate_action}</dd></>}
      </dl>
      <p className="muted small-text">{tx("Open it on the Safety page to close it or give someone a corrective action.")}</p>
    </div>
  );
}

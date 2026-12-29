// Approvals inbox: workforce (kind 'workforce', app.workforce_approvals_for in 20261223000040_workforce.sql) —
// time cards to approve (with gate checks and GPS), returned cards, certificates expired or expiring.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink, MapPinOff, ShieldQuestion } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { useAsync, type Lookups } from '../../lib/hooks';
import type { PlanQueueRow } from '../../lib/approvals';
import { date, dateTime, num } from '../../lib/format';
import { TIME_CARD_STATUS_LABELS, canWorkforce } from '../../lib/contract-workforce';
import { Badge, Banner, ErrorBanner, Loading, ReasonModal, useBusy } from '../ui';
import { loadRoster, loadScansOn, loadTimeCard, wfRpc } from './data';
import './workforce.css';

interface Props { row: PlanQueueRow; L: Lookups; onDone: (msg: string) => void; onActions: (a: { approve?: () => void; reject?: () => void }) => void }

export function WorkforcePreview(props: Props) {
  return props.row.entity_type === 'time_card' ? <TimeCardPreview {...props} /> : <CertificatePreview {...props} />;
}

function TimeCardPreview({ row, L, onDone, onActions }: Props) {
  const auth = useAuth();
  const q = useAsync(() => loadTimeCard(row.entity_id), [row.entity_id, row.status], { key: 'time-card' });
  const rq = useAsync(() => loadRoster(row.project_id), [row.project_id], { key: 'worker-roster' });
  const c = q.data;
  const sq = useAsync(() => (c ? loadScansOn(row.project_id, c.work_date) : Promise.resolve([])), [row.project_id, c?.work_date], { key: 'gate-scans-day' });
  const [ret, setRet] = useState(false);
  const { error, run } = useBusy();
  const canApprove = !!c && c.status === 'submitted' && canWorkforce(auth.profile?.role, 'timecard.approve')
    && (c.recorded_by !== auth.profile?.id || auth.profile?.role === 'admin');
  const approve = () => void run(async () => {
    if (!c) return;
    await wfRpc('time_card_action', { time_card_id: c.id, action: 'approve' });
    onDone(`${c.number} approved — ready for the payroll`);
  });
  useEffect(() => { onActions(canApprove ? { approve, reject: () => setRet(true) } : {}); });
  if (!c) return <div className="inbox-preview-body">{q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : <Loading lines={6} />}</div>;
  const scanned = new Set((sq.data ?? []).map((s) => s.worker_id));
  const notSeen = c.lines.filter((l) => !scanned.has(l.worker_id)).length;
  const w = (id: string) => rq.data?.find((x) => x.id === id);
  return (
    <div className="inbox-preview-body">
      <div className="inbox-preview-head">
        <h2><Link to="/time-cards">{c.number} · {date(c.work_date)} <ExternalLink size={14} aria-hidden /></Link></h2>
        <div className="meta"><Badge tone={c.status === 'returned' ? 'danger' : 'warning'} label={TIME_CARD_STATUS_LABELS[c.status]} icon={null} /> · recorded by {L.person(c.recorded_by)} {dateTime(c.captured_at ?? c.created_at)}</div>
      </div>
      <ErrorBanner error={error} />
      {c.return_comment && <Banner tone="warn">Returned: “{c.return_comment}” — open the card to correct it.</Banner>}
      {c.gps_outside && <Banner tone="warn"><MapPinOff size={14} aria-hidden /> Recorded outside the site boundary — ask why before approving.</Banner>}
      {!!sq.data && notSeen > 0 && <Banner tone="warn"><ShieldQuestion size={14} aria-hidden /> {notSeen} of {c.lines.length} worker{c.lines.length === 1 ? '' : 's'} not checked at the gate that day.</Banner>}
      <dl className="kv"><dt>Workers</dt><dd>{c.workers} · {num(c.man_days, 1)} man-days{Number(c.ot_hours) ? ` · ${num(c.ot_hours, 1)} h overtime` : ''}</dd>
        {c.note && <><dt>Note</dt><dd>{c.note}</dd></>}</dl>
      <table className="wf-table wf-lines"><tbody>
        {c.lines.map((l) => <tr key={l.id}><td>{w(l.worker_id)?.badge_no}</td><td>{w(l.worker_id)?.full_name ?? '…'}</td><td>{w(l.worker_id)?.trade_name}</td>
          <td>{Number(l.day_value) === 1 ? 'Full day' : 'Half day'}</td><td className="num">{Number(l.ot_hours) ? `${num(l.ot_hours, 1)} h OT` : ''}</td>
          <td>{scanned.has(l.worker_id) ? <span className="muted">At gate</span> : <span className="wf-flag">Not seen</span>}</td></tr>)}
      </tbody></table>
      {ret && <ReasonModal title={`Return ${c.number}`} label="What needs correcting" onClose={() => setRet(false)}
        onSubmit={async (comment) => { await wfRpc('time_card_action', { time_card_id: c.id, action: 'return', comment }); setRet(false); onDone(`${c.number} returned`); }} />}
    </div>
  );
}

function CertificatePreview({ row, onActions }: Props) {
  useEffect(() => { onActions({}); });
  return (
    <div className="inbox-preview-body">
      <div className="inbox-preview-head">
        <h2><Link to="/workers">{row.title} <ExternalLink size={14} aria-hidden /></Link></h2>
        <div className="meta">Badge {row.number} · <Badge tone={row.status === 'expired' ? 'danger' : 'warning'} label={row.status === 'expired' ? 'Expired' : 'Expiring'} icon={null} /></div>
      </div>
      <p>Record the renewed certificate (with a photo of it) on the worker register. {row.status === 'expired'
        ? 'If the trade requires it, the worker is refused at the gate and cannot be booked on a time card until it is renewed.'
        : 'Once it expires the worker is refused at the gate if the trade requires it.'}</p>
      <Link className="button" to="/workers">Open the worker register</Link>
    </div>
  );
}

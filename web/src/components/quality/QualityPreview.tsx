// Approvals inbox: quality (kind 'quality', app.quality_approvals_for in 20261230000030_quality_acceptance_ncr.sql) —
// quantities to accept after inspection, NCR dispositions to decide, corrective work to verify or to do.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import { useAsync, type Lookups } from '../../lib/hooks';
import type { PlanQueueRow } from '../../lib/approvals';
import { dateTime, num } from '../../lib/format';
import { NCR_CLASS_LABELS, NCR_DISPOSITION_LABELS, NCR_STATUS_LABELS, type AcceptedQuantity, type QualityAcceptance, type QualityNcr } from '../../lib/contract-quality';
import { check, supabase } from '../../lib/supabase';
import { Badge, Banner, ErrorBanner, Loading, ReasonModal, toast } from '../ui';
import { CLASS_TONE, NCR_TONE, qualityRpc } from './data';

import { L as tx } from '../../lib/i18n';
interface Props { row: PlanQueueRow; L: Lookups; onDone: (msg: string) => void; onActions: (a: { approve?: () => void; reject?: () => void }) => void }

async function load(row: PlanQueueRow) {
  if (row.entity_type === 'quality_acceptance') {
    const a = check(await supabase.from('quality_acceptances').select('*').eq('id', row.entity_id).maybeSingle()) as QualityAcceptance | null;
    const m = a ? check(await supabase.from('v_accepted_quantities').select('*').eq('measurement_id', a.measurement_id).maybeSingle()) as AcceptedQuantity | null : null;
    return { a, m, n: null as QualityNcr | null };
  }
  const n = check(await supabase.from('quality_ncrs').select('*').eq('id', row.entity_id).maybeSingle()) as QualityNcr | null;
  return { a: null, m: null, n };
}

export function QualityPreview({ row, L, onDone, onActions }: Props) {
  const q = useAsync(() => load(row), [row.entity_id, row.status, row.actions.join()], { key: 'quality-preview' });
  const [modal, setModal] = useState<null | 'decline' | 'fail' | 'decline_disposition'>(null);
  const run = (fn: () => Promise<unknown>, msg: string) => () => void fn().then(() => onDone(msg), (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)));
  const kind = row.entity_type === 'quality_acceptance' ? 'acceptance' : row.actions.includes('approve_disposition') ? 'disposition' : row.actions.includes('verify') ? 'verify' : 'work';
  const approve = kind === 'acceptance' ? run(() => qualityRpc('decide_quality_acceptance', { id: row.entity_id, approve: true }), `${row.number} accepted`)
    : kind === 'disposition' ? run(() => qualityRpc('quality_ncr_action', { id: row.entity_id, action: 'approve_disposition' }), `${row.number} disposition approved`)
    : kind === 'verify' ? run(() => qualityRpc('quality_ncr_action', { id: row.entity_id, action: 'verify' }), `${row.number} closed`) : undefined;
  const reject = kind === 'acceptance' ? () => setModal('decline') : kind === 'disposition' ? () => setModal('decline_disposition') : kind === 'verify' ? () => setModal('fail') : undefined;
  useEffect(() => { onActions(approve ? { approve, reject } : {}); });
  const d = q.data;
  if (!d) return <div className="inbox-preview-body">{q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : <Loading lines={6} />}</div>;
  const ncrLink = `/quality/ncr/${row.entity_id}`;
  return (
    <>
      <div className="inbox-preview-head">
        <h2>{kind === 'acceptance' ? <Link to="/quality#accepted">{row.number} <ExternalLink size={14} aria-hidden /></Link> : <Link to={ncrLink}>{row.number} <ExternalLink size={14} aria-hidden /></Link>}</h2>
        <div className="meta">{row.title}{row.requested_at ? ` · ${dateTime(row.requested_at)}` : ''}{row.requested_by ? ` · ${L.person(row.requested_by)}` : ''}</div>
      </div>
      <div className="inbox-preview-body stack">
        {d.a && d.m && (
          <>
            <dl className="kv">
              <dt>{tx("Element")}</dt><dd>{L.element(d.m.element_id) || d.m.element_code}{d.m.activity_name ? ` · ${d.m.activity_name}` : ''}</dd>
              <dt>{tx("Location")}</dt><dd>{d.m.location_text ?? '—'}</dd>
              <dt>{tx("Measured")}</dt><dd>{num(d.m.reported_qty)} {d.m.unit}{' '}{tx("· already accepted")}{' '}{num(d.m.accepted_qty)}</dd>
              <dt>{tx("This inspection")}</dt><dd><strong>{num(d.a.accepted_qty)}</strong>{' '}{tx("accepted ·")}{' '}{num(d.a.rejected_qty)}{' '}{tx("rejected of")}{' '}{num(d.a.inspected_qty)} {d.m.unit}</dd>
              <dt>{tx("Remarks")}</dt><dd>{d.a.remarks ?? '—'}</dd>
            </dl>
            {Number(d.a.rejected_qty) > 0 && <Banner tone="warn">{tx("Approving opens an NCR for the rejected")}{' '}{num(d.a.rejected_qty)} {d.m.unit}{tx("; it is retested once the NCR is verified closed.")}</Banner>}
            <div className="row"><button className="primary" onClick={approve}>{tx("Accept")}{' '}{num(d.a.accepted_qty)} {d.m.unit}</button><button onClick={() => setModal('decline')}>{tx("Decline")}</button></div>
          </>
        )}
        {d.n && (
          <>
            <div className="badges"><Badge tone={NCR_TONE[d.n.status]} label={tx(NCR_STATUS_LABELS[d.n.status])} /><Badge tone={CLASS_TONE[d.n.classification]} label={tx(NCR_CLASS_LABELS[d.n.classification])} /></div>
            <dl className="kv">
              <dt>{tx("Element")}</dt><dd>{L.element(d.n.element_id) || '—'}{d.n.location_text ? ` · ${d.n.location_text}` : ''}</dd>
              <dt>{tx("Affected")}</dt><dd>{d.n.affected_qty != null ? `${d.n.affected_qty} ${d.n.unit ?? ''}` : '—'}</dd>
              <dt>{tx("Disposition")}</dt><dd>{d.n.disposition ? tx(NCR_DISPOSITION_LABELS[d.n.disposition]) : '—'}{d.n.disposition_note ? ` — ${d.n.disposition_note}` : ''}</dd>
              <dt>{tx("Corrective action")}</dt><dd>{d.n.corrective_action ?? '—'}</dd>
              {kind === 'verify' && <><dt>{tx("Retest evidence")}</dt><dd>{d.n.ready_note ?? (d.n.retest_inspection_id ? tx("Passing re-inspection linked") : '—')}</dd></>}
            </dl>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              {kind === 'disposition' && <><button className="primary" onClick={approve}>{tx("Approve disposition")}</button><button onClick={() => setModal('decline_disposition')}>{tx("Decline")}</button></>}
              {kind === 'verify' && <><button className="primary" onClick={approve}>{tx("Verify & close")}</button><button className="danger" onClick={() => setModal('fail')}>{tx("Failed — reopen")}</button></>}
              <Link className="button" to={ncrLink}>{kind === 'work' ? tx("Open to record the corrective work") : tx("Open the NCR")} <ExternalLink size={14} aria-hidden /></Link>
            </div>
          </>
        )}
      </div>
      {modal === 'decline' && <ReasonModal title={`${tx("Decline")} ${row.number}`} confirm="Decline" onClose={() => setModal(null)}
        onSubmit={async (c) => { await qualityRpc('decide_quality_acceptance', { id: row.entity_id, approve: false, comment: c }); setModal(null); onDone(`${row.number} declined`); }} />}
      {modal === 'decline_disposition' && <ReasonModal title={tx("Decline the disposition")} confirm="Decline" onClose={() => setModal(null)}
        onSubmit={async (c) => { await qualityRpc('quality_ncr_action', { id: row.entity_id, action: 'decline_disposition', comment: c }); setModal(null); onDone(`${row.number} disposition declined`); }} />}
      {modal === 'fail' && <ReasonModal title={tx("Verification failed")} label={tx("What is still wrong?")} danger confirm="Reopen" onClose={() => setModal(null)}
        onSubmit={async (c) => { await qualityRpc('quality_ncr_action', { id: row.entity_id, action: 'fail', comment: c }); setModal(null); onDone(`${row.number} reopened`); }} />}
    </>
  );
}

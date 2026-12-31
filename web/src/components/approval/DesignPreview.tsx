import { L } from '../../lib/i18n';
// Approvals inbox: design items (app.design_approvals_for) — reviews to give, C/D returns to resubmit,
// transmittals to acknowledge, design changes to decide. Reviews open the document (read it before deciding).
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import type { PlanQueueRow } from '../../lib/approvals';
import { dateTime, humanize } from '../../lib/format';
import { ReasonModal, toast } from '../ui';
import { designLink, designRpc } from '../design/data';

export function DesignPreview({ row, onDone, onActions }: { row: PlanQueueRow; onDone: (msg: string) => void; onActions: (a: object) => void }) {
  const [rejecting, setRejecting] = useState(false);
  const isChange = row.entity_type === 'design_change';
  const approve = async () => {
    await designRpc('decide_design_change', { id: row.entity_id, decision: 'approved' });
    onDone(`${row.number} approved`);
  };
  useEffect(() => { onActions(isChange ? { approve: () => void approve().catch((e) => toast.error(String(e instanceof Error ? e.message : e))), reject: () => setRejecting(true) } : {}); });
  const ack = async () => {
    await designRpc('acknowledge_design_transmittal', { id: row.entity_id });
    onDone(`${row.number} acknowledged`);
  };
  const run = (fn: () => Promise<void>) => () => void fn().catch((e) => toast.error(e instanceof Error ? e.message : String(e)));
  return (
    <>
      <div className="inbox-preview-head">
        <h2>{row.number}</h2>
        <div className="meta">{humanize(row.entity_type.replace('design_', 'design '))} · {humanize(row.status)}{row.requested_at ? ` · ${dateTime(row.requested_at)}` : ''}</div>
      </div>
      <div className="inbox-preview-body stack">
        <p>{row.title}</p>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          {row.actions.includes('acknowledge') && <button className="primary" onClick={run(ack)}>{L('Acknowledge receipt')}</button>}
          {isChange && <><button className="primary" onClick={run(approve)}>{L('Approve')}</button><button className="danger" onClick={() => setRejecting(true)}>{L('Reject')}</button></>}
          <Link className="button" to={designLink(row.entity_type, row.entity_id)}>
            {row.actions.includes('review') ? 'Open the document to review' : row.actions.includes('resubmit') ? 'Open to resubmit' : 'Open in Design'} <ExternalLink size={14} aria-hidden />
          </Link>
        </div>
      </div>
      {rejecting && <ReasonModal title={`Reject ${row.number}`} danger confirm="Reject" onClose={() => setRejecting(false)}
        onSubmit={async (note) => { await designRpc('decide_design_change', { id: row.entity_id, decision: 'rejected', note }); setRejecting(false); onDone(`${row.number} rejected`); }} />}
    </>
  );
}

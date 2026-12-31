// Approvals inbox: site custody (kind 'custody', app.custody_approvals_for in 20261230000010_custody.sql) — use to verify,
// returns to count in, handovers to accept, damage / loss to approve, held entries, open discrepancies.
// One-click decisions (verify, approve, accept a handover) happen here; anything with a quantity opens /custody.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import { useAsync, type Lookups } from '../../lib/hooks';
import type { PlanQueueRow } from '../../lib/approvals';
import { dateTime, qty } from '../../lib/format';
import { CUSTODY_KIND_LABELS } from '../../lib/contract-custody';
import { Attachments } from '../Attachments';
import { Banner, ErrorBanner, Loading, ReasonModal, useBusy } from '../ui';
import { custodyRpc, loadMove } from './data';
import { L as tx } from '../../lib/i18n';

interface Props { row: PlanQueueRow; L: Lookups; onDone: (msg: string) => void; onActions: (a: { approve?: () => void; reject?: () => void }) => void }

const ONE_CLICK: Record<string, { act: 'verify' | 'approve' | 'accept_transfer'; reject: 'reject' | 'reject_loss' | 'reject_transfer'; done: string }> = {
  custody_use: { act: 'verify', reject: 'reject', done: 'Use verified' },
  custody_loss: { act: 'approve', reject: 'reject_loss', done: 'Approved' },
  custody_transfer: { act: 'accept_transfer', reject: 'reject_transfer', done: 'Handover accepted' },
};

export function CustodyPreview({ row, L, onDone, onActions }: Props) {
  const isMove = !['custody_line', 'custody_case'].includes(row.entity_type);
  const q = useAsync(() => (isMove ? loadMove(row.entity_id) : Promise.resolve(null)), [row.entity_id, row.status], { key: 'custody-move' });
  const [rej, setRej] = useState(false);
  const { error, run } = useBusy();
  const one = ONE_CLICK[row.entity_type];
  const m = q.data;
  useEffect(() => {
    onActions(one && m ? {
      approve: () => void run(async () => { await custodyRpc('custody_action', { action: one.act, move_id: m.id }); onDone(one.done); }),
      reject: () => setRej(true),
    } : {});
  });
  if (isMove && !m) return <div className="inbox-preview-body">{q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : <Loading lines={4} />}</div>;
  const uom = m ? L.specUom(m.material_spec_id) : '';
  return (
    <div className="inbox-preview-body">
      <div className="inbox-preview-head">
        <h2><Link to={row.entity_type === 'custody_case' ? '/custody#cases' : '/custody#todo'}>{row.title} <ExternalLink size={14} aria-hidden /></Link></h2>
        {m && <div className="meta">{CUSTODY_KIND_LABELS[m.kind]} {tx('· recorded by')} {L.person(m.recorded_by)} {dateTime(m.event_at)}</div>}
      </div>
      <ErrorBanner error={error} />
      {m && (
        <dl className="kv">
          <dt>{tx('Holder')}</dt><dd>{L.person(m.holder_id)}</dd>
          <dt>{tx('Material')}</dt><dd>{L.spec(m.material_spec_id)} · {qty(m.declared_qty ?? -m.qty, uom)}</dd>
          {m.kind === 'use' && <><dt>{tx('Used on')}</dt><dd>{L.element(m.element_id)}</dd></>}
          {m.cause && <><dt>{tx('Cause')}</dt><dd>{m.cause}</dd></>}
          {m.note && <><dt>{tx('Note')}</dt><dd>{m.note}</dd></>}
        </dl>)}
      {row.entity_type === 'custody_use' && <p className="muted">{tx('Check the work and the quantity. Verified use becomes the material cost of that work.')}</p>}
      {row.entity_type === 'custody_loss' && m && <>
        {row.is_urgent && <Banner tone="warn">{tx('No photo attached — damage and losses can only be approved with one.')}</Banner>}
        <Attachments entityType="custody_move" entityId={m.id} emptyText={tx('No photo.')} />
      </>}
      {!one && <p><Link className="button" to={row.entity_type === 'custody_case' ? '/custody#cases' : '/custody#todo'}>{tx('Open site custody')}</Link></p>}
      {rej && m && one && (
        <ReasonModal title={tx('Reject')} label={tx('Reason')} danger confirm="Reject" onClose={() => setRej(false)}
          onSubmit={async (reason) => { await custodyRpc('custody_action', { action: one.reject, move_id: m.id, reason }); setRej(false); onDone('Rejected'); }} />)}
    </div>
  );
}

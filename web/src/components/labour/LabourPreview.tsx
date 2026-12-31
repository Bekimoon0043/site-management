// Approvals inbox (kind 'workforce', app.labour_admin_approvals_for in 20261230000080_labour_admin.sql):
// leave to decide, payroll corrections to approve / settle, site requests to decide / handle.
// Shows the essentials and opens the same drawer as /labour to act.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import { useAsync, type Lookups } from '../../lib/hooks';
import type { PlanQueueRow } from '../../lib/approvals';
import { date, money } from '../../lib/format';
import {
  CORRECTION_KIND_LABELS, LEAVE_TYPE_LABELS, SITE_REQUEST_CATEGORY_LABELS, type PayrollCorrection, type SiteAdminRequest, type WorkerLeave,
} from '../../lib/contract-labour';
import { ErrorBanner, Loading } from '../ui';
import { loadRoster } from '../workforce/data';
import { loadCorrection, loadLeaveRow, loadSiteRequest } from './data';
import { CorrectionDrawer, LeaveDrawer, SiteRequestDrawer } from '../../pages/workforce/LabourAdmin';

import { L as tx } from '../../lib/i18n';
interface Props { row: PlanQueueRow; L: Lookups; onDone: (msg: string) => void; onActions: (a: { approve?: () => void; reject?: () => void }) => void }

export const LABOUR_ENTITY_TYPES = new Set(['worker_leave', 'payroll_correction', 'site_admin_request']);
export const labourEntityLabel = (t: string) => (t === 'worker_leave' ? 'leave' : t === 'payroll_correction' ? 'pay correction' : 'site request');

type Item = { leave?: WorkerLeave | null; correction?: PayrollCorrection | null; request?: SiteAdminRequest | null };

export function LabourPreview({ row, L, onDone, onActions }: Props) {
  const [open, setOpen] = useState(false);
  useEffect(() => { onActions({ approve: () => setOpen(true) }); }); // A opens the decision drawer
  const roster = useAsync(() => loadRoster(row.project_id), [row.project_id], { key: 'worker-roster' });
  const q = useAsync<Item>(async () => (row.entity_type === 'worker_leave' ? { leave: await loadLeaveRow(row.entity_id) }
    : row.entity_type === 'payroll_correction' ? { correction: await loadCorrection(row.entity_id) } : { request: await loadSiteRequest(row.entity_id) }),
  [row.entity_id, row.status], { key: 'labour-item' });
  const tab = row.entity_type === 'worker_leave' ? 'leave' : row.entity_type === 'payroll_correction' ? 'corrections' : 'requests';
  const who = (id: string) => roster.data?.find((w) => w.id === id)?.full_name ?? '…';
  const d = q.data;
  const done = () => { setOpen(false); onDone(`${row.number} updated`); };
  return (
    <div className="inbox-preview-body">
      <div className="inbox-preview-head">
        <h2><Link to={`/labour#${tab}`}>{row.number} · {labourEntityLabel(row.entity_type)} <ExternalLink size={14} aria-hidden /></Link></h2>
        <div className="meta">{row.title}</div>
      </div>
      {q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : !d ? <Loading lines={4} /> : (
        <>
          {d.leave && <dl className="kv"><dt>{tx('Worker')}</dt><dd>{who(d.leave.worker_id)}</dd><dt>{tx('Kind')}</dt><dd>{tx(LEAVE_TYPE_LABELS[d.leave.leave_type])}</dd>
            <dt>{tx('Days')}</dt><dd>{date(d.leave.from_date)} – {date(d.leave.to_date)} ({d.leave.days})</dd>{d.leave.reason && <><dt>{tx('Reason')}</dt><dd>{d.leave.reason}</dd></>}
            <dt>{tx('Recorded by')}</dt><dd>{L.person(d.leave.requested_by)}</dd></dl>}
          {d.correction && <dl className="kv"><dt>{tx('Worker')}</dt><dd>{who(d.correction.worker_id)}</dd><dt>{tx('Kind')}</dt><dd>{tx(CORRECTION_KIND_LABELS[d.correction.kind])}</dd>
            <dt>{tx('Gross / net')}</dt><dd>{money(d.correction.amount)} / <strong>{money(d.correction.net)}</strong></dd><dt>{tx('Reason')}</dt><dd>{d.correction.reason}</dd>
            <dt>{tx('Prepared by')}</dt><dd>{L.person(d.correction.prepared_by)}</dd></dl>}
          {d.request && <dl className="kv"><dt>{tx('For')}</dt><dd>{tx(SITE_REQUEST_CATEGORY_LABELS[d.request.category])}</dd><dt>{tx('What')}</dt><dd>{d.request.title}{d.request.qty ? ` × ${d.request.qty}` : ''}</dd>
            {d.request.needed_by && <><dt>{tx('Needed by')}</dt><dd>{date(d.request.needed_by)}</dd></>}{d.request.details && <><dt>{tx('Details')}</dt><dd>{d.request.details}</dd></>}
            <dt>{tx('Asked by')}</dt><dd>{L.person(d.request.requested_by)}</dd></dl>}
          {!d.leave && !d.correction && !d.request ? <p className="muted">{tx('This item is no longer available.')}</p>
            : <button className="primary" onClick={() => setOpen(true)}>{tx('Decide…')}</button>}
        </>
      )}
      {open && d?.leave && <LeaveDrawer leave={d.leave} roster={roster.data ?? []} onClose={() => setOpen(false)} onDone={done} />}
      {open && d?.correction && <CorrectionDrawer correction={d.correction} roster={roster.data ?? []} onClose={() => setOpen(false)} onDone={done} />}
      {open && d?.request && <SiteRequestDrawer request={d.request} onClose={() => setOpen(false)} onDone={done} />}
    </div>
  );
}

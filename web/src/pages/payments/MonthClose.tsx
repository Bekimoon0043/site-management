// /finance/close — finance month close (separate from the EVM progress periods). A closed month refuses new or changed
// invoices and expenses dated in it; late costs move to the next open month. Reopening needs a reason and is logged.
import { useState } from 'react';
import { Lock } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { date } from '../../lib/format';
import { Badge, Banner, Card, DataTable, ErrorBanner, Loading, Page, ReasonModal, toast, useBusy } from '../../components/ui';
import { etb } from '../../components/payments/data';
import { canFc, fcRpc, lastMonth, loadPeriodChecks, loadPeriods, monthLabel, type PeriodChecks } from '../../components/finance/controls-data';
import '../../components/finance/finance.css';

import { L, L as tx } from '../../lib/i18n';
const CHECKS: { key: keyof PeriodChecks; label: string; to: string }[] = [
  { key: 'invoices_not_approved', label: 'Supplier invoices dated in the month, not approved yet', to: '/payments/invoices' },
  { key: 'approved_unpaid', label: 'Approved payments not paid yet', to: '/finance/payments' },
  { key: 'batches_not_sent', label: 'Payment batches not sent', to: '/finance/payments' },
  { key: 'petty_unclaimed', label: 'Petty cash expenses not claimed', to: '/payments/petty-cash' },
  { key: 'advances_overdue', label: 'Overdue advances', to: '/finance/advances' },
  { key: 'payee_changes_pending', label: 'Bank-detail changes waiting for confirmation', to: '/approvals' },
  { key: 'plant_unposted', label: 'Hired-plant days not posted to cost', to: '/plant' },
];

export function MonthClose() {
  const projectId = useProjectId();
  const role = useAuth().profile?.role;
  const lk = useLookups(projectId);
  const [month, setMonth] = useState(lastMonth());
  const pq = useAsync(() => loadPeriods(projectId), [projectId], { key: 'fc-periods' });
  const cq = useAsync(() => loadPeriodChecks(projectId, month), [projectId, month], { key: 'fc-period-checks' });
  const [reopen, setReopen] = useState<string | null>(null);
  const { busy, error, run } = useBusy();
  const can = canFc(role, 'closeMonth');
  const rec = (pq.data ?? []).find((p) => p.month.slice(0, 7) === month);
  const closed = rec?.status === 'closed';
  const c = cq.data;
  const open = c ? CHECKS.filter((k) => Number(c[k.key]) > 0) : [];
  const close = () => void run(async () => {
    await fcRpc('finance_period_action', { project_id: projectId, month: `${month}-01`, action: 'close' });
    toast.success(`${monthLabel(month)} ${tx('closed')}`); pq.reload(); cq.reload();
  });
  return (
    <Page title={L('Month close')} subtitle={L('Lock a finished month so its invoices, expenses and costs stay as reported')}
      actions={can && !closed ? <button className="primary" disabled={busy || month >= new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 7)} onClick={close}><Lock size={16} aria-hidden />{L('Close')}{' '}{monthLabel(month)}</button> : undefined}>
      <ErrorBanner error={error ?? pq.error ?? cq.error} onRetry={() => { pq.reload(); cq.reload(); }} />
      <div className="row" style={{ gap: 8 }}>
        <input type="month" aria-label={L('Month')} value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
        {closed ? <Badge tone="success" label={`${tx('Closed')} ${date(rec?.closed_at)} by ${lk.data?.person(rec?.closed_by ?? null) ?? ''}`} />
          : rec?.status === 'reopened' ? <Badge tone="warning" label={L('Reopened')} /> : <Badge tone="neutral" label={L('Open')} />}
      </div>
      <Card title={`${tx('Before closing')} ${monthLabel(month)}`} sub={c ? `${tx('Project cost dated in the month')}: ${etb(c.cost_total)} ETB` : undefined}>
        {!c ? <Loading lines={3} /> : !open.length ? <Banner tone="ok">{L('Nothing is left open for this month.')}</Banner> : (
          <ul className="stack tight" style={{ margin: 0, paddingLeft: 18 }}>
            {open.map((k) => <li key={k.key}><a href={k.to}>{k.label}</a>: <b>{Number(c[k.key])}</b></li>)}
          </ul>
        )}
        <p className="muted small-text mt-2">{L('You may still close with open items. After closing, invoices and petty cash dated in the month are refused and late costs are dated into the next open month.')}</p>
      </Card>
      <Card title={L('Closed months')}>
        {!pq.data ? <Loading lines={2} /> : (
          <DataTable rows={pq.data} rowKey={(p) => p.id} empty={{ title: L('No month closed yet'), body: tx('Close a month once its invoices and payments are in.') }}
            columns={[
              { key: 'month', label: L('Month'), value: (p) => monthLabel(p.month) },
              { key: 'status', label: L('Status'), render: (p) => <Badge tone={p.status === 'closed' ? 'success' : 'warning'} label={p.status === 'closed' ? tx('Closed') : tx('Reopened')} /> },
              { key: 'closed', label: L('Closed'), value: (p) => (p.closed_at ? `${date(p.closed_at)} · ${lk.data?.person(p.closed_by) ?? ''}` : '') },
              { key: 'reopen_reason', label: L('Last reopened'), value: (p) => (p.reopened_at ? `${date(p.reopened_at)} — ${p.reopen_reason ?? ''}` : '') },
              { key: 'x', label: '', render: (p) => (can && p.status === 'closed' ? <button className="small" onClick={() => setReopen(p.month)}>{L('Reopen')}</button> : null) },
            ]} />
        )}
      </Card>
      {reopen && <ReasonModal title={`${tx('Reopen')} ${monthLabel(reopen)}`} confirm={tx('Reopen')} label={L('Why it is reopened (logged and sent to finance and the manager)')}
        onSubmit={async (t) => { await fcRpc('finance_period_action', { project_id: projectId, month: reopen, action: 'reopen', reason: t }); toast.success(L('Month reopened')); pq.reload(); }}
        onClose={() => setReopen(null)} />}
    </Page>
  );
}

// Finance → Cash flow: 13-week forecast (client receipts vs payments due), the movements behind it and the finance
// overview (receivable ageing, retention receivable / payable, approved and overdue payables, petty cash in hand).
import { useState } from 'react';
import { date } from '../../lib/format';
import type { CashFlowItem, CashFlowWeek } from '../../lib/contract-finance';
import { Banner, Card, DataTable, ErrorBanner, Field, Kpi, Loading } from '../ui';
import { useAsync } from '../../lib/hooks';
import { etb } from '../payments/data';
import { loadCashFlow, loadCashItems, loadOverview } from './data';
import './finance.css';

import { L } from '../../lib/i18n';
const BUCKET: Record<string, string> = {
  client: 'Client certificate', suppliers: 'Supplier invoice', committed: 'Ordered, not invoiced', subcontractors: 'Subcontractor certificate',
  labour: 'Labour payroll', petty_cash: 'Petty cash claim',
};

export function CashFlow({ projectId }: { projectId: string }) {
  const [weeks, setWeeks] = useState(13);
  const fq = useAsync(() => loadCashFlow(projectId, weeks), [projectId, weeks], { key: 'cash-flow' });
  const iq = useAsync(() => loadCashItems(projectId), [projectId], { key: 'cash-flow-items' });
  const oq = useAsync(() => loadOverview(projectId), [projectId], { key: 'finance-overview' });
  const rows = fq.data ?? [];
  const o = oq.data;
  const max = Math.max(1, ...rows.map((r) => Math.max(Number(r.client_in), outOf(r))));
  const firstNeg = rows.find((r) => Number(r.cumulative) < 0);
  return (
    <div className="stack">
      <ErrorBanner error={fq.error ?? oq.error ?? iq.error} onRetry={() => { fq.reload(); oq.reload(); iq.reload(); }} />
      {o && (
        <div className="kpis">
          <Kpi label={L('Owed by the client')} value={etb(o.receivable)} unit="ETB"
            hint={`> 60 ${L('days')} ${etb(Number(o.receivable_ageing.d61_90) + Number(o.receivable_ageing.d90_plus))}`} />
          <Kpi label={L('Retention still held by the client')} value={etb(o.retention_receivable)} unit="ETB" hint={L('After recorded releases')} />
          <Kpi label={L('Approved, to pay')} value={etb(o.payable_approved)} unit="ETB" hint={Number(o.payable_overdue) ? `${etb(o.payable_overdue)} ${L('past due')}` : undefined} />
          <Kpi label={L('Retention we hold (subcontractors)')} value={etb(o.retention_payable)} unit="ETB" />
          <Kpi label={L('Petty cash in hand')} value={etb(o.petty_cash_in_hand)} unit="ETB" />
        </div>
      )}
      {o && (
        <Card title={L('Client receivable ageing')} sub={L('Certified, not yet received — days since certification')}>
          <dl className="pay-summary">
            <dt>{L('0–30 days')}</dt><dd>{etb(o.receivable_ageing.d0_30)}</dd>
            <dt>{L('31–60 days')}</dt><dd>{etb(o.receivable_ageing.d31_60)}</dd>
            <dt>{L('61–90 days')}</dt><dd>{etb(o.receivable_ageing.d61_90)}</dd>
            <dt>{L('Over 90 days')}</dt><dd className={Number(o.receivable_ageing.d90_plus) ? 'minus' : undefined}>{etb(o.receivable_ageing.d90_plus)}</dd>
          </dl>
        </Card>
      )}
      {firstNeg && <Banner tone="warn">{L('Cash goes negative in the week of')}{' '}{date(firstNeg.week_start)} ({etb(firstNeg.cumulative)}{' '}{L('ETB) — chase receipts or reschedule payments.')}</Banner>}
      <Card flush title={L('Cash-flow forecast')} sub={L('Week by week: client receipts and committed payments within the selected horizon. Overdue items fall in this week; later movements remain in the drill-down below.')}
        actions={<Field label={L('Weeks')}><select value={weeks} onChange={(e) => setWeeks(Number(e.target.value))}>{[8, 13, 26].map((w) => <option key={w} value={w}>{w}</option>)}</select></Field>}>
        {!fq.data ? <Loading lines={6} /> : (
          <DataTable rows={rows} rowKey={(r) => r.week_start} exportName="cash-flow-forecast"
            columns={[
              { key: 'week_start', label: L('Week of'), id: true, render: (r) => date(r.week_start) },
              { key: 'client_in', label: L('In (client)'), align: 'right', render: (r) => etb(r.client_in) },
              { key: 'suppliers_out', label: L('Suppliers'), align: 'right', render: (r) => etb(r.suppliers_out) },
              { key: 'committed_out', label: L('Open POs'), align: 'right', render: (r) => etb(r.committed_out) },
              { key: 'subcontractors_out', label: L('Subcontractors'), align: 'right', render: (r) => etb(r.subcontractors_out) },
              { key: 'labour_out', label: L('Labour'), align: 'right', render: (r) => etb(r.labour_out) },
              { key: 'petty_cash_out', label: L('Petty cash'), align: 'right', render: (r) => etb(r.petty_cash_out) },
              { key: 'bar', label: L('In / out'), value: (r) => Number(r.net), render: (r) => (
                <span className="cf-bar" aria-hidden><span className="in" style={{ width: `${(Number(r.client_in) / max) * 60}px` }} /><span className="out" style={{ width: `${(outOf(r) / max) * 60}px` }} /></span>) },
              { key: 'net', label: L('Net'), align: 'right', render: (r) => <span className={Number(r.net) < 0 ? 'cf-neg' : undefined}>{etb(r.net)}</span> },
              { key: 'cumulative', label: L('Cumulative'), align: 'right', render: (r) => <b className={Number(r.cumulative) < 0 ? 'cf-neg' : undefined}>{etb(r.cumulative)}</b> },
            ]} />
        )}
      </Card>
      <Card flush title={L('Movements behind the forecast')}>
        <DataTable rows={iq.data ?? []} rowKey={(r: CashFlowItem) => `${r.bucket}:${r.ref}`} loading={!iq.data} exportName="cash-flow-items" maxHeight="50vh"
          empty={{ title: L('Nothing expected') }}
          columns={[
            { key: 'due', label: L('Expected'), render: (r) => date(r.due) },
            { key: 'direction', label: L('In / out'), value: (r) => (r.direction === 'in' ? 'In' : 'Out') },
            { key: 'bucket', label: L('Type'), value: (r) => BUCKET[r.bucket] ?? r.bucket },
            { key: 'ref', label: L('Document'), id: true },
            { key: 'party', label: L('Party') },
            { key: 'amount', label: L('Amount'), align: 'right', render: (r) => <span className={r.direction === 'out' ? 'minus' : undefined}>{etb(r.amount)}</span> },
          ]} />
      </Card>
    </div>
  );
}

const outOf = (r: CashFlowWeek) => Number(r.suppliers_out) + Number(r.subcontractors_out) + Number(r.labour_out) + Number(r.petty_cash_out) + Number(r.committed_out);

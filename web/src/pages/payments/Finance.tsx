// /payments/finance — finance officer's queue: approved certificates / payrolls to pay (payment voucher), the payment
// register (all documents, filterable, exportable) and subcontractor statements.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { date } from '../../lib/format';
import { PAYMENT_METHOD_LABELS, PAYMENT_STATUS_LABELS, canPay, type PaymentRegisterRow, type PaymentStatus, type SubcontractRow } from '../../lib/contract-payments';
import { Card, DataTable, Empty, ErrorBanner, FilterBar, FilterSelect, Kpi, Page, Tabs, useHashTab } from '../../components/ui';
import { PaymentActions, PaymentStatusBadge } from '../../components/payments/PaymentActions';
import { etb, loadRegister, loadSubcontracts } from '../../components/payments/data';
import '../../components/payments/payments.css';
import { CashFlow } from '../../components/finance/CashFlow';
import { TaxReport } from '../../components/finance/TaxReport';
import { canFin } from '../../components/finance/data';

import { L as tx } from '../../lib/i18n';
const TABS = ['to-pay', 'register', 'statements', 'cash-flow', 'tax'] as const;
const docLink = (r: Pick<PaymentRegisterRow, 'doc_type' | 'id'>) => (r.doc_type === 'payroll' ? `/payments/payroll/${r.id}` : `/payments/certificates/${r.id}`);

export function Finance() {
  const projectId = useProjectId();
  const auth = useAuth();
  const lk = useLookups(projectId);
  const [tab, setTab] = useHashTab(TABS, 'to-pay');
  const q = useAsync(() => loadRegister(projectId), [projectId], { key: 'payment-register' });
  const sq = useAsync(() => loadSubcontracts(projectId), [projectId], { key: 'subcontracts' });
  const [st, setSt] = useState('');
  if (!canPay(auth.profile?.role, 'payment.view')) return <Page title={tx('Finance')}><Empty title={tx('No access')} /></Page>;
  const rows = q.data ?? [];
  const toPay = rows.filter((r) => r.status === 'approved');
  const month = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 7);
  const paidMonth = rows.filter((r) => r.status === 'paid' && (r.payment_date ?? '').startsWith(month));
  const sum = (xs: PaymentRegisterRow[]) => xs.reduce((s, r) => s + Number(r.net), 0);
  const inFlow = rows.filter((r) => r.status === 'submitted' || r.status === 'checked');
  const L = lk.data;
  const reports = canFin(auth.profile?.role, 'reports') && auth.canSeePrices;
  return (
    <Page title={tx('Finance')} subtitle={tx('Approved payments to pay, the payment register and subcontractor statements')}>
      <div className="kpis">
        <Kpi label={tx('To pay')} value={etb(sum(toPay))} unit="ETB" hint={`${toPay.length} ${tx(toPay.length === 1 ? 'approved document' : 'approved documents')}`} />
        <Kpi label={tx('In approval')} value={etb(sum(inFlow))} unit="ETB" hint={`${inFlow.length} ${tx('being checked / approved')}`} />
        <Kpi label={tx('Paid this month')} value={etb(sum(paidMonth))} unit="ETB" hint={`${paidMonth.length} ${tx(paidMonth.length === 1 ? 'payment' : 'payments')}`} />
      </div>
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'to-pay', label: tx('To pay'), count: toPay.length, hot: toPay.length > 0 }, { key: 'register', label: tx('Payment register') }, { key: 'statements', label: tx('Subcontractor statements') },
        ...(reports ? [{ key: 'cash-flow' as const, label: tx('Cash flow') }, { key: 'tax' as const, label: tx('Tax report') }] : [])]} />
      <ErrorBanner error={q.error ?? sq.error} onRetry={q.reload} />
      <div className="mt-3 stack">
        {tab === 'to-pay' && <p className="small-text muted mb-0">{tx('Supplier invoices and petty cash claims are paid from')}{' '}<Link to="/payments/invoices">{tx('Supplier invoices')}</Link> and <Link to="/payments/petty-cash">{tx('Petty cash')}</Link>{' '}{tx('(also in your Approvals inbox).')}</p>}
        {tab === 'to-pay' && (!toPay.length ? <Empty title={tx('Nothing to pay')}>{tx('Certificates and payrolls appear here once the manager approves them.')}</Empty> : toPay.map((r) => (
          <Card key={r.id} title={<Link to={docLink(r)}>{r.number}</Link>} sub={`${r.party} · ${date(r.period_from)} → ${date(r.period_to)} · ${tx('approved')} ${date(r.approved_at)} by ${L?.person(r.approved_by) ?? ''}`}>
            <dl className="pay-summary">
              <dt>{tx('Gross')}</dt><dd>{etb(r.gross)}</dd>{Number(r.vat) > 0 && <><dt>VAT</dt><dd>+ {etb(r.vat)}</dd></>}
              <dt>{tx('Deductions')}</dt><dd className="minus">− {etb(r.deductions)}</dd><dt>{tx('Tax withheld')}</dt><dd className="minus">− {etb(r.tax)}</dd>
              <dt className="total">{tx('Net to pay')}</dt><dd className="total">{etb(r.net)}</dd>
            </dl>
            <div className="mt-2"><PaymentActions docType={r.doc_type} id={r.id} number={r.number} status={r.status} preparedBy={r.prepared_by} checkedBy={r.checked_by} net={Number(r.net)} onDone={q.reload} /></div>
          </Card>
        )))}
        {tab === 'register' && (
          <Card flush>
            <div className="pad" style={{ paddingBottom: 0 }}>
              <FilterBar><FilterSelect label={tx('Status')} value={st} onChange={setSt} options={(Object.keys(PAYMENT_STATUS_LABELS) as PaymentStatus[]).map((k) => ({ value: k, label: tx(PAYMENT_STATUS_LABELS[k]) }))} /></FilterBar>
            </div>
            <DataTable rows={rows.filter((r) => !st || r.status === st)} rowKey={(r: PaymentRegisterRow) => r.id} loading={!q.data} exportName="payment-register"
              empty={{ title: tx('No payment documents yet') }}
              columns={[
                { key: 'number', label: tx('Document'), id: true, render: (r) => <Link to={docLink(r)}>{r.number}</Link> },
                { key: 'type', label: tx('Type'), value: (r) => (r.doc_type === 'payroll' ? tx('Labour payroll') : tx('Subcontractor certificate')) },
                { key: 'party', label: tx('Payee') },
                { key: 'period', label: tx('Period'), value: (r) => r.period_to, render: (r) => `${date(r.period_from)} → ${date(r.period_to)}` },
                { key: 'gross', label: tx('Gross'), align: 'right', render: (r) => etb(r.gross) },
                { key: 'tax', label: tx('Tax withheld'), align: 'right', render: (r) => etb(r.tax) },
                { key: 'net', label: tx('Net'), align: 'right', render: (r) => <b>{etb(r.net)}</b> },
                { key: 'status', label: tx('Status'), render: (r) => <PaymentStatusBadge status={r.status} /> },
                { key: 'paid', label: tx('Paid'), value: (r) => r.payment_date ?? '', render: (r) => (r.payment_date ? `${date(r.payment_date)} · ${r.payment_method ? tx(PAYMENT_METHOD_LABELS[r.payment_method]) : ''}${r.payment_ref ? ` ${r.payment_ref}` : ''}` : '—') },
              ]} />
          </Card>
        )}
        {tab === 'statements' && <Statements rows={sq.data ?? []} loading={!sq.data} />}
        {tab === 'cash-flow' && (reports ? <CashFlow projectId={projectId} /> : <Empty title={tx('No access')}>{tx('Cash flow is for finance and management.')}</Empty>)}
        {tab === 'tax' && (reports ? <TaxReport projectId={projectId} /> : <Empty title={tx('No access')}>{tx('The tax report is for finance and management.')}</Empty>)}
      </div>
    </Page>
  );
}

function Statements({ rows, loading }: { rows: SubcontractRow[]; loading: boolean }) {
  const totals = useMemo(() => rows.reduce((s, r) => ({ v: s.v + Number(r.contract_value), c: s.c + Number(r.certified_to_date), p: s.p + Number(r.paid_to_date), ret: s.ret + Number(r.retention_held) }), { v: 0, c: 0, p: 0, ret: 0 }), [rows]);
  return (
    <Card flush title={tx('Subcontractor statements')} sub={`${tx('Contracts')} ${etb(totals.v)} · ${tx('certified')} ${etb(totals.c)} · ${tx('paid')} ${etb(totals.p)} · ${tx('retention held')} ${etb(totals.ret)} ETB`}>
      <DataTable rows={rows} rowKey={(r: SubcontractRow) => r.id} loading={loading} exportName="subcontractor-statements" empty={{ title: tx('No subcontracts') }}
        columns={[
          { key: 'number', label: tx('Subcontract'), id: true }, { key: 'subcontractor_name', label: tx('Subcontractor') }, { key: 'subcontractor_tin', label: 'TIN' },
          { key: 'contract_value', label: tx('Contract'), align: 'right', render: (r) => etb(r.contract_value) },
          { key: 'certified_to_date', label: tx('Certified to date'), align: 'right', render: (r) => etb(r.certified_to_date) },
          { key: 'paid_to_date', label: tx('Paid (net)'), align: 'right', render: (r) => etb(r.paid_to_date) },
          { key: 'advance', label: tx('Advance outstanding'), align: 'right', value: (r) => Number(r.advance_amount) - Number(r.advance_recovered), render: (r) => etb(Number(r.advance_amount) - Number(r.advance_recovered)) },
          { key: 'retention_held', label: tx('Retention held'), align: 'right', render: (r) => etb(r.retention_held) },
        ]} />
    </Card>
  );
}

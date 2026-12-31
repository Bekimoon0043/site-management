// Approvals inbox: finance controls (kind 'finance', app.finance_controls_approvals_for in 20261231000040_finance_controls.sql) —
// payment batches to approve (manager, not the preparer) or send (finance), bank-detail changes to confirm by a second person,
// advances to approve, and overdue advances to follow up.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import { useAsync, type Lookups } from '../../lib/hooks';
import type { PlanQueueRow } from '../../lib/approvals';
import { date } from '../../lib/format';
import { check, supabase } from '../../lib/supabase';
import { Badge, Banner, ErrorBanner, Loading, ReasonModal } from '../ui';
import { etb } from '../payments/data';
import { DOC_LABELS, METHOD_LABELS, fcRpc, loadBatchLines, loadPayeeChange, type Advance, type PaymentBatch } from './controls-data';

import { L as tx } from '../../lib/i18n';
interface Props { row: PlanQueueRow; L: Lookups; onDone: (msg: string) => void; onActions: (a: { approve?: () => void; reject?: () => void }) => void }

const PAYEE_KIND: Record<string, string> = { subcontractor: 'Subcontractor', supplier: 'Supplier', labour_worker: 'Worker' };

export function FinanceControlsPreview(p: Props) {
  if (p.row.entity_type === 'payment_batch') return <BatchPreview {...p} />;
  if (p.row.entity_type === 'payee_bank_change') return <PayeePreview {...p} />;
  return <AdvancePreview {...p} />;
}

function BatchPreview({ row, L, onDone, onActions }: Props) {
  const q = useAsync(async () => {
    const b = check(await supabase.from('payment_batches').select('*').eq('id', row.entity_id).maybeSingle()) as PaymentBatch | null;
    const acct = b ? check(await supabase.from('company_bank_accounts').select('name, account_no').eq('id', b.bank_account_id).maybeSingle()) as { name: string; account_no: string } | null : null;
    return b ? { b, acct, lines: (await loadBatchLines(b.id)).filter((l) => l.status !== 'removed') } : null;
  }, [row.entity_id, row.status], { key: 'fc-inbox-batch' });
  const [ret, setRet] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const d = q.data;
  const send = row.actions.includes('send');
  const go = async (action: string) => {
    setErr(null);
    try { await fcRpc('payment_batch_action', { batch_id: row.entity_id, action, refs: action === 'send' ? {} : undefined }); onDone(`${row.number} ${action === 'send' ? 'sent — payments recorded' : 'approved'}`); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  };
  const live = !!d && (send ? d.b.status === 'approved' : d.b.status === 'submitted');
  useEffect(() => { onActions(live ? { approve: () => void go(send ? 'send' : 'approve'), reject: send ? undefined : () => setRet(true) } : {}); });
  if (!d) return <div className="inbox-preview-body">{q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : <Loading lines={6} />}</div>;
  const { b, acct, lines } = d;
  return (
    <div className="inbox-preview-body">
      <div className="inbox-preview-head">
        <h2><Link to="/finance/payments#batches">{tx('Payment batch')}{' '}{b.number} · {etb(b.total)} ETB <ExternalLink size={14} aria-hidden /></Link></h2>
        <div className="meta"><Badge tone={send ? 'info' : 'warning'} label={send ? tx('Approved — mark sent') : tx('To approve')} icon={null} />{' '}{tx('· prepared by')}{' '}{L.person(b.prepared_by)}</div>
      </div>
      <ErrorBanner error={err} />
      <dl className="kv">
        <dt>{tx('From')}</dt><dd>{acct ? `${acct.name} · ${acct.account_no}` : '—'} · {tx(METHOD_LABELS[b.method])}</dd>
        <dt>{tx('Pay on')}</dt><dd>{date(b.value_date)}</dd>
        {b.note && <><dt>{tx('Note')}</dt><dd>{b.note}</dd></>}
      </dl>
      <table className="table compact">
        <thead><tr><th>{tx('Document')}</th><th>{tx('Pay to')}</th><th>{tx('Account')}</th><th className="num">{tx('Amount')}</th></tr></thead>
        <tbody>{lines.map((l) => <tr key={l.id}><td>{l.doc_number}<div className="muted small-text">{tx(DOC_LABELS[l.doc_type])}</div></td><td>{l.payee_name}</td><td>{l.payee_account ?? '—'}</td><td className="num">{etb(l.amount)}</td></tr>)}</tbody>
      </table>
      <p className="muted small-text">{send ? tx('Mark sent once the bank has the transfer or the cheques are written — every document is recorded as paid.') : tx('Approving checks again that every payment is still approved and unpaid, and that no bank details are waiting.')}</p>
      {ret && <ReasonModal title={`${tx('Return')} ${b.number} ${tx('to finance')}`} confirm={tx('Return')} onClose={() => setRet(false)}
        onSubmit={async (t) => { await fcRpc('payment_batch_action', { batch_id: b.id, action: 'return', comment: t }); onDone(`${b.number} returned`); }} />}
    </div>
  );
}

function PayeePreview({ row, L, onDone, onActions }: Props) {
  const q = useAsync(() => loadPayeeChange(row.entity_id), [row.entity_id, row.status], { key: 'fc-inbox-payee' });
  const [act, setAct] = useState<'confirm' | 'reject' | null>(null);
  const c = q.data;
  useEffect(() => { onActions(c?.status === 'pending' ? { approve: () => setAct('confirm'), reject: () => setAct('reject') } : {}); });
  if (!c) return <div className="inbox-preview-body">{q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : q.data === null ? <Banner>{tx('This change is no longer open.')}</Banner> : <Loading lines={5} />}</div>;
  const row2 = (label: string, o: string | null, n: string | null) => (o ?? '') === (n ?? '') ? null
    : <tr key={label}><td>{label}</td><td><s>{o || '—'}</s></td><td><b>{n || '—'}</b></td></tr>;
  return (
    <div className="inbox-preview-body">
      <div className="inbox-preview-head">
        <h2>{tx('New bank details ·')}{' '}{c.payee_name}</h2>
        <div className="meta"><Badge tone="danger" label={tx('Second person must confirm')} icon={null} /> · {PAYEE_KIND[c.payee_kind]}{' '}{tx('· asked by')}{' '}{L.person(c.requested_by)} {date(c.requested_at)}</div>
      </div>
      <table className="table compact">
        <thead><tr><th></th><th>{tx('Now')}</th><th>{tx('Change to')}</th></tr></thead>
        <tbody>{row2('Bank', c.old_bank_name, c.new_bank_name)}{row2('Account', c.old_bank_account, c.new_bank_account)}{row2('TIN', c.old_tin, c.new_tin)}</tbody>
      </table>
      {c.reason && <p>{tx('Reason: “')}{c.reason}”</p>}
      <Banner tone="warn">{tx('Confirm only after checking with the payee by phone on a number you already have, or against a signed letter. Payments to')}{' '}{c.payee_name}{' '}{tx('wait until this is decided.')}</Banner>
      {act && <ReasonModal title={act === 'confirm' ? `${tx('Confirm new bank details for')} ${c.payee_name}` : `${tx('Reject the change for')} ${c.payee_name}`}
        confirm={act === 'confirm' ? tx('Confirm') : tx('Reject')} danger={act === 'reject'} required={act === 'reject'}
        label={act === 'confirm' ? tx('How you checked it (optional)') : tx('Why')} onClose={() => setAct(null)}
        onSubmit={async (note) => { await fcRpc('payee_change_action', { change_id: c.id, action: act, note: note || undefined }); onDone(`${c.number} ${act === 'confirm' ? 'confirmed' : 'rejected'}`); }} />}
    </div>
  );
}

function AdvancePreview({ row, L, onDone, onActions }: Props) {
  const q = useAsync(async () => check(await supabase.from('v_fin_advances').select('*').eq('id', row.entity_id).maybeSingle()) as Advance | null,
    [row.entity_id, row.status], { key: 'fc-inbox-advance' });
  const [act, setAct] = useState<'reject' | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const a = q.data;
  const decide = !!a && a.status === 'requested' && row.actions.includes('approve');
  const approve = async () => {
    setErr(null);
    try { await fcRpc('advance_action', { advance_id: row.entity_id, action: 'approve' }); onDone(`${row.number} approved`); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  };
  useEffect(() => { onActions(decide ? { approve: () => void approve(), reject: () => setAct('reject') } : {}); });
  if (!a) return <div className="inbox-preview-body">{q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : <Loading lines={5} />}</div>;
  return (
    <div className="inbox-preview-body">
      <div className="inbox-preview-head">
        <h2><Link to="/finance/advances">{tx('Advance')}{' '}{a.number} · {a.holder_name} <ExternalLink size={14} aria-hidden /></Link></h2>
        <div className="meta">{a.overdue ? <Badge tone="danger" label={tx('Overdue')} icon={null} /> : <Badge tone="warning" label={tx('To approve')} icon={null} />}{' '}{tx('· asked by')}{' '}{L.person(a.requested_by)}</div>
      </div>
      <ErrorBanner error={err} />
      <dl className="kv">
        <dt>{tx('What for')}</dt><dd>{a.purpose}</dd>
        <dt>{tx('Amount')}</dt><dd>{etb(a.amount)} ETB{Number(a.ceiling) !== Number(a.amount) ? ` · ${tx('ceiling')} ${etb(a.ceiling)}` : ''}</dd>
        <dt>{tx('Settle by')}</dt><dd>{date(a.due_date)}</dd>
        {a.status === 'issued' && <><dt>{tx('Outstanding')}</dt><dd><strong className={a.overdue ? 'danger-text' : ''}>{etb(a.balance)} ETB</strong> of {etb(a.issued)} issued</dd></>}
      </dl>
      {a.overdue && <p className="muted small-text">{tx('Ask the holder to bring receipts or refund the rest; finance can also recover it from their next payroll or payment.')}</p>}
      {act && <ReasonModal title={`${tx('Reject advance')} ${a.number}`} confirm={tx('Reject')} danger onClose={() => setAct(null)}
        onSubmit={async (t) => { await fcRpc('advance_action', { advance_id: a.id, action: 'reject', note: t }); onDone(`${a.number} rejected`); }} />}
    </div>
  );
}

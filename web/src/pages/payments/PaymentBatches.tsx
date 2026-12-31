// /finance/payments — payment batches (finance prepares a list of approved payments → a manager approves → finance sends,
// which pays every document in it), bank reconciliation per account and month, and the company bank accounts.
import { useMemo, useState } from 'react';
import { Plus, Upload, Wand2 } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { date } from '../../lib/format';
import {
  Badge, Banner, Card, DataTable, Drawer, Empty, ErrorBanner, Field, Kpi, Loading, Modal, Page, ReasonModal, Tabs, toast, useBusy, useHashTab,
} from '../../components/ui';
import { etb } from '../../components/payments/data';
import {
  DOC_LABELS, METHOD_LABELS, canFc, fcRpc, lastMonth, loadBankAccounts, loadBatchLines, loadBatches, loadPayable, loadReconciliation, monthLabel,
  parseCsv, today, type BankAccount, type BookItem, type PaymentBatch, type StatementLine,
} from '../../components/finance/controls-data';
import '../../components/finance/finance.css';

import { L, L as tx } from '../../lib/i18n';
const TABS = ['batches', 'bank', 'accounts'] as const;
type TabKey = typeof TABS[number];

export function PaymentBatches() {
  const projectId = useProjectId();
  const role = useAuth().profile?.role;
  const [tab, setTab] = useHashTab<TabKey>(TABS, 'batches');
  const aq = useAsync(() => loadBankAccounts(), [], { key: 'fc-bank-accounts' });
  const [newBatch, setNewBatch] = useState(false);
  const [newAcct, setNewAcct] = useState<BankAccount | 'new' | null>(null);
  const accounts = (aq.data ?? []).filter((a) => a.project_id == null || a.project_id === projectId);
  const action = tab === 'batches' && canFc(role, 'prepareBatch')
    ? <button className="primary" disabled={!accounts.some((a) => a.is_active)} title={accounts.length ? undefined : L('Add a bank account first')} onClick={() => setNewBatch(true)}><Plus size={16} aria-hidden />{L('New batch')}</button>
    : tab === 'accounts' && canFc(role, 'bankAccounts') ? <button className="primary" onClick={() => setNewAcct('new')}><Plus size={16} aria-hidden />{L('Add account')}</button> : undefined;
  return (
    <Page title={L('Payments & bank')} subtitle={L('Pay approved documents in batches and check them against the bank statement')} actions={action}>
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'batches', label: L('Payment batches') }, { key: 'bank', label: L('Bank reconciliation') }, { key: 'accounts', label: L('Bank accounts') }]} />
      <ErrorBanner error={aq.error} onRetry={aq.reload} />
      {tab === 'batches' && <Batches projectId={projectId} accounts={accounts} />}
      {tab === 'bank' && (aq.data ? <BankRec accounts={accounts} /> : <Loading />)}
      {tab === 'accounts' && <Accounts accounts={accounts} loading={!aq.data} onEdit={canFc(role, 'bankAccounts') ? setNewAcct : undefined} />}
      {newBatch && <BatchModal projectId={projectId} accounts={accounts.filter((a) => a.is_active)} onClose={() => setNewBatch(false)} />}
      {newAcct && <AccountModal projectId={projectId} a={newAcct === 'new' ? null : newAcct} onClose={() => { setNewAcct(null); aq.reload(); }} />}
    </Page>
  );
}

// ---------------------------------------------------------------- batches
const BATCH_TONE: Record<string, 'neutral' | 'info' | 'warning' | 'success' | 'danger'> = { draft: 'neutral', submitted: 'warning', approved: 'info', sent: 'success', cancelled: 'danger' };
const BATCH_LABEL: Record<string, string> = { draft: 'Draft', submitted: 'Waiting for approval', approved: 'Approved — to send', sent: 'Sent', cancelled: 'Cancelled' };

function Batches({ projectId, accounts }: { projectId: string; accounts: BankAccount[] }) {
  const q = useAsync(() => loadBatches(projectId), [projectId], { key: 'fc-batches' });
  const lk = useLookups(projectId);
  const [open, setOpen] = useState<PaymentBatch | null>(null);
  const acct = (id: string) => accounts.find((a) => a.id === id)?.name ?? '';
  const rows = q.data ?? [];
  const waiting = rows.filter((b) => b.status === 'submitted');
  const toSend = rows.filter((b) => b.status === 'approved');
  return (
    <div className="stack">
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <div className="kpis">
        <Kpi label={L('Waiting for approval')} value={waiting.length} hint={waiting.length ? `${etb(waiting.reduce((s, b) => s + Number(b.total), 0))} ETB` : undefined} />
        <Kpi label={L('Approved, not sent')} value={toSend.length} hint={toSend.length ? `${etb(toSend.reduce((s, b) => s + Number(b.total), 0))} ETB` : undefined} />
        <Kpi label={L('Sent this month')} value={etb(rows.filter((b) => b.status === 'sent' && (b.sent_at ?? '').slice(0, 7) === today().slice(0, 7)).reduce((s, b) => s + Number(b.total), 0))} unit="ETB" />
      </div>
      {!q.data ? <Loading /> : (
        <DataTable rows={rows} rowKey={(b) => b.id} onRowClick={setOpen} exportName="payment-batches"
          empty={{ title: L('No payment batches yet'), body: tx('Finance groups approved certificates, payrolls, invoices and advances into one batch for the bank, then a manager approves it.') }}
          columns={[
            { key: 'number', label: L('Batch'), id: true },
            { key: 'value_date', label: L('Pay on'), render: (b) => date(b.value_date) },
            { key: 'account', label: L('From account'), value: (b) => `${acct(b.bank_account_id)} · ${tx(METHOD_LABELS[b.method])}` },
            { key: 'line_count', label: L('Payments'), align: 'right' },
            { key: 'total', label: L('Total (ETB)'), align: 'right', render: (b) => etb(b.total) },
            { key: 'status', label: L('Status'), render: (b) => <Badge label={tx(BATCH_LABEL[b.status])} tone={BATCH_TONE[b.status]} /> },
            { key: 'prepared_by', label: L('Prepared by'), value: (b) => lk.data?.person(b.prepared_by) ?? '' },
          ]} />
      )}
      {open && <BatchDrawer b={open} acct={acct(open.bank_account_id)} person={(id) => lk.data?.person(id) ?? ''} onClose={() => { setOpen(null); q.reload(); }} />}
    </div>
  );
}

export function BatchDrawer({ b, acct, person, onClose }: { b: PaymentBatch; acct: string; person: (id: string | null) => string; onClose: () => void }) {
  const auth = useAuth();
  const role = auth.profile?.role;
  const me = auth.profile?.id;
  const lq = useAsync(() => loadBatchLines(b.id), [b.id], { key: 'fc-batch-lines' });
  const { busy, error, run } = useBusy();
  const [reason, setReason] = useState<'return' | 'cancel' | null>(null);
  const act = (action: string, extra: Record<string, unknown> = {}, msg = 'Done') => void run(async () => {
    await fcRpc('payment_batch_action', { batch_id: b.id, action, ...extra }); toast.success(msg); onClose();
  });
  const lines = (lq.data ?? []).filter((l) => l.status !== 'removed');
  const prep = canFc(role, 'prepareBatch');
  const approve = canFc(role, 'approveBatch') && b.prepared_by !== me;
  return (
    <Drawer size="lg" title={`${b.number} · ${etb(b.total)} ETB`} subtitle={`${acct} · ${tx(METHOD_LABELS[b.method])} · ${tx('pay on')} ${date(b.value_date)}`} onClose={onClose}
      footer={<>
        <button onClick={onClose}>{L('Close')}</button>
        {['draft', 'submitted', 'approved'].includes(b.status) && (prep || approve) && <button className="danger" disabled={busy} onClick={() => setReason('cancel')}>{L('Cancel batch')}</button>}
        {b.status === 'submitted' && approve && <button disabled={busy} onClick={() => setReason('return')}>{L('Return')}</button>}
        {b.status === 'draft' && prep && <button className="primary" disabled={busy || !lines.length} onClick={() => act('submit', {}, `${b.number} sent for approval`)}>{L('Send for approval')}</button>}
        {b.status === 'submitted' && approve && <button className="primary" disabled={busy} onClick={() => act('approve', {}, `${b.number} approved`)}>{L('Approve')}</button>}
        {b.status === 'approved' && prep && <button className="primary" disabled={busy || b.value_date > today()} title={b.value_date > today() ? L('Send on or after the pay date') : undefined}
          onClick={() => act('send', { refs: {} }, `${b.number} sent — ${lines.length} payments recorded as paid`)}>{L('Mark sent to bank')}</button>}
      </>}>
      <ErrorBanner error={error} />
      {b.return_comment && <Banner tone="warn">{L('Returned: “')}{b.return_comment}”</Banner>}
      {b.status === 'submitted' && b.prepared_by === me && <Banner>{L('A different person (a manager) approves this batch.')}</Banner>}
      {b.status === 'approved' && <Banner tone="info">{L('Approved by')}{' '}{person(b.approved_by)}. Marking it sent records each payment as paid, with reference {b.number}/line.</Banner>}
      {!lq.data ? <Loading /> : (
        <DataTable rows={lines} rowKey={(l) => l.id} exportName={b.number} empty={{ title: L('No payments in this batch') }}
          columns={[
            { key: 'line_no', label: '#', align: 'right' },
            { key: 'doc', label: L('Document'), value: (l) => `${l.doc_number} · ${tx(DOC_LABELS[l.doc_type] ?? l.doc_type)}` },
            { key: 'payee_name', label: L('Pay to') },
            { key: 'payee_account', label: L('Account') },
            { key: 'amount', label: L('Amount'), align: 'right', render: (l) => etb(l.amount) },
            { key: 'status', label: L('Status'), render: (l) => <Badge value={l.status} label={l.status === 'paid' ? `${tx('Paid')}${l.reference ? ` · ${l.reference}` : ''}` : L('In batch')} /> },
          ]} />
      )}
      <p className="muted small-text mt-2">{L('Prepared by')}{' '}{person(b.prepared_by)}{b.sent_at ? ` · ${tx('sent')} ${date(b.sent_at)} by ${person(b.sent_by)}` : ''}</p>
      {reason && <ReasonModal title={reason === 'return' ? `${tx('Return')} ${b.number} ${tx('to finance')}` : `${tx('Cancel')} ${b.number}`} danger={reason === 'cancel'}
        confirm={reason === 'return' ? tx('Return') : L('Cancel batch')}
        onSubmit={async (t) => { await fcRpc('payment_batch_action', { batch_id: b.id, action: reason, comment: t }); toast.success(reason === 'return' ? 'Returned' : 'Batch cancelled — its payments are free again'); onClose(); }}
        onClose={() => setReason(null)} />}
    </Drawer>
  );
}

function BatchModal({ projectId, accounts, onClose }: { projectId: string; accounts: BankAccount[]; onClose: () => void }) {
  const pq = useAsync(() => loadPayable(projectId), [projectId], { key: 'fc-payable' });
  const [acct, setAcct] = useState(accounts[0]?.id ?? '');
  const [method, setMethod] = useState<'bank_transfer' | 'cheque'>('bank_transfer');
  const [valueDate, setValueDate] = useState(today());
  const [note, setNote] = useState('');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const { busy, error, run } = useBusy();
  const docs = pq.data ?? [];
  const key = (d: { doc_type: string; doc_id: string }) => `${d.doc_type}:${d.doc_id}`;
  const total = docs.filter((d) => sel.has(key(d))).reduce((s, d) => s + Number(d.amount), 0);
  const toggle = (k: string) => setSel((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const save = () => void run(async () => {
    const r = await fcRpc('save_payment_batch', { id: crypto.randomUUID(), project_id: projectId, bank_account_id: acct, method, value_date: valueDate, note: note || undefined,
      docs: docs.filter((d) => sel.has(key(d))).map((d) => ({ doc_type: d.doc_type, doc_id: d.doc_id })) });
    toast.success(`${String(r.number ?? 'Batch')} ${tx('saved as a draft')} · ${etb(Number(r.total))} ETB`);
    onClose();
  });
  return (
    <Modal size="lg" title={L('New payment batch')} subtitle={L('Pick approved payments that have not been paid yet')} onClose={onClose}
      footer={<><span className="muted">{sel.size}{' '}{L('selected ·')}{' '}{etb(total)} ETB</span><button onClick={onClose}>{L('Cancel')}</button>
        <button className="primary" disabled={busy || !sel.size || !acct} onClick={save}>{busy && <span className="spinner" />}{L('Save draft')}</button></>}>
      <ErrorBanner error={error ?? pq.error} />
      <div className="form-grid">
        <Field label={L('Pay from')} required><select value={acct} onChange={(e) => setAcct(e.target.value)}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name} · {a.bank_name} {a.account_no}</option>)}</select></Field>
        <Field label={L('Method')}><select value={method} onChange={(e) => setMethod(e.target.value as 'bank_transfer' | 'cheque')}><option value="bank_transfer">{L('Bank transfer')}</option><option value="cheque">{L('Cheques')}</option></select></Field>
        <Field label={L('Pay on')} required><input type="date" value={valueDate} onChange={(e) => setValueDate(e.target.value)} /></Field>
        <Field label={L('Note')}><input value={note} onChange={(e) => setNote(e.target.value)} placeholder={L('e.g. Weekly payment run')} /></Field>
      </div>
      {!pq.data ? <Loading /> : !docs.length ? <Empty title={L('Nothing waiting to be paid')}>{L('Approved certificates, payrolls, supplier invoices, petty cash claims and advances show here until they are paid.')}</Empty> : (
        <DataTable rows={docs} rowKey={key} maxHeight="45vh"
          columns={[
            { key: 'pick', label: '', render: (d) => <input type="checkbox" aria-label={`${tx('Pick')} ${d.doc_number}`} disabled={!!d.blocked} checked={sel.has(key(d))} onChange={() => toggle(key(d))} /> },
            { key: 'doc_number', label: L('Document'), id: true },
            { key: 'doc_type', label: L('Type'), value: (d) => tx(DOC_LABELS[d.doc_type] ?? d.doc_type) },
            { key: 'payee_name', label: L('Pay to'), render: (d) => <>{d.payee_name}{d.blocked && <div className="small-text" style={{ color: 'var(--danger)' }}>{d.blocked}</div>}</> },
            { key: 'payee_account', label: L('Account') },
            { key: 'amount', label: L('Amount'), align: 'right', render: (d) => etb(d.amount) },
          ]} />
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- bank reconciliation
function BankRec({ accounts }: { accounts: BankAccount[] }) {
  const role = useAuth().profile?.role;
  const [acct, setAcct] = useState(accounts[0]?.id ?? '');
  const [month, setMonth] = useState(lastMonth());
  const rq = useAsync(() => (acct ? loadReconciliation(acct, month) : Promise.resolve(null)), [acct, month], { key: 'fc-bank-rec' });
  const [importing, setImporting] = useState(false);
  const [line, setLine] = useState<StatementLine | null>(null);
  const [reopen, setReopen] = useState(false);
  const { busy, error, run } = useBusy();
  const r = rq.data;
  const fin = canFc(role, 'bankAccounts');
  if (!accounts.length) return <Empty title={L('No bank accounts yet')}>{L('Add the company bank account on the Bank accounts tab, then import its statement here.')}</Empty>;
  const unmatched = (r?.statement ?? []).filter((s) => s.status === 'unmatched');
  const confirmed = r?.record?.status === 'confirmed';
  const auto = () => void run(async () => { const x = await fcRpc('bank_auto_match', { bank_account_id: acct, month: `${month}-01` }); toast.success(`${Number(x.matched ?? 0)} ${tx('line(s) matched')}`); rq.reload(); });
  const confirmIt = () => void run(async () => { await fcRpc('bank_reconciliation_action', { bank_account_id: acct, month: `${month}-01`, action: 'confirm' }); toast.success(`${monthLabel(month)} ${tx('reconciled')}`); rq.reload(); });
  return (
    <div className="stack">
      <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
        <select aria-label={L('Bank account')} value={acct} onChange={(e) => setAcct(e.target.value)}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name} · {a.account_no}</option>)}</select>
        <input type="month" aria-label={L('Month')} value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
        {confirmed && <Badge tone="success" label={`${tx('Reconciled')} ${date(r?.record?.confirmed_at)}`} />}
        <span style={{ flex: 1 }} />
        {fin && !confirmed && <button disabled={busy} onClick={() => setImporting(true)}><Upload size={14} aria-hidden />{L('Import statement')}</button>}
        {fin && !confirmed && <button disabled={busy || !unmatched.length} onClick={auto}><Wand2 size={14} aria-hidden />{L('Match automatically')}</button>}
        {fin && !confirmed && <button className="primary" disabled={busy || !!unmatched.length || !r?.statement.length} title={unmatched.length ? L('Match or explain every line first') : undefined} onClick={confirmIt}>{L('Confirm month')}</button>}
        {fin && confirmed && <button disabled={busy} onClick={() => setReopen(true)}>{L('Reopen')}</button>}
      </div>
      <ErrorBanner error={error ?? rq.error} onRetry={rq.reload} />
      {!r ? <Loading /> : (<>
        <div className="kpis">
          <Kpi label={L('Statement lines')} value={r.statement.length} />
          <Kpi label={L('Not matched')} value={unmatched.length} hint={unmatched.length ? L('Match each to a payment or explain it') : undefined} />
          <Kpi label={L('Paid, not on statement')} value={r.book_open.length} hint={r.book_open.length ? `${etb(r.book_open.reduce((s, b) => s + Number(b.amount), 0))} ETB` : undefined} />
        </div>
        <Card title={L('Bank statement')} sub={monthLabel(month)}>
          <DataTable rows={r.statement} rowKey={(s) => s.id} onRowClick={fin && !confirmed ? setLine : undefined} exportName={`statement-${month}`}
            empty={{ title: L('No statement lines for this month'), body: tx('Import the CSV from internet banking, or type the lines in.') }}
            columns={[
              { key: 'txn_date', label: L('Date'), render: (s) => date(s.txn_date) },
              { key: 'description', label: L('Description') },
              { key: 'reference', label: L('Reference') },
              { key: 'amount', label: L('Amount'), align: 'right', render: (s) => etb(s.amount) },
              { key: 'status', label: L('Status'), render: (s) => <Badge tone={s.status === 'matched' ? 'success' : s.status === 'ignored' ? 'neutral' : 'warning'}
                label={s.status === 'matched' ? `${tx('Matched')} · ${tx(DOC_LABELS[s.match_kind ?? ''] ?? '')}` : s.status === 'ignored' ? `${tx('Explained')}${s.note ? ` · ${s.note}` : ''}` : tx('Not matched')} /> },
            ]} />
        </Card>
        <Card title={L('Paid in the books, not yet on a statement')}>
          <DataTable rows={r.book_open} rowKey={(b) => `${b.kind}:${b.id}`} empty={{ title: L('Every payment is on a statement') }}
            columns={[
              { key: 'pay_date', label: L('Paid'), render: (b) => date(b.pay_date) },
              { key: 'doc_number', label: L('Document'), value: (b) => `${b.doc_number}${b.batch_number ? ` (${b.batch_number})` : ''}` },
              { key: 'payee_name', label: L('Pay to') },
              { key: 'reference', label: L('Reference') },
              { key: 'amount', label: L('Amount'), align: 'right', render: (b) => etb(-Number(b.amount)) },
            ]} />
        </Card>
      </>)}
      {importing && <ImportModal accountId={acct} onClose={() => { setImporting(false); rq.reload(); }} />}
      {line && r && <MatchModal line={line} book={r.book_open} onClose={() => { setLine(null); rq.reload(); }} />}
      {reopen && <ReasonModal title={`${tx('Reopen')} ${monthLabel(month)}`} confirm={tx('Reopen')}
        onSubmit={async (t) => { await fcRpc('bank_reconciliation_action', { bank_account_id: acct, month: `${month}-01`, action: 'reopen', reason: t }); toast.success(L('Reopened')); rq.reload(); }}
        onClose={() => setReopen(false)} />}
    </div>
  );
}

function ImportModal({ accountId, onClose }: { accountId: string; onClose: () => void }) {
  const [text, setText] = useState('');
  const { busy, error, run } = useBusy();
  const parsed = useMemo(() => {
    const rows = parseCsv(text);
    if (!rows.length) return [];
    const head = rows[0].map((h) => h.trim().toLowerCase());
    const has = head.some((h) => /date/.test(h));
    const col = (re: RegExp, fb: number) => { const i = head.findIndex((h) => re.test(h)); return has ? i : fb; };
    const di = col(/date/, 0), de = col(/desc|narr|detail|particular/, 1), re = col(/ref|cheque/, 2), am = col(/^amount/, 3);
    const dr = col(/debit|withdraw/, -1), cr = col(/credit|deposit/, -1), ba = col(/balance/, 4);
    const num = (s?: string) => { const n = Number((s ?? '').replace(/[, ]/g, '')); return Number.isFinite(n) ? n : 0; };
    return (has ? rows.slice(1) : rows).map((r) => ({
      txn_date: (r[di] ?? '').trim(), description: (r[de] ?? '').trim() || undefined, reference: re >= 0 ? (r[re] ?? '').trim() || undefined : undefined,
      amount: am >= 0 ? num(r[am]) : num(r[cr]) - num(r[dr]), balance: ba >= 0 && r[ba] ? num(r[ba]) : undefined,
    })).filter((l) => l.txn_date && l.amount);
  }, [text]);
  const save = () => void run(async () => {
    const r = await fcRpc('import_bank_statement', { bank_account_id: accountId, import_ref: `import ${today()}`, lines: parsed });
    toast.success(`${Number(r.imported)} ${tx('line(s) imported')}${Number(r.skipped) ? ` · ${Number(r.skipped)} already there` : ''}`);
    onClose();
  });
  const onFile = (f: File | undefined) => { if (f) void f.text().then(setText); };
  return (
    <Modal size="lg" title={L('Import bank statement')} subtitle={L('CSV with date, description, reference and amount (or debit / credit) columns. Money out is negative.')} onClose={onClose}
      footer={<><span className="muted">{parsed.length}{' '}{L('line(s) read')}</span><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || !parsed.length} onClick={save}>{busy && <span className="spinner" />}{L('Import')}</button></>}>
      <ErrorBanner error={error} />
      <Field label={L('CSV file')} wide><input type="file" accept=".csv,text/csv" onChange={(e) => onFile(e.target.files?.[0])} /></Field>
      <Field label={L('…or paste / type lines')} wide hint={L('date,description,reference,amount — e.g. 2026-11-28,Transfer Abebe,FIN-PB-0001/1,-50000')}>
        <textarea rows={6} value={text} onChange={(e) => setText(e.target.value)} />
      </Field>
      {parsed.length > 0 && <p className="muted small-text">{L('First line:')}{' '}{parsed[0].txn_date} · {parsed[0].description ?? ''} · {etb(parsed[0].amount)}. Lines already imported are skipped.</p>}
    </Modal>
  );
}

function MatchModal({ line, book, onClose }: { line: StatementLine; book: BookItem[]; onClose: () => void }) {
  const [pick, setPick] = useState('');
  const [note, setNote] = useState(line.note ?? '');
  const { busy, error, run } = useBusy();
  const near = [...book].sort((a, b) => Math.abs(Number(a.amount) + Number(line.amount)) - Math.abs(Number(b.amount) + Number(line.amount))).slice(0, 30);
  const go = (action: string, extra: Record<string, unknown> = {}) => void run(async () => { await fcRpc('bank_match', { line_id: line.id, action, note: note || undefined, ...extra }); toast.success(L('Saved')); onClose(); });
  const chosen = near.find((b) => `${b.kind}:${b.id}` === pick);
  return (
    <Modal title={`${date(line.txn_date)} · ${etb(line.amount)} ETB`} subtitle={line.description ?? line.reference ?? ''} onClose={onClose}
      footer={<>
        <button onClick={onClose}>{L('Cancel')}</button>
        {line.status !== 'unmatched' && <button disabled={busy} onClick={() => go(line.status === 'matched' ? 'unmatch' : 'unignore')}>{L('Undo')}</button>}
        {line.status === 'unmatched' && <button disabled={busy || !note.trim()} onClick={() => go('ignore')} title={L('Bank charges, client receipts and other lines with no payment in the system')}>{L('Explain without a payment')}</button>}
        {line.status === 'unmatched' && <button className="primary" disabled={busy || !chosen} onClick={() => chosen && go('match', { match_kind: chosen.kind, match_id: chosen.id })}>{L('Match')}</button>}
      </>}>
      <ErrorBanner error={error} />
      {line.status === 'unmatched' ? (
        <Field label={L('Payment in the books')} wide hint={L('Closest amounts first. A different amount needs a note.')}>
          <select value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">{L('Choose…')}</option>
            {near.map((b) => <option key={`${b.kind}:${b.id}`} value={`${b.kind}:${b.id}`}>{date(b.pay_date)} · {b.doc_number} · {b.payee_name} · {etb(b.amount)}</option>)}
          </select>
        </Field>
      ) : <Banner>{line.status === 'matched' ? L('Matched to a payment.') : `${tx('Explained')}: ${line.note ?? ''}`}</Banner>}
      <Field label={L('Note')} wide><input value={note} onChange={(e) => setNote(e.target.value)} placeholder={L('e.g. Bank charges')} /></Field>
    </Modal>
  );
}

// ---------------------------------------------------------------- accounts
function Accounts({ accounts, loading, onEdit }: { accounts: BankAccount[]; loading: boolean; onEdit?: (a: BankAccount) => void }) {
  if (loading) return <Loading />;
  return (
    <DataTable rows={accounts} rowKey={(a) => a.id} onRowClick={onEdit}
      empty={{ title: L('No company bank accounts'), body: tx('Finance adds the accounts payments are made from; batches and reconciliation use them.') }}
      columns={[
        { key: 'name', label: L('Name'), id: true },
        { key: 'bank_name', label: L('Bank') },
        { key: 'account_no', label: L('Account no.') },
        { key: 'currency', label: L('Currency') },
        { key: 'scope', label: L('Used by'), value: (a) => (a.project_id ? L('This project') : L('All projects')) },
        { key: 'is_active', label: L('Status'), render: (a) => <Badge tone={a.is_active ? 'success' : 'neutral'} label={a.is_active ? tx('Active') : tx('Closed')} /> },
      ]} />
  );
}

function AccountModal({ projectId, a, onClose }: { projectId: string; a: BankAccount | null; onClose: () => void }) {
  const [v, setV] = useState({ name: a?.name ?? '', bank_name: a?.bank_name ?? '', account_no: a?.account_no ?? '', currency: a?.currency ?? 'ETB', projectOnly: !!a?.project_id, is_active: a?.is_active ?? true });
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    await fcRpc('save_bank_account', { id: a?.id ?? crypto.randomUUID(), name: v.name.trim(), bank_name: v.bank_name.trim(), account_no: v.account_no.trim(), currency: v.currency,
      project_id: v.projectOnly ? projectId : null, is_active: v.is_active });
    toast.success(L('Bank account saved')); onClose();
  });
  return (
    <Modal title={a ? `${tx('Edit')} ${a.name}` : L('Add bank account')} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || !v.name.trim() || !v.bank_name.trim() || !v.account_no.trim()} onClick={save}>{busy && <span className="spinner" />}{L('Save')}</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={L('Name')} required><input value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} placeholder={L('e.g. Main operating account')} /></Field>
        <Field label={L('Bank')} required><input value={v.bank_name} onChange={(e) => setV({ ...v, bank_name: e.target.value })} placeholder={L('e.g. Commercial Bank of Ethiopia')} /></Field>
        <Field label={L('Account no.')} required><input value={v.account_no} onChange={(e) => setV({ ...v, account_no: e.target.value })} /></Field>
        <Field label={L('Currency')}><input value={v.currency} onChange={(e) => setV({ ...v, currency: e.target.value.toUpperCase() })} /></Field>
        <Field label={L('Only for this project')} check><input type="checkbox" checked={v.projectOnly} onChange={(e) => setV({ ...v, projectOnly: e.target.checked })} /></Field>
        {a && <Field label={L('Active')} check><input type="checkbox" checked={v.is_active} onChange={(e) => setV({ ...v, is_active: e.target.checked })} /></Field>}
      </div>
    </Modal>
  );
}

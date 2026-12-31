// /finance/advances — staff and supplier / subcontractor advances: request → manager approves → finance issues; the holder
// brings receipts (support), refunds the rest, or it is recovered from a payroll / payment; overdue advances are flagged daily.
// A recovery plan (installment or % of pay, capped) linked to a payroll worker is deducted automatically on each payroll
// (20261231000092_advance_recovery.sql); the balance drops when that payroll is approved.
import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { date } from '../../lib/format';
import { Badge, Banner, DataTable, Drawer, ErrorBanner, Field, Kpi, Loading, Modal, Page, ReasonModal, toast, useBusy } from '../../components/ui';
import { etb, loadWorkers } from '../../components/payments/data';
import { supabase } from '../../lib/supabase';
import {
  METHOD_LABELS, canFc, fcRpc, loadAdvanceEntries, loadAdvanceRecoveries, loadAdvances, today, type Advance, type RecoveryMethod,
} from '../../components/finance/controls-data';
import '../../components/finance/finance.css';

import { L, L as tx } from '../../lib/i18n';
const STATUS_LABEL: Record<string, string> = { requested: 'Waiting for approval', approved: 'Approved — to issue', issued: 'Outstanding', settled: 'Settled', rejected: 'Rejected', cancelled: 'Cancelled' };
const STATUS_TONE: Record<string, 'neutral' | 'info' | 'warning' | 'success' | 'danger'> = { requested: 'warning', approved: 'info', issued: 'info', settled: 'success', rejected: 'danger', cancelled: 'neutral' };
const KIND_LABEL: Record<string, string> = { issue: 'Issued', support: 'Receipts brought', refund: 'Refunded', recovery: 'Recovered', write_off: 'Written off', reversal: 'Restored (payroll cancelled)' };
const REC_STATUS: Record<string, string> = { pending: 'Planned', posted: 'Recovered', reversed: 'Restored', cancelled: 'Dropped' };

/** "1,000 ETB per pay run, at most 33.33 % of pay" — the plan in words. */
export function planText(a: Pick<Advance, 'recovery_method' | 'recovery_installment' | 'recovery_pct' | 'recovery_cap_pct' | 'recovery_start'>) {
  if (a.recovery_method === 'none') return tx('By hand only (no automatic payroll deduction)');
  const what = a.recovery_method === 'installment' ? `${etb(a.recovery_installment)} ${tx('ETB per pay run')}` : `${Number(a.recovery_pct)} % ${tx('of pay after tax')}`;
  return `${what} · ${tx('at most')} ${Number(a.recovery_cap_pct)} % ${tx('of pay')}${a.recovery_start ? ` · ${tx('from')} ${date(a.recovery_start)}` : ''}`;
}

interface PlanDraft { method: RecoveryMethod; installment: string; pct: string; cap: string; start: string; worker: string }
const planPayload = (v: PlanDraft) => ({ recovery_method: v.method, recovery_installment: v.method === 'installment' ? Number(v.installment) : undefined,
  recovery_pct: v.method === 'percent' ? Number(v.pct) : undefined, recovery_cap_pct: v.cap ? Number(v.cap) : undefined, recovery_start: v.start || undefined });
const planOk = (v: PlanDraft) => v.method === 'none' || (!!v.worker && (v.method === 'installment' ? Number(v.installment) > 0 : Number(v.pct) > 0 && Number(v.pct) <= 100));

/** Recovery plan inputs; `workers` given = the payroll worker can be chosen (staff advances). */
function PlanFields({ v, set, workers }: { v: PlanDraft; set: (v: PlanDraft) => void; workers?: { id: string; name: string }[] }) {
  return <>
    {workers && <Field label={L('Paid on the payroll as')} hint={L('Link a staff member to their payroll worker so the advance is deducted from their pay')}>
      <select value={v.worker} onChange={(e) => set({ ...v, worker: e.target.value })}>
        <option value="">{L('Not on the payroll')}</option>{workers.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></Field>}
    <Field label={L('Recover from payroll')}><select value={v.method} onChange={(e) => set({ ...v, method: e.target.value as RecoveryMethod })}>
      <option value="none">{L('No — by hand only')}</option><option value="installment">{L('Fixed amount each pay run')}</option><option value="percent">{L('Share of pay each pay run')}</option></select></Field>
    {v.method === 'installment' && <Field label={L('Amount per pay run (ETB)')} required><input type="number" min={0} step="0.01" value={v.installment} onChange={(e) => set({ ...v, installment: e.target.value })} /></Field>}
    {v.method === 'percent' && <Field label={L('Share of pay after tax (%)')} required><input type="number" min={1} max={100} step="0.01" value={v.pct} onChange={(e) => set({ ...v, pct: e.target.value })} /></Field>}
    {v.method !== 'none' && <Field label={L('Most of the pay it may take (%)')} hint={L('Never more than the balance or the pay left — net pay is never negative')}>
      <input type="number" min={1} max={100} step="0.01" value={v.cap} onChange={(e) => set({ ...v, cap: e.target.value })} /></Field>}
    {v.method !== 'none' && <Field label={L('Starting with the pay period ending')}><input type="date" value={v.start} onChange={(e) => set({ ...v, start: e.target.value })} /></Field>}
  </>;
}

export function Advances() {
  const projectId = useProjectId();
  const auth = useAuth();
  const q = useAsync(() => loadAdvances(projectId), [projectId], { key: 'fc-advances' });
  const lk = useLookups(projectId);
  const [open, setOpen] = useState<Advance | null>(null);
  const [create, setCreate] = useState(false);
  const rows = q.data ?? [];
  const out = rows.filter((a) => a.status === 'issued');
  const overdue = out.filter((a) => a.overdue);
  return (
    <Page title={L('Advances')} subtitle={L('Money given ahead to staff, suppliers and subcontractors, until it is supported by receipts, refunded or recovered')}
      actions={<button className="primary" onClick={() => setCreate(true)}><Plus size={16} aria-hidden />{L('Request advance')}</button>}>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <div className="kpis">
        <Kpi label={L('Outstanding')} value={etb(out.reduce((s, a) => s + Number(a.balance), 0))} unit="ETB" hint={`${out.length} ${tx(out.length === 1 ? 'advance' : 'advances')}`} />
        <Kpi label={L('Overdue')} value={overdue.length} hint={overdue.length ? `${etb(overdue.reduce((s, a) => s + Number(a.balance), 0))} ${tx('ETB past the settle-by date')}` : undefined} />
        <Kpi label={L('Waiting for approval')} value={rows.filter((a) => a.status === 'requested').length} />
      </div>
      {!q.data ? <Loading /> : (
        <DataTable rows={rows} rowKey={(a) => a.id} onRowClick={setOpen} exportName="advances"
          empty={{ title: L('No advances yet'), body: tx('Request an advance for site purchases or travel; a manager approves and finance issues it.') }}
          columns={[
            { key: 'number', label: L('No.'), id: true },
            { key: 'holder_name', label: L('Holder'), render: (a) => <>{a.holder_name}<div className="muted small-text">{a.purpose}</div></> },
            { key: 'due_date', label: L('Settle by'), render: (a) => <span style={a.overdue ? { color: 'var(--danger)', fontWeight: 600 } : undefined}>{date(a.due_date)}</span> },
            { key: 'issued', label: L('Issued'), align: 'right', render: (a) => etb(a.issued) },
            { key: 'balance', label: L('Outstanding'), align: 'right', render: (a) => etb(a.balance) },
            { key: 'status', label: L('Status'), render: (a) => <Badge label={a.overdue ? tx('Overdue') : tx(STATUS_LABEL[a.status])} tone={a.overdue ? 'danger' : STATUS_TONE[a.status]} /> },
          ]} />
      )}
      {open && <AdvanceDrawer a={open} me={auth.profile?.id} person={(id) => lk.data?.person(id) ?? ''} onClose={() => { setOpen(null); q.reload(); }} />}
      {create && <RequestModal projectId={projectId} onClose={() => { setCreate(false); q.reload(); }} />}
    </Page>
  );
}

type MoneyAction = 'issue' | 'support' | 'refund' | 'recovery' | 'write_off';
const MONEY_TITLE: Record<MoneyAction, string> = { issue: 'Issue money', support: 'Record receipts', refund: 'Record refund', recovery: 'Recover from a payment', write_off: 'Write off' };

export function AdvanceDrawer({ a, me, person, onClose }: { a: Advance; me?: string; person: (id: string | null) => string; onClose: () => void }) {
  const role = useAuth().profile?.role;
  const eq = useAsync(() => loadAdvanceEntries(a.id), [a.id], { key: 'fc-advance-entries' });
  const rq = useAsync(() => loadAdvanceRecoveries(a.id), [a.id], { key: 'fc-advance-recoveries' });
  const [plan, setPlan] = useState(false);
  const canPlan = canFc(role, 'advancePlan') && ['staff', 'worker'].includes(a.holder_kind) && ['requested', 'approved', 'issued'].includes(a.status);
  const { busy, error, run } = useBusy();
  const [money, setMoney] = useState<MoneyAction | null>(null);
  const [reason, setReason] = useState<'reject' | 'cancel' | null>(null);
  const approver = canFc(role, 'advanceApprove') && a.requested_by !== me && a.holder_user_id !== me;
  const fin = canFc(role, 'advanceMoney');
  const act = (action: string, msg: string) => void run(async () => { await fcRpc('advance_action', { advance_id: a.id, action }); toast.success(msg); onClose(); });
  return (
    <Drawer title={`${a.number} · ${a.holder_name}`} subtitle={a.purpose} onClose={onClose}
      footer={<>
        <button onClick={onClose}>{L('Close')}</button>
        {['requested', 'approved'].includes(a.status) && (a.requested_by === me || approver) && <button className="danger" disabled={busy} onClick={() => setReason('cancel')}>{L('Cancel')}</button>}
        {a.status === 'requested' && approver && <button disabled={busy} onClick={() => setReason('reject')}>{L('Reject')}</button>}
        {a.status === 'requested' && approver && <button className="primary" disabled={busy} onClick={() => act('approve', `${a.number} approved`)}>{L('Approve')}</button>}
        {['approved', 'issued'].includes(a.status) && fin && <button className={a.status === 'approved' ? 'primary' : ''} disabled={busy} onClick={() => setMoney('issue')}>{a.status === 'approved' ? L('Issue money') : L('Top up')}</button>}
        {a.status === 'issued' && fin && Number(a.balance) === 0 && <button className="primary" disabled={busy} onClick={() => act('settle', `${a.number} settled`)}>{L('Settle')}</button>}
      </>}>
      <ErrorBanner error={error} />
      {a.overdue && <Banner tone="error">{L('Past the settle-by date (')}{date(a.due_date)}{L(') with')}{' '}{etb(a.balance)}{' '}{L('ETB outstanding.')}</Banner>}
      {a.status === 'requested' && !approver && <Banner>{L('A manager who did not ask for it approves this advance.')}</Banner>}
      <div className="kpis">
        <Kpi label={L('Outstanding')} value={etb(a.balance)} unit="ETB" />
        <Kpi label={L('Issued')} value={etb(a.issued)} unit="ETB" hint={`${tx('Ceiling')} ${etb(a.ceiling)}`} />
        <Kpi label={L('Supported')} value={etb(a.supported)} unit="ETB" />
        <Kpi label={L('Refunded / recovered')} value={etb(Number(a.refunded) + Number(a.recovered))} unit="ETB" />
      </div>
      {a.status === 'issued' && fin && Number(a.balance) > 0 && (
        <div className="row mt-2" style={{ flexWrap: 'wrap', gap: 8 }}>
          <button onClick={() => setMoney('support')}>{L('Record receipts')}</button>
          <button onClick={() => setMoney('refund')}>{L('Record refund')}</button>
          <button onClick={() => setMoney('recovery')}>{L('Recover from a payment')}</button>
          {canFc(role, 'advanceApprove') && <button className="danger" onClick={() => setMoney('write_off')}>{L('Write off')}</button>}
        </div>
      )}
      {['staff', 'worker'].includes(a.holder_kind) && (
        <div className="mt-2">
          <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div><b>{L('Payroll recovery')}</b><div className="muted small-text">{planText(a)}</div></div>
            {canPlan && <button className="small" onClick={() => setPlan(true)}>{L('Change recovery plan')}</button>}
          </div>
          {!!rq.data?.length && (
            <DataTable rows={rq.data} rowKey={(r) => r.id}
              columns={[
                { key: 'payroll', label: L('Payroll'), value: (r) => r.labour_payrolls?.number ?? '' },
                { key: 'status', label: L('Status'), render: (r) => <Badge label={tx(REC_STATUS[r.status])} tone={r.status === 'posted' ? 'success' : r.status === 'pending' ? 'info' : 'neutral'} /> },
                { key: 'amount', label: L('Deducted'), align: 'right', render: (r) => etb(r.amount) },
              ]} />
          )}
        </div>
      )}
      <h3 className="mt-3 mb-0">{L('History')}</h3>
      {!eq.data ? <Loading lines={2} /> : (
        <DataTable rows={eq.data} rowKey={(e) => e.id} empty={{ title: L('Nothing issued yet') }}
          columns={[
            { key: 'entry_date', label: L('Date'), render: (e) => date(e.entry_date) },
            { key: 'kind', label: L('What'), value: (e) => tx(KIND_LABEL[e.kind] ?? e.kind) },
            { key: 'ref', label: L('Reference'), value: (e) => [e.method ? tx(METHOD_LABELS[e.method]) : '', e.reference ?? '', e.recovery_doc ?? ''].filter(Boolean).join(' · ') },
            { key: 'note', label: L('Note') },
            { key: 'amount', label: L('Amount'), align: 'right', render: (e) => etb(e.amount) },
          ]} />
      )}
      <p className="muted small-text mt-2">{L('Requested by')}{' '}{person(a.requested_by)} {date(a.requested_at)}{a.approved_by ? ` · ${tx('approved by')} ${person(a.approved_by)}` : ''}{a.decision_note ? ` · “${a.decision_note}”` : ''}</p>
      {money && <MoneyModal a={a} action={money} onClose={(done) => { setMoney(null); if (done) onClose(); }} />}
      {plan && <PlanModal a={a} onClose={(done) => { setPlan(false); if (done) onClose(); }} />}
      {reason && <ReasonModal title={reason === 'reject' ? `${tx('Reject')} ${a.number}` : `${tx('Cancel')} ${a.number}`} danger confirm={reason === 'reject' ? tx('Reject') : L('Cancel advance')}
        onSubmit={async (t) => { await fcRpc('advance_action', { advance_id: a.id, action: reason, note: t }); toast.success(L('Done')); onClose(); }}
        onClose={() => setReason(null)} />}
    </Drawer>
  );
}

function MoneyModal({ a, action, onClose }: { a: Advance; action: MoneyAction; onClose: (done: boolean) => void }) {
  const left = action === 'issue' ? (a.status === 'approved' ? Number(a.amount) : Math.max(0, Number(a.ceiling) - Number(a.balance))) : Number(a.balance);
  const [v, setV] = useState({ amount: String(left), entry_date: today(), method: 'bank_transfer', reference: '', recovery_doc_type: 'payroll', recovery_doc: '', cost_category: 'material_direct', note: '' });
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    await fcRpc('advance_action', { advance_id: a.id, action, amount: Number(v.amount), entry_date: v.entry_date, note: v.note || undefined,
      method: ['issue', 'refund'].includes(action) ? v.method : undefined, reference: v.reference || undefined,
      recovery_doc_type: action === 'recovery' ? v.recovery_doc_type : undefined, recovery_doc: action === 'recovery' ? v.recovery_doc || undefined : undefined,
      cost_category: action === 'support' || action === 'write_off' ? v.cost_category : undefined });
    toast.success(`${MONEY_TITLE[action]} — ${tx('saved')}`); onClose(true);
  });
  return (
    <Modal title={`${MONEY_TITLE[action]} — ${a.number}`} subtitle={action === 'issue' ? `${tx('Up to')} ${etb(left)} ${tx('ETB within the ceiling')}` : `${etb(a.balance)} ${tx('ETB outstanding')}`} onClose={() => onClose(false)}
      footer={<><button onClick={() => onClose(false)}>{L('Cancel')}</button><button className={action === 'write_off' ? 'danger' : 'primary'} disabled={busy || !(Number(v.amount) > 0)} onClick={save}>{busy && <span className="spinner" />}{L('Save')}</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={L('Amount (ETB)')} required><input type="number" min={0} step="0.01" value={v.amount} onChange={(e) => setV({ ...v, amount: e.target.value })} /></Field>
        <Field label={L('Date')} required><input type="date" max={today()} value={v.entry_date} onChange={(e) => setV({ ...v, entry_date: e.target.value })} /></Field>
        {['issue', 'refund'].includes(action) && <Field label={L('How')}><select value={v.method} onChange={(e) => setV({ ...v, method: e.target.value })}>
          <option value="bank_transfer">{L('Bank transfer')}</option><option value="cheque">{L('Cheque')}</option><option value="cash">{L('Cash')}</option></select></Field>}
        {action !== 'write_off' && action !== 'recovery' && <Field label={action === 'support' ? L('Receipt / invoice no.') : L('Transfer or cheque no.')} required={action === 'support' || v.method !== 'cash'}>
          <input value={v.reference} onChange={(e) => setV({ ...v, reference: e.target.value })} /></Field>}
        {action === 'recovery' && <>
          <Field label={L('Recovered from')}><select value={v.recovery_doc_type} onChange={(e) => setV({ ...v, recovery_doc_type: e.target.value })}>
            <option value="payroll">{L('Payroll')}</option><option value="sc_certificate">{L('Subcontract certificate')}</option><option value="supplier_invoice">{L('Supplier invoice')}</option><option value="other">{L('Other')}</option></select></Field>
          <Field label={L('Document no.')} required><input value={v.recovery_doc} onChange={(e) => setV({ ...v, recovery_doc: e.target.value })} placeholder={L('e.g. FIN-PAY-0004')} /></Field>
        </>}
        {(action === 'support' || action === 'write_off') && <Field label={L('Cost type')}><select value={v.cost_category} onChange={(e) => setV({ ...v, cost_category: e.target.value })}>
          <option value="material_direct">{L('Materials')}</option><option value="labour">{L('Labour')}</option><option value="equipment">{L('Equipment')}</option><option value="overhead">{L('Overhead')}</option><option value="other">{L('Other')}</option></select></Field>}
        <Field label={action === 'write_off' ? L('Why it is written off') : tx('Note')} wide required={action === 'write_off'}><input value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} /></Field>
      </div>
      {action === 'support' && a.holder_kind === 'staff' && <p className="muted small-text">{L('Supported spending is posted to project cost.')}</p>}
    </Modal>
  );
}

function RequestModal({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const auth = useAuth();
  const role = auth.profile?.role;
  const others = canFc(role, 'advanceRequestOthers');
  const lk = useLookups(projectId);
  const sq = useAsync(async () => {
    if (!others) return { suppliers: [], subs: [] };
    const [s, c] = await Promise.all([supabase.from('suppliers').select('id, name').order('name'), supabase.from('subcontractors').select('id, name').order('name')]);
    return { suppliers: (s.data ?? []) as { id: string; name: string }[], subs: (c.data ?? []) as { id: string; name: string }[] };
  }, [others], { key: 'fc-advance-holders' });
  const forWorkers = canFc(role, 'advanceWorker');
  const linkStaff = canFc(role, 'advancePlan') || others;
  const wq = useAsync(async () => (forWorkers ? (await loadWorkers(projectId)).filter((w) => w.is_active).map((w) => ({ id: w.id, name: w.full_name })) : []),
    [projectId, forWorkers], { key: 'fc-advance-workers' });
  const [v, setV] = useState({ holder_kind: 'staff', holder: auth.profile?.id ?? '', purpose: '', amount: '', ceiling: '', due_date: '' });
  const [pl, setPl] = useState<PlanDraft>({ method: 'none', installment: '', pct: '', cap: '33.33', start: '', worker: '' });
  const plan = v.holder_kind === 'worker' ? { ...pl, worker: v.holder } : pl;
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    const r = await fcRpc('save_advance', { id: crypto.randomUUID(), project_id: projectId, holder_kind: v.holder_kind, purpose: v.purpose.trim(), amount: Number(v.amount),
      ceiling: v.ceiling ? Number(v.ceiling) : undefined, due_date: v.due_date,
      holder_user_id: v.holder_kind === 'staff' ? v.holder : undefined, supplier_id: v.holder_kind === 'supplier' ? v.holder : undefined,
      subcontractor_id: v.holder_kind === 'subcontractor' ? v.holder : undefined, labour_worker_id: v.holder_kind === 'worker' ? v.holder : undefined,
      payroll_worker_id: v.holder_kind === 'staff' && pl.worker ? pl.worker : undefined,
      ...(['staff', 'worker'].includes(v.holder_kind) ? planPayload(plan) : {}) });
    toast.success(`${String(r.number ?? 'Advance')} ${tx('sent for approval')}`); onClose();
  });
  const list = v.holder_kind === 'supplier' ? sq.data?.suppliers ?? [] : v.holder_kind === 'subcontractor' ? sq.data?.subs ?? [] : v.holder_kind === 'worker' ? wq.data ?? []
    : (lk.data?.profiles ?? []).filter((p) => p.is_active).map((p) => ({ id: p.id, name: p.full_name }));
  return (
    <Modal title={L('Request an advance')} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || !v.holder || !v.purpose.trim() || !(Number(v.amount) > 0) || !v.due_date || (['staff', 'worker'].includes(v.holder_kind) && !planOk(plan))} onClick={save}>{busy && <span className="spinner" />}{L('Send for approval')}</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        {(others || forWorkers) && <Field label={L('For')}><select value={v.holder_kind} onChange={(e) => setV({ ...v, holder_kind: e.target.value, holder: e.target.value === 'staff' ? auth.profile?.id ?? '' : '' })}>
          <option value="staff">{L('A staff member')}</option>{forWorkers && <option value="worker">{L('A payroll worker')}</option>}
          {others && <><option value="supplier">{L('A supplier')}</option><option value="subcontractor">{L('A subcontractor')}</option></>}</select></Field>}
        {(others || v.holder_kind === 'worker') && <Field label={L('Holder')} required><select value={v.holder} onChange={(e) => setV({ ...v, holder: e.target.value })}>
          <option value="">{L('Choose…')}</option>{list.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>}
        <Field label={L('What for')} required wide><input value={v.purpose} onChange={(e) => setV({ ...v, purpose: e.target.value })} placeholder={L('e.g. Cash purchases for the week, travel to Adama')} /></Field>
        <Field label={L('Amount (ETB)')} required><input type="number" min={0} step="0.01" value={v.amount} onChange={(e) => setV({ ...v, amount: e.target.value })} /></Field>
        <Field label={L('Ceiling (ETB)')} hint="Most that may be outstanding; blank = the amount"><input type="number" min={0} step="0.01" value={v.ceiling} onChange={(e) => setV({ ...v, ceiling: e.target.value })} /></Field>
        <Field label={L('Settle by')} required><input type="date" min={today()} value={v.due_date} onChange={(e) => setV({ ...v, due_date: e.target.value })} /></Field>
        {(v.holder_kind === 'worker' || (v.holder_kind === 'staff' && linkStaff && forWorkers)) && (
          <PlanFields v={plan} set={setPl} workers={v.holder_kind === 'staff' ? wq.data ?? [] : undefined} />
        )}
      </div>
    </Modal>
  );
}

function PlanModal({ a, onClose }: { a: Advance; onClose: (done: boolean) => void }) {
  const wq = useAsync(async () => (await loadWorkers(a.project_id)).map((w) => ({ id: w.id, name: w.full_name })), [a.project_id], { key: 'fc-advance-workers-all' });
  const [v, setV] = useState<PlanDraft>({ method: a.recovery_method ?? 'none', installment: a.recovery_installment ? String(Number(a.recovery_installment)) : '',
    pct: a.recovery_pct ? String(Number(a.recovery_pct)) : '', cap: String(Number(a.recovery_cap_pct ?? 33.33)), start: a.recovery_start ?? '', worker: a.labour_worker_id ?? '' });
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    await fcRpc('set_advance_recovery', { advance_id: a.id, ...planPayload(v), payroll_worker_id: a.holder_kind === 'staff' ? v.worker || null : undefined });
    toast.success(L('Recovery plan saved')); onClose(true);
  });
  return (
    <Modal title={`${tx('Recovery plan')} — ${a.number}`} subtitle={L('Open payrolls pick up the change the next time they are saved')} onClose={() => onClose(false)}
      footer={<><button onClick={() => onClose(false)}>{L('Cancel')}</button><button className="primary" disabled={busy || !planOk(v)} onClick={save}>{busy && <span className="spinner" />}{L('Save')}</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid"><PlanFields v={v} set={setV} workers={a.holder_kind === 'staff' ? wq.data ?? [] : undefined} /></div>
    </Modal>
  );
}

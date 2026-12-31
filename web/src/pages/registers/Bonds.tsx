// /bonds — bonds, guarantees and insurance register: performance / advance / retention / bid bonds and CAR,
// third-party and workmen's policies, with expiry warnings (60 / 30 / 7 days), extensions, reductions of the
// advance guarantee as the advance is recovered, release and calls. Migration 20261223000050_contract_securities.sql.
import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { date, dateTime, money, num } from '../../lib/format';
import {
  SECURITY_KIND_LABELS, SECURITY_ROLES, SECURITY_STATUS_LABELS, isInsurance, type ContractSecurityRow, type SecurityContractKind,
  type SecurityDirection, type SecurityKind, type SecurityStatus,
} from '../../lib/contract-forms';
import { Attachments } from '../../components/Attachments';
import {
  Badge, Banner, Card, DataTable, Drawer, Empty, ErrorBanner, Field, Kpi, Modal, Page, ReasonModal, toast, useBusy, type Tone,
} from '../../components/ui';
import { formsRpc, loadSecurities, loadSecurityDetail, loadSubcontractOptions, runSecurityReminders } from '../../components/forms/data';

import { L } from '../../lib/i18n';
const STATUS_TONE: Record<SecurityStatus, Tone> = { active: 'success', extended: 'info', released: 'neutral', expired: 'danger', claimed: 'danger' };
const has = (role: string | null | undefined, list: readonly string[]) => !!role && list.includes(role);
const etToday = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);

function expiryTone(r: ContractSecurityRow): Tone {
  if (r.effective_status === 'expired') return 'danger';
  if (!['active', 'extended'].includes(r.effective_status)) return 'neutral';
  return r.days_to_expiry <= 7 ? 'danger' : r.days_to_expiry <= 30 ? 'warning' : r.days_to_expiry <= 60 ? 'info' : 'neutral';
}
const expiryLabel = (r: ContractSecurityRow) => (!['active', 'extended', 'expired'].includes(r.effective_status) ? '—'
  : r.days_to_expiry < 0 ? `${-r.days_to_expiry} ${L('days ago')}` : r.days_to_expiry === 0 ? 'today' : `in ${r.days_to_expiry} ${L('days')}`);

export function Bonds() {
  const projectId = useProjectId();
  const auth = useAuth();
  const role = auth.profile?.role;
  const q = useAsync(() => loadSecurities(projectId), [projectId], { key: 'contract-securities' });
  const [open, setOpen] = useState<ContractSecurityRow | 'new' | null>(null);
  useEffect(() => { void runSecurityReminders(projectId).catch(() => undefined); }, [projectId]);

  if (!has(role, SECURITY_ROLES.view)) {
    return <Page title={L('Bonds & insurance')}><Empty title={L('No access')}>{L('The bonds and insurance register is kept by the office, management and finance.')}</Empty></Page>;
  }
  const rows = q.data ?? [];
  const live = rows.filter((r) => ['active', 'extended'].includes(r.effective_status));
  const soon = live.filter((r) => r.days_to_expiry <= 60);
  const expired = rows.filter((r) => r.effective_status === 'expired');
  const given = live.filter((r) => r.direction === 'given' && !isInsurance(r.kind)).reduce((s, r) => s + Number(r.amount ?? 0), 0);
  const current = open && open !== 'new' ? rows.find((r) => r.id === open.id) ?? open : open;

  return (
    <Page title={L('Bonds & insurance')} subtitle={L('Bank guarantees and insurance policies for this project — expiry warnings 60, 30 and 7 days ahead')}
      actions={has(role, SECURITY_ROLES.record) ? <button className="primary" onClick={() => setOpen('new')}><Plus size={16} aria-hidden />{L('Add bond or policy')}</button> : undefined}>
      <div className="kpis">
        <Kpi label={L('In force')} value={num(live.length, 0)} />
        <Kpi label={L('Expiring within 60 days')} value={num(soon.length, 0)} status={soon.some((r) => r.days_to_expiry <= 7) ? 'danger' : soon.length ? 'warning' : undefined} />
        <Kpi label={L('Expired, not released')} value={num(expired.length, 0)} status={expired.length ? 'danger' : undefined} hint={expired.length ? L('Extend with the issuer, or release') : undefined} />
        {auth.canSeePrices && <Kpi label={L('Guarantees we have given')} value={money(given)} hint={L('Bonds in force, ex insurance')} />}
      </div>
      {expired.length > 0 && <Banner tone="error">{expired.map((r) => r.number).join(', ')} {expired.length === 1 ? L('has') : L('have')} {L('expired. An expired advance or performance guarantee can stop the client\'s payments — extend or release')}{' '}{expired.length === 1 ? L('it') : L('them')}.</Banner>}
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <Card flush>
        <DataTable rows={rows} rowKey={(r) => r.id} loading={!q.data} onRowClick={(r) => setOpen(r)} exportName="bonds-and-insurance"
          empty={{ title: L('No bonds or policies yet'), body: L('Record the performance bond, advance payment guarantee and CAR insurance from the contract so nothing expires unnoticed.') }}
          columns={[
            { key: 'number', label: L('No.'), id: true },
            { key: 'kind', label: L('Type'), value: (r) => L(SECURITY_KIND_LABELS[r.kind]) },
            { key: 'direction', label: L('Given / received'), value: (r) => (r.direction === 'given' ? 'Given by us' : `From ${r.subcontractor_name ?? 'subcontractor'}`) },
            { key: 'issuer', label: L('Issuer'), render: (r) => <span>{r.issuer}{r.reference_no ? <span className="muted small-text"> · {r.reference_no}</span> : null}</span> },
            { key: 'valid_to', label: L('Expires'), value: (r) => r.valid_to, render: (r) => <span>{date(r.valid_to)} <Badge tone={expiryTone(r)} label={expiryLabel(r)} icon={null} /></span> },
            ...(auth.canSeePrices ? [{ key: 'amount', label: L('Amount'), align: 'right' as const, value: (r: ContractSecurityRow) => Number(r.amount ?? 0),
              render: (r: ContractSecurityRow) => (r.amount == null ? '—' : `${money(r.amount)}${r.currency && r.currency !== 'ETB' ? ` ${r.currency}` : ''}`) }] : []),
            { key: 'status', label: L('Status'), value: (r) => r.effective_status, render: (r) => <Badge tone={STATUS_TONE[r.effective_status]} label={L(SECURITY_STATUS_LABELS[r.effective_status])} icon={null} /> },
          ]} />
      </Card>
      {current === 'new' && <SecurityForm projectId={projectId} row={null} onClose={() => setOpen(null)} onSaved={() => { setOpen(null); q.reload(); }} />}
      {current && current !== 'new' && <SecurityDrawer key={current.id} row={current} onClose={() => setOpen(null)} reload={q.reload} />}
    </Page>
  );
}

// ---------------------------------------------------------------------------
// Add / edit
// ---------------------------------------------------------------------------
function SecurityForm({ projectId, row, onClose, onSaved }: { projectId: string; row: ContractSecurityRow | null; onClose: () => void; onSaved: () => void }) {
  const auth = useAuth();
  const subs = useAsync(() => loadSubcontractOptions(projectId), [projectId], { key: 'subcontract-options' });
  const [f, setF] = useState({
    kind: (row?.kind ?? 'performance_bond') as SecurityKind, direction: (row?.direction ?? 'given') as SecurityDirection,
    issuer: row?.issuer ?? '', reference_no: row?.reference_no ?? '', beneficiary: row?.beneficiary ?? '',
    contract_kind: (row?.contract_kind ?? 'client') as SecurityContractKind, subcontract_id: row?.subcontract_id ?? '',
    valid_from: row?.valid_from ?? '', valid_to: row?.valid_to ?? '', notes: row?.notes ?? '',
    amount: row?.amount != null ? String(row.amount) : '', currency: row?.currency ?? 'ETB',
  });
  const { busy, error, run } = useBusy();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = () => void run(async () => {
    const r = await formsRpc('save_security', {
      id: row?.id ?? crypto.randomUUID(), project_id: projectId, kind: f.kind, direction: f.direction, issuer: f.issuer,
      reference_no: f.reference_no || undefined, beneficiary: f.beneficiary || undefined,
      contract_kind: f.direction === 'received' ? 'subcontract' : f.contract_kind, subcontract_id: f.direction === 'received' || f.contract_kind === 'subcontract' ? f.subcontract_id || null : null,
      valid_from: f.valid_from || null, valid_to: f.valid_to, notes: f.notes || undefined,
      ...(auth.canSeePrices && f.amount !== '' ? { amount: Number(f.amount), currency: f.currency || 'ETB' } : {}),
    });
    toast.success(`${String(r.number)} ${L('saved')}`);
    onSaved();
  });
  const needSub = f.direction === 'received' || f.contract_kind === 'subcontract';
  return (
    <Modal title={row ? `${L('Edit')} ${row.number}` : L('Add bond, guarantee or insurance policy')} size="lg" onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || !f.issuer.trim() || !f.valid_to || (needSub && !f.subcontract_id)} onClick={save}>{busy && <span className="spinner" />}{L('Save')}</button></>}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        <Field label={L('Type')} required>
          <select value={f.kind} onChange={set('kind')}>{(Object.keys(SECURITY_KIND_LABELS) as SecurityKind[]).map((k) => <option key={k} value={k}>{L(SECURITY_KIND_LABELS[k])}</option>)}</select>
        </Field>
        <Field label={L('Given or received')}>
          <select value={f.direction} onChange={set('direction')}>
            <option value="given">{L('Given by us (to the client)')}</option><option value="received">{L('Received from a subcontractor')}</option>
          </select>
        </Field>
        <Field label={isInsurance(f.kind) ? L('Insurer') : L('Issuing bank')} required><input value={f.issuer} onChange={set('issuer')} placeholder={isInsurance(f.kind) ? L('e.g. Nyala Insurance') : L('e.g. Commercial Bank of Ethiopia')} /></Field>
        <Field label={isInsurance(f.kind) ? L('Policy number') : L('Guarantee number')}><input value={f.reference_no} onChange={set('reference_no')} /></Field>
        <Field label={L('Beneficiary')}><input value={f.beneficiary} onChange={set('beneficiary')} placeholder={f.direction === 'given' ? L('The employer') : L('Our company')} /></Field>
        {f.direction === 'given' ? (
          <Field label={L('Contract')}>
            <select value={f.contract_kind} onChange={set('contract_kind')}>
              <option value="client">{L('Main contract with the client')}</option><option value="subcontract">{L('A subcontract')}</option><option value="none">{L('Not linked')}</option>
            </select>
          </Field>
        ) : null}
        {needSub && (
          <Field label={L('Subcontract')} required>
            <select value={f.subcontract_id} onChange={set('subcontract_id')}>
              <option value="">{L('Choose…')}</option>
              {(subs.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.number} · {s.subcontractor_name} · {s.title}</option>)}
            </select>
          </Field>
        )}
        <Field label={L('Valid from')}><input type="date" value={f.valid_from} onChange={set('valid_from')} /></Field>
        <Field label={L('Expires on')} required><input type="date" value={f.valid_to} min={f.valid_from || undefined} onChange={set('valid_to')} /></Field>
        {auth.canSeePrices ? (
          <>
            <Field label={L('Amount')} hint={row ? L('To record a reduction, use “Reduce” so the history is kept') : undefined}><input type="number" min={0} step="0.01" value={f.amount} onChange={set('amount')} /></Field>
            <Field label={L('Currency')}><input value={f.currency} maxLength={3} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase() })} /></Field>
          </>
        ) : <p className="muted small-text">{L('Amounts are entered by roles with price access.')}</p>}
        <Field label={L('Notes')} wide><textarea rows={2} value={f.notes} onChange={set('notes')} placeholder={L('Conditions, renewal contact at the bank…')} /></Field>
      </div>
      {f.valid_to && f.valid_to < etToday() && <Banner tone="warn">{L('This expiry date is in the past.')}</Banner>}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------
function SecurityDrawer({ row, onClose, reload }: { row: ContractSecurityRow; onClose: () => void; reload: () => void }) {
  const auth = useAuth();
  const role = auth.profile?.role;
  const lk = useLookups(row.project_id);
  const d = useAsync(() => loadSecurityDetail(row.id), [row.id, row.updated_at], { key: 'contract-security' });
  const [dlg, setDlg] = useState<'edit' | 'extend' | 'reduce' | 'claim' | 'note' | 'release' | null>(null);
  const { busy, error, run } = useBusy();
  const open = ['active', 'extended', 'expired'].includes(row.effective_status) && ['active', 'extended'].includes(row.status);
  const decide = has(role, SECURITY_ROLES.decide);
  const act = (p: Parameters<typeof formsRpc<'security_action'>>[1], msg: string) => run(async () => {
    await formsRpc('security_action', p); toast.success(msg); setDlg(null); reload(); d.reload();
  });
  const canReduceToAdvance = row.kind === 'advance_payment_guarantee' && row.advance_outstanding != null && row.amount != null && row.advance_outstanding < row.amount;
  return (
    <Drawer size="lg" onClose={onClose} title={`${row.number} · ${L(SECURITY_KIND_LABELS[row.kind])}`}
      subtitle={<Badge tone={STATUS_TONE[row.effective_status]} label={L(SECURITY_STATUS_LABELS[row.effective_status])} icon={null} />}>
      <ErrorBanner error={error} />
      <dl className="kv">
        <dt>{isInsurance(row.kind) ? L('Insurer') : L('Issuer')}</dt><dd>{row.issuer}{row.reference_no ? ` · ${row.reference_no}` : ''}</dd>
        <dt>{L('Direction')}</dt><dd>{row.direction === 'given' ? L('Given by us') : L('Received from a subcontractor')}</dd>
        <dt>{L('Contract')}</dt><dd>{row.contract_kind === 'client' ? L('Main contract') : row.contract_kind === 'subcontract' ? `${row.subcontract_number ?? L('Subcontract')} · ${row.subcontractor_name ?? ''}` : '—'}</dd>
        {row.beneficiary && <><dt>{L('Beneficiary')}</dt><dd>{row.beneficiary}</dd></>}
        <dt>{L('Valid')}</dt><dd>{row.valid_from ? `${date(row.valid_from)} → ` : 'to '}{date(row.valid_to)} <Badge tone={expiryTone(row)} label={expiryLabel(row)} icon={null} /></dd>
        {auth.canSeePrices && <><dt>{L('Amount')}</dt><dd>{row.amount == null ? '—' : `${money(row.amount)} ${row.currency ?? ''}`}{row.original_amount != null && row.amount != null && row.original_amount !== row.amount ? <span className="muted"> {L('(originally')}{' '}{money(row.original_amount)})</span> : null}</dd></>}
        {auth.canSeePrices && row.kind === 'advance_payment_guarantee' && <><dt>{L('Advance outstanding')}</dt><dd>{row.advance_outstanding == null ? L('Enter the advance in the contract terms') : money(row.advance_outstanding)}</dd></>}
        {row.notes && <><dt>{L('Notes')}</dt><dd>{row.notes}</dd></>}
      </dl>
      {canReduceToAdvance && open && decide && (
        <Banner tone="info" action={<button className="small" disabled={busy} onClick={() => void act({ security_id: row.id, action: 'reduce', note: 'Advance recovered through certificates' }, 'Guarantee reduced to the outstanding advance')}>{L('Reduce to')}{' '}{money(row.advance_outstanding)}</button>}>
          {L('The advance has been partly recovered — the guarantee can be reduced to the amount still outstanding.')}
        </Banner>
      )}
      <div className="row mt-2" style={{ flexWrap: 'wrap' }}>
        {open && has(role, SECURITY_ROLES.record) && <button onClick={() => setDlg('edit')}>{L('Edit')}</button>}
        {open && decide && <button className="primary" onClick={() => setDlg('extend')}>{L('Extend…')}</button>}
        {open && decide && auth.canSeePrices && row.amount != null && <button onClick={() => setDlg('reduce')}>{L('Reduce…')}</button>}
        {open && decide && <button onClick={() => setDlg('release')}>{L('Release…')}</button>}
        {open && decide && <button className="danger" onClick={() => setDlg('claim')}>{L('Call / claim…')}</button>}
        {has(role, SECURITY_ROLES.record) && <button onClick={() => setDlg('note')}>{L('Add note…')}</button>}
      </div>
      <h3 className="mt-3">{L('Documents')}</h3>
      <Attachments entityType="contract_security" entityId={row.id} projectId={row.project_id} canAdd={has(role, SECURITY_ROLES.record)} kinds={['document', 'photo']}
        emptyText={L('Attach the scanned guarantee or policy schedule.')} addLabel="Add scan" />
      <h3 className="mt-3">{L('History')}</h3>
      {!d.data ? null : (
        <ul className="timeline">
          {d.data.events.map((e) => (
            <li key={e.id}><b>{e.kind[0].toUpperCase() + e.kind.slice(1)}</b>{e.to_date ? ` · ${e.from_date ? `${date(e.from_date)} → ` : ''}${date(e.to_date)}` : ''}
              {e.note ? ` · ${e.note}` : ''} <span className="muted small-text">— {lk.data?.person(e.created_by) ?? ''}, {dateTime(e.created_at)}</span></li>
          ))}
          {(d.data.value?.history ?? []).map((h, i) => (
            <li key={`h${i}`}><b>{L('Amount')}</b> {money(h.from)} → {money(h.to)} · {h.reason} <span className="muted small-text">— {lk.data?.person(h.by) ?? ''}, {dateTime(h.at)}</span></li>
          ))}
        </ul>
      )}
      {dlg === 'edit' && <SecurityForm projectId={row.project_id} row={row} onClose={() => setDlg(null)} onSaved={() => { setDlg(null); reload(); d.reload(); }} />}
      {dlg === 'extend' && <ExtendModal row={row} busy={busy} onClose={() => setDlg(null)} onSave={(valid_to, note) => void act({ security_id: row.id, action: 'extend', valid_to, note }, `${row.number} ${L('extended')}`)} />}
      {dlg === 'reduce' && <ReduceModal row={row} busy={busy} onClose={() => setDlg(null)} onSave={(amount, note) => void act({ security_id: row.id, action: 'reduce', amount, note }, `${row.number} ${L('reduced')}`)} />}
      {dlg === 'release' && <ReasonModal title={`${L('Release')} ${row.number}`} label={L('Note (e.g. returned to the bank on …)')} required={false} confirm="Release"
        onClose={() => setDlg(null)} onSubmit={async (note) => { await act({ security_id: row.id, action: 'release', note: note || undefined }, `${row.number} ${L('released')}`); }} />}
      {dlg === 'claim' && <ReasonModal title={`${L('Call')} ${row.number}`} label={L('Why is it being called / claimed?')} confirm="Record call" danger
        onClose={() => setDlg(null)} onSubmit={async (note) => { await act({ security_id: row.id, action: 'claim', note }, `${row.number} ${L('recorded as called')}`); }} />}
      {dlg === 'note' && <ReasonModal title={`${L('Note on')} ${row.number}`} label={L('Note')} confirm="Add note"
        onClose={() => setDlg(null)} onSubmit={async (note) => { await act({ security_id: row.id, action: 'note', note }, 'Note added'); }} />}
    </Drawer>
  );
}

function ExtendModal({ row, busy, onClose, onSave }: { row: ContractSecurityRow; busy: boolean; onClose: () => void; onSave: (validTo: string, note?: string) => void }) {
  const [to, setTo] = useState('');
  const [note, setNote] = useState('');
  return (
    <Modal title={`${L('Extend')} ${row.number}`} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || !to || to <= row.valid_to} onClick={() => onSave(to, note || undefined)}>{L('Extend')}</button></>}>
      <div className="form-grid">
        <Field label={L('New expiry date')} required hint={`${L('Now')} ${date(row.valid_to)}`}><input type="date" value={to} min={row.valid_to} onChange={(e) => setTo(e.target.value)} /></Field>
        <Field label={L('Reference (bank letter / endorsement)')}><input value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}

function ReduceModal({ row, busy, onClose, onSave }: { row: ContractSecurityRow; busy: boolean; onClose: () => void; onSave: (amount: number, note?: string) => void }) {
  const [amount, setAmount] = useState(row.advance_outstanding != null && row.amount != null && row.advance_outstanding < row.amount ? String(row.advance_outstanding) : '');
  const [note, setNote] = useState('');
  const n = Number(amount);
  return (
    <Modal title={`${L('Reduce')} ${row.number}`} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || amount === '' || !(n >= 0) || n >= Number(row.amount)} onClick={() => onSave(n, note || undefined)}>{L('Reduce')}</button></>}>
      <div className="form-grid">
        <Field label={L('New amount')} required hint={`${L('Now')} ${money(row.amount)}`}><input type="number" min={0} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
        <Field label={L('Reason')}><input value={note} onChange={(e) => setNote(e.target.value)} placeholder={L('e.g. advance recovered to IPC 4')} /></Field>
      </div>
    </Modal>
  );
}

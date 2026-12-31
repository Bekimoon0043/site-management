// /payments/subcontracts — subcontractor payments: interim payment certificates, subcontracts (scope = BoQ items /
// schedule tasks at agreed rates, retention, advance) and the subcontractor register.
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Plus, Trash2 } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { date } from '../../lib/format';
import { canPay, WHT_PCT_DEFAULT, type ScCertificate, type Subcontractor, type SubcontractRow } from '../../lib/contract-payments';
import { Badge, Banner, Card, DataTable, Drawer, Empty, ErrorBanner, Field, Loading, Modal, Page, Tabs, toast, useBusy, useHashTab } from '../../components/ui';
import { loadBoqItems, loadSchedules, loadTasks } from '../../components/schedule/data';
import { PaymentStatusBadge } from '../../components/payments/PaymentActions';
import '../../components/payments/payments.css';
import { etb, loadCertificates, loadSubcontractItems, loadSubcontractors, loadSubcontracts, payRpc } from '../../components/payments/data';
import { AmendmentDrawer, AmendmentList } from '../../components/subcontracts/Amendments';
import { StatementList, SubcontractBalance } from '../../components/subcontracts/Statement';
import { loadSubcontractOverlaps } from '../../components/subcontracts/data';

import { L, L as tx } from '../../lib/i18n';
const TABS = ['certificates', 'subcontracts', 'amendments', 'statement', 'subcontractors'] as const;

export function Subcontracts() {
  const projectId = useProjectId();
  const auth = useAuth();
  const nav = useNavigate();
  const role = auth.profile?.role;
  const [tab, setTab] = useHashTab(TABS, 'certificates');
  const [adding, setAdding] = useState<null | 'certificate' | 'subcontract' | 'amendment' | 'subcontractor'>(null);
  const [amendFor, setAmendFor] = useState<SubcontractRow | null>(null);
  if (!canPay(role, 'payment.view')) return <Page title={L('Subcontractor payments')}><Empty title={L('No access')}>{L('Payment documents are for the office engineer, coordinator, manager and finance.')}</Empty></Page>;
  const canPrepare = canPay(role, 'payment.prepare');
  const canEditSc = canPrepare || role === 'manager';
  const canRegister = ['office_engineer', 'coordinator', 'manager', 'finance', 'admin'].includes(role ?? '');
  const canAmend = ['office_engineer', 'coordinator', 'manager', 'admin'].includes(role ?? '');
  const primary = {
    certificates: canPrepare ? { label: L('Prepare certificate'), go: () => setAdding('certificate') } : null,
    subcontracts: canEditSc ? { label: L('New subcontract'), go: () => setAdding('subcontract') } : null,
    amendments: canAmend ? { label: L('New amendment'), go: () => setAdding('amendment') } : null,
    statement: null,
    subcontractors: canRegister ? { label: L('Register subcontractor'), go: () => setAdding('subcontractor') } : null,
  }[tab];
  return (
    <Page title={L('Subcontractor payments')} subtitle={L('Measure the work, prepare the certificate, then it goes to the coordinator, the manager and finance')}
      actions={primary ? <button className="primary" onClick={primary.go}><Plus size={16} aria-hidden />{primary.label}</button> : undefined}>
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'certificates', label: L('Certificates') }, { key: 'subcontracts', label: L('Subcontracts') }, { key: 'amendments', label: L('Amendments') }, { key: 'statement', label: L('Statement of account') }, { key: 'subcontractors', label: L('Subcontractors') }]} />
      <div className="mt-3">
        {tab === 'certificates' && <CertificateList projectId={projectId} />}
        {tab === 'subcontracts' && <SubcontractList projectId={projectId} creating={adding === 'subcontract'} onCreated={() => setAdding(null)} />}
        {tab === 'amendments' && <AmendmentList projectId={projectId} newFor={amendFor} onNewClosed={() => setAmendFor(null)} />}
        {tab === 'statement' && <StatementTab projectId={projectId} />}
        {tab === 'subcontractors' && <SubcontractorList creating={adding === 'subcontractor'} onCreated={() => setAdding(null)} />}
      </div>
      {(adding === 'certificate' || adding === 'amendment') && (
        <PickSubcontract projectId={projectId} purpose={adding} onClose={() => setAdding(null)}
          onPick={(sc) => { setAdding(null); if (adding === 'certificate') nav(`/payments/certificates/new?sc=${sc.id}`); else setAmendFor(sc); }} />
      )}
    </Page>
  );
}

function PickSubcontract({ projectId, purpose, onClose, onPick }: { projectId: string; purpose: 'certificate' | 'amendment'; onClose: () => void; onPick: (sc: SubcontractRow) => void }) {
  const q = useAsync(() => loadSubcontracts(projectId), [projectId], { key: 'subcontracts' });
  const list = (q.data ?? []).filter((s) => (purpose === 'certificate' ? s.status === 'active' : s.status === 'active' || s.status === 'draft'));
  const [pick, setPick] = useState('');
  const chosen = list.find((s) => s.id === pick);
  return (
    <Modal title={purpose === 'certificate' ? L('Prepare a payment certificate') : L('New amendment')} onClose={onClose}
      footer={<><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={!chosen} onClick={() => chosen && onPick(chosen)}>{L('Continue')}</button></>}>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      {!q.data ? <Loading lines={2} /> : !list.length
        ? <Empty title={L('No active subcontract')}>{L('Create the subcontract first on the Subcontracts tab.')}</Empty>
        : <Field label={L('Subcontract')} required>
            <select autoFocus value={pick} onChange={(e) => setPick(e.target.value)}>
              <option value="">{L('Choose…')}</option>
              {list.map((s) => <option key={s.id} value={s.id}>{s.number} · {s.subcontractor_name} · {s.title}</option>)}
            </select>
          </Field>}
      {purpose === 'amendment' && <p className="small-text muted">{L('Use an amendment to change a quantity, a rate not yet certified, or to add new work after work has been certified. The manager approves it.')}</p>}
    </Modal>
  );
}

function CertificateList({ projectId }: { projectId: string }) {
  const nav = useNavigate();
  const q = useAsync(() => loadCertificates(projectId), [projectId], { key: 'sc-certs' });
  const sq = useAsync(() => loadSubcontracts(projectId), [projectId], { key: 'subcontracts' });
  const scById = useMemo(() => new Map((sq.data ?? []).map((s) => [s.id, s])), [sq.data]);
  return (
    <div className="stack">
      <ErrorBanner error={q.error ?? sq.error} onRetry={q.reload} />
      <Card flush>
        <DataTable rows={q.data ?? []} rowKey={(c: ScCertificate) => c.id} loading={!q.data} exportName="payment-certificates" maxHeight="65vh"
          empty={{ title: L('No payment certificates yet'), body: tx('Use Prepare certificate (top right) once a subcontract is set up.') }}
          onRowClick={(c) => nav(`/payments/certificates/${c.id}`)}
          columns={[
            { key: 'number', label: L('Certificate'), id: true },
            { key: 'sub', label: L('Subcontractor'), value: (c) => scById.get(c.subcontract_id)?.subcontractor_name ?? '' },
            { key: 'period', label: L('Period'), value: (c) => c.period_to, render: (c) => `${date(c.period_from)} → ${date(c.period_to)}${c.is_final ? ' · final' : ''}` },
            { key: 'gross_this', label: L('Work this period'), align: 'right', render: (c) => etb(c.gross_this) },
            { key: 'net_payable', label: L('Net payable'), align: 'right', render: (c) => <b>{etb(c.net_payable)}</b> },
            { key: 'status', label: L('Status'), render: (c) => <PaymentStatusBadge status={c.status} /> },
          ]} />
      </Card>
    </div>
  );
}

function StatementTab({ projectId }: { projectId: string }) {
  const auth = useAuth();
  const q = useAsync(() => loadSubcontracts(projectId), [projectId], { key: 'subcontracts' });
  const [open, setOpen] = useState<SubcontractRow | null>(null);
  const canEdit = canPay(auth.profile?.role, 'payment.prepare') || auth.profile?.role === 'manager';
  return (
    <>
      <StatementList projectId={projectId} onOpen={(id) => setOpen((q.data ?? []).find((s) => s.id === id) ?? null)} />
      {open && <SubcontractEditor key={open.id} projectId={projectId} sc={open} canEdit={canEdit} onClose={() => setOpen(null)} />}
    </>
  );
}

function SubcontractList({ projectId, creating, onCreated }: { projectId: string; creating: boolean; onCreated: () => void }) {
  const auth = useAuth();
  const q = useAsync(() => loadSubcontracts(projectId), [projectId], { key: 'subcontracts' });
  const [open, setOpen] = useState<SubcontractRow | 'new' | null>(null);
  const canEdit = canPay(auth.profile?.role, 'payment.prepare') || auth.profile?.role === 'manager';
  const shown = creating ? 'new' : open;
  const close = () => { setOpen(null); onCreated(); };
  return (
    <div className="stack">
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <Card flush>
        <DataTable rows={q.data ?? []} rowKey={(s: SubcontractRow) => s.id} loading={!q.data} exportName="subcontracts"
          empty={{ title: L('No subcontracts yet'), body: tx('Register the subcontractor, then create the subcontract with its BoQ items and agreed rates.') }}
          onRowClick={(s) => setOpen(s)}
          columns={[
            { key: 'number', label: L('Subcontract'), id: true },
            { key: 'subcontractor_name', label: L('Subcontractor') },
            { key: 'title', label: L('Scope') },
            { key: 'contract_value', label: L('Contract value'), align: 'right', render: (s) => etb(s.contract_value) },
            { key: 'certified_to_date', label: L('Certified'), align: 'right', render: (s) => etb(s.certified_to_date) },
            { key: 'paid_to_date', label: L('Paid (net)'), align: 'right', render: (s) => etb(s.paid_to_date) },
            { key: 'last', label: L('Last certificate'), value: (s) => s.last_certificate_status ?? '', render: (s) => (s.last_certificate_status ? <PaymentStatusBadge status={s.last_certificate_status} /> : '—') },
          ]} />
      </Card>
      {shown && <SubcontractEditor key={shown === 'new' ? 'new' : shown.id} projectId={projectId} sc={shown === 'new' ? null : shown} canEdit={canEdit} onClose={close} />}
    </div>
  );
}

interface ItemDraft { id: string; boq_item_id: string | null; task_id: string | null; description: string; unit: string; qty: string; rate: string }

function SubcontractEditor({ projectId, sc, canEdit, onClose }: { projectId: string; sc: SubcontractRow | null; canEdit: boolean; onClose: () => void }) {
  const subs = useAsync(() => loadSubcontractors(), [], { key: 'subcontractors' });
  const boq = useAsync(() => loadBoqItems(projectId), [projectId], { key: 'boq-items', staleTime: 5 * 60_000 });
  const tasks = useAsync(async () => {
    const s = await loadSchedules(projectId);
    const sid = s.schedules[0]?.id;
    return sid ? (await loadTasks(sid)).filter((t) => !t.is_summary) : [];
  }, [projectId], { key: 'payments-tasks', staleTime: 5 * 60_000 });
  const items = useAsync(() => (sc ? loadSubcontractItems(sc.id) : Promise.resolve([])), [sc?.id], { key: 'subcontract-items' });
  const [h, setH] = useState({
    subcontractor_id: sc?.subcontractor_id ?? '', title: sc?.title ?? '', scope: sc?.scope ?? '', start_date: sc?.start_date ?? '', end_date: sc?.end_date ?? '',
    retention_pct: String(sc?.retention_pct ?? 5), advance_amount: String(sc?.advance_amount ?? 0), advance_recovery_pct: String(sc?.advance_recovery_pct ?? 0),
    wht_pct: String(sc?.wht_pct ?? WHT_PCT_DEFAULT), status: sc?.status ?? 'active',
  });
  const [lines, setLines] = useState<ItemDraft[] | null>(null);
  const rows: ItemDraft[] = lines ?? (items.data ?? []).map((i) => ({ id: i.id, boq_item_id: i.boq_item_id, task_id: i.task_id, description: i.description, unit: i.unit, qty: String(i.qty), rate: String(i.rate) }));
  const set = (i: number, patch: Partial<ItemDraft>) => setLines(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const boqByNo = useMemo(() => new Map((boq.data ?? []).map((b) => [b.item_no, b])), [boq.data]);
  const boqById = useMemo(() => new Map((boq.data ?? []).map((b) => [b.id, b])), [boq.data]);
  const taskLabel = (t: { wbs: string | null; name: string }) => `${t.wbs ? `${t.wbs} ` : ''}${t.name}`;
  const taskByLabel = useMemo(() => new Map((tasks.data ?? []).map((t) => [taskLabel(t), t])), [tasks.data]);
  const taskById = useMemo(() => new Map((tasks.data ?? []).map((t) => [t.id, t])), [tasks.data]);
  const sub = (subs.data ?? []).find((s) => s.id === h.subcontractor_id);
  const total = rows.reduce((s, r) => s + (Number(r.qty) || 0) * (Number(r.rate) || 0), 0);
  const { busy, error, run } = useBusy();
  // Once work is certified, quantities, rates and lines change only through an approved amendment.
  const locked = !!sc && Number(sc.certified_to_date) > 0;
  const [amend, setAmend] = useState(false);
  const save = () => void run(async () => {
    const r = await payRpc('save_subcontract', {
      id: sc?.id ?? crypto.randomUUID(), project_id: projectId, subcontractor_id: h.subcontractor_id, title: h.title, scope: h.scope || undefined,
      start_date: h.start_date || null, end_date: h.end_date || null, retention_pct: Number(h.retention_pct), advance_amount: Number(h.advance_amount),
      advance_recovery_pct: Number(h.advance_recovery_pct), wht_pct: Number(h.wht_pct), vat_pct: sub?.vat_registered ? 15 : 0, status: h.status as SubcontractRow['status'],
      items: rows.map((x) => ({ id: x.id, boq_item_id: x.boq_item_id, task_id: x.task_id, description: x.description, unit: x.unit, qty: Number(x.qty), rate: Number(x.rate) })),
    });
    const overlaps = await loadSubcontractOverlaps(String(r.id)).catch(() => []);
    if (overlaps.length) toast.info(`${tx('Saved — but')} ${overlaps.map((o) => o.label).join(', ')} ${overlaps.length === 1 ? 'is' : 'are'} ${tx('also let to another subcontract. Check progress is not paid twice')}.`, { duration: 12000 });
    else toast.success(`${tx('Subcontract')} ${String(r.number)} ${tx('saved')}`);
    onClose();
  });
  if (!subs.data || (sc && !items.data)) return <Drawer title={L('Subcontract')} onClose={onClose} size="lg"><Loading lines={6} /></Drawer>;
  return (
    <Drawer title={sc ? `${sc.number} · ${sc.title}` : L('New subcontract')} subtitle={sc ? sc.subcontractor_name : L('Scope, agreed rates, retention and advance')} size="lg" onClose={onClose}
      footer={canEdit ? <><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || !h.subcontractor_id || !h.title.trim() || !rows.length} onClick={save}>{busy && <span className="spinner" />}{L('Save subcontract')}</button></> : undefined}>
      <ErrorBanner error={error} />
      {!subs.data.length && <Banner tone="warn">{L('Register the subcontractor first (Subcontractors tab).')}</Banner>}
      {locked && <Banner tone="info" action={canEdit ? <button onClick={() => setAmend(true)}>{L('New amendment')}</button> : undefined}>
        {L('Work on this subcontract has been certified, so quantities, rates and lines are locked. Change them through an amendment the manager approves.')}</Banner>}
      <div className="form-grid">
        <Field label={L('Subcontractor')} required><select value={h.subcontractor_id} disabled={!canEdit} onChange={(e) => setH({ ...h, subcontractor_id: e.target.value })}>
          <option value="">{L('Choose…')}</option>{subs.data.filter((s) => s.is_active || s.id === h.subcontractor_id).map((s) => <option key={s.id} value={s.id}>{s.name}{s.trade ? ` · ${s.trade}` : ''}</option>)}</select></Field>
        <Field label={L('Title / scope')} required><input value={h.title} disabled={!canEdit} onChange={(e) => setH({ ...h, title: e.target.value })} placeholder={L('e.g. Formwork & concrete, B2–G')} /></Field>
        <Field label={L('Start')}><input type="date" value={h.start_date} disabled={!canEdit} onChange={(e) => setH({ ...h, start_date: e.target.value })} /></Field>
        <Field label={L('Finish')}><input type="date" value={h.end_date} disabled={!canEdit} onChange={(e) => setH({ ...h, end_date: e.target.value })} /></Field>
        <Field label={L('Retention %')} hint={L('Typical 5–10 %, released at completion')}><input type="number" min={0} max={20} step="0.5" value={h.retention_pct} disabled={!canEdit} onChange={(e) => setH({ ...h, retention_pct: e.target.value })} /></Field>
        <Field label={L('Advance paid (ETB)')}><input type="number" min={0} value={h.advance_amount} disabled={!canEdit} onChange={(e) => setH({ ...h, advance_amount: e.target.value })} /></Field>
        <Field label={L('Advance recovery % per certificate')} hint={L('All of the rest is recovered on the final certificate')}><input type="number" min={0} max={100} value={h.advance_recovery_pct} disabled={!canEdit} onChange={(e) => setH({ ...h, advance_recovery_pct: e.target.value })} /></Field>
        <Field label={L('Withholding tax %')} hint={L('3 % on services ≥ ETB 10,000 (Proc. 1395/2025)')}><input type="number" min={0} max={30} step="0.5" value={h.wht_pct} disabled={!canEdit} onChange={(e) => setH({ ...h, wht_pct: e.target.value })} /></Field>
        <Field label={L('Status')}><select value={h.status} disabled={!canEdit} onChange={(e) => setH({ ...h, status: e.target.value as SubcontractRow['status'] })}>
          <option value="active">{L('Active')}</option><option value="completed">{L('Completed')}</option><option value="terminated">{L('Terminated')}</option></select></Field>
        <Field label={L('Notes')} wide><input value={h.scope} placeholder={L('Optional')} disabled={!canEdit} onChange={(e) => setH({ ...h, scope: e.target.value })} /></Field>
      </div>
      <p className="small-text muted">{sub ? (sub.vat_registered ? L('VAT-registered: 15 % VAT is added to each certificate.') : L('Not VAT-registered: no VAT on the certificates.')) : ''}</p>
      <h3 className="mt-3">{L('Items and agreed rates')}{' '}<span className="muted small-text">{L('· contract value')}{' '}{etb(total)} ETB</span></h3>
      <datalist id="sc-boq">{(boq.data ?? []).map((b) => <option key={b.id} value={b.item_no}>{b.description}</option>)}</datalist>
      <datalist id="sc-task">{(tasks.data ?? []).map((t) => <option key={t.id} value={taskLabel(t)} />)}</datalist>
      {(!canEdit || locked) ? (
        <div className="table-wrap pay-table"><table>
          <thead><tr><th>{L('Item')}</th><th className="right">{L('Quantity')}</th><th className="right">{L('Rate (ETB)')}</th><th className="right">{L('Amount (ETB)')}</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td style={{ whiteSpace: 'normal' }}>{r.description}
                  <div className="small-text muted">{[r.boq_item_id ? `BoQ ${boqById.get(r.boq_item_id)?.item_no ?? ''}` : null, r.task_id ? taskLabel(taskById.get(r.task_id) ?? { wbs: null, name: '' }) : null].filter(Boolean).join(' · ')}</div></td>
                <td className="right">{r.qty} {r.unit}</td>
                <td className="right">{etb(Number(r.rate) || 0)}</td>
                <td className="right">{etb((Number(r.qty) || 0) * (Number(r.rate) || 0))}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      ) : (
      <div className="table-wrap pay-table"><div className="table-scroll">
        <table>
          <thead><tr><th>{L('BoQ item / task')}</th><th>{L('Description')}</th><th>{L('Unit')}</th><th className="right">{L('Qty')}</th><th className="right">{L('Rate (ETB)')}</th><th className="right">{L('Amount')}</th><th aria-label={L('Remove')} /></tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.id}>
                <td><div className="stack" style={{ gap: 4 }}>
                  <input list="sc-boq" style={{ width: 150 }} placeholder={L('BoQ item no.')} aria-label={L('BoQ item')} defaultValue={r.boq_item_id ? boqById.get(r.boq_item_id)?.item_no ?? '' : ''}
                    onChange={(e) => { const b = boqByNo.get(e.target.value); set(i, b ? { boq_item_id: b.id, description: r.description || b.description, unit: r.unit || b.unit, qty: r.qty || String(b.quantity) } : { boq_item_id: null }); }} />
                  <input list="sc-task" style={{ width: 150 }} placeholder={L('Schedule task (optional)')} aria-label={L('Schedule task')} defaultValue={r.task_id ? taskLabel(taskById.get(r.task_id) ?? { wbs: null, name: '' }) : ''}
                    onChange={(e) => set(i, { task_id: taskByLabel.get(e.target.value)?.id ?? null })} />
                </div></td>
                <td><input value={r.description} aria-label={L('Description')} onChange={(e) => set(i, { description: e.target.value })} style={{ minWidth: 150, width: '100%' }} /></td>
                <td><input value={r.unit} aria-label={L('Unit')} onChange={(e) => set(i, { unit: e.target.value })} style={{ width: 56 }} /></td>
                <td className="right"><input type="number" min={0} value={r.qty} aria-label={L('Quantity')} onChange={(e) => set(i, { qty: e.target.value })} style={{ width: 80 }} /></td>
                <td className="right"><input type="number" min={0} value={r.rate} aria-label={L('Rate')} onChange={(e) => set(i, { rate: e.target.value })} style={{ width: 90 }} /></td>
                <td className="right">{etb((Number(r.qty) || 0) * (Number(r.rate) || 0))}</td>
                <td><button className="icon-btn" aria-label={L('Remove line')} onClick={() => setLines(rows.filter((_, j) => j !== i))}><Trash2 size={14} /></button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div></div>
      )}
      {canEdit && !locked && <button className="mt-2" onClick={() => setLines([...rows, { id: crypto.randomUUID(), boq_item_id: null, task_id: null, description: '', unit: '', qty: '', rate: '' }])}><Plus size={14} aria-hidden />{L('Add item')}</button>}
      {sc && <><h3 className="mt-3">{L('Statement of account')}</h3><SubcontractBalance subcontractId={sc.id} /></>}
      {amend && sc && <AmendmentDrawer sc={sc} amendmentId={null} onClose={() => { setAmend(false); onClose(); }} />}
    </Drawer>
  );
}

function SubcontractorList({ creating, onCreated }: { creating: boolean; onCreated: () => void }) {
  const auth = useAuth();
  const q = useAsync(() => loadSubcontractors(), [], { key: 'subcontractors' });
  const [open, setOpen] = useState<Subcontractor | 'new' | null>(null);
  const canEdit = ['office_engineer', 'coordinator', 'manager', 'finance', 'admin'].includes(auth.profile?.role ?? '');
  const shown = creating ? 'new' : open;
  return (
    <div className="stack">
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <Card flush>
        <DataTable rows={q.data ?? []} rowKey={(s: Subcontractor) => s.id} loading={!q.data} exportName="subcontractors"
          empty={{ title: L('No subcontractors registered'), body: tx('Register each subcontractor once — then create subcontracts for them.') }} onRowClick={(s) => setOpen(s)}
          columns={[
            { key: 'name', label: L('Company'), id: true }, { key: 'trade', label: L('Trade') }, { key: 'tin', label: 'TIN' },
            { key: 'vat', label: 'VAT', value: (s) => (s.vat_registered ? 'Registered' : L('Not registered')) },
            { key: 'contact', label: L('Contact'), value: (s) => [s.contact_person, s.phone].filter(Boolean).join(' · ') },
            { key: 'active', label: L('Status'), value: (s) => (s.is_active ? 'Active' : 'Inactive'), render: (s) => <Badge tone={s.is_active ? 'success' : 'neutral'} label={s.is_active ? tx('Active') : tx('Inactive')} icon={null} /> },
          ]} />
      </Card>
      {shown && <SubcontractorModal s={shown === 'new' ? null : shown} canEdit={canEdit} onClose={() => { setOpen(null); onCreated(); }} />}
    </div>
  );
}

function SubcontractorModal({ s, canEdit, onClose }: { s: Subcontractor | null; canEdit: boolean; onClose: () => void }) {
  const [f, setF] = useState({
    name: s?.name ?? '', trade: s?.trade ?? '', tin: s?.tin ?? '', vat_registered: s?.vat_registered ?? false, contact_person: s?.contact_person ?? '',
    phone: s?.phone ?? '', email: s?.email ?? '', address: s?.address ?? '', bank_name: s?.bank_name ?? '', bank_account: s?.bank_account ?? '', is_active: s?.is_active ?? true,
  });
  const { busy, error, run } = useBusy();
  const save = () => void run(async () => {
    await payRpc('save_subcontractor', { id: s?.id, ...f });
    toast.success(`${f.name} ${tx('saved')}`);
    onClose();
  });
  const txt = (k: keyof typeof f, label: string, extra: object = {}) => (
    <Field label={label} {...extra}><input value={String(f[k])} disabled={!canEdit} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></Field>
  );
  return (
    <Modal title={s ? s.name : L('Register subcontractor')} onClose={onClose} wide footer={canEdit ? <><button onClick={onClose}>{L('Cancel')}</button><button className="primary" disabled={busy || !f.name.trim()} onClick={save}>{busy && <span className="spinner" />}{L('Save')}</button></> : undefined}>
      <ErrorBanner error={error} />
      <div className="form-grid">
        {txt('name', 'Company name', { required: true })}{txt('trade', 'Trade (e.g. formwork, finishing)')}
        <Field label="TIN" hint={L('10 digits')}><input value={f.tin} inputMode="numeric" maxLength={10} disabled={!canEdit} onChange={(e) => setF({ ...f, tin: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label={L('VAT registered (15 % VAT on certificates)')} check><input type="checkbox" checked={f.vat_registered} disabled={!canEdit} onChange={(e) => setF({ ...f, vat_registered: e.target.checked })} /></Field>
        {txt('contact_person', 'Contact person')}{txt('phone', 'Phone')}{txt('email', 'Email')}{txt('address', 'Address')}
        {txt('bank_name', 'Bank')}{txt('bank_account', 'Account number')}
        <Field label={L('Active')} check><input type="checkbox" checked={f.is_active} disabled={!canEdit} onChange={(e) => setF({ ...f, is_active: e.target.checked })} /></Field>
      </div>
    </Modal>
  );
}

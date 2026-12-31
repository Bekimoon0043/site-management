// NCR record (M19-S03 / DEC10): disposition → corrective work → retest evidence → independent verification → closed.
// Rework cost is shown only to roles with price access (the database returns nothing to others).
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Printer } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { supabase } from '../../lib/supabase';
import { isExternalRole } from '../../lib/contract';
import {
  NCR_CATEGORY_LABELS, NCR_CLASS_LABELS, NCR_COST_LABELS, NCR_DISPOSITION_LABELS, NCR_STATUS_LABELS, canQuality,
  type NcrCostType, type NcrDisposition, type QualityNcr,
} from '../../lib/contract-quality';
import { date, dateTime, humanize, money } from '../../lib/format';
import { pushRecent } from '../../lib/prefs';
import { Attachments } from '../../components/Attachments';
import {
  Badge, Banner, Card, DataTable, ErrorBanner, Field, Loading, Modal, Page, PrintHeader, ReasonModal, Signatures, Stepper, toast, useBusy,
} from '../../components/ui';
import { CLASS_TONE, NCR_STEPS, NCR_TONE, loadExternalElements, loadNcr, ncrNext, ncrStep, qualityRpc } from '../../components/quality/data';
import { loadNames } from '../../components/design/data';
import '../../components/quality/quality.css';

import { L } from '../../lib/i18n';
export function NcrDetail({ base = '/quality' }: { base?: string }) {
  const { id = '' } = useParams();
  const projectId = useProjectId();
  const auth = useAuth();
  const role = auth.profile?.role;
  const me = auth.profile?.id;
  const external = isExternalRole(role);
  const lk = useLookups(projectId);
  const q = useAsync(() => loadNcr(id), [id], { key: 'quality-ncr' });
  const ext = useAsync(() => (external ? loadExternalElements(projectId) : Promise.resolve(new Map<string, string>())), [projectId, external], { key: 'quality-ext-elements' });
  const names = useAsync(async () => {
    if (!q.data) return new Map();
    const n = q.data.ncr;
    return loadNames([n.raised_by, n.owner_user_id, n.disposition_by, n.disposition_decided_by, n.ready_by, n.verified_by, ...q.data.events.map((e) => e.actor)]);
  }, [q.data], { key: 'quality-ncr-names' });
  const [modal, setModal] = useState<null | 'disposition' | 'ready' | 'verify' | 'fail' | 'decline' | 'cancel' | 'cost'>(null);
  useEffect(() => { if (q.data) pushRecent({ label: q.data.ncr.number, hint: 'NCR', to: `${base}/ncr/${id}` }); }, [q.data, id, base]);

  if (!q.data) {
    return <Page title="NCR" breadcrumbs={[{ label: L("Quality"), to: `${base}#ncrs` }, { label: '…' }]}>{q.error ? <ErrorBanner error={q.error} onRetry={q.reload} /> : <Loading lines={8} />}</Page>;
  }
  const { ncr: n, events, costs } = q.data;
  const person = (u: string | null) => (u ? names.data?.get(u)?.full_name ?? lk.data?.person(u) ?? '—' : '—');
  const element = n.element_id ? (external ? ext.data?.get(n.element_id) : lk.data?.element(n.element_id)) ?? '' : '';
  const live = !['closed', 'cancelled'].includes(n.status);
  const act = async (payload: Record<string, unknown>, msg: string) => {
    await qualityRpc('quality_ncr_action', { id: n.id, ...payload } as never);
    toast.success(msg); setModal(null); q.reload();
  };
  const canDispose = live && ['open', 'in_progress'].includes(n.status) && canQuality(role, 'ncr.disposition') && n.disposition_status !== 'proposed';
  const canDecide = n.disposition_status === 'proposed' && canQuality(role, 'ncr.decide') && n.disposition_by !== me;
  const canReady = n.status === 'in_progress' && canQuality(role, 'ncr.ready');
  const canVerify = n.status === 'verification' && canQuality(role, 'ncr.verify') && n.ready_by !== me;
  const showCost = !external && canQuality(role, 'cost');
  const total = costs.reduce((s, c) => s + Number(c.amount), 0);

  return (
    <Page width="form" title={n.number} titleExtra={<span className="badges"><Badge tone={NCR_TONE[n.status]} label={L(NCR_STATUS_LABELS[n.status])} /><Badge tone={CLASS_TONE[n.classification]} label={L(NCR_CLASS_LABELS[n.classification])} /></span>}
      breadcrumbs={[{ label: L("Quality"), to: `${base}#ncrs` }, { label: n.number }]}
      subtitle={<>{n.title}{element ? ` · ${element}` : ''}{n.location_text ? ` · ${n.location_text}` : ''}</>}
      actions={<>
        {canDispose && <button className="primary" onClick={() => setModal('disposition')}>{n.disposition ? L("Change decision") : L("Decide the fix")}</button>}
        {canDecide && <><button className="primary" onClick={() => void act({ action: 'approve_disposition' }, 'Decision approved').catch((e) => toast.error(e.message))}>{L("Approve decision")}</button>
          <button onClick={() => setModal('decline')}>{L("Decline")}</button></>}
        {canReady && <button className="primary" onClick={() => setModal('ready')}>{L("Corrective work done…")}</button>}
        {canVerify && <><button className="primary" onClick={() => setModal('verify')}>{L("Verify & close")}</button><button className="danger" onClick={() => setModal('fail')}>{L("Failed — reopen")}</button></>}
        {live && canQuality(role, 'ncr.verify') && !external && <button onClick={() => setModal('cancel')}>{L("Cancel NCR…")}</button>}
        <button onClick={() => window.print()}><Printer size={14} aria-hidden />{L("Print")}</button>
      </>}>
      <div className="print-doc">
        <PrintHeader title={`${L("Nonconformance report")} ${n.number}`} />
        {n.status !== 'cancelled' && <div className="mt-2"><Stepper steps={NCR_STEPS} current={ncrStep(n)} /></div>}
        <Banner tone={n.status === 'closed' ? 'ok' : 'info'}>{ncrNext(n, person)}</Banner>
        {n.disposition_status === 'declined' && <Banner tone="warn">{L("The proposed decision was declined. Choose a new one.")}</Banner>}
        {n.blocking && live && n.measurement_id && <Banner tone="warn">{L("Blocks acceptance of the affected quantity until it is verified closed.")}</Banner>}
        <div className="detail-layout mt-3">
          <div className="stack">
            <Card title={L("Nonconformance")}>
              <dl className="kv">
                <dt>{L("Description")}</dt><dd>{n.description ?? '—'}</dd>
                <dt>{L("Affected")}</dt><dd>{n.affected_qty != null ? `${n.affected_qty} ${n.unit ?? ''}` : '—'}</dd>
                <dt>{L("Category")}</dt><dd>{L(NCR_CATEGORY_LABELS[n.category])}</dd>
                <dt>{L("Root cause")}</dt><dd>{n.root_cause ?? '—'}</dd>
                <dt>{L("Decision")}</dt><dd>{n.disposition ? <>{L(NCR_DISPOSITION_LABELS[n.disposition])} <Badge value={n.disposition_status} /></> : '—'}{n.disposition_note && <div className="small-text">{n.disposition_note}</div>}</dd>
                <dt>{L("Corrective action")}</dt><dd>{n.corrective_action ?? '—'}</dd>
                <dt>{L("Preventive action")}</dt><dd>{n.preventive_action ?? '—'}</dd>
                <dt>{L("Retest evidence")}</dt><dd>{n.retest_inspection_id ? <Link to={`/quality/inspections/${n.retest_inspection_id}`}>{L("Re-inspection")}</Link> : null}{n.ready_note ?? (n.retest_inspection_id ? '' : '—')}</dd>
                <dt>{L("Verification")}</dt><dd>{n.verified_by ? `${person(n.verified_by)} · ${dateTime(n.verified_at)}` : '—'}{n.verification_note && <div className="small-text">{n.verification_note}</div>}</dd>
              </dl>
            </Card>
            <Card title={L("Photos & evidence")}><Attachments entityType="quality_ncr" entityId={n.id} canAdd={!external && live} kinds={['photo', 'document', 'signature']} /></Card>
            {showCost && (
              <Card title={L("Rework cost")} sub={costs.length ? `${L("Total")} ${money(total)}` : L("Not recorded")} actions={<button className="small" onClick={() => setModal('cost')}>{L("Add cost")}</button>} flush>
                <DataTable rows={costs} maxHeight="none" empty={L("No rework cost recorded — add material issues, labour and plant spent on the correction.")} columns={[
                  { key: 'cost_type', label: L("Type"), value: (c) => L(NCR_COST_LABELS[c.cost_type]) },
                  { key: 'description', label: L("Description") },
                  { key: 'source', label: L("Source"), value: (c) => (c.source_type === 'manual' ? 'Manual' : humanize(c.source_type)) },
                  { key: 'amount', label: L("Amount"), align: 'right', render: (c) => money(c.amount) },
                  { key: 'x', label: '', sortable: false, noExport: true, render: (c) => <button className="small" onClick={() => void qualityRpc('save_quality_ncr_cost', { id: c.id, ncr_id: n.id, cost_type: c.cost_type, remove: true }).then(() => q.reload(), (e) => toast.error(e.message))}>{L("Remove")}</button> },
                ]} />
              </Card>
            )}
          </div>
          <div className="side-panel">
            <Card title={L("Details")}>
              <dl className="kv">
                <dt>{L("Element")}</dt><dd>{element || '—'}</dd>
                <dt>{L("Location")}</dt><dd>{n.location_text ?? '—'}</dd>
                <dt>{L("Owner")}</dt><dd>{n.owner_user_id ? person(n.owner_user_id) : n.responsible_party ?? '—'}</dd>
                {n.owner_user_id && n.responsible_party && <><dt>{L("Party")}</dt><dd>{n.responsible_party}</dd></>}
                <dt>{L("Fix by")}</dt><dd>{n.due_date ? date(n.due_date) : '—'}</dd>
                <dt>{L("Raised")}</dt><dd>{person(n.raised_by)} · {dateTime(n.created_at)}</dd>
                <dt>{L("Measurement")}</dt><dd>{n.measurement_id ? <Link to={`${base}#accepted`}>{L("Linked quantity")}</Link> : '—'}</dd>
                <dt>{L("Inspection")}</dt><dd>{n.inspection_id && !external ? <Link to={`/quality/inspections/${n.inspection_id}`}>{L("Open inspection")}</Link> : n.inspection_id ? L("Linked") : '—'}</dd>
              </dl>
            </Card>
            <Card title={L("History")}>
              <ol className="timeline">
                {[...events].reverse().map((e) => (
                  <li key={e.id}>
                    <div><strong>{humanize(e.action)}</strong>{e.to_status ? ` → ${L(NCR_STATUS_LABELS[e.to_status as keyof typeof NCR_STATUS_LABELS]) ?? e.to_status}` : ''}</div>
                    <div className="t-meta">{person(e.actor)} · {dateTime(e.created_at)}</div>
                    {e.comment && <div className="t-comment">{e.comment}</div>}
                  </li>
                ))}
              </ol>
            </Card>
          </div>
        </div>
        <Signatures />
      </div>
      {modal === 'disposition' && <DispositionModal ncr={n} onClose={() => setModal(null)} onSubmit={(p) => act({ action: 'disposition', ...p }, 'Decision recorded')} />}
      {modal === 'ready' && <ReadyModal onClose={() => setModal(null)} onSubmit={(p) => act({ action: 'ready', ...p }, 'Sent for verification')} />}
      {modal === 'verify' && <ReasonModal title={`${L("Verify")} ${n.number}`} required={false} label={L("Verification note")} confirm="Verify and close" onClose={() => setModal(null)} onSubmit={(c) => act({ action: 'verify', comment: c || undefined }, 'NCR closed')} />}
      {modal === 'fail' && <ReasonModal title={L("Verification failed")} label={L("What is still wrong?")} danger confirm="Reopen" onClose={() => setModal(null)} onSubmit={(c) => act({ action: 'fail', comment: c }, 'NCR reopened')} />}
      {modal === 'decline' && <ReasonModal title={L("Decline the decision")} confirm="Decline" onClose={() => setModal(null)} onSubmit={(c) => act({ action: 'decline_disposition', comment: c }, 'Decision declined')} />}
      {modal === 'cancel' && <ReasonModal title={`${L("Cancel")} ${n.number}`} label={L("Why was it raised in error?")} danger confirm="Cancel NCR" onClose={() => setModal(null)} onSubmit={(c) => act({ action: 'cancel', comment: c }, 'NCR cancelled')} />}
      {modal === 'cost' && <CostModal ncr={n} onClose={() => setModal(null)} onDone={() => { setModal(null); q.reload(); }} />}
    </Page>
  );
}

function DispositionModal({ ncr, onClose, onSubmit }: { ncr: QualityNcr; onClose: () => void; onSubmit: (p: Record<string, unknown>) => Promise<void> }) {
  const [disp, setDisp] = useState<NcrDisposition>(ncr.disposition ?? 'rework');
  const [note, setNote] = useState(ncr.disposition_note ?? '');
  const [cause, setCause] = useState(ncr.root_cause ?? '');
  const [action, setAction] = useState(ncr.corrective_action ?? '');
  const { busy, error, run } = useBusy();
  const needsApproval = disp === 'accept_as_is' || disp === 'reject';
  return (
    <Modal title={L("Decide the fix")} subtitle={L("How the nonconforming work is resolved")} onClose={onClose} footer={<>
      <button onClick={onClose}>{L("Cancel")}</button>
      <button className="primary" disabled={busy} onClick={() => void run(() => onSubmit({ disposition: disp, disposition_note: note || undefined, root_cause: cause || undefined, corrective_action: action || undefined }))}>
        {busy && <span className="spinner" />}{needsApproval ? L("Propose for approval") : L("Start corrective work")}
      </button>
    </>}>
      <ErrorBanner error={error} />
      <div className="form-grid one">
        <Field label={L("Decision")}>
          <select data-autofocus value={disp} onChange={(e) => setDisp(e.target.value as NcrDisposition)}>
            {(Object.keys(NCR_DISPOSITION_LABELS) as NcrDisposition[]).map((d) => <option key={d} value={d}>{L(NCR_DISPOSITION_LABELS[d])}</option>)}
          </select>
        </Field>
        {needsApproval && <Banner tone="info">{L("Accept as is and reject need an independent approval (coordinator, manager or the appointed consultant).")}</Banner>}
        <Field label={needsApproval ? L("Technical justification") : L("Note")} required={needsApproval}><textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
        <Field label={L("Root cause")}><textarea rows={2} value={cause} placeholder={L("e.g. Poor vibration at the edge strip")} onChange={(e) => setCause(e.target.value)} /></Field>
        <Field label={L("Corrective action")}><textarea rows={2} value={action} placeholder={L("e.g. Break out and recast")} onChange={(e) => setAction(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}

function ReadyModal({ onClose, onSubmit }: { onClose: () => void; onSubmit: (p: Record<string, unknown>) => Promise<void> }) {
  const projectId = useProjectId();
  const ins = useAsync(async () => ((await supabase.from('inspections').select('id, number, result').eq('project_id', projectId).eq('status', 'completed')
    .neq('result', 'fail').order('inspected_at', { ascending: false }).limit(100)).data ?? []) as { id: string; number: string; result: string }[], [projectId], { key: 'quality-retests' });
  const [retest, setRetest] = useState('');
  const [note, setNote] = useState('');
  const { busy, error, run } = useBusy();
  return (
    <Modal title={L("Corrective work done")} subtitle={L("Add the retest evidence — a passing re-inspection or a description")} onClose={onClose} footer={<>
      <button onClick={onClose}>{L("Cancel")}</button>
      <button className="primary" disabled={busy} onClick={() => void run(() => onSubmit({ retest_inspection_id: retest || undefined, comment: note || undefined }))}>{busy && <span className="spinner" />}{L("Send for verification")}</button>
    </>}>
      <ErrorBanner error={error} />
      <div className="form-grid one">
        <Field label={L("Passing re-inspection")}>
          <select value={retest} onChange={(e) => setRetest(e.target.value)}>
            <option value="">{L("None — describe the retest below")}</option>
            {(ins.data ?? []).map((i) => <option key={i.id} value={i.id}>{i.number} · {i.result}</option>)}
          </select>
        </Field>
        <Field label={L("What was done and how it was retested")} required={!retest}><textarea data-autofocus rows={3} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
        <p className="q-note">{L("Add photos of the corrected work under Photos & evidence.")}</p>
      </div>
    </Modal>
  );
}

function CostModal({ ncr, onClose, onDone }: { ncr: QualityNcr; onClose: () => void; onDone: () => void }) {
  const [type, setType] = useState<NcrCostType>('labour');
  const [miv, setMiv] = useState('');
  const [desc, setDesc] = useState('');
  const [amount, setAmount] = useState('');
  const mivs = useAsync(async () => ((await supabase.from('mivs').select('id, number, issued_at').eq('project_id', ncr.project_id).order('issued_at', { ascending: false }).limit(200)).data ?? []) as
    { id: string; number: string; issued_at: string }[], [ncr.project_id], { key: 'quality-mivs' });
  const { busy, error, run } = useBusy();
  const save = () => run(async () => {
    if (type === 'material' && miv) {
      await qualityRpc('save_quality_ncr_cost', { ncr_id: ncr.id, cost_type: 'material', source_type: 'miv', source_id: miv, description: desc || undefined, amount: amount ? Number(amount) : undefined });
    } else {
      if (!(Number(amount) >= 0) || amount === '') throw new Error('Enter the amount.');
      await qualityRpc('save_quality_ncr_cost', { ncr_id: ncr.id, cost_type: type, description: desc || undefined, amount: Number(amount) });
    }
    toast.success(L(L("Rework cost added")));
    onDone();
  });
  return (
    <Modal title={L("Add rework cost")} onClose={onClose} footer={<>
      <button onClick={onClose}>{L("Cancel")}</button>
      <button className="primary" disabled={busy} onClick={() => void save()}>{busy && <span className="spinner" />}{L("Add")}</button>
    </>}>
      <ErrorBanner error={error} />
      <div className="form-grid one">
        <Field label={L("Type")}>
          <select data-autofocus value={type} onChange={(e) => setType(e.target.value as NcrCostType)}>
            {(Object.keys(NCR_COST_LABELS) as NcrCostType[]).map((t) => <option key={t} value={t}>{L(NCR_COST_LABELS[t])}</option>)}
          </select>
        </Field>
        {type === 'material' && (
          <Field label={L("Material issue (MIV)")} hint={L("Valued from the store ledger when no amount is entered")}>
            <select value={miv} onChange={(e) => setMiv(e.target.value)}>
              <option value="">{L("Not from an issue — enter the amount")}</option>
              {(mivs.data ?? []).map((m) => <option key={m.id} value={m.id}>{m.number} · {date(m.issued_at)}</option>)}
            </select>
          </Field>
        )}
        <Field label={L("Description")}><input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder={L("e.g. 3 labourers × 1 day breaking out")} /></Field>
        <Field label={L("Amount (ETB)")} required={!(type === 'material' && miv)}><input type="number" min="0" step="any" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}

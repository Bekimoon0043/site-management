// Quality → Accepted quantities (M19-S02 / S04, DEC09): measured work is accepted in increments after inspection.
// Only accepted quantity counts for earned progress, EVM and certification; a rejected portion opens an NCR.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCheck, Plus, Ruler } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import { fetchAll, supabase } from '../../lib/supabase';
import type { BoqItem, Element } from '../../lib/contract';
import { canQuality, type AcceptedQuantity } from '../../lib/contract-quality';
import { optStr, uuid } from '../../lib/fieldx';
import { dateTime, num } from '../../lib/format';
import { useUrlFilters } from '../../lib/url';
import {
  Badge, Banner, Bar, DataTable, Drawer, ErrorBanner, Field, FilterBar, FilterSelect, Kpi, ReasonModal, SearchInput, toast, useBusy,
} from '../../components/ui';
import { ACC_TONE, MEAS_TONE, loadAcceptances, loadAccepted, qualityRpc } from '../../components/quality/data';

import { L as tx } from '../../lib/i18n';
export function AcceptanceTab({ elementLabel }: { elementLabel?: (id: string) => string }) {
  const projectId = useProjectId();
  const auth = useAuth();
  const role = auth.profile?.role;
  const q = useAsync(() => loadAccepted(projectId), [projectId], { key: 'quality-accepted' });
  const [f, setF, { active, clear }] = useUrlFilters({ status: '', q: '' }, 'qa_');
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const term = f.q.toLowerCase();
  const rows = useMemo(() => (q.data ?? []).filter((r) => (!f.status || r.status === f.status)
    && (!term || r.number.toLowerCase().includes(term) || r.element_code.toLowerCase().includes(term) || (r.location_text ?? '').toLowerCase().includes(term)
      || (r.activity_name ?? '').toLowerCase().includes(term))), [q.data, f.status, term]);
  const label = (r: AcceptedQuantity) => elementLabel?.(r.element_id) ?? r.element_code;
  const current = (q.data ?? []).find((r) => r.measurement_id === open) ?? null;

  return (
    <>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <p className="q-note">{tx("Measure installed work, inspect it, then accept it. Only the accepted quantity counts for progress, EVM and payment certificates — a rejected part opens an NCR and is retested once it is fixed.")}</p>
      <FilterBar active={active} onClear={clear}
        right={canQuality(role, 'measure') && <button className="primary" onClick={() => setCreating(true)}><Plus size={14} aria-hidden />{tx("Record measured quantity")}</button>}>
        <SearchInput value={f.q} onChange={(v) => setF('q', v)} placeholder={tx("Number, element, location, activity")} />
        <FilterSelect label={tx("Status")} value={f.status} onChange={(v) => setF('status', v)} options={[
          { value: 'open', label: tx("To inspect") }, { value: 'partly_accepted', label: tx("Partly accepted") }, { value: 'rejected', label: tx("Rejected") },
          { value: 'accepted', label: tx("Accepted") }, { value: 'void', label: tx("Void") },
        ]} />
      </FilterBar>
      <DataTable rows={rows} rowKey={(r) => r.measurement_id} loading={!q.data} error={q.error} onRetry={q.reload} exportName="accepted-quantities" viewKey="quality-accepted"
        filtered={active > 0} onClearFilters={clear} onRowClick={(r) => setOpen(r.measurement_id)} activeKey={open}
        empty={{ title: tx("No measured quantities yet"), body: tx("Record the quantity installed (for example 100 m² of slab) so QA can inspect and accept it.") }}
        columns={[
          { key: 'number', label: tx("Measurement"), id: true },
          { key: 'element', label: tx("Work"), value: (r) => label(r), render: (r) => <>
            <div>{label(r)}</div>
            {(r.activity_name || r.location_text) && <div className="muted small-text">{[r.activity_name, r.location_text].filter(Boolean).join(' · ')}</div>}
          </> },
          { key: 'accepted_qty', label: tx("Accepted"), value: (r) => r.accepted_qty, render: (r) => <div className="q-acc">
            <span><strong>{num(r.accepted_qty)}</strong> of {num(r.reported_qty)} {r.unit} accepted</span>
            <Bar pct={Number(r.eligible_pct ?? 0)} tone={Number(r.rejected_open_qty) > 0 ? 'warn' : undefined} />
            {Number(r.rejected_open_qty) > 0 && <span className="text-danger small-text">{num(r.rejected_open_qty)} {r.unit} rejected</span>}
          </div> },
          { key: 'status', label: tx("Status"), render: (r) => <Badge tone={MEAS_TONE[r.status]} label={tx(STATUS_LABEL[r.status]) ?? r.status} /> },
          { key: 'pending', label: tx("Next"), value: (r) => r.pending_accepted_qty, render: (r) => (Number(r.pending_accepted_qty) > 0 ? <Badge tone="info" label={tx("Approve result")} />
            : r.open_blocking_ncrs ? <Badge tone="danger" label={tx("Fix NCR first")} /> : r.status === 'open' || r.status === 'partly_accepted' ? <span className="muted small-text">{tx("Inspect")}</span> : '') },
          { key: 'activity_name', label: tx("Activity"), hidden: true },
          { key: 'location_text', label: tx("Location"), hidden: true },
          { key: 'reported_qty', label: tx("Measured"), hidden: true, align: 'right', value: (r) => r.reported_qty },
          { key: 'rejected_open_qty', label: tx("Rejected"), hidden: true, align: 'right', value: (r) => r.rejected_open_qty },
          { key: 'unit', label: tx("Unit"), hidden: true },
          { key: 'reported_at', label: tx("Measured on"), hidden: true, value: (r) => r.reported_at, render: (r) => dateTime(r.reported_at) },
        ]} />
      {creating && <MeasurementDrawer onClose={() => setCreating(false)} onDone={(id) => { setCreating(false); q.reload(); setOpen(id); }} />}
      {current && <MeasurementDrawerView row={current} label={label(current)} onClose={() => setOpen(null)} onChanged={q.reload} />}
    </>
  );
}

const STATUS_LABEL: Record<string, string> = { open: 'To inspect', partly_accepted: 'Partly accepted', accepted: 'Accepted', rejected: 'Rejected', void: 'Void' };
const UNITS = ['m2', 'm3', 'm', 'kg', 'ton', 'pcs', 'no', 'ls'];

function MeasurementDrawer({ onClose, onDone }: { onClose: () => void; onDone: (id: string) => void }) {
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const L = lk.data;
  const [form, setForm] = useState({ element_id: '', element_activity_id: '', boq_item_id: '', unit: 'm2', reported_qty: '', planned_qty: '', location_text: '', description: '' });
  const acts = useAsync(async () => (form.element_id
    ? (await supabase.from('element_activities').select('id, seq, name').eq('element_id', form.element_id).order('seq')).data ?? []
    : []) as { id: string; seq: number; name: string }[], [form.element_id], { key: 'quality-acts' });
  const boq = useAsync(() => fetchAll<BoqItem>((a, b) => supabase.from('boq_items').select('id, item_no, description, unit, quantity, project_id, deleted_at')
    .eq('project_id', projectId).is('deleted_at', null).order('item_no').range(a, b)), [projectId], { key: 'quality-boq' });
  const { busy, error, run } = useBusy();
  const save = () => run(async () => {
    const qty = Number(form.reported_qty);
    if (!form.element_id) throw new Error('Choose the element.');
    if (!(qty > 0)) throw new Error('Enter the measured quantity.');
    const id = uuid();
    const r = await qualityRpc('save_quality_measurement', {
      id, project_id: projectId, element_id: form.element_id, element_activity_id: form.element_activity_id || undefined, boq_item_id: form.boq_item_id || undefined,
      unit: form.unit, reported_qty: qty, planned_qty: form.planned_qty ? Number(form.planned_qty) : undefined,
      location_text: optStr(form.location_text), description: optStr(form.description),
    });
    toast.success(`${String(r.number)} ${tx("recorded — QA notified to inspect")}`);
    onDone(id);
  });
  const pickBoq = (id: string) => {
    const b = (boq.data ?? []).find((x) => x.id === id);
    setForm({ ...form, boq_item_id: id, unit: b?.unit || form.unit });
  };
  return (
    <Drawer title={tx("Record measured quantity")} subtitle={tx("What was installed and is ready to inspect")} onClose={onClose} footer={<>
      <button onClick={onClose}>{tx("Cancel")}</button>
      <button className="primary" disabled={busy} onClick={() => void save()}>{busy && <span className="spinner" />}{tx("Record")}</button>
    </>}>
      <ErrorBanner error={error ?? lk.error} />
      <div className="form-grid one">
        <Field label={tx("Element")} required>
          <select data-autofocus value={form.element_id} onChange={(e) => setForm({ ...form, element_id: e.target.value, element_activity_id: '' })}>
            <option value="">{tx("Choose…")}</option>
            {(L?.elements ?? []).map((e: Element) => <option key={e.id} value={e.id}>{L!.element(e.id)} · {e.element_type}</option>)}
          </select>
        </Field>
        <Field label={tx("Activity")} hint={tx("Link the activity so the accepted share becomes its earned progress")}>
          <select value={form.element_activity_id} disabled={!form.element_id} onChange={(e) => setForm({ ...form, element_activity_id: e.target.value })}>
            <option value="">{tx("No activity")}</option>
            {(acts.data ?? []).map((a) => <option key={a.id} value={a.id}>{a.seq}. {a.name}</option>)}
          </select>
        </Field>
        <Field label={tx("BoQ item")} hint={tx("For payment certificates")}>
          <select value={form.boq_item_id} onChange={(e) => pickBoq(e.target.value)}>
            <option value="">{tx("No BoQ item")}</option>
            {(boq.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.item_no} — {b.description.slice(0, 60)}</option>)}
          </select>
        </Field>
        <div className="form-grid">
          <Field label={tx("Measured quantity")} required><input type="number" min="0" step="any" inputMode="decimal" value={form.reported_qty} onChange={(e) => setForm({ ...form, reported_qty: e.target.value })} /></Field>
          <Field label={tx("Unit")} required>
            <select value={form.unit} onChange={(e) => setForm({ ...form, unit: e.target.value })}>
              {[...new Set([form.unit, ...UNITS])].map((u) => <option key={u} value={u}>{u}</option>)}
            </select>
          </Field>
        </div>
        <Field label={tx("Total for the activity")} hint={tx("Optional — when this measurement is only part of the activity (e.g. 100 of 400 m²)")}>
          <input type="number" min="0" step="any" value={form.planned_qty} onChange={(e) => setForm({ ...form, planned_qty: e.target.value })} />
        </Field>
        <Field label={tx("Location")}><input value={form.location_text} placeholder={tx("e.g. Zone B, pour 04")} onChange={(e) => setForm({ ...form, location_text: e.target.value })} /></Field>
        <Field label={tx("Notes")}><textarea rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
      </div>
    </Drawer>
  );
}

function MeasurementDrawerView({ row, label, onClose, onChanged }: { row: AcceptedQuantity; label: string; onClose: () => void; onChanged: () => void }) {
  const auth = useAuth();
  const role = auth.profile?.role;
  const me = auth.profile?.id;
  const lk = useLookups(row.project_id);
  const h = useAsync(() => loadAcceptances(row.measurement_id), [row.measurement_id, row.updated_at, row.accepted_qty, row.pending_accepted_qty], { key: 'quality-acc-history' });
  const [accepted, setAccepted] = useState('');
  const [inspected, setInspected] = useState('');
  const [remarks, setRemarks] = useState('');
  const [declining, setDeclining] = useState<string | null>(null);
  const [reversing, setReversing] = useState<string | null>(null);
  const [voiding, setVoiding] = useState(false);
  const { busy, error, run } = useBusy();
  const open = Number(row.reported_qty) - Number(row.accepted_qty);
  const pending = (h.data ?? []).filter((a) => a.status === 'proposed');
  const toInspect = Math.max(0, open - pending.reduce((s, a) => s + Number(a.inspected_qty), 0));
  const canInspect = canQuality(role, 'inspect') && row.status !== 'void' && toInspect > 0 && !row.open_blocking_ncrs;
  const insp = inspected === '' ? toInspect : Number(inspected);
  const acc = accepted === '' ? NaN : Number(accepted);
  const rej = Number.isFinite(acc) ? insp - acc : NaN;

  const propose = () => run(async () => {
    if (!Number.isFinite(acc) || acc < 0) throw new Error('Enter the accepted quantity (0 if all is rejected).');
    if (!(insp > 0) || insp > toInspect) throw new Error(`Inspected quantity must be between 0 and ${num(toInspect)} ${row.unit}.`);
    if (acc > insp) throw new Error('Accepted cannot exceed inspected.');
    await qualityRpc('propose_quality_acceptance', { id: uuid(), measurement_id: row.measurement_id, inspected_qty: insp, accepted_qty: acc, remarks: optStr(remarks) });
    toast.success(`${num(acc)} of ${num(insp)} ${row.unit} ${tx("recorded — sent for approval")}`);
    setAccepted(''); setInspected(''); setRemarks('');
    onChanged(); h.reload();
  });
  const approve = (id: string) => run(async () => {
    const r = await qualityRpc('decide_quality_acceptance', { id, approve: true });
    toast.success(r.ncr_number ? `${tx("Approved — NCR")} ${String(r.ncr_number)} ${tx("opened for the rejected part")}` : tx("Accepted quantity approved"));
    onChanged(); h.reload();
  });

  return (
    <Drawer size="lg" title={row.number} subtitle={`${label}${row.activity_name ? ` · ${row.activity_name}` : ''}${row.location_text ? ` · ${row.location_text}` : ''}`} onClose={onClose}
      footer={<>
        {row.status !== 'void' && !Number(row.accepted_qty) && canQuality(role, 'measure') && <button className="danger" onClick={() => setVoiding(true)}>{tx("Void measurement…")}</button>}
        <button onClick={onClose}>{tx("Close")}</button>
      </>}>
      <ErrorBanner error={error ?? h.error} />
      <div className="kpis">
        <Kpi compact label={tx("Measured")} value={num(row.reported_qty)} unit={row.unit} />
        <Kpi compact label={tx("Accepted")} value={num(row.accepted_qty)} unit={row.unit} status={row.status === 'accepted' ? 'ok' : undefined} />
        <Kpi compact label={tx("Rejected (open)")} value={num(row.rejected_open_qty)} unit={row.unit} status={Number(row.rejected_open_qty) > 0 ? 'danger' : undefined} />
        <Kpi compact label={tx("Eligible for progress")} value={num(row.eligible_pct ?? 0, 1)} unit="%" />
      </div>
      {row.open_blocking_ncrs > 0 && <Banner tone="warn">{tx("A blocking NCR is open on this quantity. Close it (corrective work verified) before the retest.")}{' '}<Link to={`/quality?q=${encodeURIComponent(row.number)}#ncrs`}>{tx("Open NCRs")}</Link></Banner>}
      {row.status === 'accepted' && <Banner tone="ok">{tx("Fully accepted —")}{' '}{num(row.accepted_qty)} {row.unit}{' '}{tx("count for progress and certification.")}</Banner>}

      {canInspect && (
        <section className="card mt-3">
          <div className="card-head"><h3><Ruler size={16} aria-hidden />{' '}{tx("Record the inspection outcome")}</h3></div>
          <div className="form-grid">
            <Field label={`${tx("Inspected (")}${row.unit})`} hint={`${tx("Up to")} ${num(toInspect)} ${tx("still open")}`}>
              <input type="number" min="0" step="any" value={inspected} placeholder={String(toInspect)} onChange={(e) => setInspected(e.target.value)} />
            </Field>
            <Field label={`${tx("Accepted (")}${row.unit})`} required>
              <input type="number" min="0" step="any" data-autofocus value={accepted} onChange={(e) => setAccepted(e.target.value)} />
            </Field>
          </div>
          {Number.isFinite(rej) && rej > 0 && <Banner tone="warn">{num(rej)} {row.unit}{' '}{tx("rejected — an NCR is opened for it when the result is approved.")}</Banner>}
          <Field label={tx("Remarks")}><textarea rows={2} value={remarks} placeholder={tx("What was found (e.g. honeycombing at the edge strip)")} onChange={(e) => setRemarks(e.target.value)} /></Field>
          <div className="row mt-2"><button className="primary" disabled={busy} onClick={() => void propose()}>{busy && <span className="spinner" />}{tx("Send for approval")}</button></div>
        </section>
      )}

      <h3 className="mt-3">{tx("Inspection decisions")}</h3>
      <DataTable rows={h.data ?? []} loading={!h.data} maxHeight="none" empty={tx("No inspection outcome recorded yet")} columns={[
        { key: 'number', label: tx("No."), id: true },
        { key: 'inspected_qty', label: tx("Inspected"), align: 'right', render: (a) => num(a.inspected_qty) },
        { key: 'accepted_qty', label: tx("Accepted"), align: 'right', render: (a) => <strong>{num(a.accepted_qty)}</strong> },
        { key: 'rejected_qty', label: tx("Rejected"), align: 'right', render: (a) => (Number(a.rejected_qty) ? num(a.rejected_qty) : '—') },
        { key: 'status', label: tx("Status"), render: (a) => <Badge tone={ACC_TONE[a.status]} value={a.status} /> },
        { key: 'by', label: tx("Inspected by"), value: (a) => `${lk.data?.person(a.proposed_by) ?? ''} · ${dateTime(a.proposed_at)}` },
        { key: 'decided', label: tx("Decision"), value: (a) => (a.decided_by ? `${lk.data?.person(a.decided_by) ?? ''} · ${dateTime(a.decided_at)}${a.decision_comment ? ` — ${a.decision_comment}` : ''}${a.reversal_reason ? ` · reversed: ${a.reversal_reason}` : ''}` : '') },
        { key: 'act', label: '', sortable: false, noExport: true, render: (a) => (
          <span className="row">
            {a.status === 'proposed' && canQuality(role, 'accept') && a.proposed_by !== me && <>
              <button className="primary small" disabled={busy} onClick={(e) => { e.stopPropagation(); void approve(a.id); }}><CheckCheck size={14} aria-hidden />{tx("Approve")}</button>
              <button className="small" onClick={(e) => { e.stopPropagation(); setDeclining(a.id); }}>{tx("Decline")}</button>
            </>}
            {a.status === 'approved' && canQuality(role, 'reverse') && <button className="small danger" onClick={(e) => { e.stopPropagation(); setReversing(a.id); }}>{tx("Reverse…")}</button>}
          </span>
        ) },
      ]} />

      {declining && <ReasonModal title={tx("Decline the inspection outcome")} confirm="Decline" onClose={() => setDeclining(null)}
        onSubmit={async (c) => { await qualityRpc('decide_quality_acceptance', { id: declining, approve: false, comment: c }); setDeclining(null); toast.success(tx(tx("Declined"))); onChanged(); h.reload(); }} />}
      {reversing && <ReasonModal title={tx("Reverse an accepted quantity")} label={tx("Why is it overstated?")} danger confirm="Reverse" onClose={() => setReversing(null)}
        onSubmit={async (c) => { await qualityRpc('reverse_quality_acceptance', { id: reversing, reason: c }); setReversing(null); toast.success(tx(tx("Reversed — progress recalculated"))); onChanged(); h.reload(); }} />}
      {voiding && <ReasonModal title={`${tx("Void")} ${row.number}`} required={false} label={tx("Reason")} danger confirm="Void" onClose={() => setVoiding(false)}
        onSubmit={async (c) => { await qualityRpc('void_quality_measurement', { id: row.measurement_id, reason: c || undefined }); setVoiding(false); toast.success(tx(tx("Voided"))); onChanged(); onClose(); }} />}
    </Drawer>
  );
}

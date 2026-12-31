// Quality → Inspection & Test Plans (M19-S01): per activity type, the operations with hold / witness / review points,
// acceptance criteria, required documents and consultant witness. An approved hold item adds its checklist to the hold
// point; with consultant witness required only a witnessed pass releases the work.
import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync } from '../../lib/hooks';
import { ITP_KIND_LABELS, canQuality, type ItpCheckKind, type QualityItp, type SaveItpPayload } from '../../lib/contract-quality';
import { uuid } from '../../lib/fieldx';
import { date } from '../../lib/format';
import { Badge, Banner, DataTable, Drawer, ErrorBanner, Field, toast, useBusy } from '../../components/ui';
import { loadItpItems, loadItps, qualityRpc } from '../../components/quality/data';
import { useTemplates } from './QualityInspections';

import { L } from '../../lib/i18n';
const ITP_TONE = { draft: 'info', approved: 'success', retired: 'neutral' } as const;
const ITP_STATUS = { draft: 'Draft', approved: 'Approved', retired: 'Retired' } as const;

export function ItpsTab() {
  const projectId = useProjectId();
  const auth = useAuth();
  const role = auth.profile?.role;
  const q = useAsync(() => loadItps(projectId), [projectId], { key: 'quality-itps' });
  const [open, setOpen] = useState<QualityItp | 'new' | null>(null);
  return (
    <>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <p className="q-note">{L("One plan per kind of work: every check, who inspects, what passes and which documents are needed. A hold point stops the work until its checklist passes.")}</p>
        {canQuality(role, 'itp.edit') && <button className="primary" onClick={() => setOpen('new')}><Plus size={14} aria-hidden />{L("New test plan")}</button>}
      </div>
      <DataTable rows={q.data ?? []} loading={!q.data} error={q.error} onRetry={q.reload} exportName="itps" onRowClick={(r) => setOpen(r)}
        empty={{ title: L("No inspection & test plans yet"), body: L("Create one per kind of work — for example RC columns: rebar fixing (hold, consultant witness), formwork (hold), concrete placing (surveillance).") }}
        columns={[
          { key: 'code', label: L("Plan"), id: true },
          { key: 'name', label: L("Work"), render: (r) => <>
            <div>{r.name}</div>
            <div className="muted small-text">{[r.element_types.join(', ') || 'Any element', r.activity_names.join(', ')].filter(Boolean).join(' · ')}</div>
          </> },
          { key: 'status', label: L("Status"), render: (r) => <Badge tone={ITP_TONE[r.status]} label={`${ITP_STATUS[r.status]} · v${r.version}`} /> },
          { key: 'company', label: L("Used on"), value: (r) => (r.project_id ? 'This project' : 'All projects') },
          { key: 'approved_at', label: L("Approved"), value: (r) => r.approved_at, render: (r) => date(r.approved_at) },
        ]} />
      {open && <ItpDrawer itp={open === 'new' ? null : open} onClose={() => setOpen(null)} onDone={() => { setOpen(null); q.reload(); }} />}
    </>
  );
}

type ItemForm = SaveItpPayload['items'][number] & { key: string; docs: string };

function ItpDrawer({ itp, onClose, onDone }: { itp: QualityItp | null; onClose: () => void; onDone: () => void }) {
  const projectId = useProjectId();
  const auth = useAuth();
  const role = auth.profile?.role;
  const tpl = useTemplates(projectId);
  const editable = canQuality(role, 'itp.edit') && (!itp || itp.project_id === projectId || role === 'admin' || role === 'manager');
  const [head, setHead] = useState({ code: itp?.code ?? '', name: itp?.name ?? '', description: itp?.description ?? '',
    element_types: itp?.element_types.join(', ') ?? '', activity_names: itp?.activity_names.join(', ') ?? '' });
  const [items, setItems] = useState<ItemForm[] | null>(itp ? null : [{ key: uuid(), seq: 1, operation: '', check_kind: 'hold', consultant_witness: false, docs: '' }]);
  const loaded = useAsync(async () => (itp ? loadItpItems(itp.id) : []), [itp?.id], { key: 'quality-itp-items' });
  const rows: ItemForm[] = items ?? (loaded.data ?? []).map((i) => ({
    key: i.id, id: i.id, seq: i.seq, operation: i.operation, check_kind: i.check_kind, checklist_template_id: i.checklist_template_id,
    acceptance_criteria: i.acceptance_criteria ?? '', reference_doc: i.reference_doc ?? '', responsible_role: i.responsible_role ?? '',
    witness_parties: i.witness_parties, consultant_witness: i.consultant_witness, docs: i.required_documents.join(', '),
  }));
  const set = (k: string, patch: Partial<ItemForm>) => setItems(rows.map((r) => (r.key === k ? { ...r, ...patch } : r)));
  const { busy, error, run } = useBusy();
  const split = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
  const save = () => run(async () => {
    await qualityRpc('save_quality_itp', {
      id: itp?.id ?? uuid(), project_id: itp ? itp.project_id : projectId, code: head.code, name: head.name, description: head.description || undefined,
      element_types: split(head.element_types), activity_names: split(head.activity_names),
      items: rows.map((r, i) => ({ id: r.id, seq: i + 1, operation: r.operation, check_kind: r.check_kind, checklist_template_id: r.checklist_template_id || null,
        acceptance_criteria: r.acceptance_criteria || undefined, reference_doc: r.reference_doc || undefined, required_documents: split(r.docs),
        responsible_role: r.responsible_role || undefined, witness_parties: r.consultant_witness ? ['consultant'] : [], consultant_witness: !!r.consultant_witness })),
    });
    toast.success(itp?.status === 'approved' ? L("Saved as a new draft version — approve it again") : L("ITP saved"));
    onDone();
  });
  const decide = (action: 'approve' | 'retire') => run(async () => {
    await qualityRpc('quality_itp_action', { id: itp!.id, action });
    toast.success(action === 'approve' ? L("ITP approved — hold points now follow it") : L("ITP retired"));
    onDone();
  });
  return (
    <Drawer size="lg" title={itp ? `${itp.code} — ${itp.name}` : L("New inspection & test plan")} subtitle={itp ? `${L("Version")} ${itp.version} · ${itp.status}` : undefined} onClose={onClose} footer={<>
      {itp?.status === 'draft' && canQuality(role, 'itp.approve') && itp.created_by !== auth.profile?.id && <button className="primary" disabled={busy} onClick={() => void decide('approve')}>{L("Approve")}</button>}
      {itp?.status === 'approved' && canQuality(role, 'itp.approve') && <button disabled={busy} onClick={() => void decide('retire')}>{L("Retire")}</button>}
      <button onClick={onClose}>{L("Close")}</button>
      {editable && <button className="primary" disabled={busy} onClick={() => void save()}>{busy && <span className="spinner" />}{L("Save draft")}</button>}
    </>}>
      <ErrorBanner error={error ?? loaded.error} />
      {itp?.status === 'approved' && editable && <Banner tone="info">{L("Saving changes creates a new draft version that must be approved again.")}</Banner>}
      <div className="form-grid">
        <Field label={L("Code")} required><input data-autofocus value={head.code} disabled={!editable} placeholder={L("ITP-RC-COL")} onChange={(e) => setHead({ ...head, code: e.target.value })} /></Field>
        <Field label={L("Work")} required><input value={head.name} disabled={!editable} placeholder={L("Reinforced concrete columns")} onChange={(e) => setHead({ ...head, name: e.target.value })} /></Field>
        <Field label={L("Element types")} hint={L("Comma separated, e.g. column, beam (empty = any)")}><input value={head.element_types} disabled={!editable} onChange={(e) => setHead({ ...head, element_types: e.target.value })} /></Field>
        <Field label={L("Activities it governs")} hint={L("Activity names, e.g. Rebar & formwork inspection")}><input value={head.activity_names} disabled={!editable} onChange={(e) => setHead({ ...head, activity_names: e.target.value })} /></Field>
      </div>
      <h3 className="mt-3">{L("Checks")}</h3>
      {rows.map((r, i) => (
        <div key={r.key} className="q-itp-item">
          <div className="q-itp-head">
            <strong>{i + 1}.</strong>
            <input className="grow" value={r.operation} disabled={!editable} placeholder={L("Operation, e.g. Reinforcement fixing")} onChange={(e) => set(r.key, { operation: e.target.value })} />
            <select value={r.check_kind} disabled={!editable} onChange={(e) => set(r.key, { check_kind: e.target.value as ItpCheckKind })}>
              {(Object.keys(ITP_KIND_LABELS) as ItpCheckKind[]).map((k) => <option key={k} value={k}>{L(ITP_KIND_LABELS[k])}</option>)}
            </select>
            {editable && <button className="small" aria-label={L("Remove check")} onClick={() => setItems(rows.filter((x) => x.key !== r.key))}><Trash2 size={14} aria-hidden /></button>}
          </div>
          <div className="form-grid">
            <Field label={L("Checklist")} hint={r.check_kind === 'hold' ? L("Required — passing it releases the hold point") : undefined}>
              <select value={r.checklist_template_id ?? ''} disabled={!editable} onChange={(e) => set(r.key, { checklist_template_id: e.target.value || null })}>
                <option value="">{L("None")}</option>
                {(tpl.data ?? []).map((t) => <option key={t.id} value={t.id}>{t.code} — {t.name}</option>)}
              </select>
            </Field>
            <Field label={L("Acceptance criteria")}><input value={r.acceptance_criteria ?? ''} disabled={!editable} placeholder={L("e.g. Cover 40 mm ±5")} onChange={(e) => set(r.key, { acceptance_criteria: e.target.value })} /></Field>
            <Field label={L("Documents needed")} hint={L("Comma separated")}><input value={r.docs} disabled={!editable} placeholder={L("BBS, mill certificate")} onChange={(e) => set(r.key, { docs: e.target.value })} /></Field>
            <Field label={L("Reference")}><input value={r.reference_doc ?? ''} disabled={!editable} placeholder={L("Spec clause / drawing")} onChange={(e) => set(r.key, { reference_doc: e.target.value })} /></Field>
          </div>
          <Field check label={L("Consultant must witness (only a witnessed pass counts)")}>
            <input type="checkbox" disabled={!editable} checked={!!r.consultant_witness} onChange={(e) => set(r.key, { consultant_witness: e.target.checked })} />
          </Field>
        </div>
      ))}
      {editable && <button className="mt-2" onClick={() => setItems([...rows, { key: uuid(), seq: rows.length + 1, operation: '', check_kind: 'review', consultant_witness: false, docs: '' }])}><Plus size={14} aria-hidden />{L("Add check")}</button>}
    </Drawer>
  );
}

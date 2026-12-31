// Quality → NCRs (M19-S03): nonconformance register, separate from the snag list.
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { useAsync, useLookups } from '../../lib/hooks';
import {
  NCR_CATEGORY_LABELS, NCR_CLASS_LABELS, NCR_DISPOSITION_LABELS, NCR_STATUS_LABELS, canQuality,
  type NcrCategory, type NcrClass, type QualityNcr,
} from '../../lib/contract-quality';
import { optStr, uuid } from '../../lib/fieldx';
import { date } from '../../lib/format';
import { useUrlFilters } from '../../lib/url';
import { Badge, DataTable, Drawer, ErrorBanner, Field, FilterBar, FilterSelect, SearchInput, toast, useBusy } from '../../components/ui';
import { CLASS_TONE, NCR_TONE, OPEN_NCR, loadNcrs, qualityRpc } from '../../components/quality/data';

import { L } from '../../lib/i18n';
export function NcrsTab({ elementLabel, people, base = '/quality' }: {
  elementLabel?: (id: string | null) => string; people?: (id: string | null) => string; base?: string;
}) {
  const projectId = useProjectId();
  const auth = useAuth();
  const nav = useNavigate();
  const lk = useLookups(projectId);
  const q = useAsync(() => loadNcrs(projectId), [projectId], { key: 'quality-ncrs' });
  const [f, setF, { active, clear }] = useUrlFilters({ status: 'live', cls: '', q: '' }, 'n_');
  const [creating, setCreating] = useState(false);
  const el = (id: string | null) => (elementLabel ? elementLabel(id) : id ? lk.data?.element(id) ?? '' : '');
  const person = (id: string | null) => (people ? people(id) : lk.data?.person(id) ?? '');
  const today = new Date().toISOString().slice(0, 10);
  const term = f.q.toLowerCase();
  const rows = useMemo(() => (q.data ?? []).filter((r) => (f.status === 'live' ? OPEN_NCR.includes(r.status) : !f.status || r.status === f.status)
    && (!f.cls || r.classification === f.cls)
    && (!term || r.number.toLowerCase().includes(term) || r.title.toLowerCase().includes(term) || (r.location_text ?? '').toLowerCase().includes(term)
      || el(r.element_id).toLowerCase().includes(term) || (r.responsible_party ?? '').toLowerCase().includes(term))),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [q.data, f.status, f.cls, term, lk.data]);

  return (
    <>
      <ErrorBanner error={q.error} onRetry={q.reload} />
      <FilterBar active={active - (f.status === 'live' ? 1 : 0)} onClear={clear}
        right={canQuality(auth.profile?.role, 'ncr.raise') && <button className="primary" onClick={() => setCreating(true)}><Plus size={14} aria-hidden />{L("Raise NCR")}</button>}>
        <SearchInput value={f.q} onChange={(v) => setF('q', v)} placeholder={L("NCR no., title, element, party")} />
        <FilterSelect label={L("Status")} value={f.status} onChange={(v) => setF('status', v)} options={[
          { value: 'live', label: L("Not closed") }, ...(Object.keys(NCR_STATUS_LABELS) as (keyof typeof NCR_STATUS_LABELS)[]).map((s) => ({ value: s, label: L(NCR_STATUS_LABELS[s]) })),
        ]} />
        <FilterSelect label={L("Class")} value={f.cls} onChange={(v) => setF('cls', v)} options={(Object.keys(NCR_CLASS_LABELS) as NcrClass[]).map((c) => ({ value: c, label: L(NCR_CLASS_LABELS[c]) }))} />
      </FilterBar>
      <DataTable rows={rows} loading={!q.data} error={q.error} onRetry={q.reload} exportName="ncrs" viewKey="quality-ncrs" urlKey="n_" stickyFirst
        filtered={active > 0} onClearFilters={clear} onRowClick={(r) => nav(`${base}/ncr/${r.id}`)}
        rowClass={(r) => (OPEN_NCR.includes(r.status) && r.due_date && r.due_date < today ? 'row-warn' : undefined)}
        empty={{ title: L("No NCRs"), body: L("Raise an NCR when work does not meet the drawings or specification. It stays here until the fix is verified.") }}
        columns={[
          { key: 'number', label: 'NCR', id: true },
          { key: 'title', label: L("What does not conform"), render: (r) => <>
            <div>{r.title}</div>
            {(el(r.element_id) || r.location_text) && <div className="muted small-text">{[el(r.element_id), r.location_text].filter(Boolean).join(' · ')}</div>}
          </> },
          { key: 'classification', label: L("Class"), render: (r) => <Badge tone={CLASS_TONE[r.classification]} label={L(NCR_CLASS_LABELS[r.classification])} /> },
          { key: 'status', label: L("Status"), render: (r) => <>
            <Badge tone={NCR_TONE[r.status]} label={L(NCR_STATUS_LABELS[r.status])} />
            {r.disposition_status === 'proposed' && <div className="muted small-text">{L("Decision awaiting approval")}</div>}
          </> },
          { key: 'owner', label: L("Owner"), value: (r) => person(r.owner_user_id) || r.responsible_party || '' },
          { key: 'due_date', label: L("Fix by"), value: (r) => r.due_date, render: (r) => (r.due_date ? <span className={OPEN_NCR.includes(r.status) && r.due_date < today ? 'text-danger' : ''}>{date(r.due_date)}</span> : '—') },
          { key: 'element', label: L("Element / location"), hidden: true, value: (r) => [el(r.element_id), r.location_text].filter(Boolean).join(' · ') },
          { key: 'affected', label: L("Affected"), hidden: true, align: 'right', value: (r) => (r.affected_qty != null ? `${r.affected_qty} ${r.unit ?? ''}` : '') },
          { key: 'disposition', label: L("Decision"), hidden: true, value: (r) => (r.disposition ? L(NCR_DISPOSITION_LABELS[r.disposition]) : '') },
          { key: 'blocking', label: L("Blocks acceptance"), hidden: true, value: (r) => (r.blocking ? 'Yes' : 'No') },
          { key: 'category', label: L("Category"), hidden: true, value: (r) => L(NCR_CATEGORY_LABELS[r.category]) },
          { key: 'raised_by', label: L("Raised by"), hidden: true, value: (r) => person(r.raised_by) },
          { key: 'created_at', label: L("Raised"), hidden: true, value: (r) => r.created_at, render: (r) => date(r.created_at) },
        ]} />
      {creating && <NcrDrawer base={base} onClose={() => setCreating(false)} onDone={(id) => nav(`${base}/ncr/${id}`)} elementOptions={elementLabel ? undefined : lk.data?.elements.map((e) => ({ id: e.id, label: lk.data!.element(e.id) }))} />}
    </>
  );
}

export function NcrDrawer({ onClose, onDone, elementOptions, initial }: {
  onClose: () => void; onDone: (id: string) => void; base?: string;
  elementOptions?: { id: string; label: string }[]; initial?: Partial<QualityNcr>;
}) {
  const projectId = useProjectId();
  const lk = useLookups(projectId);
  const [form, setForm] = useState({
    title: initial?.title ?? '', element_id: initial?.element_id ?? '', location_text: initial?.location_text ?? '', classification: (initial?.classification ?? 'major') as NcrClass,
    category: (initial?.category ?? 'workmanship') as NcrCategory, affected_qty: initial?.affected_qty != null ? String(initial.affected_qty) : '', unit: initial?.unit ?? '',
    description: '', owner_user_id: '', responsible_party: '', due_date: '', blocking: true,
  });
  const { busy, error, run } = useBusy();
  const save = () => run(async () => {
    if (!form.title.trim()) throw new Error('Say what does not conform.');
    if (!form.element_id && !form.location_text.trim()) throw new Error('Choose the element or describe the location.');
    const id = uuid();
    const r = await qualityRpc('save_quality_ncr', {
      id, project_id: projectId, title: form.title.trim(), element_id: form.element_id || undefined, location_text: optStr(form.location_text),
      classification: form.classification, category: form.category, affected_qty: form.affected_qty ? Number(form.affected_qty) : undefined, unit: optStr(form.unit),
      description: optStr(form.description), owner_user_id: form.owner_user_id || undefined, responsible_party: optStr(form.responsible_party),
      due_date: form.due_date || undefined, blocking: form.blocking, measurement_id: initial?.measurement_id ?? undefined, inspection_id: initial?.inspection_id ?? undefined,
    });
    toast.success(`${String(r.number)} ${L("raised")}`);
    onDone(id);
  });
  const els = elementOptions ?? (lk.data?.elements ?? []).map((e) => ({ id: e.id, label: lk.data!.element(e.id) }));
  return (
    <Drawer title={L("Raise NCR")} subtitle={L("Nonconforming work that needs a decision and corrective action")} onClose={onClose} footer={<>
      <button onClick={onClose}>{L("Cancel")}</button>
      <button className="primary" disabled={busy} onClick={() => void save()}>{busy && <span className="spinner" />}{L("Raise NCR")}</button>
    </>}>
      <ErrorBanner error={error} />
      <div className="form-grid one">
        <Field label={L("What does not conform")} required><input data-autofocus value={form.title} placeholder={L("e.g. Concrete cover below 40 mm on column C1")} onChange={(e) => setForm({ ...form, title: e.target.value })} /></Field>
        <Field label={L("Element")}>
          <select value={form.element_id} onChange={(e) => setForm({ ...form, element_id: e.target.value })}>
            <option value="">{L("Not an element — describe the location")}</option>
            {els.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
          </select>
        </Field>
        <Field label={L("Location")} hint={form.element_id ? L("Optional") : L("Required without an element")}><input value={form.location_text} onChange={(e) => setForm({ ...form, location_text: e.target.value })} /></Field>
        <div className="form-grid">
          <Field label={L("Class")}>
            <select value={form.classification} onChange={(e) => setForm({ ...form, classification: e.target.value as NcrClass })}>
              {(Object.keys(NCR_CLASS_LABELS) as NcrClass[]).map((c) => <option key={c} value={c}>{L(NCR_CLASS_LABELS[c])}</option>)}
            </select>
          </Field>
          <Field label={L("Category")}>
            <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value as NcrCategory })}>
              {(Object.keys(NCR_CATEGORY_LABELS) as NcrCategory[]).map((c) => <option key={c} value={c}>{L(NCR_CATEGORY_LABELS[c])}</option>)}
            </select>
          </Field>
          <Field label={L("Affected quantity")}><input type="number" min="0" step="any" value={form.affected_qty} onChange={(e) => setForm({ ...form, affected_qty: e.target.value })} /></Field>
          <Field label={L("Unit")}><input value={form.unit} placeholder={L("m2, m3, pcs…")} onChange={(e) => setForm({ ...form, unit: e.target.value })} /></Field>
        </div>
        <Field label={L("Details")}><textarea rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
        {!elementOptions && (
          <Field label={L("Owner (fixes it)")}>
            <select value={form.owner_user_id} onChange={(e) => setForm({ ...form, owner_user_id: e.target.value })}>
              <option value="">{L("Not assigned yet")}</option>
              {(lk.data?.profiles ?? []).map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}
            </select>
          </Field>
        )}
        <div className="form-grid">
          <Field label={L("Responsible party")}><input value={form.responsible_party} placeholder={L("Subcontractor or gang")} onChange={(e) => setForm({ ...form, responsible_party: e.target.value })} /></Field>
          <Field label={L("Fix by")}><input type="date" value={form.due_date} onChange={(e) => setForm({ ...form, due_date: e.target.value })} /></Field>
        </div>
        <Field check label={L("Blocks acceptance of the affected work until verified closed")}>
          <input type="checkbox" checked={form.blocking} onChange={(e) => setForm({ ...form, blocking: e.target.checked })} />
        </Field>
      </div>
    </Drawer>
  );
}

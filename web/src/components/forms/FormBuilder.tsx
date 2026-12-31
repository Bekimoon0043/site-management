// Form template builder: sections and fields (type, required, options, unit, limits, help), live preview,
// save as draft or publish a new version. The server validates the layout again (app.form_schema_check).
import { useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import {
  FORM_CATEGORY_LABELS, FORM_FIELD_TYPE_LABELS, fieldKey, type FormAnswers, type FormCategory, type FormField, type FormFieldType,
  type FormSchema, type FormTemplate,
} from '../../lib/contract-forms';
import { Banner, Card, ErrorBanner, Field, toast, useBusy } from '../ui';
import { formsRpc } from './data';
import { FormFill } from './FormRenderer';

import { L } from '../../lib/i18n';
const move = <T,>(a: T[], i: number, d: -1 | 1) => { const b = [...a]; const j = i + d; if (j < 0 || j >= b.length) return a; [b[i], b[j]] = [b[j], b[i]]; return b; };

export function FormBuilder({ template, projectId, companyWide, onDone, onCancel }: {
  template: FormTemplate | null; projectId: string; companyWide: boolean; onDone: () => void; onCancel: () => void;
}) {
  const [meta, setMeta] = useState({
    code: template?.code ?? '', name: template?.name ?? '', category: (template?.category ?? 'safety') as FormCategory,
    description: template?.description ?? '', needs_approval: template?.needs_approval ?? false, company: template ? template.project_id == null : false,
  });
  const [schema, setSchema] = useState<FormSchema>(template?.draft_schema?.sections?.length ? template.draft_schema
    : { sections: [{ title: L("General"), fields: [{ key: 'location', label: L("Location"), type: 'text', required: true }] }] });
  const [preview, setPreview] = useState<FormAnswers>({});
  const [id] = useState(() => template?.id ?? crypto.randomUUID());
  const { busy, error, run } = useBusy();
  const keys = schema.sections.flatMap((s) => s.fields.map((f) => f.key));

  const setSection = (si: number, patch: Partial<FormSchema['sections'][number]>) =>
    setSchema({ sections: schema.sections.map((s, i) => (i === si ? { ...s, ...patch } : s)) });
  const setField = (si: number, fi: number, patch: Partial<FormField>) =>
    setSection(si, { fields: schema.sections[si].fields.map((f, i) => (i === fi ? { ...f, ...patch } : f)) });
  const addField = (si: number) => setSection(si, { fields: [...schema.sections[si].fields, { key: fieldKey('New question', keys), label: L("New question"), type: 'checklist', required: true }] });

  const save = (publish: boolean) => void run(async () => {
    const r = await formsRpc('save_form_template', {
      id, project_id: meta.company ? null : projectId, code: meta.code, name: meta.name, category: meta.category,
      description: meta.description, needs_approval: meta.needs_approval, schema, publish,
    });
    toast.success(publish ? `${L("Published version")} ${String(r.version)}` : L("Draft saved"));
    onDone();
  });
  const invalid = !meta.code.trim() || !meta.name.trim() || !schema.sections.length || schema.sections.some((s) => !s.title.trim() || !s.fields.length || s.fields.some((f) => !f.label.trim()
    || ((f.type === 'choice' || f.type === 'multi_choice') && (f.options ?? []).filter((o) => o.trim()).length < 2)));

  return (
    <div className="stack">
      <ErrorBanner error={error} />
      {template && template.current_version > 0 && <Banner tone="info">{L("Version")}{' '}{template.current_version}{' '}{L("is in use. Publishing makes version")}{' '}{template.current_version + 1}{L("; entries already filled keep their version.")}</Banner>}
      <Card title={L("Form details")}>
        <div className="form-grid">
          <Field label={L("Name")} required><input value={meta.name} onChange={(e) => setMeta({ ...meta, name: e.target.value })} placeholder={L("e.g. Excavation daily check")} /></Field>
          <Field label={L("Code")} required hint={L("Short, capitals, e.g. EXC-DAILY")}><input value={meta.code} maxLength={20} onChange={(e) => setMeta({ ...meta, code: e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, '') })} /></Field>
          <Field label={L("Category")}>
            <select value={meta.category} onChange={(e) => setMeta({ ...meta, category: e.target.value as FormCategory })}>
              {(Object.keys(FORM_CATEGORY_LABELS) as FormCategory[]).map((c) => <option key={c} value={c}>{L(FORM_CATEGORY_LABELS[c])}</option>)}
            </select>
          </Field>
          <Field label={L("Needs approval")} check><input type="checkbox" checked={meta.needs_approval} onChange={(e) => setMeta({ ...meta, needs_approval: e.target.checked })} /></Field>
          {companyWide && !template && <Field label={L("All projects (company form)")} check><input type="checkbox" checked={meta.company} onChange={(e) => setMeta({ ...meta, company: e.target.checked })} /></Field>}
          <Field label={L("Instructions")} wide><textarea rows={2} value={meta.description} onChange={(e) => setMeta({ ...meta, description: e.target.value })} placeholder={L("When and by whom this form is filled")} /></Field>
        </div>
      </Card>
      <div className="fb-split">
        <div className="stack">
          {schema.sections.map((s, si) => (
            <Card key={si} title={<input aria-label={`${L("Section")} ${si + 1} title`} value={s.title} onChange={(e) => setSection(si, { title: e.target.value })} placeholder={L("Section title")} />}
              actions={<span className="fb-tools">
                <button type="button" className="icon-btn" aria-label={L("Move section up")} onClick={() => setSchema({ sections: move(schema.sections, si, -1) })}><ArrowUp size={14} /></button>
                <button type="button" className="icon-btn" aria-label={L("Move section down")} onClick={() => setSchema({ sections: move(schema.sections, si, 1) })}><ArrowDown size={14} /></button>
                <button type="button" className="icon-btn" aria-label={L("Remove section")} disabled={schema.sections.length === 1} onClick={() => setSchema({ sections: schema.sections.filter((_, i) => i !== si) })}><Trash2 size={14} /></button>
              </span>}>
              <div className="stack" style={{ gap: 8 }}>
                {s.fields.map((f, fi) => (
                  <div key={fi} className="fb-field">
                    <Field label={`${L("Question")} ${fi + 1}`}>
                      <input value={f.label} onChange={(e) => setField(si, fi, {
                        label: e.target.value,
                        // keep the key stable once published; follow the label while it is new
                        ...(template?.current_version ? {} : { key: fieldKey(e.target.value, keys.filter((k) => k !== f.key)) }),
                      })} />
                    </Field>
                    <Field label={L("Answer type")}>
                      <select value={f.type} onChange={(e) => {
                        const type = e.target.value as FormFieldType;
                        setField(si, fi, { type, options: type === 'choice' || type === 'multi_choice' ? f.options?.length ? f.options : ['Option 1', 'Option 2'] : undefined });
                      }}>
                        {(Object.keys(FORM_FIELD_TYPE_LABELS) as FormFieldType[]).map((t) => <option key={t} value={t}>{L(FORM_FIELD_TYPE_LABELS[t])}</option>)}
                      </select>
                    </Field>
                    <span className="fb-tools">
                      <button type="button" className="icon-btn" aria-label={L("Move up")} onClick={() => setSection(si, { fields: move(s.fields, fi, -1) })}><ArrowUp size={14} /></button>
                      <button type="button" className="icon-btn" aria-label={L("Move down")} onClick={() => setSection(si, { fields: move(s.fields, fi, 1) })}><ArrowDown size={14} /></button>
                      <button type="button" className="icon-btn" aria-label={L("Remove question")} onClick={() => setSection(si, { fields: s.fields.filter((_, i) => i !== fi) })}><Trash2 size={14} /></button>
                    </span>
                    <div className="fb-extra">
                      <Field label={L("Required")} check><input type="checkbox" checked={!!f.required} onChange={(e) => setField(si, fi, { required: e.target.checked })} /></Field>
                      {(f.type === 'choice' || f.type === 'multi_choice') && (
                        <Field label={L("Options (one per line)")} wide>
                          <textarea rows={Math.min(6, (f.options?.length ?? 2) + 1)} value={(f.options ?? []).join('\n')}
                            onChange={(e) => setField(si, fi, { options: e.target.value.split('\n').map((o) => o.slice(0, 80)) })}
                            onBlur={(e) => setField(si, fi, { options: e.target.value.split('\n').map((o) => o.trim()).filter(Boolean) })} />
                        </Field>
                      )}
                      {f.type === 'number' && <>
                        <Field label={L("Unit")}><input value={f.unit ?? ''} style={{ width: 80 }} onChange={(e) => setField(si, fi, { unit: e.target.value || undefined })} /></Field>
                        <Field label={L("Min")}><input type="number" style={{ width: 90 }} value={f.min ?? ''} onChange={(e) => setField(si, fi, { min: e.target.value === '' ? undefined : Number(e.target.value) })} /></Field>
                        <Field label={L("Max")}><input type="number" style={{ width: 90 }} value={f.max ?? ''} onChange={(e) => setField(si, fi, { max: e.target.value === '' ? undefined : Number(e.target.value) })} /></Field>
                      </>}
                      <Field label={L("Help text")}><input value={f.help ?? ''} onChange={(e) => setField(si, fi, { help: e.target.value || undefined })} /></Field>
                    </div>
                  </div>
                ))}
                <button type="button" className="small" onClick={() => addField(si)}><Plus size={14} aria-hidden />{L("Add question")}</button>
              </div>
            </Card>
          ))}
          <button type="button" onClick={() => setSchema({ sections: [...schema.sections, { title: `Section ${schema.sections.length + 1}`, fields: [{ key: fieldKey('Question', keys), label: L("Question"), type: 'text' }] }] })}>
            <Plus size={14} aria-hidden />{L("Add section")}
          </button>
        </div>
        <Card title={L("Preview")} sub={L("How it looks when filled — nothing here is saved")}>
          <FormFill schema={schema} answers={preview} onChange={setPreview} entryId={id} projectId={projectId} noUpload />
        </Card>
      </div>
      <div className="save-bar">
        <span className="grow muted">{keys.length} question{keys.length === 1 ? '' : 's'}</span>
        <button onClick={onCancel}>{L("Cancel")}</button>
        <button disabled={busy || invalid} onClick={() => save(false)}>{L("Save draft")}</button>
        <button className="primary" disabled={busy || invalid} onClick={() => save(true)}>{busy && <span className="spinner" />}{L("Publish")}</button>
      </div>
    </div>
  );
}

// Renders a site-form schema (lib/contract-forms FormSchema) for filling, and its answers read-only / for print.
// Photos are attachments of the entry (entity_type 'form_submission'); signatures are SVG path data in a 320×140 box.
import { useRef, useState, type PointerEvent } from 'react';
import { CircleAlert, Eraser } from 'lucide-react';
import type { ChecklistAnswer, FormAnswers, FormField, FormSchema } from '../../lib/contract-forms';
import { Attachments } from '../Attachments';
import { Field } from '../ui';
import './forms.css';

import { L } from '../../lib/i18n';
const SIG_W = 320;
const SIG_H = 140;

export function SignatureInput({ value, onChange, label }: { value: string | null; onChange: (v: string | null) => void; label: string }) {
  const ref = useRef<SVGSVGElement>(null);
  const [live, setLive] = useState('');
  const drawing = useRef(false);
  const pt = (e: PointerEvent<SVGSVGElement>) => {
    const r = ref.current!.getBoundingClientRect();
    return `${(((e.clientX - r.left) / r.width) * SIG_W).toFixed(1)},${(((e.clientY - r.top) / r.height) * SIG_H).toFixed(1)}`;
  };
  return (
    <div className="sig-input">
      <svg ref={ref} viewBox={`0 0 ${SIG_W} ${SIG_H}`} role="img" aria-label={`${label} ${L("— draw with the mouse or finger")}`}
        onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); drawing.current = true; setLive(`M${pt(e)}`); }}
        onPointerMove={(e) => { if (drawing.current) setLive((s) => `${s} L${pt(e)}`); }}
        onPointerUp={() => { drawing.current = false; if (live.includes('L')) onChange(`${value ? `${value} ` : ''}${live}`); setLive(''); }}>
        <line x1={16} x2={SIG_W - 16} y1={SIG_H - 24} y2={SIG_H - 24} className="sig-base" />
        {value && <path d={value} className="sig-ink" />}
        {live && <path d={live} className="sig-ink" />}
      </svg>
      {value && <button type="button" className="small" onClick={() => onChange(null)}><Eraser size={14} aria-hidden />{L("Clear")}</button>}
    </div>
  );
}

const CHECK_OPTS: { v: ChecklistAnswer; label: string }[] = [{ v: 'pass', label: L("Pass") }, { v: 'fail', label: L("Fail") }, { v: 'na', label: 'N/A' }];

function FieldInput({ f, a, set, error }: { f: FormField; a: FormAnswers; set: (k: string, v: FormAnswers[string]) => void; error?: string }) {
  const v = a[f.key];
  switch (f.type) {
    case 'text': return <input value={(v as string) ?? ''} onChange={(e) => set(f.key, e.target.value)} maxLength={4000} />;
    case 'textarea': return <textarea rows={3} value={(v as string) ?? ''} onChange={(e) => set(f.key, e.target.value)} maxLength={4000} />;
    case 'number': return (
      <span className="row" style={{ gap: 6 }}>
        <input type="number" step="any" min={f.min} max={f.max} value={v == null ? '' : String(v)}
          onChange={(e) => set(f.key, e.target.value === '' ? null : Number(e.target.value))} aria-invalid={!!error} />
        {f.unit && <span className="muted">{f.unit}</span>}
      </span>
    );
    case 'yes_no': return (
      <div className="seg-choice" role="radiogroup" aria-label={f.label}>
        {[{ b: true, l: 'Yes' }, { b: false, l: 'No' }].map((o) => (
          <button type="button" key={o.l} role="radio" aria-checked={v === o.b} className={v === o.b ? 'on' : ''} onClick={() => set(f.key, o.b)}>{o.l}</button>
        ))}
      </div>
    );
    case 'choice': return (
      <select value={(v as string) ?? ''} onChange={(e) => set(f.key, e.target.value || null)}>
        <option value="">{L("Choose…")}</option>{(f.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
    case 'multi_choice': {
      const cur = Array.isArray(v) ? v : [];
      return (
        <div className="check-list">
          {(f.options ?? []).map((o) => (
            <label key={o}><input type="checkbox" checked={cur.includes(o)} onChange={(e) => set(f.key, e.target.checked ? [...cur, o] : cur.filter((x) => x !== o))} />{o}</label>
          ))}
        </div>
      );
    }
    case 'date': return <input type="date" value={(v as string) ?? ''} onChange={(e) => set(f.key, e.target.value || null)} />;
    case 'time': return <input type="time" value={(v as string) ?? ''} onChange={(e) => set(f.key, e.target.value || null)} />;
    case 'signature': return <SignatureInput label={f.label} value={(v as string) ?? null} onChange={(s) => set(f.key, s)} />;
    case 'checklist': return (
      <div className="stack" style={{ gap: 6 }}>
        <div className="seg-choice" role="radiogroup" aria-label={f.label}>
          {CHECK_OPTS.map((o) => (
            <button type="button" key={o.v} role="radio" aria-checked={v === o.v} className={`${v === o.v ? 'on' : ''} ${o.v}`} onClick={() => set(f.key, o.v)}>{o.label}</button>
          ))}
        </div>
        {v === 'fail' && <input placeholder={L("What failed and what was done")} value={(a[`${f.key}__note`] as string) ?? ''} onChange={(e) => set(`${f.key}__note`, e.target.value)} />}
      </div>
    );
    case 'photo': return null;
  }
}

/** Editable form. Photos are added once for the entry (all photo fields share the entry's photos). */
export function FormFill({ schema, answers, onChange, errors = {}, entryId, projectId, noUpload }: {
  schema: FormSchema; answers: FormAnswers; onChange: (a: FormAnswers) => void; errors?: Record<string, string>; entryId: string; projectId: string;
  /** Builder preview: show where photos go without uploading. */
  noUpload?: boolean;
}) {
  const set = (k: string, v: FormAnswers[string]) => onChange({ ...answers, [k]: v });
  const photoFields = schema.sections.flatMap((s) => s.fields).filter((f) => f.type === 'photo');
  return (
    <div className="stack">
      {schema.sections.map((s, si) => (
        <fieldset key={si} className="form-section">
          <legend>{s.title}</legend>
          <div className="form-grid">
            {s.fields.filter((f) => f.type !== 'photo').map((f) => {
              const err = errors[f.key] ?? errors[`${f.key}__note`];
              const input = <FieldInput f={f} a={answers} set={set} error={errors[f.key]} />;
              // Button groups, signature and checkbox lists must not sit inside a <label> (a click on the label would press the first button).
              return ['yes_no', 'checklist', 'signature', 'multi_choice'].includes(f.type) ? (
                <div key={f.key} className="field wide" role="group" aria-label={f.label} data-field={f.key}>
                  <span>{f.label}{f.required && <span className="req" aria-hidden>*</span>}</span>
                  {input}
                  {err ? <small className="err"><CircleAlert size={12} aria-hidden />{err}</small> : f.help && <small className="hint">{f.help}</small>}
                </div>
              ) : (
                <Field key={f.key} label={f.label} required={f.required} hint={f.help} error={err} wide={f.type === 'textarea'}>{input}</Field>
              );
            })}
          </div>
        </fieldset>
      ))}
      {photoFields.length > 0 && (
        <fieldset className="form-section">
          <legend>{photoFields.map((f) => f.label).join(' · ')}{photoFields.some((f) => f.required) ? L(" (required)") : ''}</legend>
          {errors[photoFields[0].key] && <small className="err" role="alert"><CircleAlert size={12} aria-hidden />{errors[photoFields[0].key]}</small>}
          <Attachments entityType="form_submission" entityId={entryId} projectId={projectId} canAdd={!noUpload} kinds={['photo', 'document']} emptyText={noUpload ? L("Photos are added when the form is filled.") : L("No photos yet.")} />
        </fieldset>
      )}
    </div>
  );
}

export function answerText(f: FormField, v: FormAnswers[string]): string {
  if (v == null || v === '') return '—';
  if (f.type === 'yes_no') return v ? 'Yes' : 'No';
  if (f.type === 'checklist') return v === 'pass' ? 'Pass' : v === 'fail' ? 'FAIL' : 'N/A';
  if (Array.isArray(v)) return v.join(', ');
  if (f.type === 'number' && f.unit) return `${v} ${f.unit}`;
  return String(v);
}

/** Read-only answers (screen and A4 print). */
export function FormAnswersView({ schema, answers, entryId, projectId }: { schema: FormSchema; answers: FormAnswers; entryId: string; projectId: string }) {
  const hasPhotos = schema.sections.some((s) => s.fields.some((f) => f.type === 'photo'));
  return (
    <div className="form-answers">
      {schema.sections.map((s, si) => (
        <table key={si} className="form-answers-table">
          <caption>{s.title}</caption>
          <tbody>
            {s.fields.filter((f) => f.type !== 'photo').map((f) => {
              const v = answers[f.key];
              return (
                <tr key={f.key} className={f.type === 'checklist' && v === 'fail' ? 'fail' : undefined}>
                  <th scope="row">{f.label}</th>
                  <td>{f.type === 'signature' ? (typeof v === 'string' && v ? <svg className="sig-view" viewBox={`0 0 ${SIG_W} ${SIG_H}`} role="img" aria-label={L("Signature")}><path d={v} className="sig-ink" /></svg> : '—')
                    : <>{answerText(f, v)}{f.type === 'checklist' && answers[`${f.key}__note`] ? <div className="small-text">{String(answers[`${f.key}__note`])}</div> : null}</>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ))}
      {hasPhotos && <div className="form-photos"><h3>{L("Photos")}</h3><Attachments entityType="form_submission" entityId={entryId} projectId={projectId} emptyText={L("No photos.")} /></div>}
    </div>
  );
}

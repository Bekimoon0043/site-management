// Fill a site form offline: renders the published version's fields (text, number, yes/no, choices, date, time,
// checklist pass / fail / N/A with a note, signature, photos). Saved to the outbox; numbered by the server on sync.
import React, { useState } from 'react';
import { View } from 'react-native';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { get, list } from '../../lib/db';
import { enqueue, uuid } from '../../lib/sync';
import { tx } from '../../lib/i18n';
import { fmt } from '../../lib/forms-i18n';
import type { FormAnswers, FormField, FormSubmission, FormTemplate, FormTemplateVersion } from '../../lib/contract-forms';
import { space } from '../../theme';
import {
  ActionBar, Banner, Card, ChipGroup, EmptyState, Field, FieldMessage, PhotoStrip, Screen, Section, SignatureField, Text, haptic, showError, toast,
  useForm, usePhotoCount, useUnsavedGuard, type Errors,
} from '../../components/ui';

function check(fields: FormField[], a: FormAnswers, photos: number): Errors {
  const e: Errors = {};
  for (const f of fields) {
    const v = a[f.key];
    const empty = v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
    if (f.type === 'photo') { if (f.required && !photos) e[f.key] = fmt('forms.photo.need'); continue; }
    if (empty) { if (f.required) e[f.key] = fmt('forms.required'); continue; }
    if (f.type === 'number') {
      const n = Number(v);
      if (!Number.isFinite(n)) e[f.key] = fmt('forms.number');
      else if (f.min != null && n < f.min) e[f.key] = fmt('forms.min', { n: f.min });
      else if (f.max != null && n > f.max) e[f.key] = fmt('forms.max', { n: f.max });
    }
    if (f.type === 'checklist' && v === 'fail' && !String(a[`${f.key}__note`] ?? '').trim()) e[f.key] = fmt('forms.fail.need');
  }
  return e;
}

export default function FillForm() {
  const { template: templateId, id: entryId } = useLocalSearchParams<{ template: string; id?: string }>();
  const { project } = useSession();
  const form = useForm();
  const entry = entryId ? get<FormSubmission>('form_submissions', entryId) : null;
  const d = useData(() => {
    const tpl = get<FormTemplate>('form_templates', templateId);
    const version = entry?.version ?? tpl?.current_version ?? 0;
    const ver = list<FormTemplateVersion>('form_template_versions', { parent: templateId }).find((v) => v.version === version) ?? null;
    return { tpl, ver };
  }, [templateId, entry?.version]);
  const [id] = useState(() => entry?.id ?? uuid());
  const [answers, setAnswers] = useState<FormAnswers>(entry?.answers ?? {});
  const [location, setLocation] = useState(entry?.location_text ?? '');
  const [errors, setErrors] = useState<Errors>({});
  const photos = usePhotoCount(id);
  const disable = useUnsavedGuard(Object.keys(answers).length > 0, { what: fmt('forms.what') });
  if (!d.tpl || !d.ver) {
    return <Screen><Stack.Screen options={{ title: fmt('forms.title') }} /><EmptyState icon="clipboard-alert-outline" title={fmt('forms.none')} body={fmt('forms.none.body')} /></Screen>;
  }
  const { tpl, ver } = d;
  const fields = ver.schema.sections.flatMap((s) => s.fields);
  const set = (k: string, v: FormAnswers[string]) => {
    setAnswers((a) => ({ ...a, [k]: v }));
    const base = k.replace(/__note$/, '');
    if (errors[base]) setErrors((e) => { const { [base]: _drop, ...rest } = e; return rest; });
  };
  const save = () => {
    const e = check(fields, answers, photos);
    setErrors(e);
    if (Object.keys(e).length) { toast.error(fmt('forms.errors', { n: Object.keys(e).length })); form.focusFirstError(e); return; }
    try {
      enqueue('submit_form', { id, project_id: project.id, template_id: tpl.id, version: ver.version, answers, location_text: location.trim() || undefined },
        { entityType: 'form_submission', entityId: id, label: tpl.name });
      const failed = fields.some((f) => f.type === 'checklist' && answers[f.key] === 'fail');
      haptic('confirm');
      toast.success(`${fmt(tpl.needs_approval ? 'forms.sent' : 'forms.saved', { name: tpl.name })}${failed ? ` — ${fmt('forms.failed.toast')}` : ''}`);
      disable(); router.back();
    } catch (err) { showError(err); }
  };

  const input = (f: FormField) => {
    const v = answers[f.key];
    const err = errors[f.key];
    switch (f.type) {
      case 'text': case 'textarea':
        return <Field key={f.key} name={f.key} label={f.label} optional={!f.required} hint={f.help} error={err} value={(v as string) ?? ''}
          onChangeText={(s) => set(f.key, s)} multiline={f.type === 'textarea'} maxLength={4000} autoCapitalize="sentences" />;
      case 'number':
        return <Field key={f.key} name={f.key} label={f.unit ? `${f.label} (${f.unit})` : f.label} optional={!f.required} hint={f.help} error={err}
          value={v == null ? '' : String(v)} keyboardType="decimal-pad" onChangeText={(s) => set(f.key, s.trim() === '' ? null : Number(s.replace(',', '.')))} />;
      case 'date': case 'time':
        return <Field key={f.key} name={f.key} label={f.label} optional={!f.required} hint={f.help ?? (f.type === 'date' ? 'YYYY-MM-DD' : 'HH:MM')} error={err}
          value={(v as string) ?? ''} onChangeText={(s) => set(f.key, s.trim() || null)} keyboardType="numbers-and-punctuation" />;
      case 'signature':
        return <SignatureField key={f.key} name={f.key} label={f.label} optional={!f.required} error={err} value={(v as string) ?? null} onChange={(p) => set(f.key, p)} />;
      case 'photo':
        return <PhotoStrip key={f.key} name={f.key} projectId={project.id} entityType="form_submission" entityId={id} label={f.label} required={f.required ? 1 : undefined} error={err} />;
      case 'yes_no':
        return (
          <View key={f.key} style={{ gap: space[1] }}>
            <ChipGroup label={f.label} value={v === true ? 'yes' : v === false ? 'no' : null} onChange={(c) => set(f.key, c === 'yes')}
              options={[{ value: 'yes', label: fmt('forms.yes') }, { value: 'no', label: fmt('forms.no') }]} />
            <FieldMessage error={err} hint={f.help} />
          </View>
        );
      case 'choice':
        return (
          <View key={f.key} style={{ gap: space[1] }}>
            <ChipGroup label={f.label} value={(v as string) ?? null} onChange={(c) => set(f.key, c)} options={(f.options ?? []).map((o) => ({ value: o, label: o }))} />
            <FieldMessage error={err} hint={f.help} />
          </View>
        );
      case 'multi_choice': {
        const cur = Array.isArray(v) ? v : [];
        return (
          <View key={f.key} style={{ gap: space[1] }}>
            <ChipGroup label={f.label} value={null} onChange={(c) => set(f.key, cur.includes(c) ? cur.filter((x) => x !== c) : [...cur, c])}
              options={(f.options ?? []).map((o) => ({ value: o, label: cur.includes(o) ? `✓ ${o}` : o }))} />
            <FieldMessage error={err} hint={f.help} />
          </View>
        );
      }
      case 'checklist':
        return (
          <View key={f.key} style={{ gap: space[1] }}>
            <ChipGroup label={f.label} value={(v as string) ?? null} onChange={(c) => set(f.key, c)}
              options={[{ value: 'pass', label: fmt('forms.pass'), tone: 'success' }, { value: 'fail', label: fmt('forms.fail'), tone: 'danger' }, { value: 'na', label: fmt('forms.na') }]} />
            {v === 'fail' ? <Field name={`${f.key}__note`} label={fmt('forms.fail.note')} value={(answers[`${f.key}__note`] as string) ?? ''}
              onChangeText={(s) => set(`${f.key}__note`, s)} multiline maxLength={2000} /> : null}
            <FieldMessage error={err} hint={f.help} />
          </View>
        );
    }
  };

  return (
    <Screen form={form} gap={space[4]} footer={<ActionBar primary={{ title: tpl.needs_approval ? fmt('forms.submit') : fmt('forms.save'), variant: 'hero', icon: 'check', onPress: save }} />}>
      <Stack.Screen options={{ title: tpl.name }} />
      {entry?.decision_comment ? <Banner tone="danger" title={tx('forms.status.returned', 'Returned')} text={fmt('forms.returned.banner', { c: entry.decision_comment })} /> : null}
      {tpl.description ? <Text tone="muted">{tpl.description}</Text> : null}
      <Card>
        <Field label={fmt('forms.location')} placeholder={fmt('forms.location.ph')} value={location} onChangeText={setLocation} optional />
      </Card>
      {ver.schema.sections.map((s, i) => (
        <Section key={i} title={s.title}>
          <Card>{s.fields.map(input)}</Card>
        </Section>
      ))}
    </Screen>
  );
}

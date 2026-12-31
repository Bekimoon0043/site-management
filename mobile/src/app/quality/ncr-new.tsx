// Raise an NCR (non-conformance report, separate from snags): camera opens first, then what does not conform,
// classification, category, element / location, affected quantity, responsible person and due date. Works offline.
// ?measurement= / ?element= / ?unit= / ?inspection= pre-fill.
import React, { useEffect, useRef, useState } from 'react';
import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';
import { useSession } from '../../lib/app';
import type { NcrCategory, NcrClass } from '../../lib/contract-quality';
import { capturePhoto } from '../../lib/photos';
import { enqueue, uuid } from '../../lib/sync';
import { addDays, today } from '../../lib/format';
import { qt, type QualityKey } from '../../lib/quality-i18n';
import {
  ActionBar, Card, ChipGroup, Field, PhotoStrip, Screen, Segmented, haptic, showError, toast, useForm, usePhotoCount, useUnsavedGuard, type Errors,
} from '../../components/ui';
import { DateField, ElementPicker, PersonPicker } from '../../components/pickers';

const CLASSES: NcrClass[] = ['minor', 'major', 'critical'];
const CATEGORIES: NcrCategory[] = ['workmanship', 'material', 'method', 'design', 'documentation', 'other'];
const num = (s: string) => Number(s.replace(',', '.'));

export default function NewNcr() {
  const { project } = useSession();
  const params = useLocalSearchParams<{ element?: string; measurement?: string; unit?: string; inspection?: string; title?: string }>();
  const form = useForm();
  const [id] = useState(uuid);
  const [title, setTitle] = useState(params.title ?? '');
  const [cls, setCls] = useState<NcrClass>('major');
  const [category, setCategory] = useState<NcrCategory>('workmanship');
  const [elementId, setElementId] = useState<string | null>(params.element ?? null);
  const [location, setLocation] = useState('');
  const [affected, setAffected] = useState('');
  const [owner, setOwner] = useState<string | null>(null);
  const [party, setParty] = useState('');
  const [due, setDue] = useState<string | null>(addDays(today(), 7));
  const [blocking, setBlocking] = useState<'yes' | 'no'>('yes');
  const [desc, setDesc] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const photos = usePhotoCount(id);
  const disable = useUnsavedGuard(!!title || photos > 0, { what: 'NCR' });
  const opened = useRef(false);

  // photo first
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    void capturePhoto({ projectId: project.id, entityType: 'quality_ncr', entityId: id }, 'camera').catch(() => undefined);
  }, [id, project.id]);

  const save = () => {
    const e: Errors = {};
    if (!title.trim()) e.title = qt('qa.n.needTitle');
    if (!elementId && !location.trim()) e.element = qt('qa.n.needWhere');
    setErrors(e);
    if (Object.keys(e).length) { form.focusFirstError(e); return; }
    try {
      enqueue('save_quality_ncr', {
        id, project_id: project.id, element_id: elementId ?? undefined, location_text: location.trim() || undefined,
        measurement_id: params.measurement || undefined, inspection_id: params.inspection || undefined,
        affected_qty: num(affected) > 0 ? num(affected) : undefined, unit: num(affected) > 0 ? params.unit || undefined : undefined,
        classification: cls, category, title: title.trim(), description: desc.trim() || undefined,
        owner_user_id: owner ?? undefined, responsible_party: party.trim() || undefined, due_date: due ?? undefined, blocking: blocking === 'yes',
      }, { entityType: 'quality_ncr', entityId: id, label: `${qt('qa.n.title')} · ${title.trim()}` });
      haptic('confirm'); toast.success(qt('qa.n.raised'));
      disable(); router.replace(`/quality/ncr/${id}` as Href);
    } catch (err) { showError(err); }
  };

  return (
    <Screen form={form} footer={<ActionBar summary={photos ? qt('qa.n.photos', { n: photos }) : qt('qa.n.noPhoto')} warning={!photos}
      primary={{ title: qt('qa.n.save'), variant: 'hero', icon: 'alert-octagon-outline', onPress: save }} />}>
      <Stack.Screen options={{ title: qt('qa.n.title') }} />
      <PhotoStrip projectId={project.id} entityType="quality_ncr" entityId={id} label={qt('qa.n.photo')} required={1} />
      <Card>
        <Field label={qt('qa.n.what')} value={title} onChangeText={setTitle} error={errors.title} name="title" autoCapitalize="sentences" />
        <ChipGroup<NcrClass> label={qt('qa.n.class')} value={cls} onChange={setCls}
          options={CLASSES.map((c) => ({ value: c, label: qt(`qa.cl.${c}` as QualityKey), tone: c === 'critical' ? 'danger' : c === 'major' ? 'warning' : 'neutral' }))} />
        <ChipGroup<NcrCategory> label={qt('qa.n.category')} scroll value={category} onChange={setCategory}
          options={CATEGORIES.map((c) => ({ value: c, label: qt(`qa.cat.${c}` as QualityKey) }))} />
      </Card>
      <Card>
        <ElementPicker projectId={project.id} value={elementId} onChange={setElementId} error={errors.element} name="element" allowClear />
        <Field label={qt('qa.n.location')} optional={!!elementId} value={location} onChangeText={setLocation} placeholder={qt('qa.m.locationPh')} />
        <Field label={params.unit ? `${qt('qa.n.affected')} (${params.unit})` : qt('qa.n.affected')} optional value={affected} onChangeText={setAffected} keyboardType="decimal-pad" />
      </Card>
      <Card>
        <PersonPicker projectId={project.id} label={qt('qa.n.owner')} optional allowClear value={owner} onChange={setOwner} />
        {!owner ? <Field label={qt('qa.n.party')} optional value={party} onChangeText={setParty} autoCapitalize="words" /> : null}
        <DateField label={qt('qa.n.due')} optional quick value={due} onChange={setDue} />
        <Segmented<'yes' | 'no'> label={qt('qa.n.blocking')} value={blocking} onChange={setBlocking}
          options={[{ value: 'yes', label: qt('qa.n.blockingYes') }, { value: 'no', label: qt('qa.n.blockingNo') }]} />
      </Card>
      <Field label={qt('qa.n.details')} optional value={desc} onChangeText={setDesc} multiline />
    </Screen>
  );
}

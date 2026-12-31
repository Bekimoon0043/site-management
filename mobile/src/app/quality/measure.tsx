// Record a measured quantity for an element (e.g. 100 m³ poured) so QA can inspect it and accept all or part of it.
// ?element= pre-fills. Saved offline; the server numbers it (QM) and caps earned progress to the accepted quantity.
import React, { useState } from 'react';
import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';
import { useSession } from '../../lib/app';
import { enqueue, uuid } from '../../lib/sync';
import { qt } from '../../lib/quality-i18n';
import { ActionBar, Card, ChipGroup, Field, Screen, haptic, showError, toast, useForm, useUnsavedGuard, type Errors } from '../../components/ui';
import { ElementPicker } from '../../components/pickers';

const UNITS = ['m3', 'm2', 'm', 't', 'kg', 'nr'];
const num = (s: string) => Number(s.replace(',', '.'));

export default function RecordMeasurement() {
  const { project } = useSession();
  const params = useLocalSearchParams<{ element?: string }>();
  const form = useForm();
  const [id] = useState(uuid);
  const [elementId, setElementId] = useState<string | null>(params.element ?? null);
  const [unit, setUnit] = useState<string | null>('m3');
  const [qty, setQty] = useState('');
  const [planned, setPlanned] = useState('');
  const [location, setLocation] = useState('');
  const [desc, setDesc] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const disable = useUnsavedGuard(!!qty || !!elementId, { what: 'quantity' });

  const save = () => {
    const e: Errors = {};
    if (!elementId) e.element = qt('qa.m.needElement');
    if (!unit) e.unit = qt('qa.m.needUnit');
    if (!(num(qty) > 0)) e.qty = qt('qa.m.needQty');
    setErrors(e);
    if (Object.keys(e).length) { form.focusFirstError(e); return; }
    try {
      enqueue('save_quality_measurement', {
        id, project_id: project.id, element_id: elementId!, unit: unit!, reported_qty: num(qty),
        planned_qty: num(planned) > 0 ? num(planned) : undefined, location_text: location.trim() || undefined, description: desc.trim() || undefined,
      }, { entityType: 'quality_measurement', entityId: id, label: `${qt('qa.m.title')} · ${qty} ${unit}` });
      haptic('confirm'); toast.success(qt('qa.m.saved'));
      disable(); router.replace(`/quality/${id}` as Href);
    } catch (err) { showError(err); }
  };

  return (
    <Screen form={form} footer={<ActionBar primary={{ title: qt('qa.m.save'), variant: 'hero', icon: 'check', onPress: save }} />}>
      <Stack.Screen options={{ title: qt('qa.m.title') }} />
      <Card>
        <ElementPicker projectId={project.id} value={elementId} onChange={setElementId} error={errors.element} name="element" />
        <Field label={qt('qa.m.location')} optional value={location} onChangeText={setLocation} placeholder={qt('qa.m.locationPh')} />
      </Card>
      <Card>
        <ChipGroup label={qt('qa.m.unit')} value={unit} onChange={setUnit} options={UNITS.map((u) => ({ value: u, label: u }))} />
        <Field label={qt('qa.m.qty')} value={qty} onChangeText={setQty} error={errors.qty ?? errors.unit} name="qty" keyboardType="decimal-pad" />
        <Field label={qt('qa.m.planned')} optional value={planned} onChangeText={setPlanned} keyboardType="decimal-pad" />
      </Card>
      <Field label={qt('qa.m.notes')} optional value={desc} onChangeText={setDesc} multiline />
    </Screen>
  );
}

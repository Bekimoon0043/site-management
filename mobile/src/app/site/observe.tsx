// Safety observation (offline, 2 taps from the hub): unsafe act / condition or good practice, with a photo.
// High risk alerts the safety officer, coordinator and manager, who close it or turn it into a corrective action.
import React, { useState } from 'react';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useSession } from '../../lib/app';
import { enqueue, uuid } from '../../lib/sync';
import { OBSERVATION_KIND_LABELS, type ActionPriority, type ObservationKind } from '../../lib/contract-safety';
import {
  ActionBar, Card, ChipGroup, Field, PhotoStrip, Screen, haptic, showError, toast, useForm, useUnsavedGuard, type Errors,
} from '../../components/ui';

const QUICK = ['No helmet / PPE', 'Missing guard rail', 'Open hole or shaft', 'Loose materials at height', 'Blocked access route', 'Damaged cable'];

export default function Observe() {
  const { project } = useSession();
  const params = useLocalSearchParams<{ kind?: ObservationKind }>();
  const form = useForm();
  const [id] = useState(uuid);
  const [kind, setKind] = useState<ObservationKind>(params.kind ?? 'unsafe_condition');
  const [risk, setRisk] = useState<ActionPriority>('medium');
  const [what, setWhat] = useState('');
  const [where, setWhere] = useState('');
  const [done, setDone] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const disable = useUnsavedGuard(!!what, { what: 'observation' });

  const save = () => {
    const e: Errors = {};
    if (!what.trim()) e.what = 'Say what you saw';
    setErrors(e);
    if (Object.keys(e).length) { form.focusFirstError(e); return; }
    try {
      enqueue('report_observation', {
        id, project_id: project.id, kind, risk: kind === 'good_practice' ? 'low' : risk, description: what.trim(),
        location_text: where.trim() || undefined, immediate_action: done.trim() || undefined, observed_at: new Date().toISOString(),
      }, { entityType: 'safety_observation', entityId: id, label: `${OBSERVATION_KIND_LABELS[kind]} reported` });
      haptic('confirm'); toast.success(kind === 'good_practice' ? 'Good practice recorded' : 'Reported · the safety officer is notified');
      disable(); router.back();
    } catch (err) { showError(err); }
  };

  return (
    <Screen form={form} footer={<ActionBar primary={{ title: 'Report', variant: 'hero', icon: 'eye-outline', onPress: save }} />}>
      <Stack.Screen options={{ title: 'Safety observation' }} />
      <Card>
        <ChipGroup<ObservationKind> label="What kind" value={kind} onChange={setKind}
          options={(Object.keys(OBSERVATION_KIND_LABELS) as ObservationKind[]).map((k) => ({ value: k, label: OBSERVATION_KIND_LABELS[k] }))} />
        {kind !== 'good_practice' ? (
          <ChipGroup<ActionPriority> label="Risk" value={risk} onChange={setRisk}
            options={[{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium', tone: 'warning' }, { value: 'high', label: 'High', tone: 'danger' }]} />
        ) : null}
      </Card>
      <PhotoStrip projectId={project.id} entityType="safety_observation" entityId={id} label="Photo" />
      <Card>
        {kind !== 'good_practice' ? (
          <ChipGroup<string> label="Quick pick" value={QUICK.includes(what) ? what : null} onChange={setWhat} options={QUICK.map((q) => ({ value: q, label: q }))} />
        ) : null}
        <Field label="What you saw" value={what} onChangeText={setWhat} error={errors.what} name="what" multiline autoCapitalize="sentences" />
        <Field label="Where" optional value={where} onChangeText={setWhere} placeholder="Block, level, grid" />
        <Field label="What you did straight away" optional value={done} onChangeText={setDone} placeholder="Told the crew, barricaded…" />
      </Card>
    </Screen>
  );
}

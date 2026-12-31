// Stop work (offline): anyone on the project. Takes effect on the server at once — no progress, issues or permits on the
// stopped area. With ?id= shows the order: ask to lift (anyone) or lift / keep stopped (safety officer, coordinator, manager).
import React, { useState } from 'react';
import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { get, list } from '../../lib/db';
import { enqueue, uuid } from '../../lib/sync';
import { fmtDateTime } from '../../lib/format';
import { blocks, levels, personName } from '../../lib/queries';
import {
  STOP_STATUS_LABELS, isHseAuthority, stopInForce, type SafetyOfficer, type StopScope, type StopWorkOrder,
} from '../../lib/contract-safety';
import {
  ActionBar, Banner, Card, ChipGroup, EmptyState, Field, InfoRow, PhotoStrip, Picker, Screen, haptic, showError, toast, useForm, useUnsavedGuard,
  type Errors, type Option,
} from '../../components/ui';
import { ElementPicker } from '../../components/pickers';

const REASONS = ['No edge protection', 'Unsafe scaffold', 'No PPE', 'Open excavation', 'Electrical hazard', 'Unsafe lifting', 'No permit to work'];

export default function StopWork() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  return id ? <StopView id={id} /> : <RaiseStop />;
}

function RaiseStop() {
  const { project } = useSession();
  const form = useForm();
  const [id] = useState(uuid);
  const [scope, setScope] = useState<StopScope>('level');
  const [target, setTarget] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [where, setWhere] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const disable = useUnsavedGuard(!!reason, { what: 'stop-work order' });
  const lv = useData<Option[]>(() => levels(project.id).map((l) => ({ id: l.id, label: `${get<{ code: string }>('blocks', l.block_id)?.code ?? ''} · ${l.name || l.code}` })), [project.id]);
  const bl = useData<Option[]>(() => blocks(project.id).map((b) => ({ id: b.id, label: `${b.code} · ${b.name}` })), [project.id]);

  const save = () => {
    const e: Errors = {};
    if (!reason.trim()) e.reason = 'Say why work must stop';
    if (scope !== 'project' && !target) e.target = 'Choose what to stop';
    setErrors(e);
    if (Object.keys(e).length) { form.focusFirstError(e); return; }
    try {
      enqueue('raise_stop_work', {
        id, project_id: project.id, scope, block_id: scope === 'block' ? target! : undefined, level_id: scope === 'level' ? target! : undefined,
        element_id: scope === 'element' ? target! : undefined, location_text: where.trim() || undefined, reason: reason.trim(),
      }, { entityType: 'stop_work', entityId: id, label: 'Work stopped' });
      haptic('confirm'); toast.success('Work stopped · the site team is alerted');
      disable(); router.replace(`/site/stop?id=${id}` as Href);
    } catch (err) { showError(err); }
  };

  return (
    <Screen form={form} footer={<ActionBar primary={{ title: 'Stop work now', variant: 'danger', icon: 'close-octagon-outline', onPress: save }} />}>
      <Stack.Screen options={{ title: 'Stop work' }} />
      <Banner tone="danger" title="Keep people out of the area" text="The stop takes effect as soon as it syncs: no progress, material issues or permits there until it is lifted." />
      <Card>
        <ChipGroup<string> label="Why" value={REASONS.includes(reason) ? reason : null} onChange={setReason}
          options={REASONS.map((r) => ({ value: r, label: r }))} />
        <Field label="Why work must stop" value={reason} onChangeText={setReason} error={errors.reason} name="reason" multiline autoCapitalize="sentences" />
      </Card>
      <Card>
        <ChipGroup<StopScope> label="What to stop" value={scope} onChange={(s) => { setScope(s); setTarget(null); }}
          options={[{ value: 'level', label: 'Level' }, { value: 'block', label: 'Block' }, { value: 'element', label: 'Element' }, { value: 'project', label: 'Whole site' }]} />
        {scope === 'level' ? <Picker label="Level" value={target} onChange={setTarget} options={lv} error={errors.target} name="target" /> : null}
        {scope === 'block' ? <Picker label="Block" value={target} onChange={setTarget} options={bl} error={errors.target} name="target" /> : null}
        {scope === 'element' ? <ElementPicker projectId={project.id} value={target} onChange={setTarget} error={errors.target} name="target" /> : null}
        {scope === 'project' ? <Banner tone="warning" title="Whole site" text="All progress, issues and permits on this project stop." /> : null}
        <Field label="Exact place" optional value={where} onChangeText={setWhere} placeholder="Grid, stair, east edge…" />
      </Card>
      <PhotoStrip projectId={project.id} entityType="stop_work" entityId={id} label="Photo of the hazard" />
    </Screen>
  );
}

function StopView({ id }: { id: string }) {
  const { profile, project } = useSession();
  const form = useForm();
  const [note, setNote] = useState('');
  const d = useData(() => ({
    s: get<StopWorkOrder>('stop_work_orders', id),
    officers: list<SafetyOfficer>('project_safety_officers', { project: project.id }),
  }), [id, project.id]);
  const s = d.s;
  if (!s) return <Screen><Stack.Screen options={{ title: 'Stop-work' }} /><EmptyState icon="close-octagon-outline" title="Not on this phone yet" body="It will appear after the next sync." /></Screen>;
  const hse = isHseAuthority(profile.role, profile.id, d.officers);
  const live = stopInForce(s);
  const act = (action: 'request_lift' | 'lift' | 'decline') => {
    if (!note.trim()) { toast.show({ text: 'Add a note first: what was checked or fixed', tone: 'warning' }); return; }
    try {
      enqueue('stop_work_action', { stop_id: s.id, action, note: note.trim() }, { entityType: 'stop_work', entityId: s.id, label: action === 'lift' ? 'Stop lifted' : action === 'decline' ? 'Stop kept' : 'Lift requested' });
      haptic('confirm'); toast.success(action === 'lift' ? 'Lifted · work may restart' : action === 'decline' ? 'The stop stays in force' : 'Asked to lift · the safety officer is notified');
      router.back();
    } catch (err) { showError(err); }
  };
  const where = s.location_text ?? (s.scope === 'project' ? 'Whole site'
    : s.scope === 'level' ? levels(project.id).find((l) => l.id === s.level_id)?.name ?? 'Level'
    : s.scope === 'block' ? blocks(project.id).find((b) => b.id === s.block_id)?.name ?? 'Block' : s.scope);
  const footer = !live ? undefined : hse
    ? <ActionBar primary={{ title: 'Lift — work may restart', onPress: () => act('lift') }} secondary={s.status === 'lift_requested' ? { title: 'Keep stopped', variant: 'outline', onPress: () => act('decline') } : null} />
    : s.status === 'active' ? <ActionBar primary={{ title: 'Ask to lift', onPress: () => act('request_lift') }} /> : undefined;
  return (
    <Screen form={form} footer={footer}>
      <Stack.Screen options={{ title: s.number === 'pending' ? 'Stop-work' : s.number }} />
      <Banner tone={live ? 'danger' : 'success'} title={STOP_STATUS_LABELS[s.status]} text={s.reason} />
      <Card>
        <InfoRow label="Where" value={where} />
        <InfoRow label="Raised" value={`${fmtDateTime(s.raised_at)} · ${personName(s.raised_by)}`} />
        {s.restart_conditions ? <InfoRow label="Before restart" value={s.restart_conditions} /> : null}
        {s.lift_request_note ? <InfoRow label="Lift requested" value={`${s.lift_request_note} · ${personName(s.lift_requested_by)}`} /> : null}
        {s.decided_note ? <InfoRow label="Last decision" value={s.decided_note} /> : null}
        {s.lift_note ? <InfoRow label="Lifted" value={`${s.lift_note} · ${personName(s.lifted_by)}`} /> : null}
      </Card>
      {live && (hse || s.status === 'active') ? (
        <Card>
          <Field label={hse ? 'What you checked' : 'What was fixed'} value={note} onChangeText={setNote} multiline autoCapitalize="sentences" />
        </Card>
      ) : null}
      {live && !hse && s.status === 'lift_requested' ? <Banner tone="info" title="Waiting for the safety officer" text="They check the area and lift the stop." /> : null}
      <PhotoStrip projectId={project.id} entityType="stop_work" entityId={s.id} label="Photos" />
    </Screen>
  );
}

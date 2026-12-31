// Log a warranty / defects-liability claim on site (offline, save_warranty_claim through the outbox) with photos of
// the defect. Due dates come from the priority on the server; who repairs it (own team / subcontractor / supplier).
import React, { useState } from 'react';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { list } from '../../lib/db';
import { useLocale } from '../../lib/i18n';
import { today } from '../../lib/format';
import { enqueue, uuid } from '../../lib/sync';
import { HANDOVER_EDIT_ROLES, type CommissioningSystem } from '../../lib/contract-handover';
import { HO_TABLES } from '../../lib/optimistic-handover';
import { ht } from '../../lib/handover-i18n';
import { BlockPicker, DateField } from '../../components/pickers';
import { space } from '../../theme';
import {
  ActionBar, Banner, Card, ChipGroup, EmptyState, Field, PhotoStrip, Screen, Segmented, haptic, showError, toast, useForm, type Errors,
} from '../../components/ui';

type Resp = 'own' | 'subcontractor' | 'supplier';
type Prio = 'normal' | 'urgent';

export default function NewWarrantyClaim() {
  useLocale();
  const p = useLocalSearchParams<{ system?: string }>();
  const { profile, project } = useSession();
  const form = useForm();
  const [id] = useState(uuid);
  const systems = useData(() => list<CommissioningSystem>(HO_TABLES.systems, { project: project.id }).sort((a, b) => a.number.localeCompare(b.number)), [project.id]);
  const [system, setSystem] = useState<string>(p.system ?? '');
  const [block, setBlock] = useState<string | null>(null);
  const [where, setWhere] = useState('');
  const [defect, setDefect] = useState('');
  const [reporter, setReporter] = useState('');
  const [reported, setReported] = useState(today());
  const [prio, setPrio] = useState<Prio>('normal');
  const [resp, setResp] = useState<Resp>('own');
  const [respName, setRespName] = useState('');
  const [errors, setErrors] = useState<Errors>({});

  if (!HANDOVER_EDIT_ROLES.includes(profile.role)) {
    return <Screen><Stack.Screen options={{ title: ht('ho.logClaim') }} /><EmptyState icon="lock-outline" title={ht('ho.readOnly')} /></Screen>;
  }
  const save = () => {
    const e: Errors = {};
    if (!defect.trim()) e.defect = ht('ho.err.defect');
    if (resp !== 'own' && !respName.trim()) e.resp = ht('ho.err.responsible');
    setErrors(e);
    if (Object.keys(e).length) { form.focusFirstError(e); return; }
    try {
      enqueue('save_warranty_claim', {
        id, project_id: project.id, system_id: system || null, block_id: block, location_text: where.trim() || null, defect: defect.trim(),
        reported_by_name: reporter.trim() || null, reported_on: reported, priority: prio, responsible_type: resp,
        responsible_name: resp === 'own' ? null : respName.trim(),
      }, { entityType: 'warranty_claim', entityId: id, label: `${ht('ho.claim')} · ${defect.trim().slice(0, 40)}` });
      haptic('confirm'); toast.success(ht('ho.saved'));
      router.back();
    } catch (err) { showError(err); }
  };

  return (
    <Screen form={form} gap={space[4]} footer={<ActionBar primary={{ title: ht('ho.save'), icon: 'check', variant: 'hero', onPress: save }} />}>
      <Stack.Screen options={{ title: ht('ho.logClaim') }} />
      <Card>
        <Field label={ht('ho.defect')} placeholder={ht('ho.defect.hint')} value={defect} onChangeText={setDefect} error={errors.defect} name="defect" multiline autoCapitalize="sentences" />
      </Card>
      {systems.length ? (
        <ChipGroup<string> label={ht('ho.chooseSystem')} value={system} onChange={setSystem}
          options={[{ value: '', label: ht('ho.noSystem') }, ...systems.filter((s) => s.status === 'handed_over' || s.status === 'commissioned' || s.id === system)
            .map((s) => ({ value: s.id, label: `${s.number} · ${s.name}` }))]} />
      ) : null}
      <Card>
        {!system ? <BlockPicker projectId={project.id} label={ht('ho.block')} optional allowClear value={block} onChange={setBlock} /> : null}
        <Field label={ht('ho.whereText')} optional value={where} onChangeText={setWhere} />
        <Field label={ht('ho.reportedBy')} optional value={reporter} onChangeText={setReporter} />
        <DateField label={ht('ho.reportedOn')} value={reported} onChange={setReported} />
      </Card>
      <Segmented<Prio> label={ht('ho.priority')} value={prio} onChange={setPrio}
        options={[{ value: 'normal', label: ht('ho.normal') }, { value: 'urgent', label: ht('ho.urgent') }]} />
      <Segmented<Resp> label={ht('ho.respType')} value={resp} onChange={setResp}
        options={[{ value: 'own', label: ht('ho.resp.own') }, { value: 'subcontractor', label: ht('ho.resp.subcontractor') }, { value: 'supplier', label: ht('ho.resp.supplier') }]} />
      {resp !== 'own' ? <Field label={ht('ho.respName')} value={respName} onChangeText={setRespName} error={errors.resp} name="resp" /> : null}
      <Banner tone="info" text={ht('ho.dueHint')} />
      <PhotoStrip projectId={project.id} entityType="warranty_claim" entityId={id} label={ht('ho.claimPhoto')} />
    </Screen>
  );
}

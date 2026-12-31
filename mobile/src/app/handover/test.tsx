// Record a commissioning test result on site (offline, save_commissioning_test through the outbox): the result of a
// planned test (?test=), a retest of a failed one (?retest=), or a new test. Witnesses are required; failed or
// "passed with remarks" need the remarks. Photos are attached to the test.
import React, { useState } from 'react';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { get } from '../../lib/db';
import { useLocale } from '../../lib/i18n';
import { today } from '../../lib/format';
import { enqueue, uuid } from '../../lib/sync';
import { HANDOVER_EDIT_ROLES, type CommissioningSystem, type CommissioningTest, type TestResult } from '../../lib/contract-handover';
import { HO_TABLES } from '../../lib/optimistic-handover';
import { ht, htRes } from '../../lib/handover-i18n';
import { DateField } from '../../components/pickers';
import { space } from '../../theme';
import {
  ActionBar, Banner, Card, ChipGroup, EmptyState, Field, InfoRow, PhotoStrip, Screen, haptic, showError, toast, useForm, type Errors,
} from '../../components/ui';

type Done = Exclude<TestResult, 'pending'>;
const RESULTS: Done[] = ['passed', 'passed_with_remarks', 'failed'];

export default function HandoverTest() {
  useLocale();
  const p = useLocalSearchParams<{ system: string; test?: string; retest?: string }>();
  const { profile, project } = useSession();
  const form = useForm();
  const s = useData(() => get<CommissioningSystem>(HO_TABLES.systems, p.system), [p.system]);
  const planned = useData(() => (p.test ? get<CommissioningTest>(HO_TABLES.tests, p.test) : null), [p.test]);
  const prev = useData(() => (p.retest ? get<CommissioningTest>(HO_TABLES.tests, p.retest) : null), [p.retest]);
  const [newId] = useState(uuid);
  const id = planned?.id ?? newId;
  const [title, setTitle] = useState('');
  const [result, setResult] = useState<Done | null>(null);
  const [date, setDate] = useState(today());
  const [witness, setWitness] = useState('');
  const [readings, setReadings] = useState('');
  const [remarks, setRemarks] = useState('');
  const [errors, setErrors] = useState<Errors>({});

  if (!s || !HANDOVER_EDIT_ROLES.includes(profile.role)) {
    return <Screen><Stack.Screen options={{ title: ht('ho.recordTest') }} /><EmptyState icon="lock-outline" title={ht('ho.readOnly')} /></Screen>;
  }
  if (s.status === 'commissioned' || s.status === 'handed_over') {
    return <Screen><Stack.Screen options={{ title: ht('ho.recordTest') }} /><Banner tone="success" text={ht('ho.closedTests')} /></Screen>;
  }
  const fixedTitle = planned?.title ?? prev?.title ?? null;

  const save = () => {
    const e: Errors = {};
    if (!fixedTitle && !title.trim()) e.title = ht('ho.err.title');
    if (!result) e.result = ht('ho.err.result');
    if (!witness.trim()) e.witness = ht('ho.err.witness');
    if ((result === 'failed' || result === 'passed_with_remarks') && !remarks.trim()) e.remarks = ht('ho.err.remarks');
    setErrors(e);
    if (Object.keys(e).length) { form.focusFirstError(e); return; }
    try {
      enqueue('save_commissioning_test', {
        id, system_id: s.id, title: fixedTitle ?? title.trim(),
        // the RPC overwrites these on update — keep the planned values
        procedure: planned?.procedure ?? prev?.procedure ?? null, required_witnesses: planned?.required_witnesses ?? prev?.required_witnesses ?? null,
        planned_on: planned?.planned_on ?? null, performed_on: date, result: result!, readings: readings.trim() || null,
        remarks: remarks.trim() || null, witnessed_by: witness.trim(), retest_of: prev?.id ?? null,
      }, { entityType: 'commissioning_test', entityId: id, label: `${s.number} · ${fixedTitle ?? title.trim()} · ${htRes(result!)}` });
      haptic('confirm'); toast.success(ht('ho.saved'));
      router.back();
    } catch (err) { showError(err); }
  };

  return (
    <Screen form={form} gap={space[4]} footer={<ActionBar primary={{ title: ht('ho.save'), icon: 'check', variant: 'hero', onPress: save }} />}>
      <Stack.Screen options={{ title: planned ? ht('ho.recordResult') : prev ? ht('ho.retest') : ht('ho.recordTest') }} />
      <Card>
        <InfoRow label={ht('ho.system')} value={`${s.number} · ${s.name}`} />
        {fixedTitle ? <InfoRow label={ht('ho.test')} value={fixedTitle} strong /> : null}
        {prev ? <InfoRow label={ht('ho.retestOf', { n: prev.number })} value={prev.remarks ?? '—'} tone="danger" /> : null}
        {planned?.procedure ?? prev?.procedure ? <InfoRow label={ht('ho.procedure')} value={planned?.procedure ?? prev?.procedure} /> : null}
        {planned?.required_witnesses ?? prev?.required_witnesses ? <InfoRow label={ht('ho.witnessesReq')} value={planned?.required_witnesses ?? prev?.required_witnesses} /> : null}
      </Card>
      {!fixedTitle ? (
        <Field label={ht('ho.testTitle')} placeholder={ht('ho.testTitle.hint')} value={title} onChangeText={setTitle} error={errors.title} name="title" autoCapitalize="sentences" />
      ) : null}
      <ChipGroup<Done> label={ht('ho.result')} value={result} onChange={(v) => { setResult(v); setErrors((x) => ({ ...x, result: undefined })); }}
        options={RESULTS.map((r) => ({ value: r, label: htRes(r), tone: r === 'failed' ? 'danger' : r === 'passed' ? 'success' : 'warning',
          icon: r === 'failed' ? 'close' : 'check' }))} />
      {errors.result ? <Banner tone="danger" text={errors.result} /> : null}
      <Card>
        <DateField label={ht('ho.performed')} value={date} onChange={setDate} />
        <Field label={ht('ho.witnessed')} hint={ht('ho.witnessed.hint')} value={witness} onChangeText={setWitness} error={errors.witness} name="witness" />
        <Field label={ht('ho.readings')} optional value={readings} onChangeText={setReadings} multiline />
        <Field label={ht('ho.remarks')} optional={result === 'passed'} value={remarks} onChangeText={setRemarks} error={errors.remarks} name="remarks" multiline autoCapitalize="sentences" />
      </Card>
      <PhotoStrip projectId={project.id} entityType="commissioning_test" entityId={id} label={ht('ho.testPhoto')} />
    </Screen>
  );
}

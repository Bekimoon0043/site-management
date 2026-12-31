// Corrective action (offline): the owner marks it done with a note and photo; someone else (whoever raised it or the
// safety officer / coordinator / manager) verifies or reopens it.
import React, { useState } from 'react';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { get, list } from '../../lib/db';
import { enqueue } from '../../lib/sync';
import { fmtDate, fmtDateTime, today } from '../../lib/format';
import { personName } from '../../lib/queries';
import {
  ACTION_SOURCE_LABELS, ACTION_STATUS_LABELS, PRIORITY_LABELS, actionOverdue, isHseAuthority, type HseAction, type SafetyOfficer,
} from '../../lib/contract-safety';
import { ActionBar, Banner, Card, EmptyState, Field, InfoRow, PhotoStrip, Screen, haptic, showError, toast, useForm } from '../../components/ui';

export default function CorrectiveAction() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { profile, project } = useSession();
  const form = useForm();
  const [note, setNote] = useState('');
  const d = useData(() => ({
    a: get<HseAction>('hse_actions', id),
    officers: list<SafetyOfficer>('project_safety_officers', { project: project.id }),
  }), [id, project.id]);
  const a = d.a;
  if (!a) return <Screen><Stack.Screen options={{ title: 'Corrective action' }} /><EmptyState icon="shield-check-outline" title="Not on this phone yet" body="It will appear after the next sync." /></Screen>;
  const hse = isHseAuthority(profile.role, profile.id, d.officers);
  const canDone = a.status === 'open' && (a.owner === profile.id || hse);
  const canVerify = a.status === 'done' && (hse || a.created_by === profile.id) && (a.done_by ?? a.owner) !== profile.id;
  const act = (action: 'done' | 'verify' | 'reopen') => {
    if ((action === 'done' || action === 'reopen') && !note.trim()) { toast.show({ text: action === 'done' ? 'Say what was done' : 'Say what is still missing', tone: 'warning' }); return; }
    try {
      enqueue('hse_action_update', { action_id: a.id, action, note: note.trim() || undefined },
        { entityType: 'hse_action', entityId: a.id, label: action === 'done' ? 'Action done' : action === 'verify' ? 'Action verified' : 'Action reopened' });
      haptic('confirm'); toast.success(action === 'done' ? 'Done · waiting for verification' : action === 'verify' ? 'Verified and closed' : 'Reopened');
      router.back();
    } catch (err) { showError(err); }
  };
  const footer = canDone ? <ActionBar primary={{ title: 'Mark done', onPress: () => act('done') }} />
    : canVerify ? <ActionBar primary={{ title: 'Verify and close', onPress: () => act('verify') }} secondary={{ title: 'Reopen', variant: 'outline', onPress: () => act('reopen') }} />
    : undefined;
  return (
    <Screen form={form} footer={footer}>
      <Stack.Screen options={{ title: a.number === 'pending' ? 'Corrective action' : a.number }} />
      {actionOverdue(a, today()) ? <Banner tone="danger" title="Overdue" text={`Was due ${fmtDate(a.due_date)}`} /> : null}
      <Card>
        <InfoRow label="Action" value={a.title} strong />
        {a.description ? <InfoRow label="Details" value={a.description} /> : null}
        <InfoRow label="Status" value={ACTION_STATUS_LABELS[a.status]} />
        <InfoRow label="Priority" value={PRIORITY_LABELS[a.priority]} />
        <InfoRow label="From" value={ACTION_SOURCE_LABELS[a.source_type]} />
        <InfoRow label="Owner" value={a.owner ? personName(a.owner) : 'Not assigned'} />
        <InfoRow label="Due" value={a.due_date ? fmtDate(a.due_date) : '—'} />
        {a.done_note ? <InfoRow label="Done" value={`${a.done_note} · ${personName(a.done_by)} ${fmtDateTime(a.done_at)}`} /> : null}
        {a.verify_note ? <InfoRow label="Checker's note" value={a.verify_note} /> : null}
      </Card>
      {canDone || canVerify ? (
        <Card>
          <Field label={canDone ? 'What was done' : 'Checked on site (or what is still missing)'} value={note} onChangeText={setNote} multiline autoCapitalize="sentences" />
        </Card>
      ) : null}
      {a.status === 'done' && (a.done_by ?? a.owner) === profile.id ? <Banner tone="info" title="Someone else verifies your work" /> : null}
      <PhotoStrip projectId={project.id} entityType="hse_action" entityId={a.id} label="Evidence photos" />
    </Screen>
  );
}

// Create or edit a crew (offline): name, default task and members picked from the worker roster.
import React, { useState } from 'react';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { get, list } from '../../lib/db';
import { useLocale } from '../../lib/i18n';
import { enqueue, uuid } from '../../lib/sync';
import type { ScheduleTask } from '../../lib/contract-schedule';
import { canWorkforce, type Crew, type CrewMember, type RosterWorker } from '../../lib/contract-workforce';
import { wt } from '../../lib/workforce-i18n';
import {
  ActionBar, Card, Field, ListRow, Picker, Screen, SearchInput, Section, haptic, showError, toast, useForm, type Errors,
} from '../../components/ui';

export default function CrewScreen() {
  useLocale();
  const { profile, project } = useSession();
  const params = useLocalSearchParams<{ id?: string }>();
  const form = useForm();
  const cur = params.id ? get<Crew>('crews', params.id) : null;
  const [id] = useState(() => cur?.id ?? uuid());
  const [name, setName] = useState(cur?.name ?? '');
  const [taskId, setTaskId] = useState<string | null>(cur?.default_task_id ?? null);
  const [members, setMembers] = useState<string[]>(() => (cur ? list<CrewMember>('crew_members', { parent: cur.id }).map((m) => m.worker_id) : []));
  const [q, setQ] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const editable = canWorkforce(profile.role, 'timecard.record');
  const d = useData(() => ({
    roster: list<RosterWorker>('v_worker_roster', { project: project.id }).filter((w) => w.status === 'active').sort((a, b) => a.full_name.localeCompare(b.full_name)),
    tasks: list<ScheduleTask>('schedule_tasks', { project: project.id }).filter((t) => !t.is_summary && !t.deleted_at && !t.actual_finish).sort((a, b) => a.sort_order - b.sort_order),
  }), [project.id]);
  const norm = q.trim().toLowerCase();
  const shown = d.roster.filter((w) => members.includes(w.id) || !norm || w.full_name.toLowerCase().includes(norm) || (w.badge_no ?? '').toLowerCase().includes(norm));

  const save = () => {
    const e: Errors = {};
    if (!name.trim()) e.name = wt('wf.crew.needName');
    if (!members.length) e.members = wt('wf.crew.needMembers');
    setErrors(e);
    if (Object.keys(e).length) { form.focusFirstError(e); if (e.members) toast.error(e.members); return; }
    try {
      enqueue('save_crew', { id, project_id: project.id, name: name.trim(), default_task_id: taskId, member_ids: members, is_active: true },
        { entityType: 'crew', entityId: id, label: `Crew ${name.trim()}` });
      haptic('confirm'); toast.success(wt('wf.crew.saved'));
      router.back();
    } catch (err) { showError(err); }
  };

  return (
    <Screen form={form} footer={editable ? <ActionBar summary={`${members.length} ${wt('wf.crew.members').toLowerCase()}`}
      primary={{ title: wt('wf.crew.save'), variant: 'hero', icon: 'account-group-outline', onPress: save }} /> : null}>
      <Stack.Screen options={{ title: cur?.name ?? wt('wf.crew.new') }} />
      <Card>
        <Field label={wt('wf.crew.name')} value={name} onChangeText={setName} error={errors.name} name="name" editable={editable} placeholder={wt('wf.crew.ph')} />
        <Picker label={wt('wf.task')} value={taskId} onChange={setTaskId} allowClear optional disabled={!editable}
          options={d.tasks.map((t) => ({ id: t.id, label: t.name, code: t.wbs ?? undefined, sub: t.wbs ?? undefined }))} />
      </Card>
      <Section title={`${wt('wf.crew.members')} · ${members.length}`}>
        <SearchInput value={q} onChangeText={setQ} onClear={() => setQ('')} placeholder={wt('wf.search')} />
        <Card flush>
          {shown.slice(0, 200).map((w) => {
            const on = members.includes(w.id);
            return <ListRow key={w.id} id={w.id} title={w.full_name} subtitle={[w.badge_no, w.trade_name].filter(Boolean).join(' · ') || null}
              icon={on ? 'checkbox-marked-circle' : 'checkbox-blank-circle-outline'} iconTone={on ? 'success' : 'neutral'}
              onPress={editable ? (wid) => { haptic(on ? 'toggleOff' : 'toggleOn'); setMembers(on ? members.filter((x) => x !== wid) : [...members, wid]); } : undefined} />;
          })}
        </Card>
      </Section>
    </Screen>
  );
}

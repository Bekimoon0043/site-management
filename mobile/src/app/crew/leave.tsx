// Record a worker's leave on the phone (offline): annual, sick, unpaid or other, first day and number of days.
// The office approves it on the web; once approved the worker is kept off the gate, time cards and rosters.
import React, { useState } from 'react';
import { Stack } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { list } from '../../lib/db';
import { isoDate, today } from '../../lib/format';
import { useLocale } from '../../lib/i18n';
import { enqueue, uuid } from '../../lib/sync';
import type { RosterWorker } from '../../lib/contract-workforce';
import { canLabour, type LeaveStatus, type LeaveType, type WorkerLeave } from '../../lib/contract-labour';
import { lt } from '../../lib/labour-i18n';
import { space } from '../../theme';
import type { Tone } from '../../theme/tokens';
import {
  ActionBar, Card, ChipGroup, EmptyState, Field, ListRow, Picker, Screen, Section, haptic, showError, toast, useForm, type Errors,
} from '../../components/ui';

const TONE: Record<LeaveStatus, Tone> = { requested: 'warning', approved: 'success', rejected: 'danger', cancelled: 'neutral' };
const shift = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return isoDate(d); };
const addTo = (from: string, n: number) => { const d = new Date(`${from}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n - 1); return d.toISOString().slice(0, 10); };

export default function LeaveScreen() {
  useLocale();
  const { profile, project } = useSession();
  const form = useForm();
  const [worker, setWorker] = useState<string | null>(null);
  const [kind, setKind] = useState<LeaveType>('sick');
  const [from, setFrom] = useState(today());
  const [days, setDays] = useState('1');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const d = useData(() => ({
    roster: list<RosterWorker>('v_worker_roster', { project: project.id }).filter((w) => w.status === 'active').sort((a, b) => a.full_name.localeCompare(b.full_name)),
    leave: list<WorkerLeave>('worker_leave', { project: project.id }).sort((a, b) => b.from_date.localeCompare(a.from_date)).slice(0, 40),
  }), [project.id]);
  const name = (id: string) => d.roster.find((w) => w.id === id)?.full_name ?? '…';
  const editable = canLabour(profile.role, 'leave.request');

  const save = () => {
    const e: Errors = {};
    if (!worker) e.worker = lt('lb.leave.needWorker');
    if (kind === 'other' && !reason.trim()) e.reason = lt('lb.leave.needReason');
    setErrors(e);
    if (Object.keys(e).length) { form.focusFirstError(e); if (e.worker) toast.error(e.worker); return; }
    try {
      const id = uuid();
      const n = Math.max(1, Math.min(366, Number(days) || 1));
      enqueue('save_leave', { id, project_id: project.id, worker_id: worker!, leave_type: kind, from_date: from, to_date: addTo(from, n), reason: reason.trim() || undefined },
        { entityType: 'worker_leave', entityId: id, label: `Leave ${name(worker!)}` });
      haptic('confirm'); toast.success(lt('lb.leave.saved'));
      setWorker(null); setReason(''); setDays('1');
    } catch (err) { showError(err); }
  };

  return (
    <Screen form={form} gap={space[4]} footer={editable ? <ActionBar primary={{ title: lt('lb.leave.save'), variant: 'hero', icon: 'calendar-alert', onPress: save }} /> : null}>
      <Stack.Screen options={{ title: lt('lb.leave') }} />
      {editable ? (
        <Card>
          <Picker label={lt('lb.leave.worker')} value={worker} onChange={setWorker} error={errors.worker} name="worker"
            options={d.roster.map((w) => ({ id: w.id, label: w.full_name, code: w.badge_no ?? undefined, sub: w.trade_name ?? undefined }))} />
          <ChipGroup<LeaveType> label={lt('lb.leave.kind')} value={kind} onChange={setKind}
            options={(['sick', 'annual', 'unpaid', 'other'] as LeaveType[]).map((k) => ({ value: k, label: lt(`lb.leave.${k}` as const) }))} />
          <ChipGroup<string> label={lt('lb.leave.from')} scroll value={from} onChange={setFrom}
            options={[-2, -1, 0, 1, 2, 3, 7].map((k) => ({ value: shift(k), label: shift(k).slice(5) }))} />
          <Field label={lt('lb.leave.days')} value={days} onChangeText={setDays} keyboardType="number-pad" name="days" />
          <Field label={lt('lb.leave.reason')} value={reason} onChangeText={setReason} optional={kind !== 'other'} error={errors.reason} name="reason" />
        </Card>
      ) : null}
      <Section title={lt('lb.leave')}>
        {d.leave.length ? <Card flush>{d.leave.map((l) => (
          <ListRow key={l.id} id={l.id} title={name(l.worker_id)} subtitle={`${lt(`lb.leave.${l.leave_type}` as const)} · ${l.from_date} → ${l.to_date}`}
            meta={`${l.number} · ${lt('lb.leave.days.n', { n: l.days })}`} icon="calendar-alert" iconTone={TONE[l.status]}
            chip={{ label: lt(`lb.leave.status.${l.status}` as const), tone: TONE[l.status] }} sync={(l as WorkerLeave & { _pending?: string })._pending ? 'pending' : null} />
        ))}</Card> : <EmptyState compact icon="calendar-alert" title={lt('lb.leave.none')} body={lt('lb.leave.none.body')} />}
      </Section>
    </Screen>
  );
}

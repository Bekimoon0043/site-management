// Record (or correct / approve) a crew time card on a shared phone, offline. Pick the crew, tap the workers
// present, full or half day and overtime, the task worked on; a crew photo and the phone's location are attached.
// Ghost-worker checks run here from the roster copy and again on the server: only active, inducted workers with
// valid certificates, and nobody twice on the same day.
import React, { useEffect, useMemo, useState } from 'react';
import { View } from 'react-native';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import * as Location from 'expo-location';
import { useData, useSession } from '../../lib/app';
import { get, list } from '../../lib/db';
import { isoDate, today } from '../../lib/format';
import { useLocale } from '../../lib/i18n';
import { personName } from '../../lib/queries';
import { enqueue, uuid } from '../../lib/sync';
import type { ScheduleTask } from '../../lib/contract-schedule';
import {
  canWorkforce, rosterStatus, type Crew, type CrewMember, type RosterWorker, type SiteStatus, type TimeCard, type TimeCardLine,
} from '../../lib/contract-workforce';
import { wt } from '../../lib/workforce-i18n';
import { space } from '../../theme';
import {
  ActionBar, Banner, Card, ChipGroup, Field, InfoRow, ListRow, PhotoStrip, Picker, ReasonSheet, Screen, SearchInput, Section, Text,
  haptic, showError, toast, useForm, useUnsavedGuard, type BarAction,
} from '../../components/ui';

type Sel = Record<string, { day: '1' | '0.5'; ot: string }>;
type Gps = { lat: number; lng: number; acc: number | null } | null;

const dayOffset = (n: number) => { const d = new Date(); d.setDate(d.getDate() - n); return isoDate(d); };

export default function TimeCardScreen() {
  useLocale();
  const { profile, project } = useSession();
  const role = profile.role;
  const params = useLocalSearchParams<{ id?: string }>();
  const form = useForm();
  const existing = params.id ? get<TimeCard>('time_cards', params.id) : null;
  const [id] = useState(() => existing?.id ?? uuid());
  const [crewId, setCrewId] = useState<string | null>(existing?.crew_id ?? null);
  const [date, setDate] = useState(existing?.work_date ?? today());
  const [taskId, setTaskId] = useState<string | null>(existing?.task_id ?? null);
  const [note, setNote] = useState(existing?.note ?? '');
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<Sel>(() => {
    if (!existing) return {};
    const s: Sel = {};
    for (const l of list<TimeCardLine>('time_card_lines', { parent: existing.id })) s[l.worker_id] = { day: Number(l.day_value) === 0.5 ? '0.5' : '1', ot: Number(l.ot_hours) ? String(Number(l.ot_hours)) : '' };
    return s;
  });
  const [gps, setGps] = useState<Gps | 'none' | 'taking'>('taking');
  const [returning, setReturning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const d = useData(() => {
    const roster = list<RosterWorker>('v_worker_roster', { project: project.id })
      .sort((a, b) => a.full_name.localeCompare(b.full_name));
    const crews = list<Crew>('crews', { project: project.id }).filter((c) => c.is_active).sort((a, b) => a.name.localeCompare(b.name));
    const members = list<CrewMember>('crew_members', { project: project.id });
    const tasks = list<ScheduleTask>('schedule_tasks', { project: project.id })
      .filter((t) => !t.is_summary && !t.deleted_at && t.source_state !== 'removed_in_source' && !t.actual_finish)
      .sort((a, b) => a.sort_order - b.sort_order);
    const cards = list<TimeCard>('time_cards', { project: project.id }).filter((c) => c.work_date === date && c.id !== id);
    const busy = new Map<string, string>();
    for (const c of cards) for (const l of list<TimeCardLine>('time_card_lines', { parent: c.id })) busy.set(l.worker_id, c.number);
    return { roster, crews, members, tasks, busy };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, date, id]);

  const card = params.id ? get<TimeCard>('time_cards', params.id) : null;
  const mine = !card || card.recorded_by === profile.id || ['office_engineer', 'coordinator', 'manager', 'admin'].includes(role);
  const editable = canWorkforce(role, 'timecard.record') && (!card || (card.status !== 'approved' && mine));
  const canApprove = !!card && card.status === 'submitted' && canWorkforce(role, 'timecard.approve') && (card.recorded_by !== profile.id || role === 'admin');
  const disable = useUnsavedGuard(editable && Object.keys(sel).length > 0 && !card, { what: 'time card' });

  // Location at capture (shown so the recorder knows it was taken; the server flags cards off the site boundary).
  useEffect(() => {
    if (!editable) return;
    let live = true;
    (async () => {
      try {
        const perm = await Location.requestForegroundPermissionsAsync();
        if (!perm.granted) { if (live) setGps('none'); return; }
        const pos = await Promise.race([
          Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
          new Promise<null>((r) => setTimeout(() => r(null), 15000)),
        ]) ?? await Location.getLastKnownPositionAsync();
        if (live) setGps(pos ? { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy ?? null } : 'none');
      } catch { if (live) setGps('none'); }
    })();
    return () => { live = false; };
  }, [editable]);

  const crewMembers = useMemo(() => new Set(d.members.filter((m) => m.crew_id === crewId).map((m) => m.worker_id)), [d.members, crewId]);
  const statusOf = (w: RosterWorker): SiteStatus => rosterStatus(w, date);
  const blockedWhy = (w: RosterWorker): string | null => {
    const s = statusOf(w);
    if (s !== 'allowed') return wt(`wf.status.${s}` as const);
    const other = d.busy.get(w.id);
    return other ? wt('wf.onOther', { c: other }) : null;
  };

  const pickCrew = (cid: string | null) => {
    setCrewId(cid);
    const crew = cid ? d.crews.find((c) => c.id === cid) : null;
    if (crew?.default_task_id && !taskId) setTaskId(crew.default_task_id);
    if (!cid || card) return;
    // Pre-tick the crew's members who may work today; the recorder unticks anyone absent.
    const next: Sel = {};
    for (const m of d.members.filter((x) => x.crew_id === cid)) {
      const w = d.roster.find((r) => r.id === m.worker_id);
      if (w && !blockedWhy(w)) next[w.id] = { day: '1', ot: '' };
    }
    setSel(next);
  };

  const toggle = (wid: string) => {
    const w = d.roster.find((r) => r.id === wid);
    if (!w || !editable) return;
    if (sel[wid]) { const { [wid]: _, ...rest } = sel; setSel(rest); return; }
    const why = blockedWhy(w);
    if (why) { haptic('reject'); toast.error(`${w.full_name}: ${why}`); return; }
    haptic('toggleOn');
    setSel({ ...sel, [wid]: { day: '1', ot: '' } });
  };

  const norm = q.trim().toLowerCase();
  const shown = d.roster.filter((w) => !norm || w.full_name.toLowerCase().includes(norm) || (w.badge_no ?? '').toLowerCase().includes(norm));
  const inCrew = shown.filter((w) => crewMembers.has(w.id) || sel[w.id]);
  const others = norm ? shown.filter((w) => !crewMembers.has(w.id) && !sel[w.id]) : [];
  const picked = Object.entries(sel);
  const manDays = picked.reduce((s, [, v]) => s + Number(v.day), 0);
  const ot = picked.reduce((s, [, v]) => s + (Number(v.ot) || 0), 0);

  const save = () => {
    setError(null);
    if (!picked.length) { setError(wt('wf.need.workers')); haptic('reject'); return; }
    if (date > today() || date < dayOffset(7)) { setError(wt('wf.need.date')); return; }
    const bad = picked.map(([wid]) => d.roster.find((r) => r.id === wid)).filter((w): w is RosterWorker => !!w && !!blockedWhy(w));
    if (bad.length) { setError(bad.map((w) => `${w.full_name}: ${blockedWhy(w)}`).join('\n')); haptic('reject'); return; }
    try {
      const g = gps && typeof gps === 'object' ? gps : null;
      enqueue('save_time_card', {
        id, project_id: project.id, crew_id: crewId, work_date: date, task_id: taskId, note: note.trim() || undefined,
        ...(g ? { gps_lat: g.lat, gps_lng: g.lng, gps_accuracy_m: g.acc ?? undefined } : {}), captured_at: new Date().toISOString(),
        lines: picked.map(([wid, v]) => ({ worker_id: wid, day_value: v.day === '0.5' ? 0.5 : 1, ot_hours: Math.min(12, Math.max(0, Number(v.ot) || 0)) })),
      }, { entityType: 'time_card', entityId: id, label: `Time card · ${picked.length} workers` });
      haptic('confirm');
      toast.success(wt('wf.saved', { n: picked.length, d: manDays }));
      disable(); router.back();
    } catch (e) { showError(e); }
  };

  const act = (action: 'approve' | 'return', comment?: string) => {
    if (!card) return;
    try {
      enqueue('time_card_action', { time_card_id: card.id, action, comment }, { entityType: 'time_card', entityId: card.id, label: `${card.number} ${action}` });
      haptic('confirm'); toast.success(wt(action === 'approve' ? 'wf.approved' : 'wf.returnedToast'));
      router.back();
    } catch (e) { showError(e); }
  };

  const workerRow = (w: RosterWorker) => {
    const s = sel[w.id];
    const why = s ? null : blockedWhy(w);
    return (
      <View key={w.id}>
        <ListRow id={w.id} title={w.full_name} subtitle={[w.badge_no, w.trade_name].filter(Boolean).join(' · ') || null}
          icon={s ? 'checkbox-marked-circle' : 'checkbox-blank-circle-outline'} iconTone={s ? 'success' : why ? 'danger' : 'neutral'}
          chip={why ? { label: why, tone: 'danger' } : s ? { label: s.day === '1' ? wt('wf.full') : wt('wf.half'), tone: 'success' } : null}
          onPress={editable ? toggle : undefined} />
        {s && editable ? (
          <View style={{ paddingHorizontal: space[4], paddingBottom: space[2], gap: space[1] }}>
            <ChipGroup<'1' | '0.5'> value={s.day} onChange={(v) => setSel({ ...sel, [w.id]: { ...s, day: v } })}
              options={[{ value: '1', label: wt('wf.full') }, { value: '0.5', label: wt('wf.half') }]} />
            <ChipGroup<string> label={wt('wf.ot')} scroll value={s.ot || '0'} onChange={(v) => setSel({ ...sel, [w.id]: { ...s, ot: v === '0' ? '' : v } })}
              options={['0', '1', '2', '3', '4', '6'].map((h) => ({ value: h, label: `${h} h` }))} />
          </View>
        ) : null}
      </View>
    );
  };

  const primary: BarAction = canApprove
    ? { title: wt('wf.approve'), variant: 'hero', icon: 'check-decagram-outline', onPress: () => act('approve') }
    : { title: card?.status === 'returned' ? wt('wf.resubmit') : wt('wf.save'), variant: 'hero', icon: 'account-multiple-check-outline', onPress: save,
      disabled: !editable };
  const gpsText = gps === 'taking' ? wt('wf.gps.taking') : gps === 'none' || !gps ? wt('wf.gps.none') : wt('wf.gps.ok', { m: Math.round(gps.acc ?? 0) });

  return (
    <Screen form={form} footer={(editable || canApprove) ? (
      <ActionBar summary={wt('wf.summary', { n: picked.length, d: manDays }) + (ot ? ` · OT ${ot} h` : '')} primary={primary}
        secondary={canApprove ? { title: wt('wf.return'), variant: 'outline', icon: 'undo-variant', onPress: () => setReturning(true) } : null} />
    ) : null}>
      <Stack.Screen options={{ title: card ? `${card.number} · ${card.work_date}` : wt('wf.new') }} />
      {card?.status === 'returned' && card.return_comment ? <Banner tone="danger" title={wt('wf.returned.banner', { c: card.return_comment })} /> : null}
      {card?.status === 'approved' ? <Banner tone="success" title={wt('wf.status.approved')} text={wt('wf.locked')} /> : null}
      {card && !mine ? <Banner tone="info" text={wt('wf.notMine')} /> : null}
      {card?.gps_outside ? <Banner tone="warning" icon="map-marker-alert-outline" title={wt('wf.outside')} /> : null}
      {error ? <Banner tone="danger" title={error} /> : null}
      <Card>
        <Picker label={wt('wf.crew')} value={crewId} onChange={pickCrew} allowClear optional disabled={!editable} recentKey="wf-crew"
          options={d.crews.map((c) => ({ id: c.id, label: c.name, sub: `${d.members.filter((m) => m.crew_id === c.id).length} ${wt('wf.crew.members').toLowerCase()}` }))} />
        {editable ? (
          <ChipGroup<string> label={wt('wf.date')} scroll value={date} onChange={setDate}
            options={[0, 1, 2, 3, 4, 5, 6].map((n) => ({ value: dayOffset(n), label: n === 0 ? wt('wf.date.today') : n === 1 ? wt('wf.date.yesterday') : dayOffset(n).slice(5) }))} />
        ) : <InfoRow label={wt('wf.date')} value={date} />}
        <Picker label={wt('wf.task')} value={taskId} onChange={setTaskId} allowClear optional disabled={!editable} recentKey="wf-task" placeholder={wt('wf.task.ph')}
          options={d.tasks.map((t) => ({ id: t.id, label: t.name, code: t.wbs ?? undefined, sub: t.wbs ?? undefined }))} />
      </Card>
      <Section title={`${wt('wf.workers')} · ${picked.length}`}>
        <SearchInput value={q} onChangeText={setQ} onClear={() => setQ('')} placeholder={wt('wf.search')} />
        {inCrew.length || others.length ? (
          <Card flush>{inCrew.map(workerRow)}{others.map(workerRow)}</Card>
        ) : (
          <Text tone="muted" variant="bodySm">{d.roster.length ? wt('wf.search') : wt('wf.noRoster.body')}</Text>
        )}
      </Section>
      <Card>
        <Field label={wt('wf.note')} optional value={note} onChangeText={setNote} multiline editable={editable} />
        {editable ? <InfoRow label={wt('wf.gps')} value={gpsText} /> : card?.gps_lat != null ? <InfoRow label={wt('wf.gps')} value={`${card.gps_lat.toFixed(5)}, ${card.gps_lng?.toFixed(5)}`} /> : null}
        {card ? <InfoRow label={wt('wf.by')} value={personName(card.recorded_by)} /> : null}
      </Card>
      <PhotoStrip projectId={project.id} entityType="time_card" entityId={id} label={wt('wf.photo')} canAdd={editable} />
      <ReasonSheet visible={returning} onClose={() => setReturning(false)} title={wt('wf.return')} subtitle={wt('wf.return.reason')}
        reasons={[wt('wf.r.workers'), wt('wf.r.hours'), wt('wf.r.task'), wt('wf.r.gate')]} confirmLabel={wt('wf.return')} variant="danger"
        onConfirm={(r) => { setReturning(false); act('return', r); }} />
    </Screen>
  );
}

// Plan a crew's roster for a day (offline): who the crew expects and any overtime approved in advance.
// The office compares it with the time cards and gate checks (Labour admin → Roster vs actual on the web).
// Workers on approved leave or not allowed on site cannot be planned; the server checks again.
import React, { useMemo, useState } from 'react';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { list } from '../../lib/db';
import { isoDate, today } from '../../lib/format';
import { useLocale } from '../../lib/i18n';
import { enqueue, uuid } from '../../lib/sync';
import { rosterStatus, type Crew, type CrewMember, type RosterWorker } from '../../lib/contract-workforce';
import { canLabour, type CrewRoster, type CrewRosterLine, type WorkerLeave } from '../../lib/contract-labour';
import { lt } from '../../lib/labour-i18n';
import { wt } from '../../lib/workforce-i18n';
import {
  ActionBar, Card, ChipGroup, EmptyState, ListRow, Picker, Screen, SearchInput, Section, haptic, showError, toast,
} from '../../components/ui';

const ahead = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return isoDate(d); };

export default function RosterScreen() {
  useLocale();
  const { profile, project } = useSession();
  const params = useLocalSearchParams<{ crew?: string; date?: string }>();
  const [crewId, setCrewId] = useState<string | null>(params.crew ?? null);
  const [day, setDay] = useState(params.date ?? ahead(1));
  const [q, setQ] = useState('');
  const d = useData(() => ({
    crews: list<Crew>('crews', { project: project.id }).filter((c) => c.is_active).sort((a, b) => a.name.localeCompare(b.name)),
    members: list<CrewMember>('crew_members', { project: project.id }),
    roster: list<RosterWorker>('v_worker_roster', { project: project.id }).sort((a, b) => a.full_name.localeCompare(b.full_name)),
    rosters: list<CrewRoster>('crew_rosters', { project: project.id }),
    lines: list<CrewRosterLine>('crew_roster_lines', { project: project.id }),
    leave: list<WorkerLeave>('worker_leave', { project: project.id }).filter((l) => l.status === 'approved'),
  }), [project.id]);
  const existing = d.rosters.find((r) => r.crew_id === crewId && r.work_date === day) ?? null;
  const onLeave = (w: string) => d.leave.some((l) => l.worker_id === w && l.from_date <= day && l.to_date >= day);
  const plannedElsewhere = (w: string) => d.lines.some((l) => l.worker_id === w && l.work_date === day && l.roster_id !== existing?.id);
  const initial = useMemo(() => {
    if (existing) return Object.fromEntries(d.lines.filter((l) => l.roster_id === existing.id).map((l) => [l.worker_id, Number(l.planned_ot_hours) ? String(Number(l.planned_ot_hours)) : '0']));
    return Object.fromEntries(d.members.filter((m) => m.crew_id === crewId)
      .filter((m) => { const w = d.roster.find((x) => x.id === m.worker_id); return w && rosterStatus(w, day) === 'allowed' && !onLeave(w.id) && !plannedElsewhere(w.id); })
      .map((m) => [m.worker_id, '0']));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [crewId, day, existing?.id, d]);
  const [sel, setSel] = useState<Record<string, string> | null>(null);
  const picked = sel ?? initial;
  const key = `${crewId}|${day}`;
  const [selKey, setSelKey] = useState(key);
  if (selKey !== key) { setSelKey(key); setSel(null); }

  const inCrew = new Set(d.members.filter((m) => m.crew_id === crewId).map((m) => m.worker_id));
  const norm = q.trim().toLowerCase();
  const shown = d.roster.filter((w) => w.status === 'active' || picked[w.id] !== undefined)
    .filter((w) => inCrew.has(w.id) || picked[w.id] !== undefined || (norm && (w.full_name.toLowerCase().includes(norm) || (w.badge_no ?? '').toLowerCase().includes(norm))))
    .sort((a, b) => Number(inCrew.has(b.id)) - Number(inCrew.has(a.id)) || a.full_name.localeCompare(b.full_name));
  const n = Object.keys(picked).length;
  const editable = canLabour(profile.role, 'roster.plan');

  const save = () => {
    if (!crewId) { toast.error(lt('lb.roster.needCrew')); return; }
    try {
      const id = existing?.id ?? uuid();
      enqueue('save_roster', { id, project_id: project.id, crew_id: crewId, work_date: day,
        lines: Object.entries(picked).map(([worker_id, ot]) => ({ worker_id, planned_ot_hours: Number(ot || 0) })) },
        { entityType: 'crew_roster', entityId: id, label: `Roster ${d.crews.find((c) => c.id === crewId)?.name ?? ''} ${day}` });
      haptic('confirm'); toast.success(lt('lb.roster.saved'));
      router.back();
    } catch (err) { showError(err); }
  };

  if (!d.crews.length) {
    return (
      <Screen>
        <Stack.Screen options={{ title: lt('lb.roster') }} />
        <EmptyState icon="account-group-outline" title={lt('lb.roster.none')} body={lt('lb.roster.none.body')} />
      </Screen>
    );
  }

  return (
    <Screen footer={editable && crewId ? <ActionBar summary={lt('lb.roster.planned', { n })}
      primary={{ title: lt('lb.roster.save'), variant: 'hero', icon: 'calendar-check-outline', onPress: save }} /> : null}>
      <Stack.Screen options={{ title: lt('lb.roster') }} />
      <Card>
        <Picker label={wt('wf.crew')} value={crewId} onChange={setCrewId} recentKey="wf-crew" disabled={!editable}
          options={d.crews.map((c) => {
            const r = d.rosters.find((x) => x.crew_id === c.id && x.work_date === day);
            return { id: c.id, label: c.name, sub: r ? lt('lb.roster.planned', { n: r.workers }) : lt('lb.roster.notPlanned') };
          })} />
        <ChipGroup<string> label={lt('lb.roster.day')} scroll value={day} onChange={setDay}
          options={[0, 1, 2, 3, 4, 5, 6].map((k) => ({ value: ahead(k), label: k === 0 ? wt('wf.date.today') : k === 1 ? lt('lb.roster.tomorrow') : ahead(k).slice(5) }))} />
      </Card>
      {crewId ? (
        <Section title={`${wt('wf.workers')} · ${n}`}>
          <SearchInput value={q} onChangeText={setQ} onClear={() => setQ('')} placeholder={wt('wf.search')} />
          <Card flush>
            {shown.slice(0, 200).map((w) => {
              const on = picked[w.id] !== undefined;
              const leave = onLeave(w.id);
              const blocked = !on && (leave || rosterStatus(w, day) !== 'allowed' || plannedElsewhere(w.id));
              return (
                <React.Fragment key={w.id}>
                  <ListRow id={w.id} title={w.full_name}
                    subtitle={[w.badge_no, w.trade_name].filter(Boolean).join(' · ') || null}
                    meta={leave ? lt('lb.roster.onLeave') : rosterStatus(w, day) !== 'allowed' ? lt('lb.roster.notAllowed') : null}
                    icon={on ? 'checkbox-marked-circle' : 'checkbox-blank-circle-outline'} iconTone={on ? 'success' : blocked ? 'danger' : 'neutral'}
                    onPress={editable && !blocked ? (wid) => { haptic(on ? 'toggleOff' : 'toggleOn'); const s = { ...picked }; if (on) delete s[wid]; else s[wid] = '0'; setSel(s); } : undefined} />
                  {on && editable ? (
                    <ChipGroup<string> label={lt('lb.roster.ot')} scroll value={picked[w.id] || '0'} onChange={(v) => setSel({ ...picked, [w.id]: v })}
                      options={['0', '1', '2', '3', '4'].map((h) => ({ value: h, label: `${h} h` }))} style={{ paddingHorizontal: 16, paddingBottom: 8 }} />
                  ) : null}
                </React.Fragment>
              );
            })}
          </Card>
        </Section>
      ) : null}
    </Screen>
  );
}

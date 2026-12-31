// Crew time cards hub (offline): today's cards, returned cards to correct, cards to approve, crews.
// A card is recorded on one shared phone for the whole crew and goes to payroll after approval.
import React from 'react';
import { Stack, router, type Href } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { list } from '../../lib/db';
import { today } from '../../lib/format';
import { useLocale } from '../../lib/i18n';
import { personName } from '../../lib/queries';
import { canWorkforce, type Crew, type CrewMember, type RosterWorker, type TimeCard, type TimeCardStatus } from '../../lib/contract-workforce';
import { wt } from '../../lib/workforce-i18n';
import { lt } from '../../lib/labour-i18n';
import { canLabour } from '../../lib/contract-labour';
import { space } from '../../theme';
import { Card, EmptyState, Grid, HeroAction, KpiTile, ListRow, Screen, Section } from '../../components/ui';
import type { Tone } from '../../theme/tokens';

const TC_TONE: Record<TimeCardStatus, Tone> = { submitted: 'warning', approved: 'success', returned: 'danger' };

export default function CrewTimeCards() {
  useLocale();
  const { profile, project } = useSession();
  const role = profile.role;
  const d = useData(() => {
    const cards = list<TimeCard>('time_cards', { project: project.id }).sort((a, b) => b.work_date.localeCompare(a.work_date) || b.updated_at.localeCompare(a.updated_at));
    const crews = list<Crew>('crews', { project: project.id }).filter((c) => c.is_active).sort((a, b) => a.name.localeCompare(b.name));
    const members = list<CrewMember>('crew_members', { project: project.id });
    const roster = list<RosterWorker>('v_worker_roster', { project: project.id });
    return {
      cards, crews, roster: roster.length,
      size: (id: string) => members.filter((m) => m.crew_id === id).length,
      crewName: (id: string | null) => (id ? crews.find((c) => c.id === id)?.name ?? wt('wf.crew') : wt('wf.crew.none')),
    };
  }, [project.id]);
  const t0 = today();
  const todays = d.cards.filter((c) => c.work_date === t0);
  const returned = d.cards.filter((c) => c.status === 'returned' && c.recorded_by === profile.id);
  const toApprove = canWorkforce(role, 'timecard.approve') ? d.cards.filter((c) => c.status === 'submitted' && c.recorded_by !== profile.id) : [];
  const recent = d.cards.filter((c) => c.work_date !== t0).slice(0, 15);
  const workersToday = todays.reduce((s, c) => s + c.workers, 0);
  const manDays = todays.reduce((s, c) => s + Number(c.man_days), 0);

  const row = (c: TimeCard & { _pending?: string }) => (
    <ListRow key={c.id} id={c.id} title={`${d.crewName(c.crew_id)} · ${c.work_date}`}
      subtitle={`${c.number} · ${wt('wf.summary', { n: c.workers, d: Number(c.man_days) })}${Number(c.ot_hours) ? ` · OT ${Number(c.ot_hours)} h` : ''}`}
      meta={c.status === 'returned' ? c.return_comment : c.gps_outside ? wt('wf.outside') : personName(c.recorded_by)}
      icon="account-clock-outline" iconTone={c.gps_outside ? 'danger' : TC_TONE[c.status]}
      chip={{ label: wt(`wf.status.${c.status}` as const), tone: TC_TONE[c.status] }} sync={c._pending ? 'pending' : null}
      chevron onPress={(id) => router.push(`/crew/card?id=${id}` as Href)} />
  );

  return (
    <Screen gap={space[4]}>
      <Stack.Screen options={{ title: wt('wf.title') }} />
      {canWorkforce(role, 'timecard.record') ? (
        <HeroAction icon="account-multiple-check-outline" label={wt('wf.new')} hint={wt('wf.hint')} onPress={() => router.push('/crew/card' as Href)} />
      ) : null}
      <Grid columns={2}>
        <KpiTile label={wt('wf.today')} value={todays.length} sub={wt('wf.summary', { n: workersToday, d: manDays })} zeroIsGood={false} />
        <KpiTile label={wt('wf.toApprove')} value={toApprove.length} tone={toApprove.length ? 'warning' : 'neutral'} />
      </Grid>
      {!d.roster ? <EmptyState compact icon="account-search-outline" title={wt('wf.noRoster')} body={wt('wf.noRoster.body')} /> : null}
      {returned.length ? <Section title={wt('wf.returned')}><Card flush>{returned.map(row)}</Card></Section> : null}
      {toApprove.length ? <Section title={wt('wf.toApprove')}><Card flush>{toApprove.map(row)}</Card></Section> : null}
      <Section title={wt('wf.today')}>
        {todays.length ? <Card flush>{todays.map(row)}</Card>
          : <EmptyState compact icon="account-clock-outline" title={wt('wf.none')} body={wt('wf.none.body')} />}
      </Section>
      {canLabour(role, 'roster.plan') ? (
        <Card flush>
          <ListRow id="roster" title={lt('lb.roster')} subtitle={lt('lb.roster.hint')} icon="calendar-check-outline" chevron onPress={() => router.push('/crew/roster' as Href)} />
          <ListRow id="leave" title={lt('lb.leave')} subtitle={lt('lb.leave.hint')} icon="calendar-alert" chevron onPress={() => router.push('/crew/leave' as Href)} />
        </Card>
      ) : null}
      <Section title={wt('wf.crews')} action={canWorkforce(role, 'timecard.record') ? wt('wf.crew.new') : undefined} onAction={() => router.push('/crew/crew' as Href)}>
        {d.crews.length ? <Card flush>{d.crews.map((c) => (
          <ListRow key={c.id} id={c.id} title={c.name} subtitle={`${d.size(c.id)} ${wt('wf.crew.members').toLowerCase()}`} icon="account-group-outline"
            chevron onPress={(id) => router.push(`/crew/crew?id=${id}` as Href)} />
        ))}</Card> : null}
      </Section>
      {recent.length ? <Section title={wt('wf.recent')}><Card flush>{recent.map(row)}</Card></Section> : null}
    </Screen>
  );
}

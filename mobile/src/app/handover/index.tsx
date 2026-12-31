// Commissioning, handover and warranty (spec M30), offline: systems register with their test state, handover packs
// per block with checklist progress, and warranty claims (overdue in red). Editors record tests, tick checklist
// items and log claims through the outbox; registering systems and signing off a handover stay on the web.
import React, { useState } from 'react';
import { Stack, router, type Href } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { get, list } from '../../lib/db';
import { useLocale } from '../../lib/i18n';
import { fmtDate } from '../../lib/format';
import type { Block, Level, Zone } from '../../lib/contract';
import {
  HANDOVER_EDIT_ROLES, type CommissioningSystem, type CommissioningTest, type HandoverPack, type SystemStatus, type WarrantyClaim,
} from '../../lib/contract-handover';
import { HO_TABLES, type PackItemRow } from '../../lib/optimistic-handover';
import { ht, htCat, htClaim, htPack, htSys } from '../../lib/handover-i18n';
import { space, type Tone } from '../../theme';
import { ActionBar, Card, EmptyState, Grid, KpiTile, ListRow, Screen, Section, Segmented } from '../../components/ui';

type Tab = 'systems' | 'packs' | 'claims';
type Loc = { block_id: string | null; level_id: string | null; zone_id?: string | null; location_text?: string | null };
export const hoLoc = (x: Loc) => [get<Block>('blocks', x.block_id)?.name, get<Level>('levels', x.level_id)?.name,
  x.zone_id ? get<Zone>('zones', x.zone_id)?.name : null, x.location_text].filter(Boolean).join(' · ') || '—';
export const sysTone = (s: SystemStatus): Tone => s === 'handed_over' || s === 'commissioned' ? 'success' : s === 'tested' ? 'info' : s === 'testing' ? 'warning' : 'neutral';
export const claimOpen = (c: WarrantyClaim) => ['reported', 'acknowledged', 'in_repair', 'repaired'].includes(c.status);
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
/** is_overdue from the view, recomputed for rows written offline. */
export const claimOverdue = (c: WarrantyClaim) => c.is_overdue
  || (['reported', 'acknowledged', 'in_repair'].includes(c.status) && c.repair_due < today()) || (c.status === 'reported' && c.response_due < today());

export default function HandoverHome() {
  useLocale();
  const { profile, project } = useSession();
  const [tab, setTab] = useState<Tab>('systems');
  const canEdit = HANDOVER_EDIT_ROLES.includes(profile.role);
  const d = useData(() => {
    const systems = list<CommissioningSystem>(HO_TABLES.systems, { project: project.id }).sort((a, b) => a.number.localeCompare(b.number));
    const tests = list<CommissioningTest>(HO_TABLES.tests, { project: project.id });
    const packs = list<HandoverPack>(HO_TABLES.packs, { project: project.id }).filter((p) => p.status !== 'cancelled').sort((a, b) => a.number.localeCompare(b.number));
    const items = list<PackItemRow>(HO_TABLES.items, { project: project.id });
    const claims = list<WarrantyClaim>(HO_TABLES.claims, { project: project.id })
      .sort((a, b) => Number(claimOpen(b)) - Number(claimOpen(a)) || Number(claimOverdue(b)) - Number(claimOverdue(a)) || b.created_at.localeCompare(a.created_at));
    const failedBySys = new Map<string, number>();
    // latest test per title per system
    const latest = new Map<string, CommissioningTest>();
    for (const t of [...tests].sort((a, b) => a.created_at.localeCompare(b.created_at))) latest.set(`${t.system_id}|${t.title.toLowerCase()}`, t);
    for (const t of latest.values()) if (t.result === 'failed') failedBySys.set(t.system_id, (failedBySys.get(t.system_id) ?? 0) + 1);
    const testsBySys = new Map<string, number>();
    for (const t of tests) testsBySys.set(t.system_id, (testsBySys.get(t.system_id) ?? 0) + 1);
    const progress = (p: HandoverPack) => {
      const its = items.filter((i) => i.pack_id === p.id);
      return { total: its.length, done: its.filter((i) => i.status !== 'pending').length };
    };
    return { systems, packs, claims, failedBySys, testsBySys, progress };
  }, [project.id]);

  const notComm = d.systems.filter((s) => s.status !== 'commissioned' && s.status !== 'handed_over').length;
  const failed = [...d.failedBySys.values()].reduce((a, b) => a + b, 0);
  const openClaims = d.claims.filter(claimOpen);
  const overdue = openClaims.filter(claimOverdue).length;

  return (
    <Screen gap={space[4]} footer={canEdit ? <ActionBar primary={{ title: ht('ho.logClaim'), icon: 'plus', variant: 'hero', onPress: () => router.push('/handover/claim-new' as Href) }} /> : undefined}>
      <Stack.Screen options={{ title: ht('ho.title') }} />
      <Grid columns={2}>
        <KpiTile label={ht('ho.notCommissioned')} value={notComm} onPress={() => setTab('systems')} />
        <KpiTile label={ht('ho.failed')} value={failed} tone={failed ? 'danger' : 'neutral'} onPress={() => setTab('systems')} />
        <KpiTile label={ht('ho.openPacks')} value={d.packs.filter((p) => p.status === 'open').length} onPress={() => setTab('packs')} />
        <KpiTile label={ht('ho.openClaims')} value={openClaims.length} tone={overdue ? 'danger' : openClaims.length ? 'warning' : 'neutral'}
          sub={overdue ? ht('ho.overdueClaims', { n: overdue }) : undefined} onPress={() => setTab('claims')} />
      </Grid>
      <Segmented<Tab> value={tab} onChange={setTab} accessibilityLabel={ht('ho.title')}
        options={[{ value: 'systems', label: ht('ho.systems') }, { value: 'packs', label: ht('ho.packs') }, { value: 'claims', label: ht('ho.claims') }]} />
      {tab === 'systems' ? (
        <Section title={ht('ho.systems')}>
          {d.systems.length ? <Card flush>{d.systems.map((s) => {
            const f = d.failedBySys.get(s.id) ?? 0;
            return (
              <ListRow key={s.id} id={s.id} title={`${s.number} · ${s.name}`} subtitle={`${htCat(s.category)} · ${hoLoc(s)}`}
                meta={f ? `${ht('ho.failed')}: ${f}` : `${ht('ho.tests')}: ${d.testsBySys.get(s.id) ?? 0}`}
                icon="cog-outline" iconTone={f ? 'danger' : 'primary'} stripe={f ? 'danger' : null}
                chip={{ label: htSys(s.status), tone: sysTone(s.status) }} sync={s._pending ? 'pending' : null}
                chevron onPress={(id) => router.push(`/handover/system?id=${id}` as Href)} />
            );
          })}</Card> : <EmptyState compact icon="cog-outline" title={ht('ho.none.systems')} body={ht('ho.none.systems.body')} />}
        </Section>
      ) : null}
      {tab === 'packs' ? (
        <Section title={ht('ho.packs')}>
          {d.packs.length ? <Card flush>{d.packs.map((p) => {
            const pr = d.progress(p);
            return (
              <ListRow key={p.id} id={p.id} title={`${p.number} · ${p.title}`} subtitle={hoLoc({ ...p, location_text: p.area_text })}
                meta={p.status === 'handed_over' ? `${ht('ho.handedOver')} ${fmtDate(p.handed_over_on)}` : `${ht('ho.checklist')}: ${pr.done}/${pr.total}`}
                icon="clipboard-check-outline" chip={{ label: htPack(p.status), tone: p.status === 'handed_over' ? 'success' : 'info' }}
                qty={p.status === 'open' && pr.total ? `${Math.round((pr.done / pr.total) * 100)}%` : null}
                chevron onPress={(id) => router.push(`/handover/pack?id=${id}` as Href)} />
            );
          })}</Card> : <EmptyState compact icon="package-variant" title={ht('ho.none.packs')} body={ht('ho.none.packs.body')} />}
        </Section>
      ) : null}
      {tab === 'claims' ? (
        <Section title={ht('ho.claims')}>
          {d.claims.length ? <Card flush>{d.claims.map((c) => {
            const late = claimOpen(c) && claimOverdue(c);
            return (
              <ListRow key={c.id} id={c.id} title={`${c.number} · ${c.defect}`}
                subtitle={`${c.system_id ? `${get<CommissioningSystem>(HO_TABLES.systems, c.system_id)?.name ?? ''} · ` : ''}${hoLoc(c)}`}
                meta={`${ht('ho.repairDue')} ${fmtDate(c.repair_due)}${c.priority === 'urgent' ? ` · ${ht('ho.urgent')}` : ''}`}
                icon="hammer-wrench" iconTone={late ? 'danger' : c.priority === 'urgent' ? 'warning' : 'primary'} stripe={late ? 'danger' : null}
                chip={late ? { label: ht('ho.overdue'), tone: 'danger' } : { label: htClaim(c.status), tone: claimOpen(c) ? 'warning' : 'success' }}
                sync={c._pending ? 'pending' : null} chevron onPress={(id) => router.push(`/handover/claim?id=${id}` as Href)} />
            );
          })}</Card> : <EmptyState compact icon="hammer-wrench" title={ht('ho.none.claims')} body={ht('ho.none.claims.body')} />}
        </Section>
      ) : null}
    </Screen>
  );
}

// Site custody hub (offline): material the store issued to me, what I hold where, handovers to accept, entries held
// because they were more than in custody, and (engineers) use reported by others to verify. Spec M16.
import React from 'react';
import { Stack, router, type Href } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { get, list } from '../../lib/db';
import { personName, specLabel, specUom, elementLabel } from '../../lib/queries';
import { useLocale } from '../../lib/i18n';
import type { Block, Level, Zone } from '../../lib/contract';
import { CUSTODY_COUNTED, canCustody, type CustodyCase, type CustodyLine, type CustodyMove } from '../../lib/contract-custody';
import { ct } from '../../lib/custody-i18n';
import { space } from '../../theme';
import { Card, EmptyState, Grid, KpiTile, ListRow, Screen, Section } from '../../components/ui';

type Loc = { block_id: string | null; level_id: string | null; zone_id: string | null };
export const locText = (x: Loc) => [get<Block>('blocks', x.block_id)?.name, get<Level>('levels', x.level_id)?.name, get<Zone>('zones', x.zone_id)?.name]
  .filter(Boolean).join(' · ') || '—';
const fmt = (v: number) => String(Math.round(v * 1000) / 1000);

interface Bal extends Loc { key: string; spec: string; expected: number; pendingUse: number }

export default function CustodyHome() {
  useLocale();
  const { profile, project } = useSession();
  const me = profile.id;
  const d = useData(() => {
    const moves = list<CustodyMove>('custody_moves', { project: project.id });
    const lines = list<CustodyLine>('custody_lines', { project: project.id });
    const cases = list<CustodyCase>('custody_cases', { project: project.id }).filter((c) => c.status === 'open' && c.kind === 'shortage');
    const bal = new Map<string, Bal>();
    for (const m of moves) {
      if (m.holder_id !== me || !CUSTODY_COUNTED.includes(m.status)) continue;
      const key = [m.material_spec_id, m.block_id ?? '', m.level_id ?? '', m.zone_id ?? ''].join('|');
      const b = bal.get(key) ?? { key, spec: m.material_spec_id, block_id: m.block_id, level_id: m.level_id, zone_id: m.zone_id, expected: 0, pendingUse: 0 };
      b.expected += Number(m.qty);
      if (m.kind === 'use' && m.status === 'reported') b.pendingUse -= Number(m.qty);
      bal.set(key, b);
    }
    return {
      mine: [...bal.values()].filter((b) => Math.abs(b.expected) > 0.0005).sort((a, b) => specLabel(a.spec).localeCompare(specLabel(b.spec))),
      toAccept: lines.filter((l) => l.holder_id === me && l.issued_by !== me && ['in_transit', 'partly_received'].includes(l.status)),
      handovers: moves.filter((m) => m.kind === 'transfer_out' && m.status === 'in_transit' && m.to_holder_id === me),
      held: moves.filter((m) => m.status === 'held' && (m.holder_id === me || m.recorded_by === me)),
      toVerify: canCustody(profile.role, 'verify')
        ? moves.filter((m) => m.kind === 'use' && m.status === 'reported' && m.recorded_by !== me && m.holder_id !== me) : [],
      disputed: (b: Bal) => cases.filter((c) => c.holder_id === me && c.material_spec_id === b.spec && c.block_id === b.block_id && c.level_id === b.level_id
        && c.zone_id === b.zone_id).reduce((s, c) => s + Number(c.qty), 0),
    };
  }, [project.id, me, profile.role]);

  const go = (q: Record<string, string | null | undefined>) =>
    router.push(`/custody/entry?${Object.entries(q).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&')}` as Href);

  return (
    <Screen gap={space[4]}>
      <Stack.Screen options={{ title: ct('cu.title') }} />
      <Grid columns={2}>
        <KpiTile label={ct('cu.toAccept')} value={d.toAccept.length + d.handovers.length} tone={d.toAccept.length + d.handovers.length ? 'warning' : 'neutral'} />
        <KpiTile label={ct('cu.toVerify')} value={d.toVerify.length} tone={d.toVerify.length ? 'warning' : 'neutral'} />
      </Grid>
      {d.toAccept.length ? (
        <Section title={ct('cu.toAccept')}>
          <Card flush>{d.toAccept.map((l) => {
            const left = Number(l.issued_qty) - Number(l.accepted_qty) - Number(l.recalled_qty);
            return (
              <ListRow key={l.id} id={l.id} title={specLabel(l.material_spec_id)} subtitle={ct('cu.issued', { q: fmt(Number(l.issued_qty)), n: l.miv_number })}
                meta={`${elementLabel(l.element_id)} · ${locText(l)}`} icon="truck-check-outline" iconTone="warning"
                qty={fmt(left)} unit={specUom(l.material_spec_id)} sync={(l as { _pending?: string })._pending ? 'pending' : null}
                chevron onPress={(id) => go({ mode: 'accept', line: id })} />
            );
          })}</Card>
        </Section>) : null}
      {d.handovers.length ? (
        <Section title={ct('cu.handovers')}>
          <Card flush>{d.handovers.map((m) => (
            <ListRow key={m.id} id={m.id} title={specLabel(m.material_spec_id)} subtitle={ct('cu.from', { p: personName(m.holder_id) })} icon="swap-horizontal"
              qty={fmt(Number(m.declared_qty ?? -m.qty))} unit={specUom(m.material_spec_id)} chevron onPress={(id) => go({ mode: 'handover', move: id })} />
          ))}</Card>
        </Section>) : null}
      {d.held.length ? (
        <Section title={ct('cu.held')}>
          <Card flush>{d.held.map((m) => (
            <ListRow key={m.id} id={m.id} title={specLabel(m.material_spec_id)} subtitle={locText(m)} icon="alert-outline" iconTone="danger"
              qty={fmt(-Number(m.qty))} unit={specUom(m.material_spec_id)} chevron onPress={(id) => go({ mode: 'held', move: id })} />
          ))}</Card>
        </Section>) : null}
      <Section title={ct('cu.mine')}>
        {d.mine.length ? <Card flush>{d.mine.map((b) => {
          const disp = d.disputed(b);
          return (
            <ListRow key={b.key} id={b.key} title={specLabel(b.spec)} subtitle={locText(b)}
              meta={disp ? ct('cu.disputed', { n: fmt(disp) }) : b.pendingUse ? `${ct('cu.toVerify')}: ${fmt(b.pendingUse)}` : null}
              icon="package-variant-closed" iconTone={disp ? 'danger' : 'primary'} qty={fmt(b.expected)} unit={specUom(b.spec)}
              qtyTone={b.expected < 0 ? 'danger' : 'default'} chevron
              onPress={() => go({ mode: 'menu', spec: b.spec, block: b.block_id, level: b.level_id, zone: b.zone_id })} />
          );
        })}</Card> : <EmptyState compact icon="package-variant" title={ct('cu.none')} body={ct('cu.none.body')} />}
      </Section>
      {d.toVerify.length ? (
        <Section title={ct('cu.toVerify')}>
          <Card flush>{d.toVerify.map((m) => (
            <ListRow key={m.id} id={m.id} title={`${specLabel(m.material_spec_id)} · ${elementLabel(m.element_id)}`} subtitle={ct('cu.by', { p: personName(m.holder_id) })}
              icon="check-decagram-outline" iconTone="warning" qty={fmt(-Number(m.qty))} unit={specUom(m.material_spec_id)}
              chevron onPress={(id) => go({ mode: 'verify', move: id })} />
          ))}</Card>
        </Section>) : null}
    </Screen>
  );
}

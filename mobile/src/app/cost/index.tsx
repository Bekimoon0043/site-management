// Cost control summary (spec M23), read only, for price roles that open /cost-control on the web: budget (original /
// revised / pending), committed, actual, estimate to complete, forecast final cost and variance at completion, the
// variance split (price / quantity / productivity / waste / rework / other) and the same per top-level cost code.
import React, { useCallback, useEffect, useState } from 'react';
import { RefreshControl } from 'react-native';
import { Stack, router, type Href } from 'expo-router';
import { useSession, useSyncState } from '../../lib/app';
import { useLocale } from '../../lib/i18n';
import { fmtDateTime, fmtMoney } from '../../lib/format';
import { VARIANCE_PARTS } from '../../lib/contract-budget';
import { cachedCost, canSeeCost, refreshCost, type CostSummary, type Parts } from '../../lib/cost';
import { kt, ktPart, ktPartHint } from '../../lib/cost-i18n';
import { space } from '../../theme';
import { Banner, Card, EmptyState, Grid, InfoRow, KpiTile, ListRow, Screen, Section } from '../../components/ui';

const compact = (v: number) => {
  const a = Math.abs(v);
  const s = a >= 1e9 ? `${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `${(a / 1e6).toFixed(2)}M` : a >= 1e3 ? `${(a / 1e3).toFixed(1)}K` : a.toFixed(0);
  return `${v < 0 ? '−' : ''}${s}`;
};

/** Variance split rows; positive = overspent (danger), negative = saving (success). */
export function VarianceParts({ parts, currency }: { parts: Parts; currency: string }) {
  return <>{VARIANCE_PARTS.map((p) => (
    <InfoRow key={p} label={ktPart(p)} value={fmtMoney(parts[p], currency)} tone={parts[p] > 0.5 ? 'danger' : parts[p] < -0.5 ? 'success' : 'muted'} />
  ))}</>;
}

export function CostTotals({ d, currency }: {
  d: { original: number; revised: number; pending: number; committed: number; actual: number; etc: number; forecast: number; vac: number; earned: number };
  currency: string;
}) {
  return (
    <Card>
      <InfoRow label={kt('cc.original')} value={fmtMoney(d.original, currency)} />
      <InfoRow label={kt('cc.revised')} value={fmtMoney(d.revised, currency)} strong />
      <InfoRow label={kt('cc.pending')} value={fmtMoney(d.pending, currency)} tone={d.pending ? 'warning' : 'muted'} />
      <InfoRow label={kt('cc.committed')} value={fmtMoney(d.committed, currency)} />
      <InfoRow label={kt('cc.actual')} value={fmtMoney(d.actual, currency)} />
      <InfoRow label={kt('cc.earned')} value={fmtMoney(d.earned, currency)} />
      <InfoRow label={kt('cc.etc')} value={fmtMoney(d.etc, currency)} />
      <InfoRow label={kt('cc.forecast')} value={fmtMoney(d.forecast, currency)} strong />
      <InfoRow label={kt('cc.vac')} value={fmtMoney(d.vac, currency)} strong tone={d.vac < -0.5 ? 'danger' : d.vac > 0.5 ? 'success' : 'default'} />
    </Card>
  );
}

export default function CostHome() {
  useLocale();
  const { profile, project } = useSession();
  const sync = useSyncState();
  const allowed = canSeeCost(profile.role);
  const [d, setD] = useState<CostSummary | null>(() => (allowed ? cachedCost(project.id) : null));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const cur = project.currency || 'ETB';

  const load = useCallback(async () => {
    if (!allowed) return;
    setBusy(true);
    try { setD(await refreshCost(project.id)); setErr(null); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }, [project.id, allowed]);
  useEffect(() => { if (sync.online) void load(); }, [sync.online, load]);

  if (!allowed) return <Screen><Stack.Screen options={{ title: kt('cc.title') }} /><EmptyState icon="lock-outline" title={kt('cc.noAccess')} /></Screen>;

  const t = d?.totals;
  return (
    <Screen gap={space[4]} refreshControl={<RefreshControl refreshing={busy} onRefresh={() => void load()} />}>
      <Stack.Screen options={{ title: kt('cc.title') }} />
      {err ? <Banner tone="danger" text={err} /> : null}
      {!d && !sync.online ? <EmptyState icon="cloud-off-outline" title={kt('cc.online')} body={kt('cc.online.body')} /> : null}
      {d ? <>
        <Banner tone={sync.online ? 'info' : 'warning'} icon={sync.online ? 'information-outline' : 'cloud-off-outline'}
          text={`${sync.online ? kt('cc.loaded', { t: fmtDateTime(d.at) }) : kt('cc.offline', { t: fmtDateTime(d.at) })} · ${kt('cc.vat')} · ${kt('cc.readOnly')}`} />
        {d.basis === 'none' ? <EmptyState compact icon="chart-line" title={kt('cc.basis.none')} body={kt('cc.basis.none.body')} /> : null}
        {t && d.basis !== 'none' ? <>
          <Grid columns={2}>
            <KpiTile label={kt('cc.revised')} value={compact(t.revised)} />
            <KpiTile label={kt('cc.forecast')} value={compact(t.forecast)} tone={t.vac < -0.5 ? 'danger' : 'neutral'} />
            <KpiTile label={kt('cc.actual')} value={compact(t.actual)} />
            <KpiTile label={kt('cc.vac')} value={compact(t.vac)} tone={t.vac < -0.5 ? 'danger' : 'neutral'} sub={t.vac < -0.5 ? kt('cc.over') : kt('cc.under')} />
          </Grid>
          <Section title={kt('cc.summary')}>
            <CostTotals d={t} currency={cur} />
            {t.unallocated ? <Banner tone="warning" text={`${kt('cc.unallocated')}: ${fmtMoney(t.unallocated, cur)}`} /> : null}
            <Banner tone="info" text={d.basis === 'versions' ? kt('cc.basis.versions') : kt('cc.basis.budget_lines')} />
          </Section>
          <Section title={kt('cc.variances')}>
            <Card>
              <InfoRow label={kt('cc.variance')} value={fmtMoney(d.variance.total, cur)} strong tone={d.variance.total > 0.5 ? 'danger' : d.variance.total < -0.5 ? 'success' : 'default'} />
              <VarianceParts parts={d.variance.parts} currency={cur} />
            </Card>
            <Banner tone="info" text={`${kt('cc.varHint')}. ${VARIANCE_PARTS.map((p) => `${ktPart(p)}: ${ktPartHint(p)}`).join(' · ')}`} />
            {!d.variance.has_norms ? <Banner tone="warning" text={kt('cc.noNorms')} /> : null}
          </Section>
          <Section title={kt('cc.codes')}>
            <Card flush>{d.codes.map((c) => (
              <ListRow key={c.key} id={c.key} title={c.key === 'none' ? kt('cc.noCode') : c.label || c.code || kt('cc.noCode')}
                subtitle={`${kt('cc.forecast')} ${fmtMoney(c.forecast, cur)} · ${kt('cc.revised')} ${fmtMoney(c.revised, cur)}`}
                meta={`${kt('cc.vac')} ${fmtMoney(c.vac, cur)} · ${kt('cc.items', { n: c.items })}`}
                icon="layers-outline" iconTone={c.vac < -0.5 ? 'danger' : 'primary'} stripe={c.vac < -0.5 ? 'danger' : null}
                chevron onPress={(id) => router.push(`/cost/code?key=${encodeURIComponent(id)}` as Href)} />
            ))}</Card>
          </Section>
        </> : null}
      </> : null}
    </Screen>
  );
}

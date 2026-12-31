// One top-level cost code of the cost-control summary (read only): budget, committed, actual, ETC, forecast and
// variance at completion, the variance split, and the items with the biggest variance. Data from the cached summary.
import React from 'react';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useSession } from '../../lib/app';
import { useLocale } from '../../lib/i18n';
import { fmtMoney } from '../../lib/format';
import { cachedCost, canSeeCost } from '../../lib/cost';
import { kt } from '../../lib/cost-i18n';
import { space } from '../../theme';
import { Card, EmptyState, InfoRow, ListRow, Screen, Section } from '../../components/ui';
import { CostTotals, VarianceParts } from './index';

export default function CostCode() {
  useLocale();
  const { key } = useLocalSearchParams<{ key: string }>();
  const { profile, project } = useSession();
  const cur = project.currency || 'ETB';
  const c = canSeeCost(profile.role) ? cachedCost(project.id)?.codes.find((x) => x.key === key) : null;
  if (!c) return <Screen><Stack.Screen options={{ title: kt('cc.title') }} /><EmptyState icon="lock-outline" title={kt('cc.noAccess')} /></Screen>;
  const title = c.key === 'none' ? kt('cc.noCode') : c.label || c.code || kt('cc.noCode');
  return (
    <Screen gap={space[4]}>
      <Stack.Screen options={{ title }} />
      <CostTotals d={c} currency={cur} />
      <Section title={kt('cc.variances')}>
        <Card>
          <InfoRow label={kt('cc.variance')} value={fmtMoney(c.variance, cur)} strong tone={c.variance > 0.5 ? 'danger' : c.variance < -0.5 ? 'success' : 'default'} />
          <VarianceParts parts={c.parts} currency={cur} />
        </Card>
      </Section>
      {c.top.length ? (
        <Section title={kt('cc.topItems')}>
          <Card flush>{c.top.map((v) => (
            <ListRow key={v.boq_item_id} id={v.boq_item_id} title={`${v.item_code} · ${v.description}`}
              subtitle={`${kt('cc.actual')} ${fmtMoney(v.actual, cur)} · ${kt('cc.earned')} ${fmtMoney(v.earned, cur)}`}
              meta={`${kt('cc.variance')} ${fmtMoney(v.variance, cur)}`} icon="format-list-numbered"
              iconTone={Number(v.variance) > 0.5 ? 'danger' : 'primary'} />
          ))}</Card>
        </Section>
      ) : null}
    </Screen>
  );
}

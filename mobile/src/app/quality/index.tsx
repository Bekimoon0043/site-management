// Quality home: measured quantities (what is accepted, waiting, rejected) and the NCR register for this project.
// Data: local v_accepted_quantities + quality_ncrs (pulled by sync-quality.ts), works offline.
import React, { useCallback, useState } from 'react';
import { View } from 'react-native';
import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';
import { FlashList } from '@shopify/flash-list';
import { useData, useSession } from '../../lib/app';
import { list } from '../../lib/db';
import { syncStatusMap } from '../../lib/counts';
import { canQuality, type AcceptedQuantity, type QualityNcr } from '../../lib/contract-quality';
import { elementLabel } from '../../lib/queries';
import { fmtDate, fmtQty, today } from '../../lib/format';
import { qt, type QualityKey } from '../../lib/quality-i18n';
import { space } from '../../theme';
import { ChipGroup, EmptyState, Fab, ListRow, Screen, Segmented } from '../../components/ui';

type Tab = 'qty' | 'ncr';
type NcrFilter = 'open' | 'closed' | 'all';
const OPEN = new Set(['open', 'in_progress', 'verification']);

export default function QualityHome() {
  const { profile, project } = useSession();
  const params = useLocalSearchParams<{ tab?: Tab }>();
  const [tab, setTab] = useState<Tab>(params.tab ?? 'qty');
  const [filter, setFilter] = useState<NcrFilter>('open');

  const qty = useData(() => {
    const sync = syncStatusMap();
    return list<AcceptedQuantity & { id: string }>('v_accepted_quantities', { project: project.id })
      .filter((m) => m.status !== 'void')
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((m) => {
        const u = m.unit;
        const sub = [
          qt('qa.acceptedOf', { a: fmtQty(m.accepted_qty), r: fmtQty(m.reported_qty), u }),
          Number(m.pending_accepted_qty) > 0 ? qt('qa.pendingQ', { n: fmtQty(m.pending_accepted_qty), u }) : null,
        ].filter(Boolean).join(' · ');
        const meta = Number(m.open_blocking_ncrs) > 0 ? qt('qa.blocked')
          : Number(m.uninspected_qty) > 0 ? qt('qa.toInspect', { n: fmtQty(m.uninspected_qty), u }) : null;
        return {
          id: m.id ?? m.measurement_id, title: `${m.number} · ${m.element_code || elementLabel(m.element_id)}`, sub, meta,
          chip: { label: qt(`qa.ms.${m.status}` as QualityKey), tone: m.status === 'accepted' ? 'success' as const : m.status === 'rejected' ? 'danger' as const : m.status === 'partly_accepted' ? 'warning' as const : 'neutral' as const },
          stripe: Number(m.open_blocking_ncrs) > 0 ? 'danger' as const : null, sync: sync.get(m.id ?? m.measurement_id) ?? null,
        };
      });
  }, [project.id]);

  const ncrs = useData(() => {
    const sync = syncStatusMap();
    return list<QualityNcr>('quality_ncrs', { project: project.id })
      .filter((n) => filter === 'all' || (filter === 'open' ? OPEN.has(n.status) : !OPEN.has(n.status)))
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((n) => {
        const overdue = !!n.due_date && n.due_date < today() && OPEN.has(n.status);
        return {
          id: n.id, title: `${n.number} · ${n.title}`,
          sub: [n.element_id ? elementLabel(n.element_id) : n.location_text, qt(`qa.cl.${n.classification}` as QualityKey)].filter(Boolean).join(' · '),
          meta: n.due_date ? `${qt('qa.nd.due')} ${fmtDate(n.due_date)}${overdue ? ` · ${qt('qa.nd.overdue')}` : ''}` : null,
          chip: { label: qt(`qa.st.${n.status}` as QualityKey), tone: n.status === 'closed' ? 'success' as const : n.status === 'verification' ? 'info' as const : n.status === 'cancelled' ? 'neutral' as const : 'warning' as const },
          stripe: n.classification === 'critical' ? 'danger' as const : n.classification === 'major' ? 'warning' as const : null,
          sync: sync.get(n.id) ?? null,
        };
      });
  }, [project.id, filter]);

  const openQty = useCallback((id: string) => router.push(`/quality/${id}` as Href), []);
  const openNcr = useCallback((id: string) => router.push(`/quality/ncr/${id}` as Href), []);
  const canMeasure = canQuality(profile.role, 'measure');
  const canRaise = canQuality(profile.role, 'ncr.raise');

  return (
    <Screen scroll={false} padded={false}>
      <Stack.Screen options={{ title: qt('qa.title') }} />
      <View style={{ padding: space[4], paddingBottom: space[2], gap: space[2] }}>
        <Segmented<Tab> value={tab} onChange={setTab} options={[
          { value: 'qty', label: qt('qa.tab.qty'), icon: 'ruler-square' }, { value: 'ncr', label: qt('qa.tab.ncr'), icon: 'alert-octagon-outline' },
        ]} />
        {tab === 'ncr' ? (
          <ChipGroup<NcrFilter> scroll value={filter} onChange={setFilter} options={[
            { value: 'open', label: qt('qa.open') }, { value: 'closed', label: qt('qa.closed') }, { value: 'all', label: qt('qa.all') },
          ]} />
        ) : null}
      </View>
      {tab === 'qty' ? (
        <FlashList data={qty} keyExtractor={(r) => r.id}
          renderItem={({ item: r }) => <ListRow id={r.id} title={r.title} subtitle={r.sub} meta={r.meta} chip={r.chip} stripe={r.stripe} sync={r.sync} icon="ruler-square" chevron onPress={openQty} />}
          ListEmptyComponent={<EmptyState icon="ruler-square" title={qt('qa.noQty')} body={qt('qa.noQty.body')} />} />
      ) : (
        <FlashList data={ncrs} keyExtractor={(r) => r.id}
          renderItem={({ item: r }) => <ListRow id={r.id} title={r.title} subtitle={r.sub} meta={r.meta} chip={r.chip} stripe={r.stripe} sync={r.sync} icon="alert-octagon-outline" chevron onPress={openNcr} />}
          ListEmptyComponent={<EmptyState icon="check-decagram-outline" title={qt('qa.noNcr')} body={qt('qa.noNcr.body')} />} />
      )}
      {tab === 'qty' && canMeasure ? <Fab label={qt('qa.record')} icon="plus" onPress={() => router.push('/quality/measure' as Href)} /> : null}
      {tab === 'ncr' && canRaise ? <Fab label={qt('qa.raise')} icon="plus-circle-outline" onPress={() => router.push('/quality/ncr-new' as Href)} /> : null}
    </Screen>
  );
}

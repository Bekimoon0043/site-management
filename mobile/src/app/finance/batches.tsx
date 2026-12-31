// Payment batches (phone, read-only): bank transfer / cheque lists prepared by finance, by status. Approving, returning
// and marking sent happen in the decisions inbox; preparing and editing stay on the web console.
import React, { useState } from 'react';
import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';
import { useSession } from '../../lib/app';
import { canFin, loadBatches, type BatchStatus, type PaymentBatch } from '../../lib/finance';
import { ft, type FcKey } from '../../lib/finance-i18n';
import { useLocale } from '../../lib/i18n';
import { fmtDate, fmtMoney } from '../../lib/format';
import { FinStatus, FinUpdated, batchStatus, useFinData } from '../../components/finance';
import { Banner, Card, ChipGroup, EmptyState, ListRow, Screen } from '../../components/ui';

type Filter = 'all' | BatchStatus;
const FILTERS: Filter[] = ['all', 'submitted', 'approved', 'draft', 'sent', 'cancelled'];

export default function Batches() {
  useLocale();
  const { profile } = useSession();
  const params = useLocalSearchParams<{ status?: Filter }>();
  const [filter, setFilter] = useState<Filter>(params.status && FILTERS.includes(params.status) ? params.status : 'all');
  const q = useFinData<PaymentBatch[]>('batches', loadBatches, []);
  if (!canFin(profile.role, 'batches')) {
    return <Screen><Stack.Screen options={{ title: ft('fc.batches') }} /><EmptyState icon="lock-outline" title={ft('fc.notFound')} body={ft('fc.notFound.body')} /></Screen>;
  }
  const rows = filter === 'all' ? q.data : q.data.filter((b) => b.status === filter);
  const count = (f: Filter) => (f === 'all' ? q.data.length : q.data.filter((b) => b.status === f).length);

  return (
    <Screen refreshControl={q.refresh}>
      <Stack.Screen options={{ title: ft('fc.batches') }} />
      <FinStatus online={q.online} error={q.error} at={q.at} onRetry={() => void q.reload()} />
      <ChipGroup<Filter> scroll value={filter} onChange={setFilter}
        options={FILTERS.map((f) => ({ value: f, label: f === 'all' ? ft('fc.all') : ft(`fc.b.${f}` as FcKey), count: count(f) }))} />
      {rows.length ? (
        <Card flush>
          {rows.map((b) => {
            const st = batchStatus(b.status);
            return (
              <ListRow key={b.id} id={b.id} icon="cash" iconTone={b.status === 'submitted' ? 'warning' : 'primary'}
                title={`${b.number} · ${fmtMoney(Number(b.total))}`} subtitle={ft('fc.b.sub', { n: b.line_count, d: fmtDate(b.value_date) })}
                meta={ft(`fc.m.${b.method}` as FcKey)} chip={{ label: st.label, tone: st.tone }} chevron
                onPress={(id) => router.push(`/finance/batch/${id}` as Href)} />
            );
          })}
        </Card>
      ) : !q.loading ? <EmptyState icon="cash" title={ft('fc.empty.batches')} body={ft('fc.empty.batches.body')} /> : null}
      <Banner tone="info" text={ft('fc.webEdit')} />
      <FinUpdated at={q.at} />
    </Screen>
  );
}

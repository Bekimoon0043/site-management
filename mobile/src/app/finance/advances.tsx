// Advances (phone): money given ahead to staff, suppliers and subcontractors. Payment roles see the project's advances;
// everyone else sees only their own (row-level security). Request a new advance for yourself from here.
import React, { useState } from 'react';
import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';
import { useSession } from '../../lib/app';
import { canFin, loadAdvances, type Advance, type AdvanceStatus } from '../../lib/finance';
import { ft, type FcKey } from '../../lib/finance-i18n';
import { useLocale } from '../../lib/i18n';
import { fmtDate, fmtMoney } from '../../lib/format';
import { FinStatus, FinUpdated, advanceStatus, useFinData } from '../../components/finance';
import { ActionBar, Card, ChipGroup, EmptyState, ListRow, Screen } from '../../components/ui';

type Filter = 'all' | 'overdue' | AdvanceStatus;
const FILTERS: Filter[] = ['all', 'requested', 'approved', 'issued', 'overdue', 'settled', 'rejected', 'cancelled'];
const match = (a: Advance, f: Filter) => (f === 'all' ? true : f === 'overdue' ? a.overdue : a.status === f);

export default function Advances() {
  useLocale();
  const { profile } = useSession();
  const params = useLocalSearchParams<{ status?: Filter }>();
  const [filter, setFilter] = useState<Filter>(params.status && FILTERS.includes(params.status) ? params.status : 'all');
  const q = useFinData<Advance[]>('advances', loadAdvances, []);
  const all = canFin(profile.role, 'allAdvances');
  const mine = all ? q.data : q.data.filter((a) => a.holder_user_id === profile.id || a.requested_by === profile.id);
  const rows = mine.filter((a) => match(a, filter));

  return (
    <Screen refreshControl={q.refresh} footer={canFin(profile.role, 'advances') ? <ActionBar primary={{ title: ft('fc.request'), icon: 'plus', onPress: () => router.push('/finance/request' as Href) }} /> : undefined}>
      <Stack.Screen options={{ title: all ? ft('fc.advances') : ft('fc.myAdvances') }} />
      <FinStatus online={q.online} error={q.error} at={q.at} onRetry={() => void q.reload()} />
      <ChipGroup<Filter> scroll value={filter} onChange={setFilter}
        options={FILTERS.map((f) => ({ value: f, label: f === 'all' ? ft('fc.all') : f === 'overdue' ? ft('fc.overdue') : ft(`fc.a.${f}` as FcKey),
          count: mine.filter((a) => match(a, f)).length }))} />
      {rows.length ? (
        <Card flush>
          {rows.map((a) => {
            const st = advanceStatus(a);
            return (
              <ListRow key={a.id} id={a.id} icon="cash" iconTone={a.overdue ? 'danger' : 'primary'} stripe={a.overdue ? 'danger' : null}
                title={`${a.number} · ${a.holder_name}`} subtitle={a.purpose}
                meta={ft('fc.a.sub', { d: fmtDate(a.due_date), p: ft(`fc.hk.${a.holder_kind}` as FcKey) })}
                qty={fmtMoney(Number(a.status === 'issued' ? a.balance : a.amount))} chip={{ label: st.label, tone: st.tone }} chevron
                onPress={(id) => router.push(`/finance/advance/${id}` as Href)} />
            );
          })}
        </Card>
      ) : !q.loading ? <EmptyState icon="cash" title={ft('fc.empty.advances')} body={ft('fc.empty.advances.body')} /> : null}
      <FinUpdated at={q.at} />
    </Screen>
  );
}

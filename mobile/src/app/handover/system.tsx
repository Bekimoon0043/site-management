// One commissioning system: details, warranty, and its tests (latest per title decides). Editors record the result of
// a planned test, record a new test, or retest a failed one (offline through the outbox).
import React from 'react';
import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { get, list } from '../../lib/db';
import { useLocale } from '../../lib/i18n';
import { fmtDate } from '../../lib/format';
import { HANDOVER_EDIT_ROLES, type CommissioningSystem, type CommissioningTest } from '../../lib/contract-handover';
import { HO_TABLES } from '../../lib/optimistic-handover';
import { ht, htCat, htRes, htSys } from '../../lib/handover-i18n';
import { space } from '../../theme';
import { ActionBar, Banner, Card, EmptyState, InfoRow, ListRow, Screen, Section } from '../../components/ui';
import { hoLoc, sysTone } from './index';

export default function HandoverSystem() {
  useLocale();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { profile } = useSession();
  const s = useData(() => get<CommissioningSystem>(HO_TABLES.systems, id), [id]);
  const tests = useData(() => list<CommissioningTest>(HO_TABLES.tests, s ? { project: s.project_id } : {}).filter((t) => t.system_id === id)
    .sort((a, b) => b.created_at.localeCompare(a.created_at)), [id, s?.project_id]);
  if (!s) return <Screen><Stack.Screen options={{ title: ht('ho.system') }} /><EmptyState icon="cog-outline" title={ht('ho.none.systems')} /></Screen>;
  const closed = s.status === 'commissioned' || s.status === 'handed_over';
  const canEdit = HANDOVER_EDIT_ROLES.includes(profile.role) && !closed;
  // a failed test already retested is not offered again
  const retested = new Set(tests.map((t) => t.retest_of).filter(Boolean));

  return (
    <Screen gap={space[4]} footer={canEdit ? <ActionBar primary={{ title: ht('ho.recordTest'), icon: 'clipboard-check-outline', variant: 'hero',
      onPress: () => router.push(`/handover/test?system=${s.id}` as Href) }} /> : undefined}>
      <Stack.Screen options={{ title: s.number }} />
      <Card stripe={sysTone(s.status) === 'warning' ? 'warning' : null}>
        <InfoRow label={ht('ho.system')} value={s.name} strong />
        <InfoRow label={ht('ho.category')} value={htCat(s.category)} />
        <InfoRow label={ht('ho.status')} value={htSys(s.status)} tone={sysTone(s.status) === 'success' ? 'success' : 'default'} />
        <InfoRow label={ht('ho.location')} value={hoLoc(s)} />
        {s.manufacturer || s.model ? <InfoRow label={ht('ho.make')} value={[s.manufacturer, s.model].filter(Boolean).join(' · ')} /> : null}
        {s.serial_no ? <InfoRow label={ht('ho.serial')} value={s.serial_no} /> : null}
        {s.responsible_name ? <InfoRow label={ht('ho.responsible')} value={s.responsible_name} /> : null}
        {s.installed_on ? <InfoRow label={ht('ho.installed')} value={fmtDate(s.installed_on)} /> : null}
        {s.commissioned_on ? <InfoRow label={ht('ho.commissioned')} value={fmtDate(s.commissioned_on)} /> : null}
        {s.handed_over_on ? <InfoRow label={ht('ho.handedOver')} value={fmtDate(s.handed_over_on)} /> : null}
        {s.warranty_expires_on ? <InfoRow label={ht('ho.warranty')} value={fmtDate(s.warranty_expires_on)} />
          : s.warranty_months ? <InfoRow label={ht('ho.warranty')} value={ht('ho.warrantyMonths', { n: s.warranty_months })} /> : null}
      </Card>
      {closed ? <Banner tone="success" text={ht('ho.closedTests')} /> : null}
      {!HANDOVER_EDIT_ROLES.includes(profile.role) ? <Banner tone="info" text={ht('ho.readOnly')} /> : null}
      <Section title={ht('ho.tests')}>
        {tests.length ? <Card flush>{tests.map((t) => {
          const action = canEdit && t.result === 'pending' ? `/handover/test?system=${s.id}&test=${t.id}`
            : canEdit && t.result === 'failed' && !retested.has(t.id) ? `/handover/test?system=${s.id}&retest=${t.id}` : null;
          return (
            <ListRow key={t.id} id={t.id} title={`${t.number} · ${t.title}`}
              subtitle={t.performed_on ? `${fmtDate(t.performed_on)}${t.witnessed_by ? ` · ${t.witnessed_by}` : ''}` : t.planned_on ? `${ht('ho.planned')} ${fmtDate(t.planned_on)}` : null}
              meta={t.remarks ?? t.readings ?? (action ? (t.result === 'pending' ? ht('ho.recordResult') : ht('ho.retest')) : null)}
              icon={t.result === 'failed' ? 'alert-circle-outline' : t.result === 'pending' ? 'clock-outline' : 'check-circle-outline'}
              iconTone={t.result === 'failed' ? 'danger' : t.result === 'pending' ? 'warning' : 'success'}
              chip={{ label: htRes(t.result), tone: t.result === 'failed' ? 'danger' : t.result === 'pending' ? 'neutral' : 'success' }}
              sync={(t as { _pending?: string })._pending ? 'pending' : null}
              chevron={!!action} onPress={action ? () => router.push(action as Href) : undefined} />
          );
        })}</Card> : <EmptyState compact icon="clipboard-list-outline" title={ht('ho.none.tests')} />}
      </Section>
    </Screen>
  );
}

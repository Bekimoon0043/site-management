// Month close (phone, read-only): last month's open items (finance_period_checks) and which months are closed or
// reopened. Closing and reopening stay on the web console (reopening needs a reason and the authenticator code).
import React from 'react';
import { Stack } from 'expo-router';
import { useSession } from '../../lib/app';
import { canFin, loadClose, type CloseData, type PeriodChecks } from '../../lib/finance';
import { fmonth, ft, type FcKey } from '../../lib/finance-i18n';
import { useLocale } from '../../lib/i18n';
import { fmtDate, fmtMoney } from '../../lib/format';
import { personName } from '../../lib/queries';
import { FinStatus, FinUpdated, useFinData } from '../../components/finance';
import { Banner, Card, EmptyState, InfoRow, ListRow, Screen, Section } from '../../components/ui';

const CHECKS: (keyof PeriodChecks)[] = ['invoices_not_approved', 'approved_unpaid', 'batches_not_sent', 'petty_unclaimed', 'advances_overdue',
  'payee_changes_pending', 'plant_unposted'];

export default function MonthClose() {
  useLocale();
  const { profile } = useSession();
  const q = useFinData<CloseData | null>('close', loadClose, null);
  if (!canFin(profile.role, 'close')) {
    return <Screen><Stack.Screen options={{ title: ft('fc.close') }} /><EmptyState icon="lock-outline" title={ft('fc.notFound')} body={ft('fc.notFound.body')} /></Screen>;
  }
  const d = q.data;
  const ck = d?.checks ?? null;
  const last = d?.periods.find((p) => p.month.slice(0, 7) === d.month);
  const open = ck ? CHECKS.filter((k) => (k === 'plant_unposted' ? !!ck[k] : Number(ck[k]) > 0)) : [];

  return (
    <Screen refreshControl={q.refresh}>
      <Stack.Screen options={{ title: ft('fc.close') }} />
      <FinStatus online={q.online} error={q.error} at={q.at} onRetry={() => void q.reload()} />
      {d ? (
        <Section title={ft('fc.close.last', { m: fmonth(d.month), s: last?.status === 'closed' ? ft('fc.close.closed') : last?.status === 'reopened' ? ft('fc.close.reopened') : ft('fc.close.open') })}>
          {ck && last?.status !== 'closed' ? (
            <Card>
              {open.length ? CHECKS.map((k) => (
                <InfoRow key={k} label={ft(`fc.ck.${k}` as FcKey)}
                  value={k === 'plant_unposted' ? (ck[k] ? ft('fc.yes') : ft('fc.no')) : String(ck[k])}
                  tone={(k === 'plant_unposted' ? !!ck[k] : Number(ck[k]) > 0) ? 'warning' : 'muted'} />
              )) : <InfoRow label={ft('fc.close.checks', { m: fmonth(d.month) })} value={ft('fc.close.allClear')} tone="success" />}
              <InfoRow label={ft('fc.ck.cost_total')} value={fmtMoney(Number(ck.cost_total))} strong />
            </Card>
          ) : null}
        </Section>
      ) : null}
      <Section title={ft('fc.close.months')}>
        {d?.periods.length ? (
          <Card flush>
            {d.periods.map((p) => (
              <ListRow key={p.id} id={p.id} icon={p.status === 'closed' ? 'lock-outline' : 'lock-open-outline'} iconTone={p.status === 'closed' ? 'success' : 'warning'}
                title={fmonth(p.month)}
                subtitle={p.status === 'closed'
                  ? ft('fc.close.closedBy', { d: fmtDate(p.closed_at), p: personName(p.closed_by) })
                  : ft('fc.close.reopenedBy', { d: fmtDate(p.reopened_at), p: personName(p.reopened_by) })}
                meta={p.status === 'reopened' ? p.reopen_reason : p.note}
                chip={{ label: p.status === 'closed' ? ft('fc.close.closed') : ft('fc.close.reopened'), tone: p.status === 'closed' ? 'success' : 'warning' }} />
            ))}
          </Card>
        ) : !q.loading ? <EmptyState compact icon="calendar-check-outline" title={ft('fc.close.none')} body={ft('fc.close.none.body')} /> : null}
      </Section>
      <Banner tone="info" icon="lock-outline" text={ft('fc.close.web')} />
      <FinUpdated at={q.at} />
    </Screen>
  );
}

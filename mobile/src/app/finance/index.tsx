// Finance (phone, M22): what is waiting — payment batches to approve / send, advances outstanding and overdue, and the
// month-close status. Read online (last copy kept for offline); decisions open the phone decisions inbox.
import React from 'react';
import { RefreshControl } from 'react-native';
import { Stack, router, type Href } from 'expo-router';
import { useSession } from '../../lib/app';
import { useDecideInbox } from '../../components/DecideList';
import { canFin, loadAdvances, loadBatches, loadClose, type Advance, type CloseData, type PaymentBatch } from '../../lib/finance';
import { fmonth, ft } from '../../lib/finance-i18n';
import { useLocale } from '../../lib/i18n';
import { fmtDate, fmtMoney } from '../../lib/format';
import { personName } from '../../lib/queries';
import { FinStatus, FinUpdated, useFinData } from '../../components/finance';
import { Button, Card, Grid, KpiTile, ListRow, Screen, Section } from '../../components/ui';

const none = async <T,>(empty: T) => ({ data: empty, at: null as string | null });

export default function FinanceHome() {
  useLocale();
  const { profile } = useSession();
  const inbox = useDecideInbox();
  const seeBatches = canFin(profile.role, 'batches');
  const seeClose = canFin(profile.role, 'close');
  const allAdv = canFin(profile.role, 'allAdvances');
  const b = useFinData<PaymentBatch[]>('batches', seeBatches ? loadBatches : () => none<PaymentBatch[]>([]), []);
  const a = useFinData<Advance[]>('advances', loadAdvances, []);
  const c = useFinData<CloseData | null>('close', seeClose ? loadClose : () => none<CloseData | null>(null), null);
  const waiting = inbox.box.rows.filter((r) => r.kind === 'finance');

  const reloadAll = () => { void b.reload(); void a.reload(); if (seeClose) void c.reload(); };
  const mine = allAdv ? a.data : a.data.filter((x) => x.holder_user_id === profile.id || x.requested_by === profile.id);
  const outstanding = mine.filter((x) => x.status === 'issued');
  const overdue = outstanding.filter((x) => x.overdue);
  const lastP = c.data ? c.data.periods.find((p) => p.month.slice(0, 7) === c.data!.month) : undefined;
  const at = [b.at, a.at, c.at].filter(Boolean).sort()[0] ?? null;

  return (
    <Screen refreshControl={<RefreshControl refreshing={a.loading || b.loading || c.loading} onRefresh={() => { if (a.online) reloadAll(); }} />}>
      <Stack.Screen options={{ title: ft('fc.title') }} />
      <FinStatus online={a.online} error={b.error ?? a.error ?? c.error} at={at} onRetry={reloadAll} />

      {seeBatches || waiting.length ? (
        <Card flush>
          <ListRow id="decide" icon="check-decagram-outline" iconTone={waiting.length ? 'warning' : 'success'} title={ft('fc.decisions')}
            subtitle={waiting.length ? ft('fc.decisions.n', { n: waiting.length }) : ft('fc.decisions.none')} chevron onPress={() => router.push('/decide' as Href)} />
        </Card>
      ) : null}

      {seeBatches ? (
        <Section title={ft('fc.batches')} action={ft('fc.all')} onAction={() => router.push('/finance/batches' as Href)}>
          <Grid columns={3}>
            <KpiTile label={ft('fc.toApprove')} value={b.data.filter((x) => x.status === 'submitted').length} tone="warning" onPress={() => router.push('/finance/batches?status=submitted' as Href)} />
            <KpiTile label={ft('fc.toSend')} value={b.data.filter((x) => x.status === 'approved').length} tone="warning" onPress={() => router.push('/finance/batches?status=approved' as Href)} />
            <KpiTile label={ft('fc.drafts')} value={b.data.filter((x) => x.status === 'draft').length} onPress={() => router.push('/finance/batches?status=draft' as Href)} />
          </Grid>
          {b.data.filter((x) => x.status === 'submitted' || x.status === 'approved').slice(0, 3).map((x) => (
            <Card key={x.id} flush>
              <ListRow id={x.id} icon="cash" title={`${x.number} · ${fmtMoney(Number(x.total))}`}
                subtitle={ft('fc.b.sub', { n: x.line_count, d: fmtDate(x.value_date) })} chevron onPress={(id) => router.push(`/finance/batch/${id}` as Href)} />
            </Card>
          ))}
        </Section>
      ) : null}

      <Section title={allAdv ? ft('fc.advances') : ft('fc.myAdvances')} action={ft('fc.all')} onAction={() => router.push('/finance/advances' as Href)}>
        <Grid columns={3}>
          <KpiTile label={ft('fc.outstanding')} value={fmtMoney(outstanding.reduce((s, x) => s + Number(x.balance), 0)).replace(/\.00$/, '')}
            sub={ft('fc.count', { n: outstanding.length })} onPress={() => router.push('/finance/advances?status=issued' as Href)} />
          <KpiTile label={ft('fc.overdue')} value={overdue.length} tone="danger" onPress={() => router.push('/finance/advances?status=overdue' as Href)} />
          <KpiTile label={ft('fc.waitingApproval')} value={mine.filter((x) => x.status === 'requested').length} tone="warning"
            onPress={() => router.push('/finance/advances?status=requested' as Href)} />
        </Grid>
        <Button title={ft('fc.request')} icon="plus" variant="tonal" onPress={() => router.push('/finance/request' as Href)} />
      </Section>

      {seeClose ? (
        <Section title={ft('fc.close')}>
          <Card flush>
            <ListRow id="close" icon="calendar-check-outline" title={ft('fc.close.last', {
              m: fmonth(c.data?.month), s: lastP?.status === 'closed' ? ft('fc.close.closed') : lastP?.status === 'reopened' ? ft('fc.close.reopened') : ft('fc.close.open'),
            })} subtitle={lastP?.status === 'closed' && lastP.closed_at ? ft('fc.close.closedBy', { d: fmtDate(lastP.closed_at), p: personName(lastP.closed_by) }) : ft('fc.close.hint')}
              chip={lastP?.status === 'closed' ? { label: ft('fc.close.closed'), tone: 'success', icon: 'lock-outline' } : { label: ft('fc.close.open'), tone: 'warning', icon: 'lock-open-outline' }}
              chevron onPress={() => router.push('/finance/close' as Href)} />
          </Card>
        </Section>
      ) : null}

      <FinUpdated at={at} />
    </Screen>
  );
}

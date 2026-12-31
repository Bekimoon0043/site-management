// Contract notice register (spec M24), online with the last list kept for offline reading: deadline countdown per
// notice (red when past the deadline or the response is overdue), KPIs, open / all filter. Office roles raise notices.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshControl } from 'react-native';
import { Stack, router, type Href } from 'expo-router';
import { useSession, useSyncState } from '../../lib/app';
import { useLocale } from '../../lib/i18n';
import { fmtDate, fmtDateTime } from '../../lib/format';
import type { ContractNotice } from '../../lib/contract-notices';
import { cachedNotices, canWriteNotices, countdown, isOpenNotice, refreshNotices, type NoticeCache } from '../../lib/notices';
import { nt, ntStatus, ntType } from '../../lib/notices-i18n';
import { space } from '../../theme';
import { ActionBar, Banner, Card, EmptyState, Grid, KpiTile, ListRow, Screen, Section, Segmented } from '../../components/ui';

type Filter = 'open' | 'all';

export default function NoticesHome() {
  useLocale();
  const { profile, project } = useSession();
  const sync = useSyncState();
  const [data, setData] = useState<NoticeCache | null>(() => cachedNotices(project.id));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('open');

  const load = useCallback(async () => {
    setBusy(true);
    try { setData(await refreshNotices(project.id)); setErr(null); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  }, [project.id]);
  useEffect(() => { if (sync.online) void load(); }, [sync.online, load]);

  const rows = useMemo(() => data?.rows ?? [], [data]);
  const k = useMemo(() => {
    const open = rows.filter(isOpenNotice);
    const cd = open.map((n) => ({ n, c: countdown(n) }));
    return {
      overdue: cd.filter((x) => x.n.status === 'draft' && x.c.tone === 'danger').length,
      dueSoon: cd.filter((x) => x.n.status === 'draft' && x.c.days != null && x.c.days > 0 && x.c.days <= 7).length,
      waiting: open.filter((n) => (n.status === 'issued' || n.status === 'acknowledged') && n.direction === 'outgoing').length,
      ours: open.filter((n) => (n.status === 'issued' || n.status === 'acknowledged') && n.direction === 'incoming').length,
    };
  }, [rows]);
  const shown = useMemo(() => {
    const list = filter === 'open' ? rows.filter(isOpenNotice) : rows;
    // most urgent first: fewest days left (overdue negative), then no deadline, then newest
    return list.map((n) => ({ n, c: countdown(n) }))
      .sort((a, b) => (a.c.days ?? 9999) - (b.c.days ?? 9999) || b.n.created_at.localeCompare(a.n.created_at));
  }, [rows, filter]);
  const canWrite = canWriteNotices(profile.role);

  const open = (n: ContractNotice) => router.push(`/notices/${n.id}` as Href);

  return (
    <Screen gap={space[4]} refreshControl={<RefreshControl refreshing={busy} onRefresh={() => void load()} />}
      footer={canWrite ? <ActionBar primary={{ title: nt('nc.raise'), icon: 'plus', variant: 'hero', onPress: () => router.push('/notices/new' as Href) }}
        secondary={{ title: nt('nc.record'), icon: 'tray-arrow-down', onPress: () => router.push('/notices/new?dir=incoming' as Href) }} /> : undefined}>
      <Stack.Screen options={{ title: nt('nc.title') }} />
      {!sync.online && data ? <Banner tone="warning" icon="cloud-off-outline" text={`${nt('nc.offline')} · ${nt('nc.lastLoaded', { t: fmtDateTime(data.at) })}`} /> : null}
      {err ? <Banner tone="danger" text={err} /> : null}
      {!data && !sync.online ? <EmptyState icon="cloud-off-outline" title={nt('nc.online')} body={nt('nc.online.body')} /> : null}
      {data ? <>
        <Grid columns={2}>
          <KpiTile label={nt('nc.overdue')} value={k.overdue} tone={k.overdue ? 'danger' : 'neutral'} icon={k.overdue ? 'clock-alert-outline' : undefined} />
          <KpiTile label={nt('nc.dueSoon')} value={k.dueSoon} tone={k.dueSoon ? 'warning' : 'neutral'} />
          <KpiTile label={nt('nc.mustRespond')} value={k.ours} tone={k.ours ? 'warning' : 'neutral'} />
          <KpiTile label={nt('nc.waiting')} value={k.waiting} />
        </Grid>
        <Segmented<Filter> value={filter} onChange={setFilter} accessibilityLabel={nt('nc.title')}
          options={[{ value: 'open', label: nt('nc.open') }, { value: 'all', label: nt('nc.all') }]} />
        <Section title={nt('nc.title')}>
          {shown.length ? <Card flush>{shown.map(({ n, c }) => (
            <ListRow key={n.id} id={n.id} title={n.title} subtitle={`${n.number} · ${ntType(n.notice_type)} · ${n.direction === 'incoming' ? '↓' : '↑'}`}
              meta={c.text ?? (n.issued_on ? `${nt('nc.issuedOn')} ${fmtDate(n.issued_on)}` : null)}
              icon={n.direction === 'incoming' ? 'tray-arrow-down' : 'send-outline'}
              iconTone={c.tone === 'danger' ? 'danger' : c.tone === 'warning' ? 'warning' : 'primary'}
              stripe={c.tone === 'danger' ? 'danger' : c.tone === 'warning' ? 'warning' : null}
              chip={{ label: ntStatus(n.status), tone: n.status === 'time_barred' ? 'danger' : n.status === 'closed' || n.status === 'responded' ? 'success' : n.status === 'draft' ? 'warning' : 'info' }}
              chevron onPress={() => open(n)} />
          ))}</Card> : <EmptyState compact icon="bell-outline" title={nt('nc.none')} body={nt('nc.none.body')} />}
        </Section>
        {!canWrite ? <Banner tone="info" text={nt('nc.readOnly')} /> : null}
      </> : null}
    </Screen>
  );
}

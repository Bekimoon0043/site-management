// Phone decisions inbox list: site custody, quality, safety, leave & site requests, plant hire, subcontract
// amendments, estimates and finance (payment batches, bank detail changes, advances) waiting for the signed-in person (v_my_approvals). Read online; the last copy stays on
// the phone so the list still shows offline (decisions themselves need a connection).
import React, { useCallback, useEffect, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { router, useFocusEffect, type Href } from 'expo-router';
import { useSession, useSyncState } from '../lib/app';
import { cachedInbox, loadInbox, type DecideInbox, type DecideKind, type DecideRow } from '../lib/decide';
import { dct, type DcKey } from '../lib/decide-i18n';
import { useLocale } from '../lib/i18n';
import { ago } from '../lib/format';
import { personName } from '../lib/queries';
import { space, type Tone } from '../theme';
import { Banner, EmptyState, ListRow, Section, type IconName } from './ui';

const GROUP_ORDER: DecideKind[] = ['site_ops', 'custody', 'quality', 'workforce', 'plant', 'payment', 'office', 'finance'];
const GROUP_ICON: Record<DecideKind, IconName> = {
  site_ops: 'hard-hat', custody: 'package-variant-closed', quality: 'check-decagram-outline', workforce: 'account-clock-outline',
  plant: 'excavator', payment: 'file-document-outline', office: 'cash', finance: 'cash',
};

export function ageLabel(h: number): string {
  const v = Number(h) || 0;
  return dct('dc.waiting', { t: v < 1 ? '< 1 h' : v < 48 ? `${Math.round(v)} h` : `${Math.round(v / 24)} d` });
}
export const ageTone = (h: number, urgent: boolean): Tone => (urgent || h > 48 ? 'danger' : h > 24 ? 'warning' : 'neutral');

/** Count of items in the last loaded copy (for tab badges without a network call). */
export const decideCount = (projectId: string) => cachedInbox(projectId).rows.length;

export function useDecideInbox() {
  const { project } = useSession();
  const { online } = useSyncState();
  const [box, setBox] = useState<DecideInbox>(() => cachedInbox(project.id));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    setLoading(true);
    try { setBox(await loadInbox(project.id)); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); setBox(cachedInbox(project.id)); }
    finally { setLoading(false); }
  }, [project.id]);
  useEffect(() => { setBox(cachedInbox(project.id)); }, [project.id]);
  useFocusEffect(useCallback(() => { if (online) void reload(); else setBox(cachedInbox(project.id)); }, [online, reload, project.id]));
  return { box, loading, error, reload, online };
}

export function DecideList({ embedded }: { embedded?: boolean }) {
  useLocale();
  const { box, loading, error, reload, online } = useDecideInbox();
  const open = useCallback((id: string) => router.push(`/decide/${id}` as Href), []);
  const groups = GROUP_ORDER.map((k) => ({ k, rows: box.rows.filter((r) => r.kind === k) })).filter((g) => g.rows.length);

  return (
    <ScrollView contentContainerStyle={[styles.scroll, embedded && styles.embedded]} keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => { if (online) void reload(); }} />}>
      {!online ? <Banner tone="warning" icon="cloud-off-outline" title={dct('dc.offline')} text={dct('dc.offline.list')} /> : null}
      {online && error ? <Banner tone="danger" title={dct('dc.loadFail')} text={error} actions={[{ label: dct('dc.retry'), onPress: () => void reload() }]} /> : null}
      {groups.length ? groups.map((g) => (
        <Section key={g.k} title={`${dct(`dc.g.${g.k}` as DcKey)} · ${g.rows.length}`}>
          <View>
            {g.rows.map((r: DecideRow) => (
              <ListRow key={r.entity_id} id={r.entity_id} icon={GROUP_ICON[g.k]} iconTone={r.is_urgent ? 'danger' : 'primary'}
                title={r.title || r.number} subtitle={[r.number, r.requested_by ? dct('dc.from', { p: personName(r.requested_by) }) : null].filter(Boolean).join(' · ')}
                chip={{ label: r.is_urgent ? dct('dc.urgent') : ageLabel(r.age_hours), tone: ageTone(r.age_hours, r.is_urgent), icon: 'clock-outline' }}
                stripe={r.is_urgent ? 'danger' : null} chevron onPress={open} />
            ))}
          </View>
        </Section>
      )) : (!loading ? <EmptyState icon="check-all" tone="success" title={dct('dc.empty')} body={dct('dc.empty.body')} /> : null)}
      {box.at ? <Banner tone="info" icon="sync" text={dct('dc.updated', { t: ago(box.at) })} /> : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: space[4], gap: space[3], paddingBottom: space[8] },
  embedded: { paddingTop: space[2] },
});

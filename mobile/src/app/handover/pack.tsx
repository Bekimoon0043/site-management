// One handover pack (block / area): checklist with progress and live checks (open snags / NCRs and systems not
// commissioned — from handover_pack_status when online, systems computed on the phone offline). Editors tick items
// done or not applicable with the detail (keys, meter readings) offline; the handover sign-off stays on the web.
import React, { useEffect, useState } from 'react';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useData, useSession, useSyncState } from '../../lib/app';
import { get, list } from '../../lib/db';
import { useLocale } from '../../lib/i18n';
import { fmtDate, fmtDateTime } from '../../lib/format';
import { personName } from '../../lib/queries';
import { supabase } from '../../lib/supabase';
import { enqueue } from '../../lib/sync';
import { HANDOVER_EDIT_ROLES, type HandoverPack, type PackStatus } from '../../lib/contract-handover';
import { HO_TABLES, packSystemsNotCommissioned, type PackItemRow } from '../../lib/optimistic-handover';
import { ht, htKind, htPack } from '../../lib/handover-i18n';
import { space } from '../../theme';
import {
  Banner, Button, Card, EmptyState, Field, InfoRow, ListRow, ProgressBar, Screen, Section, Segmented, Sheet, haptic, showError, toast,
} from '../../components/ui';
import { hoLoc } from './index';

type St = PackItemRow['status'];

export default function HandoverPackScreen() {
  useLocale();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { profile } = useSession();
  const sync = useSyncState();
  const pack = useData(() => get<HandoverPack>(HO_TABLES.packs, id), [id]);
  const items = useData(() => list<PackItemRow>(HO_TABLES.items, pack ? { project: pack.project_id } : {}).filter((i) => i.pack_id === id)
    .sort((a, b) => a.sort_order - b.sort_order || a.created_at.localeCompare(b.created_at)), [id, pack?.project_id]);
  const sysLocal = useData(() => (pack ? packSystemsNotCommissioned(pack) : { total: 0, open: 0 }), [pack?.id]);
  const [live, setLive] = useState<PackStatus | null>(null);
  const [edit, setEdit] = useState<PackItemRow | null>(null);
  const [status, setStatus] = useState<St>('done');
  const [detail, setDetail] = useState('');
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!sync.online || !id) return;
    let on = true;
    void supabase.rpc('handover_pack_status', { p_pack: id }).then(({ data, error }) => { if (on && !error && data) setLive(data as PackStatus); });
    return () => { on = false; };
  }, [id, sync.online, sync.lastSyncAt]);

  if (!pack) return <Screen><Stack.Screen options={{ title: ht('ho.pack') }} /><EmptyState icon="package-variant" title={ht('ho.none.packs')} /></Screen>;
  const canEdit = HANDOVER_EDIT_ROLES.includes(profile.role) && pack.status === 'open';
  const blocked = new Map((live?.items ?? []).map((i) => [i.id, i.blocked]));
  const sysOpen = live ? live.systems_not_commissioned : sysLocal.open;
  const defects = live ? live.open_snags + live.open_ncrs : null;
  const isBlocked = (i: PackItemRow) => blocked.get(i.id) ?? (i.kind === 'systems' ? sysOpen > 0 : i.kind === 'open_defects' ? (defects ?? 0) > 0 : false);
  const outstanding = items.filter((i) => i.status === 'pending' || (i.status === 'done' && isBlocked(i))).length;
  const done = items.filter((i) => i.status !== 'pending').length;
  const ready = outstanding === 0 && sysOpen === 0 && (defects ?? 0) === 0;
  const label = (i: PackItemRow) => (i.kind === 'other' ? i.label : htKind(i.kind));

  const open = (i: PackItemRow) => {
    if (!canEdit) return;
    setEdit(i); setStatus(i.status === 'pending' ? 'done' : i.status); setDetail(i.detail ?? ''); setErr(null);
  };
  const save = () => {
    if (!edit) return;
    const det = detail.trim();
    if (status === 'not_applicable' && !det) { setErr(ht('ho.err.na')); return; }
    if (status === 'done' && (edit.kind === 'keys' || edit.kind === 'meter_readings') && !det) { setErr(ht('ho.err.detail')); return; }
    try {
      enqueue('handover_item_action', { item_id: edit.id, status, detail: det || null },
        { entityType: 'handover_pack_item', entityId: edit.id, label: `${pack.number} · ${label(edit)}` });
      haptic('confirm'); toast.success(ht('ho.saved'));
      setEdit(null);
    } catch (e) { showError(e); }
  };

  return (
    <Screen gap={space[4]}>
      <Stack.Screen options={{ title: pack.number }} />
      <Card>
        <InfoRow label={ht('ho.pack')} value={pack.title} strong />
        <InfoRow label={ht('ho.status')} value={htPack(pack.status)} tone={pack.status === 'handed_over' ? 'success' : 'default'} />
        <InfoRow label={ht('ho.location')} value={hoLoc({ ...pack, location_text: pack.area_text })} />
        {pack.handover_to ? <InfoRow label={ht('ho.handoverTo')} value={pack.handover_to} /> : null}
        {pack.planned_on ? <InfoRow label={ht('ho.planned')} value={fmtDate(pack.planned_on)} /> : null}
        {pack.handed_over_on ? <InfoRow label={ht('ho.handedOver')} value={fmtDate(pack.handed_over_on)} /> : null}
        {pack.received_by_name ? <InfoRow label={ht('ho.receivedBy')} value={pack.received_by_name} /> : null}
        {pack.dlp_ends_on ? <InfoRow label={ht('ho.dlpEnds')} value={fmtDate(pack.dlp_ends_on)} />
          : <InfoRow label={ht('ho.dlpEnds')} value={ht('ho.dlpMonths', { n: pack.dlp_months })} />}
      </Card>
      {pack.status === 'open' ? <>
        <ProgressBar pct={items.length ? (done / items.length) * 100 : 0} showLabel />
        <Banner tone={ready ? 'success' : 'warning'} title={ready ? ht('ho.ready') : ht('ho.notReady')}
          text={ready ? ht('ho.handoverOnWeb') : `${ht('ho.outstanding', { n: outstanding })} · ${ht('ho.handoverOnWeb')}`} />
        <Section title={ht('ho.liveChecks')}>
          <Card>
            <InfoRow label={ht('ho.openSnags')} value={live ? String(live.open_snags) : '—'} tone={live?.open_snags ? 'danger' : 'default'} />
            <InfoRow label={ht('ho.openNcrs')} value={live ? String(live.open_ncrs) : '—'} tone={live?.open_ncrs ? 'danger' : 'default'} />
            <InfoRow label={ht('ho.sysNotComm')} value={`${sysOpen} / ${live ? live.systems_total : sysLocal.total}`} tone={sysOpen ? 'danger' : 'default'} />
          </Card>
          {!live ? <Banner tone="info" icon="cloud-off-outline" text={ht('ho.liveOffline')} /> : null}
        </Section>
      </> : null}
      <Section title={ht('ho.checklist')}>
        {items.length ? <Card flush>{items.map((i) => {
          const b = isBlocked(i);
          return (
            <ListRow key={i.id} id={i.id} title={label(i)}
              subtitle={i.detail ?? (i.done_at ? ht('ho.item.by', { p: personName(i.done_by), t: fmtDateTime(i.done_at) }) : null)}
              meta={b ? ht('ho.blocked') : null}
              icon={i.status === 'done' ? 'checkbox-marked' : i.status === 'not_applicable' ? 'minus-circle-outline' : 'checkbox-blank-outline'}
              iconTone={b ? 'danger' : i.status === 'pending' ? 'warning' : 'success'} stripe={b ? 'danger' : null}
              chip={{ label: i.status === 'done' ? ht('ho.item.done') : i.status === 'not_applicable' ? ht('ho.item.na') : ht('ho.item.pending'),
                tone: i.status === 'pending' ? 'neutral' : 'success' }}
              sync={i._pending ? 'pending' : null} chevron={canEdit} onPress={canEdit ? () => open(i) : undefined} />
          );
        })}</Card> : <EmptyState compact icon="clipboard-list-outline" title={ht('ho.checklist')} />}
      </Section>
      {!HANDOVER_EDIT_ROLES.includes(profile.role) ? <Banner tone="info" text={ht('ho.readOnly')} /> : null}
      <Sheet visible={!!edit} onClose={() => setEdit(null)} title={edit ? label(edit) : ''} subtitle={pack.number}
        footer={<Button title={ht('ho.save')} icon="check" onPress={save} />}>
        <Segmented<St> value={status} onChange={(v) => { setStatus(v); setErr(null); }} accessibilityLabel={ht('ho.status')}
          options={[{ value: 'done', label: ht('ho.item.done') }, { value: 'not_applicable', label: ht('ho.item.na') }, { value: 'pending', label: ht('ho.item.pending') }]} />
        <Field label={edit?.kind === 'keys' ? ht('ho.item.detail.keys') : edit?.kind === 'meter_readings' ? ht('ho.item.detail.meter') : ht('ho.item.detail')}
          optional={!(status === 'not_applicable' || (status === 'done' && (edit?.kind === 'keys' || edit?.kind === 'meter_readings')))}
          value={detail} onChangeText={(v) => { setDetail(v); setErr(null); }} error={err} multiline />
      </Sheet>
    </Screen>
  );
}

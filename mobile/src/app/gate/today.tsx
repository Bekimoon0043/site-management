// Gate: today's expected deliveries (no prices) and arrival check-in (gate_check_in, via the outbox — works offline).
// The list comes from the server and is kept on the phone for offline use; arrivals recorded here show at once.
import React, { useEffect, useState } from 'react';
import { Stack } from 'expo-router';
import { useData, useSession, useSyncState } from '../../lib/app';
import type { ExpectedDelivery } from '../../lib/contract-handover';
import { arrivalsSince, cachedExpected, refreshExpected } from '../../lib/optimistic-gate';
import { gt } from '../../lib/gate-i18n';
import { enqueue, uuid } from '../../lib/sync';
import { fmtDate, fmtDateTime, fmtQty, today } from '../../lib/format';
import { t, useLocale } from '../../lib/i18n';
import {
  Banner, Button, Card, EmptyState, Field, ListRow, Screen, Section, Sheet, haptic, showError, toast, type Errors,
} from '../../components/ui';

export default function GateToday() {
  const { project } = useSession();
  useLocale();
  const sync = useSyncState();
  const [exp, setExp] = useState(() => cachedExpected(project.id));
  const [sheet, setSheet] = useState<{ row?: ExpectedDelivery } | null>(null);
  const day = today();
  const arrivals = useData(() => arrivalsSince(project.id, day), [project.id, day]);

  useEffect(() => {
    if (!sync.online) return;
    refreshExpected(project.id).then(setExp).catch(() => undefined);
  }, [project.id, sync.online, sync.lastSyncAt]);

  // Overlay arrivals recorded on this phone that the server list does not know yet.
  const local = new Map(arrivals.map((a) => [a.po_id ?? a.transfer_id ?? '', a]));
  const rows = exp.rows.map((r) => {
    const a = local.get(r.ref_id);
    return a && !r.arrival_status ? { ...r, arrival_status: a.status, arrived_at: a.arrived_at, vehicle_plate: a.vehicle_plate } : r;
  });
  const stale = !sync.online || (exp.at && Date.now() - new Date(exp.at).getTime() > 30 * 60e3);

  return (
    <Screen>
      <Stack.Screen options={{ title: gt('gt.today') }} />
      {!exp.at ? <Banner tone="warning" icon="cloud-off-outline" text={gt('gt.neverLoaded')} />
        : stale ? <Banner tone="info" icon="cloud-off-outline" text={gt('gt.offline', { x: fmtDateTime(exp.at) })} /> : null}
      <Button title={gt('gt.unexpected')} icon="truck-outline" variant="dangerOutline" block onPress={() => setSheet({})} />
      <Section title={gt('gt.expected')}>
        {rows.length ? (
          <Card flush>
            {rows.map((r) => (
              <ListRow key={`${r.source}:${r.ref_id}`} id={r.ref_id} title={`${r.number} · ${r.supplier}`}
                subtitle={r.lines.slice(0, 2).map((l) => `${l.material} ${fmtQty(l.qty)} ${l.uom}`).join('; ') + (r.lines.length > 2 ? ` +${r.lines.length - 2}` : '')}
                meta={`${r.expected_date ? fmtDate(r.expected_date) : '—'}${r.overdue ? ` · ${gt('gt.late')}` : ''} → ${r.store}`}
                icon={r.source === 'po' ? 'truck-delivery-outline' : 'swap-horizontal'} iconTone={r.overdue ? 'warning' : 'primary'}
                chip={r.arrival_status === 'waiting' ? { label: gt('gt.waiting'), tone: 'warning' }
                  : r.arrival_status === 'received' ? { label: gt('gt.received'), tone: 'success' } : { label: gt('gt.arrived'), tone: 'info', icon: 'check' }}
                onPress={r.arrival_status ? undefined : () => setSheet({ row: r })} chevron={!r.arrival_status} />
            ))}
          </Card>
        ) : <EmptyState compact icon="truck-check-outline" title={gt('gt.none')} body={gt('gt.none.body')} />}
      </Section>
      {arrivals.length ? (
        <Section title={gt('gt.arrivalsToday')}>
          <Card flush>
            {arrivals.map((a) => (
              <ListRow key={a.id} id={a.id} title={`${a.vehicle_plate ?? '—'} · ${a.supplier_name ?? a.number}`} subtitle={fmtDateTime(a.arrived_at)}
                icon={a.kind === 'unexpected' ? 'truck-outline' : 'truck-check-outline'} iconTone={a.kind === 'unexpected' ? 'danger' : 'success'}
                chip={a.status === 'waiting' ? { label: a.kind === 'unexpected' ? gt('gt.notExpected') : gt('gt.waiting'), tone: a.kind === 'unexpected' ? 'danger' : 'warning' }
                  : a.status === 'received' ? { label: gt('gt.received'), tone: 'success' } : { label: gt('gt.turnedAway'), tone: 'neutral' }}
                sync={a._pending ? 'pending' : null} />
            ))}
          </Card>
        </Section>
      ) : null}
      {sheet ? <CheckInSheet row={sheet.row} projectId={project.id} onClose={() => setSheet(null)} /> : null}
    </Screen>
  );
}

function CheckInSheet({ row, projectId, onClose }: { row?: ExpectedDelivery; projectId: string; onClose: () => void }) {
  const unexpected = !row;
  const [f, setF] = useState({ plate: '', driver: '', phone: '', dn: '', from: '', note: '' });
  const [errors, setErrors] = useState<Errors>({});
  const set = (k: keyof typeof f) => (v: string) => setF({ ...f, [k]: v });
  const save = () => {
    const e: Errors = {};
    if (unexpected && !f.from.trim()) e.from = gt('gt.need.from');
    if (unexpected && !f.note.trim()) e.note = gt('gt.need.what');
    if (row?.source !== 'transfer' && !f.plate.trim()) e.plate = 'Enter the plate number';
    setErrors(e);
    if (Object.keys(e).length) return;
    try {
      const id = uuid();
      enqueue('gate_check_in', {
        id, project_id: projectId, kind: unexpected ? 'unexpected' : row.source, po_id: row?.source === 'po' ? row.ref_id : null,
        transfer_id: row?.source === 'transfer' ? row.ref_id : null, supplier_name: unexpected ? f.from.trim() : null,
        vehicle_plate: f.plate.trim().toUpperCase() || null, driver_name: f.driver.trim() || null, driver_phone: f.phone.trim() || null,
        delivery_note_no: f.dn.trim() || null, note: f.note.trim() || null, at: new Date().toISOString(),
      }, { entityType: 'gate_arrival', entityId: id, label: `${row?.number ?? 'Unexpected'} arrived ${f.plate.trim().toUpperCase()}` });
      haptic(unexpected ? 'reject' : 'confirm');
      toast.success(gt('gt.checkedIn', { x: row?.number ?? f.plate.trim().toUpperCase() }));
      onClose();
    } catch (err) { showError(err); }
  };
  return (
    <Sheet visible onClose={onClose} title={unexpected ? gt('gt.unexpected') : `${gt('gt.arrived')}: ${row.number}`}
      subtitle={unexpected ? gt('gt.unexpected.hint') : `${row.supplier} → ${row.store}`}
      footer={<Button title={gt('gt.checkIn')} icon="check" variant={unexpected ? 'danger' : 'hero'} block onPress={save} />}>
      {unexpected ? <Field label={gt('gt.from')} value={f.from} onChangeText={set('from')} error={errors.from} autoCapitalize="words" /> : null}
      <Field label={t('common.plate')} value={f.plate} onChangeText={set('plate')} autoCapitalize="characters" placeholder="AA-3-12345" error={errors.plate}
        optional={row?.source === 'transfer'} leadingIcon="car-outline" />
      <Field label={t('common.driver')} optional value={f.driver} onChangeText={set('driver')} autoCapitalize="words" />
      <Field label={gt('gt.driverPhone')} optional value={f.phone} onChangeText={set('phone')} keyboardType="phone-pad" />
      <Field label={gt('gt.dn')} optional value={f.dn} onChangeText={set('dn')} />
      <Field label={unexpected ? gt('gt.bringing') : gt('gt.note')} optional={!unexpected} value={f.note} onChangeText={set('note')} error={errors.note} />
    </Sheet>
  );
}

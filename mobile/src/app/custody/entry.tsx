// One custody entry (offline, through the outbox): accept from the store, record use / return / handover / damage,
// count with a witness, accept a handover, fix a held entry or verify someone else's use. ?mode= picks the form.
import React, { useState } from 'react';
import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { get } from '../../lib/db';
import { elementLabel, personName, specLabel, specUom } from '../../lib/queries';
import { useLocale } from '../../lib/i18n';
import type { CustodyLine, CustodyMove } from '../../lib/contract-custody';
import { custodyFree } from '../../lib/optimistic-custody';
import { ct } from '../../lib/custody-i18n';
import { enqueue, uuid } from '../../lib/sync';
import { space } from '../../theme';
import {
  ActionBar, Banner, Card, ChipGroup, Field, InfoRow, ListRow, PhotoStrip, QuantityStepper, ReasonSheet, Screen, haptic, showError, toast,
  useForm, type Errors,
} from '../../components/ui';
import { ElementPicker, PersonPicker, StorePicker } from '../../components/pickers';
import { locText } from './index';

type Mode = 'menu' | 'use' | 'return' | 'transfer' | 'damage' | 'count' | 'accept' | 'handover' | 'held' | 'verify';
type LossKind = 'damage' | 'waste' | 'loss';
const fmt = (v: number) => String(Math.round(v * 1000) / 1000);

export default function CustodyEntry() {
  useLocale();
  const { profile, project } = useSession();
  const p = useLocalSearchParams<{ mode?: Mode; spec?: string; block?: string; level?: string; zone?: string; line?: string; move?: string }>();
  const mode: Mode = p.mode ?? 'menu';
  const form = useForm();
  const [id] = useState(uuid);
  const [q, setQ] = useState('');
  const [element, setElement] = useState<string | null>(null);
  const [store, setStore] = useState<string | null>(null);
  const [toHolder, setToHolder] = useState<string | null>(null);
  const [toElement, setToElement] = useState<string | null>(null);
  const [loss, setLoss] = useState<LossKind>('damage');
  const [cause, setCause] = useState('');
  const [note, setNote] = useState('');
  const [witness, setWitness] = useState<string | null>(null);
  const [errors, setErrors] = useState<Errors>({});
  const [rejecting, setRejecting] = useState(false);

  const line = useData(() => (p.line ? get<CustodyLine>('custody_lines', p.line) : null), [p.line]);
  const move = useData(() => (p.move ? get<CustodyMove>('custody_moves', p.move) : null), [p.move]);
  const loc = { block_id: p.block || null, level_id: p.level || null, zone_id: p.zone || null };
  const spec = p.spec ?? line?.material_spec_id ?? move?.material_spec_id ?? '';
  const uom = spec ? specUom(spec) : '';
  const free = useData(() => (p.spec ? custodyFree(project.id, profile.id, p.spec, loc) : 0), [project.id, profile.id, p.spec, p.block, p.level, p.zone]);
  const n = Number(q.replace(',', '.'));
  const done = (msg: string) => { haptic('confirm'); toast.success(msg); router.back(); };
  const sub = mode === 'menu' || ['use', 'return', 'transfer', 'damage', 'count'].includes(mode) ? `${specLabel(spec)} · ${locText(loc)}` : specLabel(spec);

  const record = () => {
    const e: Errors = {};
    if (!(n > 0) && mode !== 'count') e.qty = ct('cu.err.qty');
    if (mode === 'use' && !element) e.element = ct('cu.err.element');
    if (mode === 'return' && !store) e.store = ct('cu.err.store');
    if (mode === 'transfer' && !toHolder && !toElement) e.to = ct('cu.err.to');
    if (mode === 'damage' && !cause.trim()) e.cause = ct('cu.err.cause');
    if (mode === 'count' && !(q.trim() !== '' && n >= 0)) e.qty = ct('cu.err.qty');
    if (mode === 'count' && !witness) e.witness = ct('cu.err.witness');
    setErrors(e);
    if (Object.keys(e).length) { form.focusFirstError(e); return; }
    try {
      if (mode === 'count') {
        enqueue('custody_count', { id, project_id: project.id, material_spec_id: spec, counted: n, witness_id: witness!, ...loc, note: note || null },
          { entityType: 'custody_count', entityId: id, label: `${ct('cu.count')} ${specLabel(spec)}` });
      } else {
        const kind = mode === 'damage' ? loss : mode;
        enqueue('custody_record', {
          id, project_id: project.id, kind: kind as 'use', material_spec_id: spec, qty: n, ...loc, event_at: new Date().toISOString(),
          element_id: mode === 'use' ? element : null, store_id: mode === 'return' ? store : null,
          to_holder_id: mode === 'transfer' ? toHolder : null, to_element_id: mode === 'transfer' ? toElement : null,
          cause: mode === 'damage' || mode === 'return' ? cause.trim() || null : null, note: note.trim() || null,
        }, { entityType: 'custody_move', entityId: id, label: `${ct(`cu.${mode === 'damage' ? 'damage' : mode}` as 'cu.use')} ${fmt(n)} ${uom}` });
      }
      done(ct('cu.saved'));
    } catch (err) { showError(err); }
  };

  const act = (payload: Parameters<typeof enqueue<'custody_action'>>[1], label: string) => {
    try {
      enqueue('custody_action', payload, { entityType: 'custody_move', entityId: payload.move_id ?? payload.line_id ?? id, label });
      done(ct('cu.saved'));
    } catch (err) { showError(err); }
  };

  if (mode === 'menu') {
    const item = (m: Mode, icon: Parameters<typeof ListRow>[0]['icon'], label: string) => (
      <ListRow id={m} title={label} icon={icon} chevron onPress={() => router.push(`/custody/entry?mode=${m}&spec=${spec}${p.block ? `&block=${p.block}` : ''}${p.level ? `&level=${p.level}` : ''}${p.zone ? `&zone=${p.zone}` : ''}` as Href)} />
    );
    return (
      <Screen gap={space[4]}>
        <Stack.Screen options={{ title: specLabel(spec) }} />
        <Card>
          <InfoRow label={ct('cu.inCustody')} value={`${fmt(free)} ${uom}`} />
          <InfoRow label={ct('cu.title')} value={locText(loc)} />
        </Card>
        <Card flush>
          {item('use', 'check-circle-outline', ct('cu.use'))}
          {item('return', 'keyboard-return', ct('cu.return'))}
          {item('transfer', 'swap-horizontal', ct('cu.transfer'))}
          {item('damage', 'delete-variant', ct('cu.damage'))}
          {item('count', 'counter', ct('cu.count'))}
        </Card>
      </Screen>
    );
  }

  if (mode === 'accept' && line) {
    const left = Number(line.issued_qty) - Number(line.accepted_qty) - Number(line.recalled_qty);
    return (
      <Screen form={form} footer={<ActionBar primary={{ title: ct('cu.accept'), icon: 'check', variant: 'hero',
        onPress: () => { if (!(n > 0) || n > left + 0.0005) { setErrors({ qty: ct('cu.err.qty') }); return; } act({ action: 'accept', line_id: line.id, qty: n }, `${ct('cu.accept')} ${fmt(n)} ${uom}`); } }} />}>
        <Stack.Screen options={{ title: ct('cu.accept') }} />
        <Card>
          <InfoRow label={specLabel(line.material_spec_id)} value={ct('cu.issued', { q: fmt(Number(line.issued_qty)), n: line.miv_number })} />
          <InfoRow label={ct('cu.usedOn')} value={`${elementLabel(line.element_id)} · ${locText(line)}`} />
          <InfoRow label={ct('cu.from', { p: '' }).trim()} value={personName(line.issued_by)} />
        </Card>
        <Banner tone="info" text={ct('cu.accept.hint')} />
        <QuantityStepper label={ct('cu.qty')} value={q} onChange={setQ} unit={uom} fill={{ label: fmt(left), value: left }} max={left} error={errors.qty} name="qty" />
      </Screen>
    );
  }

  if ((mode === 'handover' || mode === 'held' || mode === 'verify') && move) {
    const qty0 = Number(move.declared_qty ?? -move.qty);
    const primary = mode === 'handover'
      ? { title: ct('cu.accept'), onPress: () => act({ action: 'accept_transfer', move_id: move.id }, ct('cu.accept')) }
      : mode === 'verify'
        ? { title: ct('cu.verify'), onPress: () => act({ action: 'verify', move_id: move.id }, ct('cu.verify')) }
        : { title: ct('cu.resubmit'), onPress: () => { if (!(n > 0)) { setErrors({ qty: ct('cu.err.qty') }); return; } act({ action: 'resubmit', move_id: move.id, qty: n }, ct('cu.resubmit')); } };
    const reject = mode === 'handover' ? 'reject_transfer' : mode === 'verify' ? 'reject' : 'cancel';
    return (
      <Screen form={form} footer={<ActionBar primary={{ ...primary, icon: 'check', variant: 'hero' }}
        secondary={{ title: mode === 'held' ? ct('cu.cancel') : ct('cu.reject'), variant: 'danger', onPress: () => setRejecting(true) }} />}>
        <Stack.Screen options={{ title: mode === 'verify' ? ct('cu.toVerify') : mode === 'held' ? ct('cu.held') : ct('cu.handovers') }} />
        <Card>
          <InfoRow label={specLabel(move.material_spec_id)} value={`${fmt(qty0)} ${uom}`} />
          {move.kind === 'use' ? <InfoRow label={ct('cu.usedOn')} value={elementLabel(move.element_id)} /> : null}
          <InfoRow label={ct('cu.title')} value={locText(move)} />
          <InfoRow label={ct('cu.by', { p: '' }).trim()} value={personName(move.recorded_by)} />
          {move.note ? <InfoRow label={ct('cu.note')} value={move.note} /> : null}
        </Card>
        {mode === 'held' ? <>
          <Banner tone="warning" text={ct('cu.err.more', { n: fmt(custodyFree(project.id, move.holder_id, move.material_spec_id, move)) })} />
          <QuantityStepper label={ct('cu.qty')} value={q} onChange={setQ} unit={uom} error={errors.qty} name="qty" />
        </> : null}
        <ReasonSheet visible={rejecting} onClose={() => setRejecting(false)} title={mode === 'held' ? ct('cu.cancel') : ct('cu.reject')}
          reasons={[ct('cu.r.wrongQty'), ct('cu.r.notDone'), ct('cu.r.wrongElement'), ct('cu.r.notReceived')]} confirmLabel={ct('cu.done')} variant="danger"
          allowEmpty={mode !== 'verify'}
          onConfirm={(reason) => { setRejecting(false); act({ action: reject, move_id: move.id, reason, note: reason }, ct('cu.reject')); }} />
      </Screen>
    );
  }

  const title = mode === 'use' ? ct('cu.use') : mode === 'return' ? ct('cu.return') : mode === 'transfer' ? ct('cu.transfer') : mode === 'damage' ? ct('cu.damage') : ct('cu.count');
  const over = mode !== 'count' && n > free + 0.0005;
  return (
    <Screen form={form} footer={<ActionBar summary={`${ct('cu.inCustody')}: ${fmt(free)} ${uom}`} warning={over}
      primary={{ title: ct('cu.save'), icon: 'check', variant: 'hero', onPress: record }} />}>
      <Stack.Screen options={{ title }} />
      <Card><InfoRow label={sub} value={`${fmt(free)} ${uom}`} /></Card>
      {mode === 'count' ? <Banner tone="info" text={ct('cu.count.hint')} /> : null}
      {mode === 'damage' ? (
        <ChipGroup<LossKind> label={ct('cu.cause')} value={loss} onChange={setLoss}
          options={[{ value: 'damage', label: ct('cu.kind.damage') }, { value: 'waste', label: ct('cu.kind.waste') }, { value: 'loss', label: ct('cu.kind.loss') }]} />
      ) : null}
      <QuantityStepper label={mode === 'count' ? ct('cu.counted') : ct('cu.qty')} value={q} onChange={setQ} unit={uom}
        fill={mode === 'count' || mode === 'use' ? null : { label: fmt(free), value: free }}
        warning={over ? ct('cu.err.more', { n: fmt(free) }) : null} error={errors.qty} name="qty" />
      <Card>
        {mode === 'use' ? <ElementPicker projectId={project.id} label={ct('cu.usedOn')} value={element} onChange={setElement} error={errors.element} name="element" /> : null}
        {mode === 'return' ? <StorePicker projectId={project.id} label={ct('cu.store')} value={store} onChange={setStore} error={errors.store} name="store" /> : null}
        {mode === 'transfer' ? <>
          <PersonPicker projectId={project.id} label={ct('cu.toPerson')} optional allowClear value={toHolder} onChange={setToHolder} error={errors.to} name="to" />
          <ElementPicker projectId={project.id} label={ct('cu.toElement')} optional allowClear value={toElement} onChange={setToElement} />
        </> : null}
        {mode === 'count' ? <PersonPicker projectId={project.id} label={ct('cu.witness')} hint={ct('cu.witness.hint')} value={witness} onChange={setWitness} error={errors.witness} name="witness" /> : null}
        {mode === 'damage' || mode === 'return' ? <Field label={ct('cu.cause')} optional={mode === 'return'} value={cause} onChangeText={setCause} error={errors.cause} name="cause" autoCapitalize="sentences" /> : null}
        <Field label={ct('cu.note')} optional value={note} onChangeText={setNote} />
      </Card>
      {mode === 'damage' && loss !== 'waste' ? (
        <PhotoStrip projectId={project.id} entityType="custody_move" entityId={id} label={ct('cu.photo')} required={1} />
      ) : null}
      {mode === 'damage' && loss !== 'waste' ? <Banner tone="info" text={ct('cu.photo.hint')} /> : null}
    </Screen>
  );
}

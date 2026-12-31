// Raise a contract notice (draft, outgoing) or record one received (incoming → issued straight away) through
// save_contract_notice — online. The server sets the number, the deadline from the project notice period and
// re-checks the role (office engineer / coordinator / manager / admin).
import React, { useState } from 'react';
import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';
import { useSession, useSyncState } from '../../lib/app';
import { useLocale } from '../../lib/i18n';
import { today } from '../../lib/format';
import { uuid } from '../../lib/sync';
import type { NoticeDelivery, NoticeDirection, NoticeType } from '../../lib/contract-notices';
import { canWriteNotices, noticeRpc, refreshNotices } from '../../lib/notices';
import { nt, ntDelivery, ntType } from '../../lib/notices-i18n';
import { DateField } from '../../components/pickers';
import { space } from '../../theme';
import {
  ActionBar, Banner, Card, ChipGroup, EmptyState, Field, Screen, Segmented, haptic, showError, toast, useForm, type Errors,
} from '../../components/ui';

const TYPES: NoticeType[] = ['delay', 'variation', 'instruction', 'defects', 'payment', 'claim', 'eot', 'suspension', 'termination', 'other'];
const DELIVERY: NoticeDelivery[] = ['hand', 'email', 'letter', 'courier', 'portal', 'other'];

export default function NewNotice() {
  useLocale();
  const p = useLocalSearchParams<{ dir?: NoticeDirection }>();
  const { profile, project } = useSession();
  const sync = useSyncState();
  const form = useForm();
  const [id] = useState(uuid);
  const [dir, setDir] = useState<NoticeDirection>(p.dir === 'incoming' ? 'incoming' : 'outgoing');
  const [type, setType] = useState<NoticeType>('delay');
  const [title, setTitle] = useState('');
  const [desc, setDesc] = useState('');
  const [event, setEvent] = useState<string | null>(null);
  const [disc, setDisc] = useState<string | null>(null);
  const [received, setReceived] = useState<string>(today());
  const [party, setParty] = useState('');
  const [ref, setRef] = useState('');
  const [delivery, setDelivery] = useState<NoticeDelivery | null>(null);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);

  if (!canWriteNotices(profile.role)) {
    return <Screen><Stack.Screen options={{ title: nt('nc.raise') }} /><EmptyState icon="lock-outline" title={nt('nc.readOnly')} /></Screen>;
  }

  const save = async () => {
    const e: Errors = {};
    if (!title.trim()) e.title = nt('nc.err.title');
    setErrors(e);
    if (Object.keys(e).length) { form.focusFirstError(e); return; }
    if (!sync.online) { showError(new Error(nt('nc.err.offline'))); return; }
    setBusy(true);
    try {
      await noticeRpc('save_contract_notice', {
        id, project_id: project.id, notice_type: type, direction: dir, title: title.trim(), description: desc.trim() || undefined,
        event_date: event ?? undefined, discovered_on: disc ?? undefined,
        ...(dir === 'incoming' ? { sender: party.trim() || undefined, issued_on: received } : { recipient: party.trim() || undefined }),
        reference: ref.trim() || undefined, delivery_method: delivery ?? undefined,
      });
      await refreshNotices(project.id).catch(() => undefined);
      haptic('confirm'); toast.success(nt('nc.saved'));
      router.replace(`/notices/${id}` as Href);
    } catch (err) { showError(err); } finally { setBusy(false); }
  };

  return (
    <Screen form={form} gap={space[4]} footer={<ActionBar primary={{ title: nt('nc.save'), icon: 'check', variant: 'hero', busy, onPress: () => void save() }} />}>
      <Stack.Screen options={{ title: dir === 'incoming' ? nt('nc.record') : nt('nc.raise') }} />
      {!sync.online ? <Banner tone="warning" icon="cloud-off-outline" text={nt('nc.err.offline')} /> : null}
      <Segmented<NoticeDirection> label={nt('nc.dir')} value={dir} onChange={setDir}
        options={[{ value: 'outgoing', label: nt('nc.outgoing') }, { value: 'incoming', label: nt('nc.incoming') }]} />
      <ChipGroup<NoticeType> label={nt('nc.type')} value={type} onChange={setType} options={TYPES.map((v) => ({ value: v, label: ntType(v) }))} />
      <Card>
        <Field label={nt('nc.titleF')} placeholder={nt('nc.titleHint')} value={title} onChangeText={setTitle} error={errors.title} name="title" autoCapitalize="sentences" />
        <Field label={nt('nc.desc')} optional value={desc} onChangeText={setDesc} multiline autoCapitalize="sentences" />
        <DateField label={nt('nc.event')} optional value={event} onChange={setEvent} />
        <DateField label={nt('nc.discovered')} optional value={disc} onChange={setDisc} />
        {dir === 'incoming' ? <DateField label={nt('nc.received')} value={received} onChange={setReceived} /> : null}
        <Field label={dir === 'incoming' ? nt('nc.sender') : nt('nc.recipient')} optional value={party} onChangeText={setParty} />
        <Field label={nt('nc.reference')} optional value={ref} onChangeText={setRef} />
      </Card>
      <ChipGroup<NoticeDelivery> label={nt('nc.delivery')} value={delivery} onChange={setDelivery} options={DELIVERY.map((d) => ({ value: d, label: ntDelivery(d) }))} />
      <Banner tone="info" text={nt('nc.periodHint')} />
    </Screen>
  );
}

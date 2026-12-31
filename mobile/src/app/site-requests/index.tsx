// Site administration requests (offline): ask for transport, accommodation, welfare items or PPE; the coordinator
// decides on the web and names who handles it. The person handling it marks it done here.
import React, { useState } from 'react';
import { Stack } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { list } from '../../lib/db';
import { isoDate } from '../../lib/format';
import { useLocale } from '../../lib/i18n';
import { enqueue, uuid } from '../../lib/sync';
import {
  SITE_REQUEST_CATEGORIES, type SiteAdminRequest, type SiteRequestCategory, type SiteRequestStatus,
} from '../../lib/contract-labour';
import { lt } from '../../lib/labour-i18n';
import { space } from '../../theme';
import type { Tone } from '../../theme/tokens';
import {
  ActionBar, Card, ChipGroup, EmptyState, Field, ListRow, Screen, Section, haptic, showError, toast, useForm, type Errors,
} from '../../components/ui';

const TONE: Record<SiteRequestStatus, Tone> = { open: 'warning', approved: 'info', in_progress: 'primary', done: 'success', rejected: 'danger', cancelled: 'neutral' };
const ahead = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return isoDate(d); };

export default function SiteRequestsScreen() {
  useLocale();
  const { profile, project } = useSession();
  const form = useForm();
  const [cat, setCat] = useState<SiteRequestCategory>('ppe');
  const [title, setTitle] = useState('');
  const [qty, setQty] = useState('');
  const [needed, setNeeded] = useState<string>('');
  const [urgent, setUrgent] = useState<'normal' | 'urgent'>('normal');
  const [details, setDetails] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const d = useData(() => {
    const all = list<SiteAdminRequest>('site_admin_requests', { project: project.id }).sort((a, b) => b.created_at.localeCompare(a.created_at));
    return {
      mine: all.filter((r) => r.requested_by === profile.id).slice(0, 30),
      handle: all.filter((r) => r.owner_id === profile.id && (r.status === 'approved' || r.status === 'in_progress')),
    };
  }, [project.id, profile.id]);

  const save = () => {
    const e: Errors = {};
    if (!title.trim()) e.title = lt('lb.req.needWhat');
    setErrors(e);
    if (Object.keys(e).length) { form.focusFirstError(e); return; }
    try {
      const id = uuid();
      enqueue('save_site_request', { id, project_id: project.id, category: cat, title: title.trim(), details: details.trim() || undefined,
        qty: qty ? Number(qty) : null, needed_by: needed || null, priority: urgent },
        { entityType: 'site_admin_request', entityId: id, label: `Site request ${title.trim()}` });
      haptic('confirm'); toast.success(lt('lb.req.saved'));
      setTitle(''); setQty(''); setDetails(''); setNeeded(''); setUrgent('normal');
    } catch (err) { showError(err); }
  };
  const done = (id: string) => {
    try {
      enqueue('site_request_action', { request_id: id, action: 'done' }, { entityType: 'site_admin_request', entityId: id, label: 'Site request done' });
      haptic('confirm'); toast.success(lt('lb.req.doneOk'));
    } catch (err) { showError(err); }
  };
  const row = (r: SiteAdminRequest & { _pending?: string }, onPress?: (id: string) => void) => (
    <ListRow key={r.id} id={r.id} title={`${r.title}${r.qty ? ` × ${Number(r.qty)}` : ''}`}
      subtitle={`${lt(`lb.req.${r.category}` as const)} · ${r.number}${r.needed_by ? ` · ${r.needed_by}` : ''}`}
      meta={onPress ? lt('lb.req.done') : r.decision_comment ?? r.done_note} icon="clipboard-text-outline" iconTone={r.priority === 'urgent' ? 'danger' : TONE[r.status]}
      chip={{ label: lt(`lb.req.status.${r.status}` as const), tone: TONE[r.status] }} sync={r._pending ? 'pending' : null}
      chevron={!!onPress} onPress={onPress} />
  );

  return (
    <Screen form={form} gap={space[4]} footer={<ActionBar primary={{ title: lt('lb.req.save'), variant: 'hero', icon: 'send-outline', onPress: save }} />}>
      <Stack.Screen options={{ title: lt('lb.req') }} />
      {d.handle.length ? <Section title={lt('lb.req.toHandle')}><Card flush>{d.handle.map((r) => row(r, done))}</Card></Section> : null}
      <Card>
        <ChipGroup<SiteRequestCategory> label={lt('lb.req.for')} value={cat} onChange={setCat}
          options={SITE_REQUEST_CATEGORIES.map((c) => ({ value: c, label: lt(`lb.req.${c}` as const) }))} />
        <Field label={lt('lb.req.what')} value={title} onChangeText={setTitle} error={errors.title} name="title" placeholder={lt('lb.req.what.ph')} />
        <Field label={lt('lb.req.qty')} value={qty} onChangeText={setQty} keyboardType="decimal-pad" optional />
        <ChipGroup<string> label={lt('lb.req.needed')} scroll value={needed} onChange={setNeeded}
          options={[{ value: '', label: lt('lb.req.anyDay') }, ...[0, 1, 2, 3, 7].map((k) => ({ value: ahead(k), label: ahead(k).slice(5) }))]} />
        <ChipGroup<'normal' | 'urgent'> value={urgent} onChange={setUrgent}
          options={[{ value: 'normal', label: lt('lb.req.normal') }, { value: 'urgent', label: lt('lb.req.urgent'), tone: 'danger' }]} />
        <Field label={lt('lb.req.details')} value={details} onChangeText={setDetails} multiline optional />
      </Card>
      <Section title={lt('lb.req.mine')}>
        {d.mine.length ? <Card flush>{d.mine.map((r) => row(r))}</Card>
          : <EmptyState compact icon="clipboard-text-outline" title={lt('lb.req.none')} body={lt('lb.req.none.body')} />}
      </Section>
    </Screen>
  );
}

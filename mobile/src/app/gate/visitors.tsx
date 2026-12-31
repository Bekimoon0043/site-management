// Gate: visitor log — sign in (host, purpose, ID, PPE, safety briefing or induction) and sign out. Outbox, works offline;
// the host is notified when it syncs (visitor_in / visitor_out, 20261231000070_gate_control.sql).
import React, { useState } from 'react';
import { Stack } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { visitorsOnSite, visitorsToday } from '../../lib/optimistic-gate';
import { gt } from '../../lib/gate-i18n';
import { members } from '../../lib/queries';
import { enqueue, uuid } from '../../lib/sync';
import { fmtDateTime, today } from '../../lib/format';
import { useLocale } from '../../lib/i18n';
import type { SiteVisitor } from '../../lib/contract-handover';
import {
  ActionBar, Banner, Card, EmptyState, Field, ListRow, Picker, Screen, Section, Segmented, Sheet, Button, confirm, haptic, showError, toast,
  type Errors, type Option,
} from '../../components/ui';

const NOT_HOSTS = ['client', 'consultant', 'supervisor'];

export default function GateVisitors() {
  const { project } = useSession();
  useLocale();
  const onSite = useData(() => visitorsOnSite(project.id), [project.id]);
  const left = useData(() => visitorsToday(project.id, today()), [project.id]);
  const [adding, setAdding] = useState(false);

  const signOut = (v: SiteVisitor) => confirm(gt('gt.signOut'), v.name, () => {
    try {
      enqueue('visitor_out', { visitor_id: v.id, at: new Date().toISOString() }, { entityType: 'site_visitor', entityId: v.id, label: `${v.name} out` });
      haptic('confirm');
      toast.success(gt('gt.signedOut', { x: v.name }));
    } catch (err) { showError(err); }
  }, gt('gt.signOut'));

  return (
    <Screen footer={<ActionBar primary={{ title: gt('gt.signIn'), icon: 'account-outline', variant: 'hero', onPress: () => setAdding(true) }} />}>
      <Stack.Screen options={{ title: gt('gt.visitors') }} />
      <Section title={`${gt('gt.onSite')} · ${onSite.length}`}>
        {onSite.length ? (
          <Card flush>
            {onSite.map((v) => (
              <ListRow key={v.id} id={v.id} title={`${v.name}${v.company ? ` · ${v.company}` : ''}`}
                subtitle={`${v.purpose} · ${v.host_name ?? ''}`} meta={gt('gt.since', { x: fmtDateTime(v.time_in) })}
                icon="account-clock-outline" chip={{ label: gt('gt.signOut'), tone: 'primary', icon: 'logout' }}
                sync={v._pending ? 'pending' : null} onPress={() => signOut(v)} />
            ))}
          </Card>
        ) : <EmptyState compact icon="account-multiple-check-outline" title={gt('gt.noVisitors')} body={gt('gt.noVisitors.body')} />}
      </Section>
      {left.length ? (
        <Section title={gt('gt.leftToday')}>
          <Card flush>
            {left.map((v) => (
              <ListRow key={v.id} id={v.id} title={v.name} subtitle={`${fmtDateTime(v.time_in)} → ${fmtDateTime(v.time_out)}`} icon="logout" iconTone="neutral" />
            ))}
          </Card>
        </Section>
      ) : null}
      {adding ? <SignInSheet projectId={project.id} onClose={() => setAdding(false)} /> : null}
    </Screen>
  );
}

function SignInSheet({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const hosts = useData<Option[]>(() => members(projectId).filter((p) => !NOT_HOSTS.includes(p.role))
    .map((p) => ({ id: p.id, label: p.full_name, sub: p.role.replace(/_/g, ' ') })), [projectId]);
  const [f, setF] = useState({ name: '', company: '', purpose: '', id_number: '', phone: '', vehicle_plate: '', badge_no: '', ppe: '' });
  const [host, setHost] = useState<string | null>(null);
  const [safety, setSafety] = useState<'none' | 'briefed' | 'inducted'>('none');
  const [errors, setErrors] = useState<Errors>({});
  const set = (k: keyof typeof f) => (v: string) => setF({ ...f, [k]: v });
  const save = () => {
    const e: Errors = {};
    if (!f.name.trim()) e.name = gt('gt.need.name');
    if (!f.purpose.trim()) e.purpose = gt('gt.need.purpose');
    if (!host) e.host = gt('gt.need.host');
    setErrors(e);
    if (Object.keys(e).length || safety === 'none') return;
    try {
      const id = uuid();
      enqueue('visitor_in', {
        id, project_id: projectId, name: f.name.trim(), company: f.company.trim() || null, host_id: host, host_name: hosts.find((h) => h.id === host)?.label ?? null,
        purpose: f.purpose.trim(), id_number: f.id_number.trim() || null, phone: f.phone.trim() || null, vehicle_plate: f.vehicle_plate.trim().toUpperCase() || null,
        badge_no: f.badge_no.trim() || null, briefing_ack: true, induction_done: safety === 'inducted', ppe_issued: f.ppe.trim() || null,
        at: new Date().toISOString(),
      }, { entityType: 'site_visitor', entityId: id, label: `${f.name.trim()} in` });
      haptic('confirm');
      toast.success(gt('gt.signedIn', { x: f.name.trim() }));
      onClose();
    } catch (err) { showError(err); }
  };
  return (
    <Sheet visible full onClose={onClose} title={gt('gt.signIn')}
      footer={<Button title={gt('gt.signIn')} icon="check" variant="hero" block onPress={save} />}>
      <Field label={gt('gt.name')} value={f.name} onChangeText={set('name')} error={errors.name} autoCapitalize="words" />
      <Field label={gt('gt.company')} optional value={f.company} onChangeText={set('company')} />
      <Field label={gt('gt.purpose')} value={f.purpose} onChangeText={set('purpose')} error={errors.purpose} />
      <Picker label={gt('gt.host')} value={host} options={hosts} onChange={setHost} error={errors.host} />
      <Segmented<'none' | 'briefed' | 'inducted'> value={safety} onChange={setSafety} accessibilityLabel={gt('gt.safety')} options={[
        { value: 'none', label: gt('gt.notBriefed') }, { value: 'briefed', label: gt('gt.briefed') }, { value: 'inducted', label: gt('gt.inducted') },
      ]} />
      {safety === 'none' ? <Banner tone="warning" icon="hard-hat" text={gt('gt.briefing.need')} /> : null}
      <Field label={gt('gt.ppe')} optional value={f.ppe} onChangeText={set('ppe')} placeholder={gt('gt.ppe.ph')} />
      <Field label={gt('gt.idNo')} optional value={f.id_number} onChangeText={set('id_number')} />
      <Field label={gt('gt.phone')} optional value={f.phone} onChangeText={set('phone')} keyboardType="phone-pad" />
      <Field label={gt('gt.badge')} optional value={f.badge_no} onChangeText={set('badge_no')} />
    </Sheet>
  );
}

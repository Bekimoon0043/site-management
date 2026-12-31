// One contract notice: dates, countdown, what is next, and the steps the user's role may take (issue, acknowledge,
// record the response, close, time-bar, reopen) through contract_notice_action — online; the server re-checks.
import React, { useState } from 'react';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useSession, useSyncState } from '../../lib/app';
import { useLocale } from '../../lib/i18n';
import { fmtDate, today } from '../../lib/format';
import type { ContractNotice, NoticeDelivery } from '../../lib/contract-notices';
import { SENIOR_NOTICE_TYPES } from '../../lib/contract-notices';
import { cachedNotices, countdown, noticeActions, noticeNextT, noticeRpc, refreshNotices, type NoticeAction } from '../../lib/notices';
import { nt, ntDelivery, ntStatus, ntType } from '../../lib/notices-i18n';
import { DateField } from '../../components/pickers';
import { space } from '../../theme';
import {
  Banner, Button, Card, ChipGroup, EmptyState, Field, InfoRow, Screen, Section, Sheet, haptic, showError, toast,
} from '../../components/ui';

const DELIVERY: NoticeDelivery[] = ['hand', 'email', 'letter', 'courier', 'portal', 'other'];
const NEEDS_REASON: NoticeAction[] = ['close', 'time_bar', 'reopen'];

export default function NoticeDetail() {
  useLocale();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { profile, project } = useSession();
  const sync = useSyncState();
  const [n, setN] = useState<ContractNotice | null>(() => cachedNotices(project.id)?.rows.find((r) => r.id === id) ?? null);
  const [act, setAct] = useState<NoticeAction | null>(null);
  const [date, setDate] = useState<string>(today());
  const [ref, setRef] = useState('');
  const [delivery, setDelivery] = useState<NoticeDelivery | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  if (!n) return <Screen><Stack.Screen options={{ title: nt('nc.title') }} /><EmptyState icon="bell-outline" title={nt('nc.none')} /></Screen>;
  const c = countdown(n);
  const actions = noticeActions(n, profile.role);
  const senior = SENIOR_NOTICE_TYPES.includes(n.notice_type) && n.status === 'draft' && n.direction === 'outgoing' && !actions.includes('issue');

  const start = (a: NoticeAction) => {
    setAct(a); setDate(today()); setRef(''); setText(''); setErr(null);
    setDelivery(n.delivery_method ?? null);
  };
  const submit = async () => {
    if (!act) return;
    if (!sync.online) { showError(new Error(nt('nc.err.offline'))); return; }
    if (NEEDS_REASON.includes(act) && !text.trim()) { setErr(nt('nc.err.reason')); return; }
    setBusy(true);
    try {
      await noticeRpc('contract_notice_action', {
        notice_id: n.id, action: act,
        ...(act === 'issue' ? { issued_on: date, reference: ref.trim() || undefined, delivery_method: delivery ?? undefined } : {}),
        ...(act === 'acknowledge' ? { acknowledged_on: date } : {}),
        ...(act === 'respond' ? { responded_on: date, response_ref: ref.trim() || undefined, note: text.trim() || undefined } : {}),
        ...(NEEDS_REASON.includes(act) ? { reason: text.trim() } : {}),
      });
      const fresh = await refreshNotices(project.id);
      setN(fresh.rows.find((r) => r.id === n.id) ?? n);
      setAct(null);
      haptic('confirm'); toast.success(nt('nc.act.done'));
    } catch (e) { showError(e); } finally { setBusy(false); }
  };

  const next = noticeNextT(n);
  return (
    <Screen gap={space[4]}>
      <Stack.Screen options={{ title: n.number }} />
      <Card stripe={c.tone === 'danger' ? 'danger' : c.tone === 'warning' ? 'warning' : null}>
        <InfoRow label={nt('nc.titleF')} value={n.title} strong />
        <InfoRow label={nt('nc.type')} value={ntType(n.notice_type)} />
        <InfoRow label={nt('nc.dir')} value={n.direction === 'incoming' ? nt('nc.incoming') : nt('nc.outgoing')} />
        <InfoRow label={nt('nc.status')} value={ntStatus(n.status)} strong />
        {c.text ? <InfoRow label={nt('nc.countdown')} value={c.text}
          tone={c.tone === 'danger' ? 'danger' : c.tone === 'warning' ? 'warning' : c.tone === 'success' ? 'success' : 'default'} /> : null}
        {n.issued_late ? <InfoRow label={nt('nc.issuedOn')} value={nt('nc.late')} tone="danger" /> : null}
      </Card>
      {next ? <Banner tone={c.tone === 'danger' ? 'danger' : 'info'} title={nt('nc.next')} text={next} /> : null}
      {senior ? <Banner tone="info" text={nt('nc.senior', { t: ntType(n.notice_type) })} /> : null}
      <Card>
        {n.event_date ? <InfoRow label={nt('nc.event')} value={fmtDate(n.event_date)} /> : null}
        {n.discovered_on ? <InfoRow label={nt('nc.discovered')} value={fmtDate(n.discovered_on)} /> : null}
        {n.deadline ? <InfoRow label={nt('nc.deadline')} value={fmtDate(n.deadline)} tone={n.is_overdue ? 'danger' : 'default'} /> : null}
        {n.issued_on ? <InfoRow label={n.direction === 'incoming' ? nt('nc.received') : nt('nc.issuedOn')} value={fmtDate(n.issued_on)} /> : null}
        {n.acknowledged_on ? <InfoRow label={nt('nc.ackOn')} value={fmtDate(n.acknowledged_on)} /> : null}
        {n.response_due ? <InfoRow label={nt('nc.respDue')} value={fmtDate(n.response_due)} tone={n.response_overdue ? 'danger' : 'default'} /> : null}
        {n.responded_on ? <InfoRow label={nt('nc.respOn')} value={fmtDate(n.responded_on)} /> : null}
        {n.response_ref ? <InfoRow label={nt('nc.respRef')} value={n.response_ref} /> : null}
        {n.response_note ? <InfoRow label={nt('nc.respNote')} value={n.response_note} /> : null}
      </Card>
      <Card>
        {n.sender ? <InfoRow label={nt('nc.sender')} value={n.sender} /> : null}
        {n.recipient ? <InfoRow label={nt('nc.recipient')} value={n.recipient} /> : null}
        {n.reference ? <InfoRow label={nt('nc.reference')} value={n.reference} /> : null}
        {n.delivery_method ? <InfoRow label={nt('nc.delivery')} value={ntDelivery(n.delivery_method)} /> : null}
        {n.signatory ? <InfoRow label={nt('nc.signatory')} value={n.signatory} /> : null}
        {n.owner_name ? <InfoRow label={nt('nc.owner')} value={n.owner_name} /> : null}
        {n.closed_reason ? <InfoRow label={nt('nc.closedReason')} value={n.closed_reason} /> : null}
        {n.description ? <InfoRow label={nt('nc.desc')} value={n.description} /> : null}
      </Card>
      {actions.length ? (
        <Section title={nt('nc.next')}>
          {actions.map((a) => (
            <Button key={a} title={nt(`nc.act.${a}` as 'nc.act.issue')} variant={a === 'time_bar' ? 'dangerOutline' : a === actions[0] ? 'primary' : 'outline'} block
              onPress={() => start(a)} disabled={!sync.online} />
          ))}
          {!sync.online ? <Banner tone="warning" icon="cloud-off-outline" text={nt('nc.err.offline')} /> : null}
        </Section>
      ) : null}
      <Sheet visible={!!act} onClose={() => setAct(null)} title={act ? nt(`nc.act.${act}` as 'nc.act.issue') : ''} subtitle={`${n.number} · ${n.title}`}
        footer={<Button title={nt('nc.confirm')} icon="check" busy={busy} variant={act === 'time_bar' ? 'danger' : 'primary'} onPress={() => void submit()} />}>
        {act === 'issue' || act === 'acknowledge' || act === 'respond' ? (
          <DateField label={act === 'issue' ? nt('nc.issuedOn') : act === 'acknowledge' ? nt('nc.ackOn') : nt('nc.respOn')} value={date} onChange={setDate} />
        ) : null}
        {act === 'issue' ? <>
          <Field label={nt('nc.reference')} optional value={ref} onChangeText={setRef} />
          <ChipGroup<NoticeDelivery> label={nt('nc.delivery')} value={delivery} onChange={setDelivery}
            options={DELIVERY.map((d) => ({ value: d, label: ntDelivery(d) }))} />
        </> : null}
        {act === 'respond' ? <>
          <Field label={nt('nc.respRef')} optional value={ref} onChangeText={setRef} />
          <Field label={nt('nc.respNote')} optional value={text} onChangeText={setText} multiline />
        </> : null}
        {act && NEEDS_REASON.includes(act) ? (
          <Field label={nt('nc.reason')} value={text} onChangeText={(v) => { setText(v); setErr(null); }} error={err} multiline autoCapitalize="sentences" />
        ) : null}
      </Sheet>
    </Screen>
  );
}

// One advance (phone): holder, purpose, amounts issued / supported / refunded / recovered, the outstanding balance and its
// history. A manager decides it from the decisions inbox (Decide); the requester can cancel it while it is not yet paid.
import React, { useCallback, useState } from 'react';
import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';
import { useSession } from '../../../lib/app';
import { cancelAdvance, loadAdvance, type AdvanceDetail } from '../../../lib/finance';
import { ft, type FcKey } from '../../../lib/finance-i18n';
import { useLocale } from '../../../lib/i18n';
import { fmtDate, fmtDateTime, fmtMoney } from '../../../lib/format';
import { personName } from '../../../lib/queries';
import { useDecideInbox } from '../../../components/DecideList';
import { FinStatus, FinUpdated, advanceStatus, useFinData } from '../../../components/finance';
import { ActionBar, Banner, Card, Chip, EmptyState, InfoRow, ListRow, ReasonSheet, Row, Screen, Section, Text, showError, toast } from '../../../components/ui';

export default function AdvanceDetailScreen() {
  useLocale();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { profile } = useSession();
  const inbox = useDecideInbox();
  const load = useCallback((pid: string) => loadAdvance(pid, id), [id]);
  const q = useFinData<AdvanceDetail>(`advance:${id}`, load, { advance: null, entries: [] });
  const [cancel, setCancel] = useState(false);
  const [busy, setBusy] = useState(false);
  const a = q.data.advance;
  const waiting = inbox.box.rows.find((r) => r.entity_id === id && r.kind === 'finance' && r.actions.length);

  if (!a) {
    return (
      <Screen refreshControl={q.refresh}>
        <Stack.Screen options={{ title: ft('fc.advances') }} />
        <FinStatus online={q.online} error={q.error} at={q.at} onRetry={() => void q.reload()} />
        {!q.loading ? <EmptyState icon="cash" title={ft('fc.notFound')} body={ft('fc.notFound.body')} /> : null}
      </Screen>
    );
  }
  const st = advanceStatus(a);
  const canCancel = (a.status === 'requested' || a.status === 'approved') && a.requested_by === profile.id;

  const doCancel = async (note: string) => {
    if (!q.online) { toast.error(ft('fc.offline.send')); return; }
    setBusy(true);
    try {
      await cancelAdvance(a.id, note);
      toast.success(ft('fc.cancel.done', { n: a.number }));
      setCancel(false);
      void q.reload();
    } catch (e) { setCancel(false); showError(e); } finally { setBusy(false); }
  };

  const footer = waiting
    ? <ActionBar summary={ft('fc.decide.hint')} primary={{ title: ft('fc.decide'), icon: 'check-decagram-outline', onPress: () => router.push(`/decide/${id}` as Href) }} />
    : canCancel
      ? <ActionBar primary={{ title: ft('fc.cancel'), variant: 'dangerOutline', icon: 'cancel', busy, disabled: busy, onPress: () => setCancel(true) }} />
      : undefined;
  const money = (v: number) => fmtMoney(Number(v));

  return (
    <Screen refreshControl={q.refresh} footer={footer}>
      <Stack.Screen options={{ title: a.number }} />
      <FinStatus online={q.online} error={q.error} at={q.at} onRetry={() => void q.reload()} />
      {a.overdue ? <Banner tone="danger" icon="clock-alert-outline" title={ft('fc.overdue')} text={ft('fc.adv.overdue')} /> : null}
      <Card stripe={a.overdue ? 'danger' : null}>
        <Row wrap gap={6}>
          <Text variant="titleSm">{a.holder_name}</Text>
          <Chip label={st.label} tone={st.tone} />
        </Row>
        <Text tone="muted">{a.purpose}</Text>
        <InfoRow label={ft('fc.f.holder')} value={ft(`fc.hk.${a.holder_kind}` as FcKey)} />
        <InfoRow label={ft('fc.f.amount')} value={money(a.amount)} strong />
        {Number(a.ceiling) !== Number(a.amount) ? <InfoRow label={ft('fc.f.ceiling')} value={money(a.ceiling)} /> : null}
        <InfoRow label={ft('fc.f.settleBy')} value={fmtDate(a.due_date)} tone={a.overdue ? 'danger' : undefined} />
        <InfoRow label={ft('fc.f.requestedBy')} value={`${personName(a.requested_by)} · ${fmtDateTime(a.requested_at)}`} />
        {a.approved_by ? <InfoRow label={ft('fc.f.decidedBy')} value={`${personName(a.approved_by)} · ${fmtDateTime(a.approved_at)}`} /> : null}
        {a.decision_note ? <InfoRow label={ft('fc.f.decision')} value={a.decision_note} /> : null}
      </Card>
      {Number(a.issued) > 0 ? (
        <Card>
          <InfoRow label={ft('fc.f.issued')} value={money(a.issued)} />
          {Number(a.supported) > 0 ? <InfoRow label={ft('fc.f.supported')} value={money(a.supported)} /> : null}
          {Number(a.refunded) > 0 ? <InfoRow label={ft('fc.f.refunded')} value={money(a.refunded)} /> : null}
          {Number(a.recovered) > 0 ? <InfoRow label={ft('fc.f.recovered')} value={money(a.recovered)} /> : null}
          {Number(a.written_off) > 0 ? <InfoRow label={ft('fc.f.writtenOff')} value={money(a.written_off)} /> : null}
          <InfoRow label={ft('fc.f.balance')} value={money(a.balance)} strong tone={a.overdue ? 'danger' : Number(a.balance) > 0 ? 'warning' : 'success'} />
        </Card>
      ) : null}
      <Section title={ft('fc.entries')}>
        {q.data.entries.length ? (
          <Card flush>
            {q.data.entries.map((e) => (
              <ListRow key={e.id} id={e.id} title={ft(`fc.e.${e.kind}` as FcKey)} subtitle={[fmtDate(e.entry_date), e.method ? ft(`fc.m.${e.method}` as FcKey) : null].filter(Boolean).join(' · ')}
                meta={[e.reference, e.recovery_doc, e.note].filter(Boolean).join(' · ') || null} qty={money(e.amount)}
                qtyTone={e.kind === 'issue' ? 'default' : 'success'} />
            ))}
          </Card>
        ) : <EmptyState compact title={ft('fc.entries.none')} />}
      </Section>
      {a.status === 'approved' || a.status === 'issued' ? <Banner tone="info" text={ft('fc.adv.money')} /> : null}
      <FinUpdated at={q.at} />
      {cancel ? (
        <ReasonSheet visible onClose={() => setCancel(false)} title={ft('fc.cancel.title', { n: a.number })} reasons={[]} allowEmpty
          placeholder={ft('fc.cancel.ph')} confirmLabel={ft('fc.cancel')} variant="danger" onConfirm={(c) => void doCancel(c)} />
      ) : null}
    </Screen>
  );
}

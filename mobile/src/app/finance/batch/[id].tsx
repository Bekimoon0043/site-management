// One payment batch (phone): totals, bank account, the payments in it and who prepared / approved / sent it. When it is
// waiting for this person (approve / return / mark sent) a Decide button opens it in the decisions inbox.
import React, { useCallback } from 'react';
import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';
import { useDecideInbox } from '../../../components/DecideList';
import { useSession } from '../../../lib/app';
import { canFin, loadBatch, type BatchDetail } from '../../../lib/finance';
import { ft, type FcKey } from '../../../lib/finance-i18n';
import { useLocale } from '../../../lib/i18n';
import { fmtDate, fmtDateTime, fmtMoney } from '../../../lib/format';
import { personName } from '../../../lib/queries';
import { FinStatus, FinUpdated, batchStatus, useFinData } from '../../../components/finance';
import { ActionBar, Banner, Card, Chip, EmptyState, InfoRow, ListRow, Row, Screen, Section, Text } from '../../../components/ui';

export default function BatchDetailScreen() {
  useLocale();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { profile } = useSession();
  const inbox = useDecideInbox();
  const load = useCallback((pid: string) => loadBatch(pid, id), [id]);
  const q = useFinData<BatchDetail>(`batch:${id}`, load, { batch: null, lines: [], account: null });
  const b = q.data.batch;
  const waiting = inbox.box.rows.find((r) => r.entity_id === id && r.kind === 'finance');

  if (!canFin(profile.role, 'batches') || (!b && !q.loading && (q.at || !q.online))) {
    return (
      <Screen>
        <Stack.Screen options={{ title: ft('fc.batches') }} />
        <FinStatus online={q.online} error={q.error} at={q.at} onRetry={() => void q.reload()} />
        <EmptyState icon="cash" title={ft('fc.notFound')} body={ft('fc.notFound.body')} />
      </Screen>
    );
  }
  const st = b ? batchStatus(b.status) : null;
  const lines = q.data.lines.filter((l) => l.status !== 'removed');
  const footer = waiting ? (
    <ActionBar summary={ft('fc.decide.hint')} primary={{ title: ft('fc.decide'), icon: 'check-decagram-outline', onPress: () => router.push(`/decide/${id}` as Href) }} />
  ) : undefined;

  return (
    <Screen refreshControl={q.refresh} footer={footer}>
      <Stack.Screen options={{ title: b?.number ?? ft('fc.batches') }} />
      <FinStatus online={q.online} error={q.error} at={q.at} onRetry={() => void q.reload()} />
      {b && st ? (
        <>
          <Card stripe={b.status === 'submitted' ? 'warning' : null}>
            <Row wrap gap={6}>
              <Text variant="titleSm">{fmtMoney(Number(b.total))}</Text>
              <Chip label={st.label} tone={st.tone} />
            </Row>
            <InfoRow label={ft('fc.f.payments')} value={String(b.line_count)} />
            <InfoRow label={ft('fc.f.method')} value={ft(`fc.m.${b.method}` as FcKey)} />
            <InfoRow label={ft('fc.f.valueDate')} value={fmtDate(b.value_date)} />
            {q.data.account ? <InfoRow label={ft('fc.f.account')} value={[q.data.account.name, q.data.account.bank_name, q.data.account.account_no].join(' · ')} /> : null}
            <InfoRow label={ft('fc.f.preparedBy')} value={personName(b.prepared_by)} />
            {b.approved_by ? <InfoRow label={ft('fc.f.approvedBy')} value={`${personName(b.approved_by)} · ${fmtDateTime(b.approved_at)}`} /> : null}
            {b.sent_by ? <InfoRow label={ft('fc.f.sentBy')} value={`${personName(b.sent_by)} · ${fmtDateTime(b.sent_at)}`} /> : null}
            {b.note ? <InfoRow label={ft('fc.f.note')} value={b.note} /> : null}
            {b.return_comment && b.status === 'draft' ? <InfoRow label={ft('fc.f.returned')} value={b.return_comment} tone="warning" /> : null}
            {b.cancel_reason ? <InfoRow label={ft('fc.f.cancelled')} value={b.cancel_reason} tone="danger" /> : null}
          </Card>
          <Section title={`${ft('fc.lines')} · ${lines.length}`}>
            {lines.length ? (
              <Card flush>
                {lines.map((l) => (
                  <ListRow key={l.id} id={l.id} title={`${l.line_no}. ${l.payee_name}`}
                    subtitle={[ft(`fc.doc.${l.doc_type}` as FcKey), l.doc_number].join(' · ')}
                    meta={[l.payee_account, l.reference ? ft('fc.line.ref', { r: l.reference }) : null].filter(Boolean).join(' · ') || null}
                    qty={fmtMoney(Number(l.amount))} chip={l.status === 'paid' ? { label: ft('fc.line.paid'), tone: 'success' } : null} />
                ))}
              </Card>
            ) : <EmptyState compact title={ft('fc.lines.none')} />}
          </Section>
        </>
      ) : null}
      <Banner tone="info" text={ft('fc.webEdit')} />
      <FinUpdated at={q.at} />
    </Screen>
  );
}

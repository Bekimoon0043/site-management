// NCR detail: photos, facts, disposition, history, and the field steps —
// QA sets rework / repair · site team starts and finishes corrective work (with retest evidence) · QA verifies (independent).
// Accept-as-is / reject concessions, their approvals and rework cost stay on the web console.
import React, { useState } from 'react';
import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';
import { useData, useSession } from '../../../lib/app';
import { get, list } from '../../../lib/db';
import { canQuality, type NcrAction, type NcrDisposition, type QualityNcr, type QualityNcrEvent } from '../../../lib/contract-quality';
import { elementLabel, personName } from '../../../lib/queries';
import { enqueue } from '../../../lib/sync';
import { fmtDate, fmtDateTime, today } from '../../../lib/format';
import { qt, type QualityKey } from '../../../lib/quality-i18n';
import {
  ActionBar, Banner, Card, Chip, EmptyState, InfoRow, ListRow, PhotoStrip, ReasonSheet, Row, Screen, Section, SyncChip, SyncError, Text,
  haptic, toast, type BarAction,
} from '../../../components/ui';

type Sheet = 'ready' | 'fail' | 'cancel';
const OPEN = new Set(['open', 'in_progress', 'verification']);
const ACTION_KEY: Partial<Record<NcrAction, QualityKey>> = {
  start: 'qa.a.start', ready: 'qa.a.ready', verify: 'qa.a.verify', fail: 'qa.a.fail', cancel: 'qa.a.cancel', disposition: 'qa.nd.disposition',
};

export default function NcrDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { profile } = useSession();
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const d = useData(() => {
    const n = get<QualityNcr>('quality_ncrs', id);
    return n ? { n, events: list<QualityNcrEvent>('quality_ncr_events', { project: n.project_id }).filter((e) => e.ncr_id === id).sort((a, b) => b.created_at.localeCompare(a.created_at)) } : null;
  }, [id]);
  if (!d) return <Screen><Stack.Screen options={{ title: qt('qa.tab.ncr') }} /><EmptyState icon="cloud-off-outline" title={qt('qa.notOnPhone')} body={qt('qa.notOnPhone.body')} /></Screen>;
  const { n, events } = d;
  const qa = canQuality(profile.role, 'ncr.disposition');
  const site = canQuality(profile.role, 'ncr.ready') || n.owner_user_id === profile.id;
  const verifier = canQuality(profile.role, 'ncr.verify') && n.ready_by !== profile.id;
  const overdue = !!n.due_date && n.due_date < today() && OPEN.has(n.status);
  const workDisposition = n.disposition_status === 'approved' && !!n.disposition && ['rework', 'repair', 'reject'].includes(n.disposition);

  const act = (a: NcrAction, extra: { comment?: string; disposition?: NcrDisposition } = {}) => {
    enqueue('quality_ncr_action', { id: n.id, action: a, ...extra }, { entityType: 'quality_ncr', entityId: n.id, label: `${n.number} ${qt(ACTION_KEY[a] ?? 'qa.nd.disposition').toLowerCase()}` });
    haptic(a === 'verify' ? 'confirm' : a === 'fail' || a === 'cancel' ? 'reject' : 'tick');
    toast.success(qt('qa.a.done', { n: n.number, a: qt(ACTION_KEY[a] ?? 'qa.nd.disposition') }));
  };

  const actions: BarAction[] = [];
  if (qa && n.status === 'open' && (n.disposition_status === 'none' || n.disposition_status === 'declined')) {
    actions.push({ title: qt('qa.a.repair'), variant: 'outline', icon: 'progress-wrench', onPress: () => act('disposition', { disposition: 'repair' }) });
    actions.push({ title: qt('qa.a.rework'), icon: 'hammer-wrench', onPress: () => act('disposition', { disposition: 'rework' }) });
  }
  if (site && n.status === 'open' && workDisposition) actions.push({ title: qt('qa.a.start'), icon: 'play-outline', onPress: () => act('start') });
  if (site && n.status === 'in_progress') actions.push({ title: qt('qa.a.ready'), icon: 'check', onPress: () => setSheet('ready') });
  if (verifier && n.status === 'verification') {
    actions.push({ title: qt('qa.a.fail'), variant: 'dangerOutline', icon: 'undo-variant', onPress: () => setSheet('fail') });
    actions.push({ title: qt('qa.a.verify'), variant: 'hero', icon: 'check-all', onPress: () => act('verify') });
  }
  const primary = actions[actions.length - 1];
  const secondary = actions.length > 1 ? actions[actions.length - 2] : null;
  const canCancel = qa && OPEN.has(n.status);
  const who = n.owner_user_id ? personName(n.owner_user_id) : n.responsible_party ?? qt('qa.nd.notAssigned');
  const step: { i: number; s: QualityKey; next: string } | null = n.status === 'cancelled' ? null
    : n.status === 'closed' ? { i: 6, s: 'qa.s.closed', next: qt('qa.next.closed') }
    : n.status === 'verification' ? { i: 4, s: 'qa.s.ready', next: qt('qa.next.verify', { who: personName(n.ready_by) }) }
    : n.status === 'in_progress' ? { i: 3, s: 'qa.s.fix', next: qt('qa.next.fix', { who }) }
    : workDisposition ? { i: 3, s: 'qa.s.fix', next: qt('qa.next.start', { who }) }
    : n.disposition_status === 'proposed' ? { i: 2, s: 'qa.s.decision', next: qt('qa.next.approve') }
    : { i: 2, s: 'qa.s.decision', next: qt('qa.next.decide') };
  const tone = n.classification === 'critical' ? 'danger' : n.classification === 'major' ? 'warning' : 'neutral';

  return (
    <Screen footer={primary ? <ActionBar primary={primary} secondary={secondary}
      tertiary={canCancel ? { title: qt('qa.a.cancelBtn'), variant: 'ghost', onPress: () => setSheet('cancel') } : null} /> : undefined}>
      <Stack.Screen options={{ title: n.number }} />
      <SyncError entityId={n.id} />
      {step ? <Banner tone={n.status === 'closed' ? 'success' : 'info'} icon={n.status === 'closed' ? 'check-all' : 'progress-wrench'} title={qt('qa.step', { i: step.i, s: qt(step.s) })} text={step.next} /> : null}
      <PhotoStrip projectId={n.project_id} entityType="quality_ncr" entityId={n.id} canAdd={OPEN.has(n.status)}
        label={n.status === 'in_progress' || n.status === 'verification' ? qt('qa.nd.photosAfter') : qt('qa.nd.photos')} />
      <Card stripe={tone === 'neutral' ? null : tone}>
        <Row wrap gap={6}>
          <Chip label={qt(`qa.st.${n.status}` as QualityKey)} tone={n.status === 'closed' ? 'success' : n.status === 'verification' ? 'info' : n.status === 'cancelled' ? 'neutral' : 'warning'} />
          <Chip label={qt(`qa.cl.${n.classification}` as QualityKey)} tone={tone} icon="alert-octagon-outline" />
          {n.blocking && OPEN.has(n.status) ? <Chip label={qt('qa.nd.blocking')} tone="danger" icon="lock-outline" /> : null}
          {overdue ? <Chip label={qt('qa.nd.overdue')} tone="danger" icon="clock-alert-outline" /> : null}
          <SyncChip entityId={n.id} />
        </Row>
        <Text variant="titleSm">{n.title}</Text>
        {n.description ? <Text variant="body">{n.description}</Text> : null}
        <InfoRow label={qt('qa.n.category')} value={qt(`qa.cat.${n.category}` as QualityKey)} />
        {n.element_id ? <InfoRow label={qt('qa.d.element')} value={elementLabel(n.element_id)} /> : null}
        {n.location_text ? <InfoRow label={qt('qa.n.location')} value={n.location_text} /> : null}
        {n.affected_qty != null ? <InfoRow label={qt('qa.n.affected')} value={`${n.affected_qty} ${n.unit ?? ''}`} /> : null}
        <InfoRow label={qt('qa.nd.owner')} value={n.owner_user_id ? personName(n.owner_user_id) : n.responsible_party ?? qt('qa.nd.notAssigned')} />
        {n.due_date ? <InfoRow label={qt('qa.nd.due')} value={fmtDate(n.due_date)} tone={overdue ? 'danger' : 'default'} /> : null}
        <InfoRow label={qt('qa.nd.raised')} value={`${personName(n.raised_by)} · ${fmtDate(n.created_at)}`} />
      </Card>
      <Card>
        <InfoRow label={qt('qa.nd.disposition')} value={n.disposition
          ? `${qt(`qa.dp.${n.disposition}` as QualityKey)}${n.disposition_status === 'proposed' ? ` · ${qt('qa.nd.dispPending')}` : ''}`
          : qt('qa.nd.noDisposition')} tone={n.disposition_status === 'approved' ? 'success' : 'default'} />
        {n.disposition_note ? <Text variant="bodySm" tone="muted">{n.disposition_note}</Text> : null}
        {n.corrective_action ? <InfoRow label={qt('qa.nd.corrective')} value={n.corrective_action} /> : null}
        {n.ready_note ? <InfoRow label={qt('qa.nd.readyNote')} value={`${n.ready_note}${n.ready_by ? ` · ${personName(n.ready_by)}` : ''}`} /> : null}
        {n.verified_by ? <InfoRow label={qt('qa.nd.verification')} value={`${personName(n.verified_by)} · ${fmtDateTime(n.verified_at)}`} tone="success" /> : null}
      </Card>
      {n.measurement_id ? (
        <Card flush><ListRow id={n.measurement_id} title={qt('qa.nd.fromQty')} subtitle={get<{ number: string }>('v_accepted_quantities', n.measurement_id)?.number ?? ''}
          icon="ruler-square" chevron onPress={(x) => router.push(`/quality/${x}` as Href)} /></Card>
      ) : null}
      {qa ? <Banner tone="info" icon="information-outline" text={qt('qa.nd.webMore')} /> : null}
      <Section title={qt('qa.nd.timeline')}>
        {events.length ? (
          <Card flush>
            {events.map((e) => (
              <ListRow key={e.id} id={e.id} title={ACTION_TEXT(e.action)} subtitle={`${personName(e.actor)} · ${fmtDateTime(e.created_at)}${e.comment ? ` — ${e.comment}` : ''}`}
                icon={e.action === 'closed' ? 'check-all' : e.action === 'reopened' ? 'undo-variant' : e.action === 'raised' ? 'alert-octagon-outline' : 'history'}
                iconTone={e.action === 'closed' ? 'success' : e.action === 'reopened' || e.action === 'cancelled' ? 'danger' : 'primary'} />
            ))}
          </Card>
        ) : <Text variant="bodySm" tone="muted">{qt('qa.nd.noHistory')}</Text>}
      </Section>
      <ReasonSheet visible={!!sheet} onClose={() => setSheet(null)}
        title={sheet === 'ready' ? qt('qa.a.readyTitle') : sheet === 'fail' ? qt('qa.a.failTitle') : qt('qa.a.cancel')}
        subtitle={sheet === 'ready' ? qt('qa.a.readySub') : undefined} placeholder={sheet === 'ready' ? qt('qa.a.readyPh') : undefined}
        variant={sheet === 'ready' ? 'primary' : 'danger'}
        confirmLabel={sheet === 'ready' ? qt('qa.a.ready') : sheet === 'fail' ? qt('qa.a.fail') : qt('qa.a.cancel')}
        reasons={sheet === 'ready' ? [qt('qa.r.retested'), qt('qa.r.photo')] : sheet === 'fail' ? [qt('qa.r.notFixed'), qt('qa.r.incomplete'), qt('qa.r.noEvidence')] : [qt('qa.r.duplicate'), qt('qa.r.notNcr'), qt('qa.r.mistake')]}
        onConfirm={(r) => { const s = sheet!; setSheet(null); act(s, { comment: r }); }} />
    </Screen>
  );
}

const EVENTS = new Set(['raised', 'create', 'edit', 'disposition', 'approve_disposition', 'decline_disposition', 'start', 'ready', 'reopened', 'closed', 'cancelled']);
function ACTION_TEXT(a: string): string {
  return EVENTS.has(a) ? qt(`qa.ev.${a}` as QualityKey) : a;
}

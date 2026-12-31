// Measured quantity: reported / accepted / waiting / rejected, the inspection outcomes so far, and (QA) the form to record
// a partial acceptance — e.g. 100 inspected, 85 accepted, 15 rejected. Only the approved accepted quantity counts as earned.
import React, { useState } from 'react';
import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { get, list } from '../../lib/db';
import { canQuality, type AcceptedQuantity, type QualityAcceptance, type QualityNcr } from '../../lib/contract-quality';
import { elementLabel, personName } from '../../lib/queries';
import { enqueue, uuid } from '../../lib/sync';
import { fmtDate, fmtQty } from '../../lib/format';
import { qt, type QualityKey } from '../../lib/quality-i18n';
import {
  ActionBar, Banner, Button, Card, EmptyState, Field, Grid, InfoRow, KpiTile, ListRow, Row, Screen, Section, SyncChip, SyncError, Text,
  haptic, showError, toast, useForm, type Errors,
} from '../../components/ui';

const num = (s: string) => Number(s.replace(',', '.'));
const OPEN = new Set(['open', 'in_progress', 'verification']);

export default function MeasurementDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { profile } = useSession();
  const form = useForm();
  const [inspected, setInspected] = useState('');
  const [accepted, setAccepted] = useState('');
  const [witness, setWitness] = useState('');
  const [remarks, setRemarks] = useState('');
  const [errors, setErrors] = useState<Errors>({});

  const d = useData(() => {
    const m = get<AcceptedQuantity & { id: string }>('v_accepted_quantities', id);
    if (!m) return null;
    const acc = list<QualityAcceptance>('quality_acceptances', { project: m.project_id }).filter((a) => a.measurement_id === id).sort((a, b) => b.seq - a.seq);
    const ncrs = list<QualityNcr>('quality_ncrs', { project: m.project_id }).filter((n) => n.measurement_id === id);
    const pendingInspected = acc.filter((a) => a.status === 'proposed').reduce((s, a) => s + Number(a.inspected_qty), 0);
    const remaining = Math.max(0, Number(m.reported_qty) - Number(m.accepted_qty) - pendingInspected);
    const blocking = ncrs.some((n) => n.blocking && OPEN.has(n.status)) || Number(m.open_blocking_ncrs) > 0;
    return { m, acc, ncrs, remaining, blocking };
  }, [id]);

  if (!d) return <Screen><Stack.Screen options={{ title: qt('qa.title') }} /><EmptyState icon="cloud-off-outline" title={qt('qa.notOnPhone')} body={qt('qa.notOnPhone.body')} /></Screen>;
  const { m, acc, ncrs, remaining, blocking } = d;
  const u = m.unit;
  const canInspect = canQuality(profile.role, 'inspect') && m.status !== 'void' && !blocking && remaining > 0;
  const insp = inspected.trim() ? num(inspected) : remaining;
  const ok = accepted.trim() ? num(accepted) : NaN;
  const rejected = Number.isFinite(ok) && Number.isFinite(insp) ? Math.max(0, insp - ok) : 0;

  const save = () => {
    const e: Errors = {};
    if (!(insp > 0)) e.inspected = qt('qa.i.needQty');
    else if (insp > remaining + 1e-9) e.inspected = qt('qa.i.max', { n: fmtQty(remaining), u });
    if (!Number.isFinite(ok) || ok < 0) e.accepted = qt('qa.i.needQty');
    else if (ok > insp + 1e-9) e.accepted = qt('qa.i.overAccepted');
    setErrors(e);
    if (Object.keys(e).length) { form.focusFirstError(e); return; }
    try {
      const aid = uuid();
      enqueue('propose_quality_acceptance', {
        id: aid, measurement_id: m.measurement_id ?? m.id, inspected_qty: insp, accepted_qty: ok, rejected_qty: insp - ok,
        witness_name: witness.trim() || undefined, remarks: remarks.trim() || undefined,
      }, { entityType: 'quality_measurement', entityId: m.id, label: `${m.number}: ${fmtQty(ok)}/${fmtQty(insp)} ${u}` });
      haptic('confirm'); toast.success(qt('qa.i.saved'));
      setInspected(''); setAccepted(''); setWitness(''); setRemarks(''); setErrors({});
    } catch (err) { showError(err); }
  };

  const raise = () => router.push(`/quality/ncr-new?measurement=${m.measurement_id ?? m.id}&element=${m.element_id}&unit=${encodeURIComponent(u)}` as Href);

  return (
    <Screen form={form} footer={canInspect ? <ActionBar summary={rejected > 0 ? `${qt('qa.i.rejected')}: ${fmtQty(rejected)} ${u}` : null} warning={rejected > 0}
      primary={{ title: qt('qa.i.save'), variant: 'hero', icon: 'clipboard-check-outline', onPress: save }} /> : undefined}>
      <Stack.Screen options={{ title: m.number }} />
      <SyncError entityId={m.id} />
      <Card>
        <Row wrap gap={6}>
          <Text variant="titleSm">{m.element_code || elementLabel(m.element_id)}</Text>
          <SyncChip entityId={m.id} />
        </Row>
        {m.activity_name ? <InfoRow label={qt('qa.d.activity')} value={m.activity_name} /> : null}
        {m.location_text ? <InfoRow label={qt('qa.m.location')} value={m.location_text} /> : null}
        {m.description ? <Text variant="bodySm" tone="muted">{m.description}</Text> : null}
        <InfoRow label={qt('qa.d.by')} value={`${personName(m.reported_by)} · ${fmtDate(m.reported_at)}`} />
      </Card>
      <Grid columns={2}>
        <KpiTile label={qt('qa.d.reported')} value={`${fmtQty(m.reported_qty)} ${u}`} />
        <KpiTile label={qt('qa.d.accepted')} value={`${fmtQty(m.accepted_qty)} ${u}`} tone="success" sub={m.eligible_pct != null ? `${Math.round(Number(m.eligible_pct))}%` : undefined} />
        <KpiTile label={qt('qa.d.pending')} value={`${fmtQty(m.pending_accepted_qty)} ${u}`} />
        <KpiTile label={qt('qa.d.rejected')} value={`${fmtQty(m.rejected_open_qty)} ${u}`} tone={Number(m.rejected_open_qty) > 0 ? 'danger' : 'neutral'} />
      </Grid>
      <Text variant="bodySm" tone="muted">{qt('qa.d.eligible')}</Text>

      {blocking ? <Banner tone="danger" icon="alert-octagon-outline" text={qt('qa.d.blocked')} /> : null}
      {!blocking && remaining <= 0 && m.status !== 'void' ? <Banner tone="success" icon="check-all" text={qt('qa.d.nothing')} /> : null}

      {canInspect ? (
        <Section title={qt('qa.i.title')}>
          <Card>
            <Field label={qt('qa.i.inspected')} value={inspected} onChangeText={setInspected} placeholder={`${fmtQty(remaining)} ${u}`}
              hint={qt('qa.i.max', { n: fmtQty(remaining), u })} error={errors.inspected} name="inspected" keyboardType="decimal-pad" />
            <Field label={qt('qa.i.accepted')} value={accepted} onChangeText={setAccepted} error={errors.accepted} name="accepted" keyboardType="decimal-pad" />
            <Button title={qt('qa.i.allOk')} variant="outline" icon="check" size="sm" onPress={() => setAccepted(String(insp))} />
            {rejected > 0 ? <Banner tone="warning" title={`${qt('qa.i.rejected')}: ${fmtQty(rejected)} ${u}`} text={qt('qa.i.rejectNote')} /> : null}
            <Field label={qt('qa.i.witness')} optional value={witness} onChangeText={setWitness} autoCapitalize="words" />
            <Field label={qt('qa.i.remarks')} optional value={remarks} onChangeText={setRemarks} multiline />
          </Card>
        </Section>
      ) : null}

      <Section title={qt('qa.d.history')}>
        {acc.length ? (
          <Card flush>
            {acc.map((a) => (
              <ListRow key={a.id} id={a.id} title={`${a.number} · ${qt(`qa.d.status.${a.status}` as QualityKey)}`}
                subtitle={qt('qa.d.line', { i: fmtQty(a.inspected_qty), a: fmtQty(a.accepted_qty), r: fmtQty(a.rejected_qty) })}
                meta={`${personName(a.proposed_by)} · ${fmtDate(a.proposed_at)}${a.witness_name ? ` · ${a.witness_name}` : ''}`}
                icon={a.status === 'approved' ? 'check-all' : a.status === 'proposed' ? 'timer-sand' : 'close'}
                iconTone={a.status === 'approved' ? 'success' : a.status === 'proposed' ? 'warning' : 'danger'} sync={a._pending ? 'pending' : null} />
            ))}
          </Card>
        ) : <Text variant="bodySm" tone="muted">{qt('qa.d.noHistory')}</Text>}
      </Section>

      <Section title={qt('qa.tab.ncr')} action={canQuality(profile.role, 'ncr.raise') ? qt('qa.raise') : undefined} onAction={raise}>
        {ncrs.length ? (
          <Card flush>
            {ncrs.map((n) => (
              <ListRow key={n.id} id={n.id} title={`${n.number} · ${n.title}`} subtitle={qt(`qa.st.${n.status}` as QualityKey)}
                icon="alert-octagon-outline" iconTone={OPEN.has(n.status) ? 'danger' : 'success'} chevron onPress={(x) => router.push(`/quality/ncr/${x}` as Href)} />
            ))}
          </Card>
        ) : null}
      </Section>
    </Screen>
  );
}

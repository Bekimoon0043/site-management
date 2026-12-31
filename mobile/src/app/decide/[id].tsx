// One decision (phone): the key facts, photos, and big Approve / Return buttons. Sent straight to the server
// (never queued): offline the buttons explain that a connection is needed. Approvals that need the authenticator
// code (two-factor step-up, money) ask for the 6-digit code here and are sent again once it is verified.
import React, { useEffect, useMemo, useState } from 'react';
import { Stack, router, useLocalSearchParams, type Href } from 'expo-router';
import { useSession, useSyncState } from '../../lib/app';
import {
  MfaNeeded, actionsFor, cachedInbox, dropFromCache, loadDetail, reasonsFor, sendDecision,
  type DecideAction, type DecideDetail, type DecideExtra, type DecideRow,
} from '../../lib/decide';
import { dct, type DcKey } from '../../lib/decide-i18n';
import { useLocale } from '../../lib/i18n';
import { fmtQty } from '../../lib/format';
import { personName } from '../../lib/queries';
import { syncNow } from '../../lib/sync';
import { ageLabel, ageTone } from '../../components/DecideList';
import { MfaSheet } from '../../components/MfaSheet';
import {
  ActionBar, Banner, Button, Card, Chip, ChipGroup, EmptyState, Field, InfoRow, PhotoStrip, ReasonSheet, Row, Screen, Text,
  confirm, haptic, showError, toast,
} from '../../components/ui';

const RESOLUTIONS = ['found', 'write_off', 'accepted', 'explained'] as const;
type Resolution = (typeof RESOLUTIONS)[number];

export default function Decide() {
  useLocale();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { project } = useSession();
  const { online } = useSyncState();
  const row = useMemo<DecideRow | undefined>(() => cachedInbox(project.id).rows.find((r) => r.entity_id === id), [project.id, id]);
  const [detail, setDetail] = useState<DecideDetail | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [sheet, setSheet] = useState<DecideAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [mfa, setMfa] = useState<{ a: DecideAction; note: string } | null>(null);
  const [damaged, setDamaged] = useState('');
  const [resolution, setResolution] = useState<Resolution | null>(null);

  useEffect(() => {
    if (!row || !online) return;
    let live = true;
    loadDetail(row).then((d) => { if (live) { setDetail(d); setLoadErr(null); } }).catch((e) => { if (live) setLoadErr(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [row, online]);

  if (!row) {
    return (
      <Screen>
        <Stack.Screen options={{ title: dct('dc.title') }} />
        <EmptyState icon="check-all" tone="success" title={dct('dc.gone')} body={dct('dc.gone.body')} />
      </Screen>
    );
  }

  const actions = actionsFor(row);
  const pos = actions.filter((a) => a.positive);
  const neg = actions.filter((a) => !a.positive);
  const extra = (): DecideExtra => ({ moveQty: detail?.moveQty, damagedQty: Number(damaged) || 0, resolution: resolution ?? undefined });

  const send = async (a: DecideAction, note: string) => {
    if (!online) { toast.error(dct('dc.offline.decide')); return; }
    setBusy(true);
    try {
      await sendDecision(a, row, note, extra());
      haptic(a.positive ? 'confirm' : 'reject');
      toast.success(dct('dc.done', { n: row.number, a: dct(a.done) }));
      dropFromCache(project.id, row.entity_id);
      setSheet(null);
      void syncNow();
      router.back();
    } catch (e) {
      setSheet(null);
      if (e instanceof MfaNeeded) setMfa({ a, note });
      else showError(e);
    } finally { setBusy(false); }
  };

  const press = (a: DecideAction) => {
    if (!online) { toast.error(dct('dc.offline.decide')); return; }
    if (a.input === 'resolution' && !resolution) { toast.error(dct('dc.f.resolution')); return; }
    if (a.ask) {
      const p = a.ask === 'send' ? dct('dc.send.ask', { n: row.number }) : dct('dc.bank.ask', { p: row.title.replace(/^.*— /, '') });
      confirm(dct(a.label), p, () => { if (a.reason === 'none') void send(a, ''); else setSheet(a); }, dct(a.ask === 'send' ? 'dc.send.yes' : 'dc.bank.yes'));
      return;
    }
    if (a.reason === 'none') void send(a, '');
    else setSheet(a);
  };

  const btn = (a: DecideAction | undefined, variant?: 'outline' | 'dangerOutline') => (a ? {
    title: busy ? dct('dc.sending') : dct(a.label), onPress: () => press(a), disabled: busy, variant,
  } : null);
  const footer = actions.length ? (
    <ActionBar primary={btn(pos[0] ?? neg[0])!} secondary={pos[0] ? btn(neg[0], 'dangerOutline') : null}
      tertiary={pos[1] ? btn(pos[1], 'outline') : neg[1] ? btn(neg[1], 'outline') : null} />
  ) : undefined;
  const needsReturnQty = actions.some((a) => a.input === 'return_qty');
  const needsResolution = actions.some((a) => a.input === 'resolution');

  return (
    <Screen footer={footer}>
      <Stack.Screen options={{ title: row.number || dct('dc.title') }} />
      {!online ? <Banner tone="warning" icon="cloud-off-outline" title={dct('dc.offline')} text={dct('dc.offline.decide')} /> : null}
      {!actions.length && row.entity_type === 'fin_advance'
        ? <Banner tone="warning" icon="clock-alert-outline" title={dct('dc.fin.overdue')} text={dct('dc.fin.followUp')} />
        : !actions.length ? <Banner tone="info" title={dct('dc.web')} text={dct('dc.web.only')} /> : null}

      <Card stripe={row.is_urgent ? 'danger' : null}>
        <Text variant="titleSm">{row.title || row.number}</Text>
        <Row wrap gap={6}>
          <Chip label={row.is_urgent ? dct('dc.urgent') : ageLabel(row.age_hours)} tone={ageTone(row.age_hours, row.is_urgent)} icon="clock-outline" />
          {row.requested_by ? <Chip label={dct('dc.from', { p: personName(row.requested_by) })} tone="neutral" icon="account-hard-hat-outline" /> : null}
        </Row>
      </Card>

      {loadErr ? <Banner tone="danger" text={loadErr} /> : null}
      {detail?.facts.length ? (
        <Card>
          <Text variant="label" tone="muted">{dct('dc.details')}</Text>
          {detail.facts.map((f) => <InfoRow key={f.label} label={f.label} value={f.value} tone={f.tone} />)}
        </Card>
      ) : null}

      {needsReturnQty && detail?.moveQty != null ? (
        <Card>
          <Field label={dct('dc.f.damaged', { q: `${fmtQty(detail.moveQty)} ${detail.moveUom ?? ''}`.trim() })} value={damaged}
            onChangeText={(v) => setDamaged(v.replace(/[^0-9.]/g, ''))} keyboardType="decimal-pad" placeholder="0" />
        </Card>
      ) : null}
      {needsResolution ? (
        <Card>
          <ChipGroup<Resolution> label={dct('dc.f.resolution')} value={resolution} onChange={setResolution}
            options={RESOLUTIONS.map((r) => ({ value: r, label: dct(`dc.res.${r}` as DcKey) }))} />
        </Card>
      ) : null}

      {detail?.photoEntity ? (
        <PhotoStrip projectId={row.project_id} entityType={detail.photoEntity} entityId={row.entity_id} canAdd={false} label={dct('dc.photos')} />
      ) : null}
      {detail?.href ? <Button title={dct('dc.open')} variant="ghost" icon="open-in-new" onPress={() => router.push(detail.href as Href)} /> : null}

      {sheet ? (
        <ReasonSheet visible onClose={() => setSheet(null)}
          title={`${dct(sheet.label)} · ${row.number}`}
          subtitle={sheet.reason === 'required' ? dct('dc.reason.req') : undefined}
          reasons={sheet.reason === 'required' && !sheet.positive ? reasonsFor(row.entity_type) : []}
          allowEmpty={sheet.reason === 'optional'}
          placeholder={sheet.reason === 'optional' ? dct('dc.comment')
            : row.entity_type === 'stop_work' ? dct(sheet.positive ? 'dc.note.lift' : 'dc.note.keep')
            : row.entity_type === 'plant_hire_invoice' ? dct('dc.note.invoice')
            : row.entity_type === 'custody_case' ? dct('dc.note.resolve') : dct('dc.reason')}
          confirmLabel={dct(sheet.label)} variant={sheet.positive ? 'primary' : 'danger'}
          onConfirm={(c) => void send(sheet, c)} />
      ) : null}
      <MfaSheet visible={!!mfa} onClose={() => setMfa(null)} onVerified={() => { const m = mfa; setMfa(null); if (m) void send(m.a, m.note); }} />
    </Screen>
  );
}

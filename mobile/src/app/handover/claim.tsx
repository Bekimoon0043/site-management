// One warranty claim: defect, who repairs it, due dates (overdue in red), photos, and the next steps the role may take
// (acknowledge → start repair → repaired → verify by someone else | reopen | reject (coordinator / manager) | close),
// offline through warranty_claim_action. Repair cost and recovery stay on the web (price roles).
import React, { useState } from 'react';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useData, useSession } from '../../lib/app';
import { get } from '../../lib/db';
import { useLocale } from '../../lib/i18n';
import { fmtDate } from '../../lib/format';
import { personName } from '../../lib/queries';
import { enqueue } from '../../lib/sync';
import { HANDOVER_DECIDE_ROLES, HANDOVER_EDIT_ROLES, type CommissioningSystem, type WarrantyClaim } from '../../lib/contract-handover';
import { HO_TABLES, type ClaimAction } from '../../lib/optimistic-handover';
import { ht, htClaim } from '../../lib/handover-i18n';
import { space } from '../../theme';
import { Banner, Button, Card, EmptyState, Field, InfoRow, PhotoStrip, Screen, Section, Sheet, haptic, showError, toast } from '../../components/ui';
import { claimOpen, claimOverdue, hoLoc } from './index';

const NEEDS_NOTE: ClaimAction[] = ['repaired', 'reopen', 'reject'];

function actionsFor(c: WarrantyClaim, role: string): ClaimAction[] {
  if (!HANDOVER_EDIT_ROLES.includes(role)) return [];
  const out: ClaimAction[] = [];
  if (c.status === 'reported') out.push('acknowledge');
  if (c.status === 'reported' || c.status === 'acknowledged') out.push('start_repair');
  if (['reported', 'acknowledged', 'in_repair'].includes(c.status)) out.push('repaired');
  if (c.status === 'repaired') out.push('verify', 'reopen');
  if (c.status === 'verified') out.push('close');
  if ((c.status === 'reported' || c.status === 'acknowledged') && HANDOVER_DECIDE_ROLES.includes(role)) out.push('reject');
  return out;
}

export default function WarrantyClaimScreen() {
  useLocale();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { profile, project } = useSession();
  const c = useData(() => get<WarrantyClaim>(HO_TABLES.claims, id), [id]);
  const [act, setAct] = useState<ClaimAction | null>(null);
  const [note, setNote] = useState('');
  const [err, setErr] = useState<string | null>(null);
  if (!c) return <Screen><Stack.Screen options={{ title: ht('ho.claim') }} /><EmptyState icon="hammer-wrench" title={ht('ho.none.claims')} /></Screen>;
  const sys = c.system_id ? get<CommissioningSystem>(HO_TABLES.systems, c.system_id) : null;
  const late = claimOpen(c) && claimOverdue(c);
  const actions = c._pending ? [] : actionsFor(c, profile.role);

  const submit = () => {
    if (!act) return;
    if (NEEDS_NOTE.includes(act) && !note.trim()) { setErr(act === 'repaired' ? ht('ho.repairNote') : ht('ho.a.reason')); return; }
    try {
      enqueue('warranty_claim_action', { claim_id: c.id, action: act, note: note.trim() || null },
        { entityType: 'warranty_claim', entityId: c.id, label: `${c.number} · ${ht(`ho.a.${act}` as 'ho.a.close')}` });
      haptic('confirm'); toast.success(ht('ho.saved'));
      setAct(null);
    } catch (e) { showError(e); }
  };

  return (
    <Screen gap={space[4]}>
      <Stack.Screen options={{ title: c.number }} />
      <Card stripe={late ? 'danger' : c.priority === 'urgent' ? 'warning' : null}>
        <InfoRow label={ht('ho.defect')} value={c.defect} strong />
        <InfoRow label={ht('ho.status')} value={htClaim(c.status)} tone={late ? 'danger' : 'default'} />
        <InfoRow label={ht('ho.priority')} value={c.priority === 'urgent' ? ht('ho.urgent') : ht('ho.normal')} tone={c.priority === 'urgent' ? 'warning' : 'default'} />
        {sys ? <InfoRow label={ht('ho.system')} value={`${sys.number} · ${sys.name}`} /> : null}
        <InfoRow label={ht('ho.location')} value={hoLoc(c)} />
        <InfoRow label={ht('ho.respType')} value={`${ht(`ho.resp.${c.responsible_type}` as 'ho.resp.own')}${c.responsible_name ? ` · ${c.responsible_name}` : ''}`} />
        {c.reported_by_name ? <InfoRow label={ht('ho.reportedBy')} value={c.reported_by_name} /> : null}
        <InfoRow label={ht('ho.reportedOn')} value={fmtDate(c.reported_on)} />
        <InfoRow label={ht('ho.responseDue')} value={fmtDate(c.response_due)} tone={c.status === 'reported' && late ? 'danger' : 'default'} />
        <InfoRow label={ht('ho.repairDue')} value={fmtDate(c.repair_due)} tone={late ? 'danger' : 'default'} />
        {c.repair_note ? <InfoRow label={ht('ho.repairNote')} value={`${c.repair_note}${c.repaired_on ? ` · ${fmtDate(c.repaired_on)}` : ''}`} /> : null}
        {c.verified_by ? <InfoRow label={ht('ho.a.verify')} value={`${personName(c.verified_by)} · ${fmtDate(c.verified_on)}`} /> : null}
        {c.verification_note ? <InfoRow label={ht('ho.verifyNote')} value={c.verification_note} /> : null}
        {c.rejected_reason ? <InfoRow label={ht('ho.rejectedReason')} value={c.rejected_reason} tone="danger" /> : null}
      </Card>
      {late ? <Banner tone="danger" text={ht('ho.overdue')} /> : null}
      <PhotoStrip projectId={project.id} entityType="warranty_claim" entityId={c.id} label={ht('ho.claimPhoto')} canAdd={HANDOVER_EDIT_ROLES.includes(profile.role)} />
      {actions.length ? (
        <Section title={ht('ho.a.next')}>
          {actions.map((a, i) => (
            <Button key={a} title={ht(`ho.a.${a}` as 'ho.a.close')} block variant={a === 'reject' || a === 'reopen' ? 'dangerOutline' : i === 0 ? 'primary' : 'outline'}
              onPress={() => { setAct(a); setNote(''); setErr(null); }} />
          ))}
          {c.status === 'repaired' ? <Banner tone="info" text={ht('ho.verifyOther')} /> : null}
        </Section>
      ) : null}
      {!HANDOVER_EDIT_ROLES.includes(profile.role) ? <Banner tone="info" text={ht('ho.readOnly')} /> : null}
      <Sheet visible={!!act} onClose={() => setAct(null)} title={act ? ht(`ho.a.${act}` as 'ho.a.close') : ''} subtitle={`${c.number} · ${c.defect}`}
        footer={<Button title={ht('ho.confirm')} icon="check" variant={act === 'reject' ? 'danger' : 'primary'} onPress={submit} />}>
        <Field label={act === 'repaired' ? ht('ho.repairNote') : act === 'verify' ? ht('ho.verifyNote') : NEEDS_NOTE.includes(act ?? 'close') ? ht('ho.a.reason') : ht('ho.a.note')}
          optional={!act || !NEEDS_NOTE.includes(act)} value={note} onChangeText={(v) => { setNote(v); setErr(null); }} error={err} multiline autoCapitalize="sentences" />
      </Sheet>
    </Screen>
  );
}

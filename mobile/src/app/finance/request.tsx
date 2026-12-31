// Request an advance for yourself (phone): purpose, amount, settle-by date. Sent straight to save_advance (online only —
// money requests are not queued); a manager approves it from their decisions inbox and finance issues the money.
import React, { useState } from 'react';
import { Stack, router, type Href } from 'expo-router';
import { useSession, useSyncState } from '../../lib/app';
import { canFin, eatToday, requestAdvance } from '../../lib/finance';
import { ft } from '../../lib/finance-i18n';
import { useLocale } from '../../lib/i18n';
import { DateField } from '../../components/pickers';
import { ActionBar, Banner, Card, EmptyState, Field, Screen, haptic, showError, toast } from '../../components/ui';

export default function RequestAdvance() {
  useLocale();
  const { profile, project } = useSession();
  const { online } = useSyncState();
  const [purpose, setPurpose] = useState('');
  const [amount, setAmount] = useState('');
  const [due, setDue] = useState<string | null>(null);
  const [errs, setErrs] = useState<{ purpose?: string; amount?: string; due?: string }>({});
  const [busy, setBusy] = useState(false);

  if (!canFin(profile.role, 'advances')) {
    return <Screen><Stack.Screen options={{ title: ft('fc.new.title') }} /><EmptyState icon="lock-outline" title={ft('fc.notFound')} body={ft('fc.notFound.body')} /></Screen>;
  }

  const send = async () => {
    const amt = Number(amount);
    const e = {
      purpose: purpose.trim().length < 3 ? ft('fc.err.purpose') : undefined,
      amount: !(amt > 0) ? ft('fc.err.amount') : undefined,
      due: !due || due < eatToday() ? ft('fc.err.due') : undefined,
    };
    setErrs(e);
    if (e.purpose || e.amount || e.due) return;
    if (!online) { toast.error(ft('fc.offline.send')); return; }
    setBusy(true);
    try {
      const r = await requestAdvance(project.id, { purpose, amount: Math.round(amt * 100) / 100, due_date: due! });
      haptic('confirm');
      toast.success(ft('fc.new.sent', { n: r.number }));
      router.replace(`/finance/advance/${r.id}` as Href);
    } catch (err) { showError(err); } finally { setBusy(false); }
  };

  return (
    <Screen footer={<ActionBar primary={{ title: busy ? ft('fc.new.sending') : ft('fc.new.send'), icon: 'send-outline', busy, disabled: busy, onPress: () => void send() }} />}>
      <Stack.Screen options={{ title: ft('fc.new.title') }} />
      {!online ? <Banner tone="warning" icon="cloud-off-outline" title={ft('fc.offline')} text={ft('fc.offline.send')} /> : null}
      <Banner tone="info" text={ft('fc.new.self')} />
      <Card>
        <Field label={ft('fc.new.purpose')} value={purpose} onChangeText={setPurpose} placeholder={ft('fc.new.purpose.ph')} multiline error={errs.purpose} />
        <Field label={ft('fc.new.amount')} value={amount} onChangeText={(v) => setAmount(v.replace(/[^0-9.]/g, ''))} keyboardType="decimal-pad"
          placeholder="0.00" error={errs.amount} />
        <DateField label={ft('fc.new.due')} value={due} onChange={setDue} hint={ft('fc.new.due.hint')} error={errs.due}
          minimumDate={new Date(`${eatToday()}T00:00:00`)} placeholder={ft('fc.new.due')} />
      </Card>
    </Screen>
  );
}

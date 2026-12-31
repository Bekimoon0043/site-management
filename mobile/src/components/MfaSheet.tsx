// Authenticator step-up sheet: shown when the server answers mfa_required (approving or paying money). The person types
// the 6-digit code; on success the session is aal2 and onVerified() sends the decision again. Without a verified
// authenticator it says to set one up on the web console first (enrolment shows a QR code there).
import React, { useEffect, useState } from 'react';
import { dct } from '../lib/decide-i18n';
import { MfaCodeWrong, verifiedTotp, verifyTotp } from '../lib/mfa';
import { Banner, Button, Field, Sheet, Text } from './ui';

export function MfaSheet({ visible, onClose, onVerified }: { visible: boolean; onClose: () => void; onVerified: () => void }) {
  const [factor, setFactor] = useState<string | null | undefined>(undefined);
  const [code, setCode] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!visible) return;
    let live = true;
    setCode(''); setErr(null); setFactor(undefined);
    verifiedTotp().then((f) => { if (live) setFactor(f?.id ?? null); }).catch((e) => { if (live) { setFactor(null); setErr(e instanceof Error ? e.message : String(e)); } });
    return () => { live = false; };
  }, [visible]);

  const submit = async () => {
    if (!factor) return;
    const digits = code.replace(/\D/g, '');
    if (digits.length !== 6) { setErr(dct('dc.mfa.short')); return; }
    setBusy(true); setErr(null);
    try {
      await verifyTotp(factor, digits);
      onVerified();
    } catch (e) {
      setCode('');
      setErr(e instanceof MfaCodeWrong ? dct('dc.mfa.wrong') : e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  };

  return (
    <Sheet visible={visible} onClose={onClose} title={dct('dc.mfa.title')} subtitle={dct('dc.mfa.body')}
      footer={factor ? <Button title={busy ? dct('dc.mfa.checking') : dct('dc.mfa.confirm')} icon="lock-open-outline" onPress={() => void submit()} disabled={busy} />
        : <Button title={dct('dc.cancel')} variant="outline" onPress={onClose} />}>
      {factor === undefined ? <Text tone="muted">{dct('dc.mfa.checking')}</Text> : null}
      {factor === null ? <Banner tone="warning" icon="lock-outline" title={dct('dc.web')} text={dct('dc.mfa.noFactor')} /> : null}
      {factor ? (
        <Field label={dct('dc.mfa.code')} value={code} onChangeText={(v) => { setCode(v.replace(/\D/g, '').slice(0, 6)); setErr(null); }}
          keyboardType="number-pad" maxLength={6} autoFocus textContentType="oneTimeCode" autoComplete="one-time-code" placeholder="000000"
          error={err} onSubmitEditing={() => void submit()} />
      ) : err ? <Banner tone="danger" text={err} /> : null}
    </Sheet>
  );
}

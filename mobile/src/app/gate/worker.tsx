// Gate worker check: scan the worker's ID-card QR (printed from the register) or type the badge number.
// The server verifies the signed code and answers allowed / not inducted / certificate expired / not active,
// and logs the scan. Offline, site staff fall back to the roster copy on the phone (security has none).
import React, { useState } from 'react';
import { Image, View } from 'react-native';
import { Stack } from 'expo-router';
import { useSession } from '../../lib/app';
import { list } from '../../lib/db';
import { today } from '../../lib/format';
import { useLocale } from '../../lib/i18n';
import { signedUrl } from '../../lib/photos';
import { supabase } from '../../lib/supabase';
import { rosterStatus, type GateCheckResult, type RosterWorker } from '../../lib/contract-workforce';
import { wt } from '../../lib/workforce-i18n';
import { space } from '../../theme';
import { Banner, Button, Card, Field, InfoRow, QrScanner, Screen, Text, haptic } from '../../components/ui';

type Result = (GateCheckResult & { offline?: boolean; photo?: string | null }) | null;

export default function GateWorkerCheck() {
  useLocale();
  const { project } = useSession();
  const [scan, setScan] = useState(false);
  const [badge, setBadge] = useState('');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<Result>(null);

  const offline = (b: string | null): Result => {
    const w = b ? list<RosterWorker>('v_worker_roster', { project: project.id }).find((x) => (x.badge_no ?? '').toLowerCase() === b.toLowerCase()) : null;
    if (!w) return { ok: false, reason: wt('gatew.offline'), offline: true };
    const s = rosterStatus(w, today());
    return { ok: true, offline: true, status: s, reasons: s === 'allowed' ? [] : [wt(`wf.status.${s}` as const)], warnings: [],
      worker: { id: w.id, full_name: w.full_name, badge_no: w.badge_no, trade: w.trade_name, photo_path: null } };
  };

  const check = async (p: { code?: string; badge_no?: string }) => {
    setBusy(true); setRes(null);
    try {
      const { data, error } = await supabase.rpc('worker_gate_check', { p: { project_id: project.id, ...p } });
      if (error) throw error;
      const r = data as GateCheckResult;
      const photo = r.worker?.photo_path ? await signedUrl(r.worker.photo_path).catch(() => null) : null;
      haptic(r.ok && r.status === 'allowed' ? 'confirm' : 'reject');
      setRes({ ...r, photo });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String((e as { message?: string })?.message ?? e);
      if (/network|fetch|timeout/i.test(msg)) { const r = offline(p.badge_no ?? null); haptic('reject'); setRes(r); }
      else { haptic('reject'); setRes({ ok: false, reason: msg }); }
    } finally { setBusy(false); }
  };

  const allowed = !!res?.ok && res.status === 'allowed';
  return (
    <Screen gap={space[4]}>
      <Stack.Screen options={{ title: wt('gatew.title') }} />
      <Card>
        <Text tone="muted" variant="bodySm">{wt('gatew.hint')}</Text>
        <Button title={wt('gatew.scan')} icon="qrcode-scan" variant="hero" onPress={() => setScan(true)} busy={busy} />
        <Field label={wt('gatew.badge')} value={badge} onChangeText={setBadge} autoCapitalize="characters" placeholder="W-0001"
          onSubmitEditing={() => badge.trim() && void check({ badge_no: badge.trim() })} />
        <Button title={wt('gatew.check')} variant="outline" icon="account-search-outline" disabled={!badge.trim() || busy}
          onPress={() => void check({ badge_no: badge.trim() })} />
      </Card>
      {res && !res.ok ? <Banner tone="danger" icon="shield-alert-outline" title={wt('gatew.denied')} text={res.reason ?? wt('gatew.notFound')} /> : null}
      {res?.ok && res.worker ? (
        <Card>
          <Banner tone={allowed ? 'success' : 'danger'} icon={allowed ? 'shield-check-outline' : 'shield-off-outline'}
            title={allowed ? wt('gatew.allowed') : wt('gatew.denied')} text={[...(res.reasons ?? []), ...(res.offline ? [wt('gatew.offline')] : [])].join('\n') || undefined} />
          <View style={{ flexDirection: 'row', gap: space[3], alignItems: 'center' }}>
            {res.photo ? <Image source={{ uri: res.photo }} style={{ width: 96, height: 120, borderRadius: 8 }} accessibilityLabel={res.worker.full_name} /> : null}
            <View style={{ flex: 1, gap: space[1] }}>
              <Text variant="title">{res.worker.full_name}</Text>
              <Text tone="muted">{[res.worker.badge_no, res.worker.trade].filter(Boolean).join(' · ')}</Text>
            </View>
          </View>
          {res.status ? <InfoRow label={wt('gatew.status')} value={wt(`wf.status.${res.status}` as const)} tone={allowed ? 'success' : 'danger'} /> : null}
          {res.on_time_card_today ? <InfoRow label={wt('gatew.timecard')} value={wt('gatew.onCard', { c: res.on_time_card_today })} /> : null}
          {(res.warnings ?? []).map((w) => <Banner key={w} tone="warning" text={w} />)}
          <Button title={wt('gatew.again')} variant="tonal" icon="qrcode-scan" onPress={() => { setRes(null); setBadge(''); setScan(true); }} />
        </Card>
      ) : null}
      <QrScanner visible={scan} onClose={() => setScan(false)} title={wt('gatew.scan')}
        onCode={(code) => { setScan(false); if (!code.startsWith('SM1:')) { haptic('reject'); setRes({ ok: false, reason: wt('gatew.notQr') }); return; } void check({ code }); }} />
    </Screen>
  );
}

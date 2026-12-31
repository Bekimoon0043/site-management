// /gate/workers — the guard checks a worker at the gate: scan the ID-card QR (a USB / Bluetooth scanner types the code
// and Enter) or type the badge number. Shows the photo, name, trade and whether the worker may enter — never pay or
// personal data. Every check is logged (worker_gate_check, migration 20261223000040_workforce.sql).
import { useRef, useState, type FormEvent } from 'react';
import { ScanLine, ShieldCheck, ShieldX } from 'lucide-react';
import { useAuth, useProjectId } from '../../lib/auth';
import { supabase } from '../../lib/supabase';
import { SITE_STATUS_LABELS, canWorkforce, type GateCheckResult } from '../../lib/contract-workforce';
import { Card, Empty, ErrorBanner, Field, Page, useBusy } from '../../components/ui';
import { gateCheck } from '../../components/workforce/data';
import '../../components/workforce/workforce.css';

import { L, L as tx } from '../../lib/i18n';
export function WorkerCheck() {
  const auth = useAuth();
  const projectId = useProjectId();
  const [value, setValue] = useState('');
  const [res, setRes] = useState<(GateCheckResult & { photo?: string | null }) | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const { busy, error, run } = useBusy();
  if (!canWorkforce(auth.profile?.role, 'gate.check')) return <Page title={L('Worker check')}><Empty title={L('No access')} /></Page>;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const v = value.trim();
    if (!v) return;
    void run(async () => {
      const r = await gateCheck(v.startsWith('SM1:') ? { project_id: projectId, code: v } : { project_id: projectId, badge_no: v });
      let photo: string | null = null;
      if (r.worker?.photo_path) photo = (await supabase.storage.from('attachments').createSignedUrl(r.worker.photo_path, 600)).data?.signedUrl ?? null;
      setRes({ ...r, photo });
      setValue('');
      input.current?.focus();
    });
  };
  const allowed = res?.ok && res.status === 'allowed';
  return (
    <Page title={L('Worker check')} width="form" subtitle={L('Scan the worker\'s ID card or type the badge number')} breadcrumbs={[{ label: L('Gate & vehicles'), to: '/gate' }, { label: L('Worker check') }]}>
      <div className="stack">
        <Card>
          <form onSubmit={submit} className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <Field label={L('ID card or badge no.')}><input ref={input} autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder={L('W-0012 or scan')} style={{ minWidth: 260 }} /></Field>
            <button className="primary" disabled={busy || !value.trim()}>{busy ? <span className="spinner" /> : <ScanLine size={16} aria-hidden />}{L('Check')}</button>
          </form>
        </Card>
        <ErrorBanner error={error} />
        {res && !res.ok && <div className="wf-gate-result no"><ShieldX size={48} aria-hidden /><div><div className="big">{L('Not valid')}</div><div>{res.reason}</div></div></div>}
        {res?.ok && res.worker && (
          <div className={`wf-gate-result ${allowed ? 'ok' : 'no'}`} role="status">
            {res.photo ? <img src={res.photo} alt={res.worker.full_name} /> : allowed ? <ShieldCheck size={64} aria-hidden /> : <ShieldX size={64} aria-hidden />}
            <div className="stack" style={{ gap: 4 }}>
              <div className="big">{allowed ? tx('Allowed') : L('Do not let in')} — {res.worker.full_name}</div>
              <div>{res.worker.badge_no} · {res.worker.trade ?? 'No trade'}</div>
              {!allowed && <div><strong>{tx(SITE_STATUS_LABELS[res.status ?? 'unknown'])}</strong>{res.reasons?.length ? `: ${res.reasons.join('; ')}` : ''}</div>}
              {res.warnings?.map((w) => <div key={w} className="wf-warn">{w}</div>)}
              <div className="muted small-text">{res.on_time_card_today ? `${tx('On today\'s time card')}: ${res.on_time_card_today}` : L('Not on a time card today yet')}</div>
              {!res.photo && <div className="muted small-text">{L('No photo on file — compare with the national / kebele ID.')}</div>}
            </div>
          </div>
        )}
      </div>
    </Page>
  );
}

import { L } from '../lib/i18n';
// Two-factor sign-in (TOTP authenticator app) — security audit M4.
//  - TwoFactorCard: set up / remove on the Preferences page.
//  - MfaGate: roles in app_settings.mfa_roles must set it up and confirm a code after signing in (when enforced).
//  - withStepUp(fn): runs fn; if the server asks for a verified session (approve / pay), asks for a code and retries once.
// The database enforces the rule (app.require_mfa); these screens only make it usable.
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ShieldCheck } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../lib/auth';
import { Modal } from './Dialog';
import { Field } from './Form';
import { toast } from './toast';

const MFA_RE = /two-factor verification required/i;
export const isMfaRequired = (e: unknown) => MFA_RE.test(e instanceof Error ? e.message : String(e ?? ''));

type Totp = { id: string; friendly_name?: string | null; status: string };

async function verifiedTotp(): Promise<Totp | null> {
  const { data, error } = await supabase.auth.mfa.listFactors();
  if (error) throw error;
  return (data?.totp?.[0] as Totp | undefined) ?? null;
}
async function verifyCode(factorId: string, code: string) {
  const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code: code.trim() });
  if (error) throw new Error(error.message.includes('Invalid') ? 'That code is not right — check the time on your phone and try again' : error.message);
}
const svgSrc = (qr: string) => (qr.startsWith('data:') ? qr : `data:image/svg+xml;utf8,${encodeURIComponent(qr)}`);

function CodeInput({ value, onChange, onEnter }: { value: string; onChange: (v: string) => void; onEnter?: () => void }) {
  return (
    <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} pattern="\d{6}" placeholder="123456" autoFocus
      style={{ fontSize: '1.4em', letterSpacing: '0.3em', width: '9em' }} value={value}
      onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
      onKeyDown={(e) => { if (e.key === 'Enter' && value.length === 6) onEnter?.(); }} />
  );
}

/** Enrolment: QR code + secret, then a first code to confirm. */
function Enroll({ onDone, intro }: { onDone: () => void; intro?: ReactNode }) {
  const [f, setF] = useState<{ id: string; qr: string; secret: string } | null>(null);
  const [code, setCode] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void (async () => {
      // Remove half-finished enrolments first, otherwise a new one is refused.
      const { data } = await supabase.auth.mfa.listFactors();
      for (const x of (data?.all ?? []) as Totp[]) if (x.status !== 'verified') await supabase.auth.mfa.unenroll({ factorId: x.id });
      const { data: e, error } = await supabase.auth.mfa.enroll({ factorType: 'totp', friendlyName: `Authenticator ${new Date().toISOString().slice(0, 10)}` });
      if (!live) return;
      if (error || !e) setErr(error?.message ?? 'Two-factor sign-in is not available on this server');
      else setF({ id: e.id, qr: e.totp.qr_code, secret: e.totp.secret });
    })();
    return () => { live = false; };
  }, []);
  const confirmCode = async () => {
    if (!f) return;
    setBusy(true); setErr(null);
    try { await verifyCode(f.id, code); toast.success(L('Two-factor sign-in is on')); onDone(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="stack">
      {intro}
      {err && <div className="banner error" role="alert">{err}</div>}
      {f && <>
        <ol className="mb-0" style={{ paddingLeft: '1.2em' }}>
          <li>Install an authenticator app on your phone (Google Authenticator, Microsoft Authenticator or similar).</li>
          <li>{L('In the app, add an account and scan this code.')}</li>
          <li>{L('Type the 6-digit code the app shows.')}</li>
        </ol>
        <div className="row" style={{ alignItems: 'center', flexWrap: 'wrap', gap: 16 }}>
          <img src={svgSrc(f.qr)} alt="QR code for the authenticator app" width={180} height={180} style={{ background: '#fff', padding: 8, borderRadius: 8 }} />
          <div className="small-text"><div className="muted">Can't scan? Enter this key:</div><code style={{ wordBreak: 'break-all' }}>{f.secret}</code></div>
        </div>
        <Field label="Code from the app"><CodeInput value={code} onChange={setCode} onEnter={() => void confirmCode()} /></Field>
        <div><button className="primary" disabled={busy || code.length !== 6} onClick={() => void confirmCode()}>{busy && <span className="spinner" />}Turn on</button></div>
      </>}
    </div>
  );
}

/** Code prompt for an existing factor. */
function Challenge({ factorId, onDone, action }: { factorId: string; onDone: () => void; action: string }) {
  const [code, setCode] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true); setErr(null);
    try { await verifyCode(factorId, code); onDone(); } catch (e) { setErr((e as Error).message); setCode(''); } finally { setBusy(false); }
  };
  return (
    <div className="stack">
      {err && <div className="banner error" role="alert">{err}</div>}
      <Field label="6-digit code from your authenticator app"><CodeInput value={code} onChange={setCode} onEnter={() => void go()} /></Field>
      <div><button className="primary" disabled={busy || code.length !== 6} onClick={() => void go()}>{busy && <span className="spinner" />}{action}</button></div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step-up prompt (imperative, like confirm()). Requires <StepUpHost/> once in the shell.
// ---------------------------------------------------------------------------
interface StepReq { factorId: string | null; resolve: (ok: boolean) => void }
let pending: StepReq | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((s) => s());

async function stepUp(): Promise<boolean> {
  const f = await verifiedTotp().catch(() => null);
  return new Promise((resolve) => { pending?.resolve(false); pending = { factorId: f?.id ?? null, resolve }; emit(); });
}

/** Runs fn; when the server requires a verified (aal2) session, asks for a code and retries once. */
export async function withStepUp<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!isMfaRequired(e) || !(await stepUp())) throw e;
    return fn();
  }
}

export function StepUpHost() {
  const req = useSyncExternalStore((cb) => { subs.add(cb); return () => { subs.delete(cb); }; }, () => pending);
  if (!req) return null;
  const done = (ok: boolean) => { req.resolve(ok); pending = null; emit(); };
  return (
    <Modal title="Confirm it's you" subtitle="Approving and paying need your authenticator code" onClose={() => done(false)}>
      {req.factorId ? <Challenge factorId={req.factorId} action="Confirm" onDone={() => done(true)} />
        : <Enroll onDone={() => done(true)} intro={<p className="mb-0">Set up two-factor sign-in once; after that you only type a code.</p>} />}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Preferences card
// ---------------------------------------------------------------------------
export function TwoFactorCard() {
  const auth = useAuth();
  const [factor, setFactor] = useState<Totp | null | undefined>(undefined);
  const [err, setErr] = useState<string | null>(null);
  const [mode, setMode] = useState<'enroll' | null>(null);
  const load = () => verifiedTotp().then(setFactor, (e: Error) => { setFactor(null); setErr(e.message); });
  useEffect(() => { void load(); }, []);
  const required = auth.mfa.enforced && !!auth.profile && auth.mfa.roles.includes(auth.profile.role);
  const remove = async () => {
    if (!factor) return;
    try {
      await withStepUp(async () => { const { error } = await supabase.auth.mfa.unenroll({ factorId: factor.id }); if (error) throw new Error(error.message.includes('aal2') ? 'Two-factor verification required' : error.message); });
      toast.success(L('Two-factor sign-in removed'));
      setFactor(null);
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <div className="stack">
      <p className="muted mb-0">
        <ShieldCheck size={14} aria-hidden /> A code from an app on your phone, in addition to your password.
        {required ? ' Your role must use it.' : ' Recommended for everyone who approves or pays.'}
      </p>
      {err && <div className="banner error" role="alert">{err.includes('not available') || err.includes('404') ? 'Two-factor sign-in is not available on this server.' : err}</div>}
      {factor === undefined ? null : factor ? (
        <div className="row" style={{ alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span className="badge success">{L('On')}</span><span>{factor.friendly_name ?? 'Authenticator app'}</span>
          {!required && <button className="small" onClick={() => void remove()}>{L('Remove')}</button>}
        </div>
      ) : mode === 'enroll' ? <Enroll onDone={() => { setMode(null); void load(); }} />
        : <div><button className="primary" onClick={() => { setErr(null); setMode('enroll'); }}>Set up two-factor sign-in</button></div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sign-in gate for roles that must use it (only when app_settings.mfa_enforced is on)
// ---------------------------------------------------------------------------
export function MfaGate({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const must = auth.mfa.enforced && !!auth.profile && auth.mfa.roles.includes(auth.profile.role);
  const [state, setState] = useState<{ level: string | null; factorId: string | null } | null>(null);
  const check = async () => {
    const [{ data: aal }, f] = await Promise.all([supabase.auth.mfa.getAuthenticatorAssuranceLevel(), verifiedTotp().catch(() => null)]);
    setState({ level: aal?.currentLevel ?? null, factorId: f?.id ?? null });
  };
  useEffect(() => { if (must) void check(); }, [must, auth.session?.access_token]);
  if (!must || state?.level === 'aal2') return <>{children}</>;
  if (!state) return <div className="center-page"><span className="spinner" /></div>;
  return (
    <div className="center-page">
      <div className="card" style={{ maxWidth: 520, width: '100%' }}>
        <h2 className="mt-0">{state.factorId ? 'Enter your code' : 'Set up two-factor sign-in'}</h2>
        <p className="muted">Your role ({auth.profile?.role.replace('_', ' ')}) approves or pays money, so a code from your phone is needed as well as your password.</p>
        {state.factorId ? <Challenge factorId={state.factorId} action="Continue" onDone={() => void check()} /> : <Enroll onDone={() => void check()} />}
        <p className="mt-3 mb-0"><button className="link" onClick={() => void auth.signOut()}>{L('Sign out')}</button></p>
      </div>
    </div>
  );
}

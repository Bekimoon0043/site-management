// Two-factor step-up on the phone (security audit M4): money approvals call app.require_mfa(), which needs an aal2
// session. The person types the 6-digit code from their authenticator app; supabase.auth.mfa.challengeAndVerify
// upgrades the session to aal2 and the decision is sent again. Setting up the authenticator (QR code) is done once
// on the web console (Preferences); the phone only verifies codes.
import { supabase } from './supabase';

export interface TotpFactor { id: string; friendly_name?: string | null; status: string }

/** The person's verified authenticator, or null when none is set up yet. */
export async function verifiedTotp(): Promise<TotpFactor | null> {
  const { data, error } = await supabase.auth.mfa.listFactors();
  if (error) throw new Error(error.message);
  const f = (data?.totp ?? []).find((x) => x.status === 'verified') as TotpFactor | undefined;
  return f ?? null;
}

export class MfaCodeWrong extends Error {}

/** Verifies a code; on success the stored session is aal2 (supabase-js saves it). */
export async function verifyTotp(factorId: string, code: string): Promise<void> {
  const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code: code.replace(/\D/g, '') });
  if (!error) return;
  if (/invalid|expired|code/i.test(error.message)) throw new MfaCodeWrong(error.message);
  throw new Error(error.message);
}

/** Current assurance level of the session ('aal1' | 'aal2' | null). */
export async function currentAal(): Promise<string | null> {
  const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  return data?.currentLevel ?? null;
}

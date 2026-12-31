// TOTP (RFC 6238) primitives for the /auth/v1/factors endpoints (lib/auth.mjs).
//
//   SHA-1, 6 digits, 30-second steps, ±1 step accepted — what Supabase Auth and every authenticator
//   app use. Replay protection is the caller's job (auth.mfa_factors.last_used_step).
//   Secrets: base32 (RFC 4648, no padding), 20 random bytes like GoTrue.
//   At rest: "enc:v1:<base64url(iv|tag|ciphertext)>" (AES-256-GCM, key = SHA-256 of SM_MFA_KEY) when a
//   key is configured, otherwise the plain base32 secret (the format Supabase Auth stores and
//   tools/import-supabase-users.mjs copies). openSecret() reads both.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import QRCode from 'qrcode';

export const STEP_SECONDS = 30;
export const DIGITS = 6;
export const WINDOW = 1;

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const s = String(str).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('invalid base32 secret');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export const newSecret = () => base32Encode(randomBytes(20));

export const stepAt = (ms = Date.now()) => Math.floor(ms / 1000 / STEP_SECONDS);

/** The 6-digit code for a time step. */
export function totpCode(secretB32, step) {
  const key = base32Decode(secretB32);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', key).update(counter).digest();
  const off = h[h.length - 1] & 15;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** DIGITS).padStart(DIGITS, '0');
}

/**
 * The time step whose code matches (now ± WINDOW), or null. All candidate steps are computed and
 * compared in constant time, so timing does not reveal which window matched.
 */
export function matchStep(secretB32, code, ms = Date.now()) {
  const given = String(code ?? '').trim();
  if (!/^\d{6}$/.test(given)) return null;
  const now = stepAt(ms);
  let found = null;
  for (let d = -WINDOW; d <= WINDOW; d++) {
    const eq = timingSafeEqual(Buffer.from(totpCode(secretB32, now + d)), Buffer.from(given));
    if (eq && found === null) found = now + d;
  }
  return found;
}

export function otpauthUri({ issuer, account, secret }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const q = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: String(DIGITS), period: String(STEP_SECONDS) });
  return `otpauth://totp/${label}?${q}`;
}

/**
 * QR code of the otpauth URI as an SVG document. supabase-js turns it into
 * `data:image/svg+xml;utf-8,<svg…>`, so the markup avoids '#' (a fragment in a data: URL).
 */
export async function qrSvg(uri) {
  const svg = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  return svg.replace(/#ffffff/gi, 'white').replace(/#000000/gi, 'black').trim();
}

// ---- secrets at rest --------------------------------------------------------
const PREFIX = 'enc:v1:';
const keyOf = (k) => createHash('sha256').update(`site-management mfa v1\0${k}`).digest();

export const isSealed = (stored) => typeof stored === 'string' && stored.startsWith(PREFIX);

/** Encrypt a base32 secret for storage (unchanged when no key is configured). */
export function sealSecret(secretB32, key) {
  if (!key) return secretB32;
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', keyOf(key), iv);
  const ct = Buffer.concat([c.update(secretB32, 'utf8'), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url');
}

/** The base32 secret from storage. Throws when it is sealed and the key is missing or wrong. */
export function openSecret(stored, key) {
  if (!isSealed(stored)) return stored;
  if (!key) throw new Error('TOTP secret is encrypted but SM_MFA_KEY is not set');
  const raw = Buffer.from(stored.slice(PREFIX.length), 'base64url');
  const d = createDecipheriv('aes-256-gcm', keyOf(key), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

// Shared checks for the server functions (port of supabase/functions/_shared/security.ts).
// Lives in _lib/ so a loader that scans local-server/functions/*.mjs does not mount it.

import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (s) => createHash('sha256').update(s, 'utf8').digest();

/**
 * Constant-time string comparison. Both values are hashed to 32-byte SHA-256 digests first, so
 * crypto.timingSafeEqual always sees equal-length buffers and not even the length leaks.
 */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = digest(a);
  const y = digest(b);
  // Digests are always equal length; the explicit check keeps timingSafeEqual from throwing.
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Reads one header from a Node IncomingMessage. Repeated headers (arrays) are refused. */
export function header(req, name) {
  const v = req?.headers?.[name.toLowerCase()];
  return typeof v === 'string' ? v : null;
}

/** Fails closed: a missing or empty secret means nobody is allowed in. */
export function headerSecretOk(req, name, secret) {
  if (typeof secret !== 'string' || secret.length === 0) return false;
  return safeEqual(header(req, name), secret);
}

/** First non-empty env value of the given names (mirrors `Deno.env.get(a) ?? Deno.env.get(b)`). */
export function envFirst(env, ...names) {
  for (const n of names) {
    const v = env?.[n];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

export const forbidden = () => ({ status: 403, headers: { 'Content-Type': 'text/plain' }, body: 'forbidden' });
export const text = (body, status = 200) => ({ status, headers: { 'Content-Type': 'text/plain' }, body });
export const json = (body, status = 200) => ({ status, body });

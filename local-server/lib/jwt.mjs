// HS256 JWTs, compatible with supabase-js / GoTrue tokens. initJwt(secret) must run before use.
import { createHmac, timingSafeEqual } from 'node:crypto';

let SECRET = null;
/** Public anon key (role anon, fixed iat/exp so it is stable for a given secret — see tools/make-anon-key.mjs). */
export let ANON_KEY = null;

export function initJwt(secret) {
  if (!secret) throw new Error('JWT secret missing');
  SECRET = secret;
  ANON_KEY = signJwt({ iss: 'supabase-local', role: 'anon', iat: 1761696000, exp: 2077056000 });
  return ANON_KEY;
}

const need = () => {
  if (!SECRET) throw new Error('initJwt() has not been called');
  return SECRET;
};

const b64url = (b) => Buffer.from(b).toString('base64url');

export function signJwt(payload) {
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = createHmac('sha256', need()).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

export function verifyJwt(token) {
  const [head, body, sig] = (token ?? '').split('.');
  if (!sig) return null;
  const expect = createHmac('sha256', need()).update(`${head}.${body}`).digest('base64url');
  if (sig.length !== expect.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
  if (claims.exp && claims.exp < Date.now() / 1000) return null;
  return claims;
}

/** HMAC with the server secret (storage signed URLs). */
export const hmac = (data) => createHmac('sha256', need()).update(data).digest('base64url');

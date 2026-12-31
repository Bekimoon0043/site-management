// HTTP helpers shared by the route modules.
import { authEnv } from './config.mjs';
import { verifyJwt } from './jwt.mjs';

// Body limits and proxy trust. Defaults come from the environment (config.mjs authEnv); configureHttp() overrides.
const httpSettings = (() => {
  try { const e = authEnv(); return { jsonLimit: e.jsonLimit, trustProxy: e.trustProxy }; }
  catch { return { jsonLimit: 1024 * 1024, trustProxy: false }; }   // loadConfig() reports the bad value
})();
export const configureHttp = (opts = {}) => {
  for (const k of ['jsonLimit', 'trustProxy']) if (opts[k] !== undefined) httpSettings[k] = opts[k];
  return { ...httpSettings };
};

// Allowed origins: null = any ('*'); otherwise only an exact match of the request's Origin is echoed.
let allowedOrigins = null;
export const configureCors = ({ origins = null } = {}) => { allowedOrigins = origins?.length ? new Set(origins) : null; };

export const CORS = {
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, prefer, range, accept, accept-profile, content-profile, x-client-info, x-device-id, x-upsert, x-supabase-api-version, cache-control',
  'Access-Control-Expose-Headers': 'Content-Range, Content-Location',
};

export class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

function corsOrigin(res) {
  if (!allowedOrigins) return { 'Access-Control-Allow-Origin': '*' };
  const origin = res.req?.headers?.origin;
  return origin && allowedOrigins.has(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : { Vary: 'Origin' };
}

/** body: undefined (none) | Buffer (raw) | anything else (JSON). */
export function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  res.writeHead(status, {
    ...corsOrigin(res),
    ...CORS,
    ...(body === undefined || isBuf ? {} : { 'Content-Type': 'application/json; charset=utf-8' }),
    ...headers,
  });
  res.end(body === undefined ? undefined : isBuf ? body : JSON.stringify(body));
}

const tooLarge = (limit) => new HttpError(413, `Request body too large (limit ${limit} bytes)`, { code: 'request_too_large' });

/**
 * The request body as a Buffer. opts.limit: maximum bytes (default: the JSON limit, SM_JSON_LIMIT);
 * a larger body is refused with 413 (by Content-Length up front, else as soon as it is exceeded).
 * Uploads pass their own, larger limit. Infinity disables the cap.
 */
export function readBody(req, { limit = httpSettings.jsonLimit } = {}) {
  const declared = Number(req.headers?.['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    req.resume?.();                                         // drain; the 413 is still sent
    return Promise.reject(tooLarge(limit));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      req.off('data', onData); req.off('end', onEnd); req.off('error', onError);
      fn(v);
    };
    const onData = (c) => {
      size += c.length;
      if (size > limit) { req.resume(); finish(reject, tooLarge(limit)); return; }
      chunks.push(c);
    };
    const onEnd = () => finish(resolve, Buffer.concat(chunks));
    const onError = (e) => finish(reject, e);
    req.on('data', onData); req.on('end', onEnd); req.on('error', onError);
  });
}

/** JSON body ({} when empty); 400 for malformed JSON, 413 beyond opts.limit (default SM_JSON_LIMIT). */
export const readJson = async (req, opts) => {
  const b = await readBody(req, opts);
  if (!b.length) return {};
  try {
    return JSON.parse(b.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON', { code: 'bad_json' });
  }
};

/**
 * The client's address for throttling and logs. The socket peer, unless SM_TRUST_PROXY says a proxy
 * in front of us sets the header (a client can put anything in X-Forwarded-For; the proxy APPENDS
 * the real peer, so with one trusted proxy the right-most entry is the one to use).
 */
export function clientIp(req, trust = httpSettings.trustProxy) {
  const peer = req.socket?.remoteAddress ?? '?';
  if (!trust) return peer;
  const h = req.headers ?? {};
  if (trust === 'cloudflare') {
    const cf = String(h['cf-connecting-ip'] ?? '').trim();
    if (cf) return cf;
  }
  const xff = String(h['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : peer;
}

/** Verified claims of the bearer token, null without one; 401 for an invalid/expired token. */
export function bearerClaims(req) {
  const h = req.headers.authorization ?? '';
  const claims = verifyJwt(h.replace(/^Bearer\s+/i, ''));
  if (h && !claims) throw new HttpError(401, 'JWT expired or invalid', { code: 'PGRST301' });
  return claims;
}

// SQLSTATE classes that are the server's problem (connection, resources, operator intervention,
// system/internal errors, config, PL/pgSQL internals, FDW): never shown to the client.
const SERVER_CLASSES = new Set(['08', '53', '54', '55', '57', '58', 'XX', 'F0', 'HV', 'P0']);
const CLIENT_P0 = new Set(['P0001', 'P0002', 'P0003', 'P0004']);   // raise exception / no_data_found / too_many_rows / assert
const BUSY = new Set(['40001', '40P01', '57014', '55P03', '53300']);  // serialization, deadlock, timeout, lock, too many connections

/**
 * Maps an error thrown while handling a request to { status, body } (PostgREST-shaped).
 * Database errors the client caused — RLS / permission (403), unique (409), data and constraint
 * errors, unknown columns, and `raise exception` from our RPCs (400) — keep their message: the
 * apps show it. Everything else (no SQLSTATE: a bug; or a server-side class) is a 5xx with a
 * generic message; the details go to the log only.
 */
export function pgError(e) {
  const code = typeof e?.code === 'string' && /^([0-9][0-9A-Z]|F0|HV|P0|XX)[0-9A-Z]{3}$/.test(e.code) ? e.code : null;
  const cls = code?.slice(0, 2);
  const internal = !code || (SERVER_CLASSES.has(cls) && !CLIENT_P0.has(code)) || code === '40001' || code === '40P01';
  if (internal || BUSY.has(code)) {
    const busy = BUSY.has(code);
    const status = busy ? 503 : 500;
    console.error(`internal error${code ? ` (${code})` : ''}:`, e?.stack ?? e);
    return {
      status,
      body: { code: busy ? 'PGRST503' : 'PGRST500', message: busy ? 'The server is busy — try again in a moment' : 'Internal server error', details: null, hint: null },
    };
  }
  const status = code === '42501' ? 403 : code === '23505' ? 409 : 400;
  return { status, body: { code, message: e.message, details: e.detail ?? null, hint: e.hint ?? null } };
}

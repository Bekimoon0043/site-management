// /auth/v1 — the GoTrue (Supabase Auth) subset the apps use, with the same request/response shapes
// as supabase-js v2 expects:
//
//   POST   /token?grant_type=password       { email | phone, password }          → session (aal1)
//   POST   /token?grant_type=refresh_token  { refresh_token }                    → session (same aal)
//   GET    /user                                                                 → user incl. factors[]
//   POST   /logout?scope=global|local|others                                     → 204
//   GET    /settings
//   POST   /factors                         { factor_type: 'totp', friendly_name?, issuer? }
//                                           → { id, type: 'totp', friendly_name, totp: { qr_code (SVG), secret, uri } }
//   POST   /factors/:id/challenge                                                → { id, type: 'totp', expires_at }
//   POST   /factors/:id/verify              { challenge_id, code }               → session (aal2)
//   DELETE /factors/:id                                                          → { id }
//
// Sessions: every refresh token row carries session_id, aal and amr; a refresh hands them on, a TOTP
// verify upgrades the whole session to aal2. Access-token claims match GoTrue's: sub, role, aud,
// email, phone, app_metadata, user_metadata, aal, amr [{ method, timestamp }], session_id, is_anonymous.
// supabase-js getAuthenticatorAssuranceLevel() reads aal/amr from the JWT and factors from GET /user.
import { randomBytes, randomUUID } from 'node:crypto';
import { authEnv } from './config.mjs';
import { db } from './db.mjs';
import { HttpError, bearerClaims, clientIp, readJson, send } from './http.mjs';
import { signJwt } from './jwt.mjs';
import { isSealed, matchStep, newSecret, openSecret, otpauthUri, qrSvg, sealSecret } from './mfa.mjs';
import { checkPassword, hashPassword, needsRehash } from './passwords.mjs';

const envDefaults = (() => {
  try { const e = authEnv(); return { mfaKey: e.mfaKey, mfaIssuer: e.mfaIssuer }; }
  catch { return { mfaKey: null, mfaIssuer: 'Site Management' }; }    // loadConfig() reports the bad value
})();
const settings = { accessTtl: 3600, refreshDays: 30, ...envDefaults };
/** Options: accessTtl, refreshDays, mfaKey (SM_MFA_KEY), mfaIssuer. Unknown keys are ignored. */
export const configureAuth = (opts = {}) => {
  for (const k of ['accessTtl', 'refreshDays', 'mfaKey', 'mfaIssuer']) if (opts[k] !== undefined) settings[k] = opts[k];
  return settings;
};

export const MFA = {
  challengeSeconds: 300,      // GoTrue's MFA_CHALLENGE_EXPIRY_DURATION default
  maxAttempts: 5,             // wrong (or any) codes per factor …
  attemptWindowMin: 15,       // … within this many minutes, then 429 until the window passes
  maxFactors: 10,
};

// ---- sign-in throttle ---------------------------------------------------------
// After 8 failed passwords for an account (or 30 from one client address) within 15 minutes, refuse
// for 15 minutes. In memory, per server instance; the address is clientIp() (SM_TRUST_PROXY).
const FAIL_WINDOW_MS = 15 * 60_000;
const MAX_KEYS = 50_000;
const failures = new Map();   // key -> timestamps (oldest first)
let lastPrune = 0;
function pruneFailures(now = Date.now(), force = false) {
  if (!force && now - lastPrune < 60_000 && failures.size < MAX_KEYS) return;
  lastPrune = now;
  for (const [k, list] of failures) {
    if (!list.length || now - list[list.length - 1] >= FAIL_WINDOW_MS) failures.delete(k);
  }
  // Still too many (a flood of distinct logins / addresses): drop the oldest entries.
  if (failures.size > MAX_KEYS) {
    const extra = failures.size - MAX_KEYS;
    let i = 0;
    for (const k of failures.keys()) { if (i++ >= extra) break; failures.delete(k); }
  }
}
const throttled = (key, limit) => {
  const now = Date.now();
  const list = (failures.get(key) ?? []).filter((t) => now - t < FAIL_WINDOW_MS);
  if (list.length) failures.set(key, list); else failures.delete(key);
  return list.length >= limit;
};
const noteFailure = (key) => {
  const now = Date.now();
  const list = failures.get(key) ?? [];
  list.push(now);
  if (list.length > 64) list.splice(0, list.length - 64);
  failures.delete(key);                 // re-insert: Map order = least recently failed first
  failures.set(key, list);
  pruneFailures(now);
};
/** Test hook: the throttle's state. */
export const _throttle = { failures, prune: (now) => pruneFailures(now, true), reset: () => failures.clear() };

// ---- shapes ---------------------------------------------------------------------
const factorJson = (f) => ({
  id: f.id, friendly_name: f.friendly_name ?? undefined, factor_type: f.factor_type, status: f.status,
  created_at: f.created_at, updated_at: f.updated_at,
});

export const userJson = (u, factors = []) => ({
  id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email ?? '', phone: u.phone ?? '',
  app_metadata: { provider: u.email ? 'email' : 'phone', providers: [u.email ? 'email' : 'phone'], ...u.raw_app_meta_data },
  user_metadata: u.raw_user_meta_data ?? {},
  email_confirmed_at: u.created_at, phone_confirmed_at: u.phone ? u.created_at : null, confirmed_at: u.created_at,
  created_at: u.created_at, updated_at: u.updated_at, identities: [], is_anonymous: false,
  factors: factors.map(factorJson),
});

const factorsOf = async (userId) =>
  (await db.query('select * from auth.mfa_factors where user_id = $1 order by created_at', [userId])).rows;

const nowSec = () => Math.floor(Date.now() / 1000);

/**
 * Issue an access + refresh token pair. opts: { sessionId, aal ('aal1' | 'aal2'), amr ([{ method, timestamp }]) }.
 * A new session (fresh session_id, aal1, amr password) when opts are omitted.
 */
export async function issueSession(u, { sessionId = randomUUID(), aal = 'aal1', amr = null } = {}) {
  const now = nowSec();
  const methods = amr ?? [{ method: 'password', timestamp: now }];
  const refresh = randomBytes(24).toString('base64url');
  await db.query('insert into auth.refresh_tokens (token, user_id, session_id, aal, amr) values ($1, $2, $3, $4, $5)',
    [refresh, u.id, sessionId, aal, JSON.stringify(methods)]);
  const ttl = settings.accessTtl;
  const factors = await factorsOf(u.id);
  return {
    access_token: signJwt({
      sub: u.id, role: 'authenticated', aud: 'authenticated', email: u.email ?? '', phone: u.phone ?? '',
      app_metadata: u.raw_app_meta_data ?? {}, user_metadata: u.raw_user_meta_data ?? {},
      iat: now, exp: now + ttl, aal, amr: methods, session_id: sessionId, is_anonymous: false,
    }),
    token_type: 'bearer', expires_in: ttl, expires_at: now + ttl, refresh_token: refresh, user: userJson(u, factors),
  };
}

/** Back-compatible: session(user) = a new aal1 session. */
export const session = (u) => issueSession(u);

/** Ends every session of a user (password reset, deactivation). Joins the current transaction if any. */
export const revokeUserSessions = (userId) =>
  db.query('update auth.refresh_tokens set revoked = true where user_id = $1 and not revoked', [userId]);

// ---- errors (GoTrue-shaped: supabase-js reads msg, then code / error_code) ------
const authErr = (status, msg, code, extra = {}) =>
  new HttpError(status, msg, { msg, code, error_code: code, error_description: msg, ...extra });
const authFail = (msg, code = 'invalid_credentials') => authErr(400, msg, code, { error: 'invalid_grant' });

function requireUser(req) {
  const claims = bearerClaims(req);
  if (!claims?.sub || claims.role !== 'authenticated') throw authErr(401, 'This endpoint requires a valid Bearer token', 'no_authorization');
  return claims;
}

async function loadUser(id) {
  return (await db.query('select * from auth.users where id = $1', [id])).rows[0] ?? null;
}

/** Throws unless the account may hold a session: not banned, profile active and not past its end date. */
async function assertActive(user) {
  if (!user || user.banned || (user.banned_until && new Date(user.banned_until) > new Date())) throw authFail('User is banned', 'user_banned');
  const prof = (await db.query(
    `select (p ->> 'is_active')::boolean as is_active, (p ->> 'access_expires_on')::date < current_date as expired
       from (select to_jsonb(x) as p from public.profiles x where x.id = $1) s`, [user.id])).rows[0];
  if (prof && (prof.is_active === false || prof.expired)) throw authFail('User is banned', 'user_banned');
}

/** The (live) session of an access token: its session_id must still have a refresh token that is not revoked. */
async function liveSession(claims) {
  if (!claims.session_id) throw authErr(401, 'Session not found', 'session_not_found');
  const row = (await db.query(
    'select aal, amr from auth.refresh_tokens where session_id = $1 and user_id = $2 and not revoked order by created_at desc limit 1',
    [claims.session_id, claims.sub])).rows[0];
  if (!row) throw authErr(401, 'Session not found', 'session_not_found');
  return row;
}

// ---- password + refresh ---------------------------------------------------------
async function passwordGrant(req, body) {
  const id = String(body.email ?? '').trim().toLowerCase() || String(body.phone ?? '').trim();
  const ip = clientIp(req);
  if (throttled(`id:${id}`, 8) || throttled(`ip:${ip}`, 30)) {
    throw authErr(429, 'Too many sign-in attempts. Try again in 15 minutes.', 'over_request_rate_limit');
  }
  const password = typeof body.password === 'string' ? body.password : '';
  const user = id ? (await db.query('select * from auth.users where lower(email) = $1 or phone = $1 limit 1', [id])).rows[0] : null;
  const good = checkPassword(password, user?.encrypted_password);   // also costs a hash for unknown logins
  if (!user || !good || !password) {
    noteFailure(`id:${id}`); noteFailure(`ip:${ip}`);
    throw authFail('Invalid login credentials');
  }
  failures.delete(`id:${id}`);
  await assertActive(user);
  if (needsRehash(user.encrypted_password)) {
    // bcrypt imported from Supabase → scrypt, only if nobody changed it meanwhile.
    await db.query('update auth.users set encrypted_password = $2, updated_at = now() where id = $1 and encrypted_password = $3',
      [user.id, hashPassword(password), user.encrypted_password]);
  }
  return issueSession(user);
}

async function refreshGrant(body) {
  const row = (await db.query(
    `update auth.refresh_tokens set revoked = true where token = $1 and not revoked
       and created_at > now() - make_interval(days => $2) returning user_id, session_id, aal, amr`,
    [String(body.refresh_token ?? ''), settings.refreshDays])).rows[0];
  if (!row) throw authFail('Invalid Refresh Token: Refresh Token Not Found', 'refresh_token_not_found');
  const user = await loadUser(row.user_id);
  await assertActive(user);
  let { aal, amr } = row;
  // aal2 needs a verified factor; if the last one was removed the session drops to aal1.
  if (aal === 'aal2' && !(await factorsOf(user.id)).some((f) => f.status === 'verified')) {
    aal = 'aal1';
    amr = (amr ?? []).filter((m) => m.method !== 'totp');
  }
  return issueSession(user, { sessionId: row.session_id ?? randomUUID(), aal: aal ?? 'aal1', amr: amr?.length ? amr : null });
}

// ---- MFA ------------------------------------------------------------------------
async function ownFactor(claims, factorId) {
  if (!/^[0-9a-f-]{36}$/i.test(factorId)) throw authErr(404, 'Factor not found', 'mfa_factor_not_found');
  const f = (await db.query('select * from auth.mfa_factors where id = $1 and user_id = $2', [factorId, claims.sub])).rows[0];
  if (!f) throw authErr(404, 'Factor not found', 'mfa_factor_not_found');
  return f;
}

async function enroll(req, claims) {
  const body = await readJson(req);
  if ((body.factor_type ?? 'totp') !== 'totp') throw authErr(422, 'Only authenticator-app (TOTP) factors are supported', 'mfa_factor_type_not_supported');
  const user = await loadUser(claims.sub);
  await assertActive(user);
  await liveSession(claims);
  const factors = await factorsOf(user.id);
  if (factors.some((f) => f.status === 'verified') && claims.aal !== 'aal2') {
    throw authErr(403, 'AAL2 required to enroll a new factor', 'insufficient_aal');
  }
  // Abandoned set-ups older than a day are removed; the web console also removes its own unfinished ones.
  await db.query(`delete from auth.mfa_factors where user_id = $1 and status <> 'verified' and created_at < now() - interval '1 day'`, [user.id]);
  const n = (await db.query('select count(*)::int as n from auth.mfa_factors where user_id = $1', [user.id])).rows[0].n;
  if (n >= MFA.maxFactors) throw authErr(422, 'Maximum number of factors reached, unenroll to continue', 'too_many_enrolled_mfa_factors');
  const issuer = typeof body.issuer === 'string' && body.issuer.trim() && body.issuer.length <= 64 ? body.issuer.trim() : settings.mfaIssuer;
  const friendly = typeof body.friendly_name === 'string' ? body.friendly_name.slice(0, 120) : null;
  const secret = newSecret();
  const id = randomUUID();
  await db.query(`insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, secret) values ($1, $2, $3, 'totp', 'unverified', $4)`,
    [id, user.id, friendly, sealSecret(secret, settings.mfaKey)]);
  const uri = otpauthUri({ issuer, account: user.email || user.phone || user.id, secret });
  // The secret is returned here, once; GET /user and everything else only list the factor.
  return { id, type: 'totp', friendly_name: friendly ?? undefined, totp: { qr_code: await qrSvg(uri), secret, uri } };
}

async function challenge(req, claims, factorId) {
  await readJson(req).catch(() => ({}));
  const f = await ownFactor(claims, factorId);
  await assertActive(await loadUser(claims.sub));
  await liveSession(claims);
  await db.query(`delete from auth.mfa_challenges where factor_id = $1 and (verified_at is not null or created_at < now() - make_interval(secs => $2))`,
    [f.id, MFA.challengeSeconds]);
  const id = randomUUID();
  const row = (await db.query('insert into auth.mfa_challenges (id, factor_id, ip_address) values ($1, $2, $3) returning created_at',
    [id, f.id, clientIp(req)])).rows[0];
  return { id, type: 'totp', expires_at: Math.floor(new Date(row.created_at).getTime() / 1000) + MFA.challengeSeconds };
}

const invalidCode = (detail = '') => authErr(422, `Invalid TOTP code entered${detail}`, 'mfa_verification_failed');

async function verify(req, claims, factorId) {
  const body = await readJson(req);
  const f = await ownFactor(claims, factorId);
  const user = await loadUser(claims.sub);
  await assertActive(user);
  const sess = await liveSession(claims);
  const ch = (await db.query(
    `select id, (created_at < now() - make_interval(secs => $3)) as expired from auth.mfa_challenges
      where id = $1 and factor_id = $2 and verified_at is null`, [String(body.challenge_id ?? ''), f.id, MFA.challengeSeconds])).rows[0];
  if (!ch) throw authErr(404, 'MFA factor with the provided challenge ID not found', 'mfa_challenge_not_found');
  if (ch.expired) throw authErr(422, 'MFA challenge has expired, verify against another challenge or create a new challenge', 'mfa_challenge_expired');

  // Reserve an attempt (atomic per factor): refused while maxAttempts were used within the window.
  const reserved = (await db.query(
    `update auth.mfa_factors set
        failed_attempts = case when last_failed_at is null or last_failed_at < now() - make_interval(mins => $2) then 1 else failed_attempts + 1 end,
        last_failed_at = now()
      where id = $1 and not (failed_attempts >= $3 and last_failed_at >= now() - make_interval(mins => $2))
      returning id`, [f.id, MFA.attemptWindowMin, MFA.maxAttempts])).rows[0];
  if (!reserved) throw authErr(429, `Too many wrong codes. Try again in ${MFA.attemptWindowMin} minutes.`, 'over_request_rate_limit');

  let secret;
  try { secret = openSecret(f.secret, settings.mfaKey); } catch (e) {
    console.error(`mfa: factor ${f.id}: ${e.message}`);
    throw new HttpError(500, 'Two-factor sign-in is misconfigured on the server');
  }
  const step = matchStep(secret, body.code);
  if (step === null) throw invalidCode();
  // Replay: a code (time step) is accepted once; the conditional update also settles concurrent verifies.
  const used = (await db.query(
    `update auth.mfa_factors set last_used_step = $2, status = 'verified', failed_attempts = 0, last_failed_at = null, updated_at = now()
      where id = $1 and (last_used_step is null or last_used_step < $2) returning id`, [f.id, step])).rows[0];
  if (!used) throw invalidCode(' (this code was already used — wait for the next one)');
  const claimed = (await db.query('update auth.mfa_challenges set verified_at = now() where id = $1 and verified_at is null returning id', [ch.id])).rows[0];
  if (!claimed) throw authErr(404, 'MFA factor with the provided challenge ID not found', 'mfa_challenge_not_found');
  if (settings.mfaKey && !isSealed(f.secret)) {
    // Imported (plain) secret: encrypt it now that a key is configured.
    await db.query('update auth.mfa_factors set secret = $2 where id = $1 and secret = $3', [f.id, sealSecret(secret, settings.mfaKey), f.secret]);
  }
  // Upgrade the whole session: its other refresh tokens end, the new pair is aal2.
  await db.query('update auth.refresh_tokens set revoked = true where session_id = $1 and not revoked', [claims.session_id]);
  const prior = (sess.amr ?? []).filter((m) => m.method !== 'totp');
  return issueSession(user, { sessionId: claims.session_id, aal: 'aal2', amr: [{ method: 'totp', timestamp: nowSec() }, ...prior] });
}

async function unenroll(claims, factorId) {
  const f = await ownFactor(claims, factorId);
  await liveSession(claims);
  if (f.status === 'verified' && claims.aal !== 'aal2') {
    throw authErr(403, 'AAL2 required to unenroll verified factor', 'insufficient_aal');
  }
  await db.query('delete from auth.mfa_factors where id = $1', [f.id]);
  if (!(await factorsOf(claims.sub)).some((x) => x.status === 'verified')) {
    // No second factor left: the user's sessions are aal1 from their next refresh.
    await db.query(`update auth.refresh_tokens set aal = 'aal1', amr = coalesce((select jsonb_agg(m) from jsonb_array_elements(amr) m where m ->> 'method' <> 'totp'), '[]')
                     where user_id = $1 and not revoked`, [claims.sub]);
  }
  return { id: f.id };
}

// ---- router ---------------------------------------------------------------------
export async function handleAuth(req, res, path, url) {
  if (path === '/token' && req.method === 'POST') {
    const body = await readJson(req);
    const grant = url.searchParams.get('grant_type');
    if (grant === 'password') return send(res, 200, await passwordGrant(req, body));
    if (grant === 'refresh_token') return send(res, 200, await refreshGrant(body));
    throw authErr(400, 'Unsupported grant type', 'validation_failed');
  }
  if (path === '/user' && req.method === 'GET') {
    const claims = requireUser(req);
    const user = await loadUser(claims.sub);
    if (!user) throw authErr(404, 'User from sub claim in JWT does not exist', 'user_not_found');
    return send(res, 200, userJson(user, await factorsOf(user.id)));
  }
  if (path === '/logout' && req.method === 'POST') {
    let claims = null;
    try { claims = bearerClaims(req); } catch { claims = null; }
    if (claims?.sub) {
      const scope = url.searchParams.get('scope') ?? 'global';
      if (scope === 'local' && claims.session_id) {
        await db.query('update auth.refresh_tokens set revoked = true where user_id = $1 and session_id = $2', [claims.sub, claims.session_id]);
      } else if (scope === 'others' && claims.session_id) {
        await db.query('update auth.refresh_tokens set revoked = true where user_id = $1 and session_id is distinct from $2', [claims.sub, claims.session_id]);
      } else {
        await revokeUserSessions(claims.sub);
      }
    }
    return send(res, 204);
  }
  if (path === '/settings') {
    return send(res, 200, { external: { email: true, phone: true }, disable_signup: true, mfa_enabled: true, mfa: { totp: { enroll_enabled: true, verify_enabled: true } } });
  }
  const m = /^\/factors(?:\/([^/]+))?(?:\/(challenge|verify))?\/?$/.exec(path);
  if (m) {
    const [, factorId, op] = m;
    const claims = requireUser(req);
    if (!factorId && req.method === 'POST') return send(res, 200, await enroll(req, claims));
    if (factorId && op === 'challenge' && req.method === 'POST') return send(res, 200, await challenge(req, claims, factorId));
    if (factorId && op === 'verify' && req.method === 'POST') return send(res, 200, await verify(req, claims, factorId));
    if (factorId && !op && req.method === 'DELETE') return send(res, 200, await unenroll(claims, factorId));
  }
  throw new HttpError(404, 'Not found');
}

/** Create an auth user (and fill the profile the signup trigger created). Joins the current transaction if any. */
export async function createAuthUser({ email, phone, password, full_name = '', role = 'site_engineer' }) {
  const id = randomUUID();
  await db.query(
    `insert into auth.users (id, email, phone, encrypted_password, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4, $5, $6)`,
    [id, email ? email.toLowerCase() : null, phone || null, hashPassword(password), { full_name }, { role }]);
  await db.query('update public.profiles set full_name = $2, phone = $3 where id = $1', [id, full_name, phone || null]);
  return id;
}

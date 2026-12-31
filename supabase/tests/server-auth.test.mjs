// API server auth: starts the HTTP server in-process on PGlite (all migrations) and drives
// /auth/v1 and /functions/v1/admin-users over real HTTP, plus supabase-js (from web/node_modules,
// when installed) for the MFA flow the apps use.
//
//   node supabase/tests/server-auth.test.mjs
//
// Covers: bcrypt (Supabase import) sign-in + transparent rehash to scrypt; TOTP enrol / challenge /
// verify → aal2 JWT, refresh keeps aal2, replay rejected, wrong codes throttled, unenrol needs aal2;
// sign-in throttle keyed on the client address with/without SM_TRUST_PROXY; 413 body cap; generic 5xx;
// admin-on-admin refused; sessions revoked after password reset / deactivation; aal2 for admin-users;
// the one-time mfa_enforced default.

import { PGlite } from '@electric-sql/pglite';
import bcrypt from '../../local-server/node_modules/bcryptjs/index.js';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const L = (p) => pathToFileURL(join(repo, 'local-server', 'lib', p)).href;

const { initJwt, verifyJwt } = await import(L('jwt.mjs'));
const { initDb, db } = await import(L('db.mjs'));
const { migrate } = await import(L('migrate.mjs'));
const { mfaDefaultSql } = await import(L('bootstrap.mjs'));
const { loadCatalog, configureRest } = await import(L('rest.mjs'));
const { loadFunctions } = await import(L('functions.mjs'));
const { createHttpServer } = await import(L('app.mjs'));
const { configureAuth, createAuthUser, _throttle, MFA } = await import(L('auth.mjs'));
const { configureHttp, pgError } = await import(L('http.mjs'));
const { stepAt, totpCode, isSealed } = await import(L('mfa.mjs'));
const { authEnv } = await import(L('config.mjs'));

let passed = 0, failed = 0;
const ok = (c, m, extra = '') => { if (c) { passed++; console.log('  ✓', m); } else { failed++; console.log('  ✗', m, extra); } };

// ---------------------------------------------------------------------------
console.log('Starting the API server on PGlite (all migrations)…');
const anon = initJwt('test-secret-'.padEnd(48, 'x'));
const MFA_KEY = 'k'.repeat(40);
configureAuth({ accessTtl: 3600, refreshDays: 30, mfaKey: MFA_KEY, mfaIssuer: 'Site Test' });
configureHttp({ jsonLimit: 1024 * 1024, trustProxy: false });
configureRest({ maxRows: 1000 });
await initDb({ pglite: new PGlite() });
await migrate({
  migrationsDir: join(repo, 'supabase', 'migrations'), seedFile: join(repo, 'supabase', 'seed.sql'),
  functionsDir: join(repo, 'local-server', 'functions'), log: () => {}, mfaDefault: false,
});
await loadCatalog();
await loadFunctions(join(repo, 'local-server', 'functions'));
const server = createHttpServer({ state: { ready: true } });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

const call = async (method, path, { body, token, headers = {}, raw } = {}) => {
  const r = await fetch(BASE + path, {
    method,
    headers: { apikey: anon, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: r.status, json, text };
};
const signIn = (email, password, headers) => call('POST', '/auth/v1/token?grant_type=password', { body: { email, password }, headers });
const refresh = (rt) => call('POST', '/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: rt } });
const claimsOf = (t) => verifyJwt(t);
/** A 6-digit code that is NOT valid for the secret right now (any of the ±1 window steps). */
const wrongCode = (sec) => {
  const valid = new Set([-1, 0, 1, 2].map((d) => totpCode(sec, stepAt() + d)));
  for (const cand of ['000000', '111111', '222222', '333333']) if (!valid.has(cand)) return cand;
  return '444444';
};
const adminUsers = (token, body) => call('POST', '/functions/v1/admin-users', { token, body });
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];

// ---------------------------------------------------------------------------
console.log('\nmfa_enforced default');
ok((await one('select mfa_enforced from public.app_settings where id = 1')).mfa_enforced === false,
  'a fresh database migrated with mfaDefault off keeps mfa_enforced off');
ok(authEnv({ DATABASE_URL: 'postgres://x' }).mfaEnforceDefault === true && authEnv({}).mfaEnforceDefault === false
  && authEnv({ SM_MFA_ENFORCE: '0', DATABASE_URL: 'postgres://x' }).mfaEnforceDefault === false,
  'SM_MFA_ENFORCE=auto: on for production databases, off in development; 0 turns the default off');
await db.exec(mfaDefaultSql(true));
ok((await one('select mfa_enforced from public.app_settings where id = 1')).mfa_enforced === true, 'the production default switches it on');
await db.query('update public.app_settings set mfa_enforced = false where id = 1');
await db.exec(mfaDefaultSql(true));
ok((await one('select mfa_enforced from public.app_settings where id = 1')).mfa_enforced === false,
  'only once: an administrator who switched it off is not overridden on the next start');

// ---------------------------------------------------------------------------
console.log('\nusers');
const PW = 'correct-horse-1';
const U = {};
for (const [k, role] of [['admin1', 'admin'], ['admin2', 'admin'], ['manager', 'manager'], ['site', 'site_engineer'], ['totp', 'finance'], ['js', 'manager']]) {
  U[k] = await createAuthUser({ email: `${k}@auth.test`, password: PW, full_name: k, role });
}
const roles = (await db.query('select id, role from public.profiles where id = any($1::uuid[])', [Object.values(U)])).rows;
ok(roles.filter((r) => r.role === 'admin').length === 2, 'two administrators exist', JSON.stringify(roles));

// ---------------------------------------------------------------------------
console.log('\nbcrypt (imported from Supabase)');
const bcryptId = (await one(`select gen_random_uuid() as id`)).id;
const bhash = bcrypt.hashSync('imported-pass-1', 6).replace(/^\$2b\$/, '$2a$');   // GoTrue writes $2a$
await db.query(`insert into auth.users (id, email, encrypted_password, raw_app_meta_data) values ($1, 'imported@auth.test', $2, '{"role":"site_engineer"}')`, [bcryptId, bhash]);
let r = await signIn('imported@auth.test', 'wrong-pass-1');
ok(r.status === 400 && r.json?.msg === 'Invalid login credentials', 'wrong password on a bcrypt account → 400 Invalid login credentials');
ok((await one('select encrypted_password from auth.users where id = $1', [bcryptId])).encrypted_password === bhash, 'a failed sign-in does not touch the hash');
r = await signIn('imported@auth.test', 'imported-pass-1');
ok(r.status === 200 && r.json.access_token, 'bcrypt password signs in', JSON.stringify(r.json));
const rehashed = (await one('select encrypted_password from auth.users where id = $1', [bcryptId])).encrypted_password;
ok(rehashed.startsWith('scrypt$'), 'the hash was replaced with scrypt after the successful sign-in');
r = await signIn('imported@auth.test', 'imported-pass-1');
ok(r.status === 200, 'the same password still works after the rehash');

// ---------------------------------------------------------------------------
console.log('\nsession claims');
r = await signIn('totp@auth.test', PW);
const s1 = r.json;
let c = claimsOf(s1.access_token);
ok(c.aal === 'aal1' && c.amr?.[0]?.method === 'password' && typeof c.amr[0].timestamp === 'number' && /^[0-9a-f-]{36}$/.test(c.session_id),
  'password sign-in: aal1, amr [password], session_id', JSON.stringify(c));
ok(Array.isArray(s1.user.factors) && s1.user.factors.length === 0, 'session user has factors: []');

// ---------------------------------------------------------------------------
console.log('\nTOTP enrol / verify');
r = await call('POST', '/auth/v1/factors', { token: s1.access_token, body: { factor_type: 'totp', friendly_name: 'Phone' } });
const enrolled = r.json;
ok(r.status === 200 && enrolled.type === 'totp' && /^[0-9a-f-]{36}$/.test(enrolled.id), 'enrol returns { id, type: totp }', JSON.stringify(r.json));
ok(enrolled.totp?.qr_code?.startsWith('<svg') && !enrolled.totp.qr_code.includes('#'), 'qr_code is SVG markup without "#" (supabase-js makes it a data: URI)');
ok(/^[A-Z2-7]{32}$/.test(enrolled.totp.secret) && enrolled.totp.uri.startsWith('otpauth://totp/Site%20Test') && enrolled.totp.uri.includes(`secret=${enrolled.totp.secret}`),
  'secret (base32) and otpauth uri with the issuer');
const secret = enrolled.totp.secret;
const stored = (await one('select secret, status from auth.mfa_factors where id = $1', [enrolled.id]));
ok(isSealed(stored.secret) && !stored.secret.includes(secret) && stored.status === 'unverified', 'secret is encrypted at rest (SM_MFA_KEY); factor unverified');
r = await call('GET', '/auth/v1/user', { token: s1.access_token });
ok(r.status === 200 && r.json.factors?.length === 1 && r.json.factors[0].status === 'unverified' && r.json.factors[0].factor_type === 'totp'
  && !r.text.includes(secret) && !('secret' in r.json.factors[0]), 'GET /user lists the factor, never the secret', r.text);

r = await call('POST', `/auth/v1/factors/${enrolled.id}/challenge`, { token: s1.access_token, body: { factorId: enrolled.id } });
let ch = r.json;
ok(r.status === 200 && ch.type === 'totp' && ch.expires_at > Date.now() / 1000 + 200, 'challenge → { id, type, expires_at }', JSON.stringify(ch));
const wrong = wrongCode(secret);
r = await call('POST', `/auth/v1/factors/${enrolled.id}/verify`, { token: s1.access_token, body: { challenge_id: ch.id, code: wrong } });
ok(r.status === 422 && /Invalid TOTP code/.test(r.json?.msg) && r.json?.code === 'mfa_verification_failed', 'wrong code → 422 Invalid TOTP code entered', r.text);
const step0 = stepAt();
r = await call('POST', `/auth/v1/factors/${enrolled.id}/verify`, { token: s1.access_token, body: { challenge_id: ch.id, code: totpCode(secret, step0) } });
const s2 = r.json;
c = s2?.access_token ? claimsOf(s2.access_token) : {};
ok(r.status === 200 && c.aal === 'aal2' && c.amr?.[0]?.method === 'totp' && c.amr.some((m) => m.method === 'password'),
  'verify → session with aal2, amr [totp, password]', r.text);
ok(c.session_id === claimsOf(s1.access_token).session_id, 'same session_id after the step-up');
ok(s2.user?.factors?.[0]?.status === 'verified', 'factor is verified');
r = await refresh(s1.refresh_token);
ok(r.status === 400 && r.json?.code === 'refresh_token_not_found', 'the aal1 refresh token of the session ended with the step-up');
r = await refresh(s2.refresh_token);
const s3 = r.json;
c = s3?.access_token ? claimsOf(s3.access_token) : {};
ok(r.status === 200 && c.aal === 'aal2' && c.session_id === claimsOf(s2.access_token).session_id && c.amr?.[0]?.method === 'totp',
  'refresh keeps aal2, amr and session_id', r.text);
r = await call('POST', `/auth/v1/factors/${enrolled.id}/verify`, { token: s3.access_token, body: { challenge_id: ch.id, code: totpCode(secret, step0) } });
ok(r.status === 404 && r.json?.code === 'mfa_challenge_not_found', 'a challenge is single-use');

ch = (await call('POST', `/auth/v1/factors/${enrolled.id}/challenge`, { token: s3.access_token, body: {} })).json;
r = await call('POST', `/auth/v1/factors/${enrolled.id}/verify`, { token: s3.access_token, body: { challenge_id: ch.id, code: totpCode(secret, step0) } });
ok(r.status === 422 && /already used/.test(r.json?.msg), 'replay: the same code is refused (new challenge)', r.text);
r = await call('POST', `/auth/v1/factors/${enrolled.id}/verify`, { token: s3.access_token, body: { challenge_id: ch.id, code: totpCode(secret, step0 - 1) } });
ok(r.status === 422, 'an older code than the last accepted one is refused');
r = await call('POST', `/auth/v1/factors/${enrolled.id}/verify`, { token: s3.access_token, body: { challenge_id: ch.id, code: totpCode(secret, step0 + 1) } });
ok(r.status === 200 && claimsOf(r.json.access_token).aal === 'aal2', 'the next time step (±1 window) is accepted', r.text);
const s4 = r.json;

console.log('\nwrong-code throttle');
let last;
for (let i = 0; i < MFA.maxAttempts; i++) {
  const cc = (await call('POST', `/auth/v1/factors/${enrolled.id}/challenge`, { token: s4.access_token, body: {} })).json;
  last = await call('POST', `/auth/v1/factors/${enrolled.id}/verify`, { token: s4.access_token, body: { challenge_id: cc.id, code: wrongCode(secret) } });
}
ok(last.status === 422, `${MFA.maxAttempts} wrong codes are each answered 422`);
let cc = (await call('POST', `/auth/v1/factors/${enrolled.id}/challenge`, { token: s4.access_token, body: {} })).json;
r = await call('POST', `/auth/v1/factors/${enrolled.id}/verify`, { token: s4.access_token, body: { challenge_id: cc.id, code: totpCode(secret, stepAt() + 1) } });
ok(r.status === 429 && r.json?.code === 'over_request_rate_limit', 'then even a right code is refused with 429', r.text);

console.log('\nunenrol');
const a1 = (await signIn('totp@auth.test', PW)).json;          // new session, aal1
r = await call('DELETE', `/auth/v1/factors/${enrolled.id}`, { token: a1.access_token });
ok(r.status === 403 && /aal2/i.test(r.json?.msg), 'unenrolling a verified factor needs aal2', r.text);
r = await call('POST', '/auth/v1/factors', { token: a1.access_token, body: { factor_type: 'totp' } });
ok(r.status === 403 && r.json?.code === 'insufficient_aal', 'enrolling another factor at aal1 when one is verified is refused');
r = await call('DELETE', `/auth/v1/factors/${enrolled.id}`, { token: s4.access_token });
ok(r.status === 200 && r.json?.id === enrolled.id, 'aal2 session unenrols → { id }', r.text);
r = await call('GET', '/auth/v1/user', { token: s4.access_token });
ok(r.json?.factors?.length === 0, 'GET /user: no factors left');
r = await refresh(s4.refresh_token);
ok(r.status === 200 && claimsOf(r.json.access_token).aal === 'aal1', 'with no verified factor left, the session refreshes as aal1');
r = await call('POST', '/auth/v1/logout?scope=local', { token: a1.access_token });
ok(r.status === 204, 'logout (local)');
r = await call('POST', '/auth/v1/factors', { token: a1.access_token, body: { factor_type: 'totp' } });
ok(r.status === 401 && r.json?.code === 'session_not_found', 'a signed-out session cannot enrol (its access token is still unexpired)');
r = await refresh(a1.refresh_token);
ok(r.status === 400, 'signed-out session cannot refresh');

// ---------------------------------------------------------------------------
console.log('\nsupabase-js (web/node_modules) MFA flow');
const sbPath = join(repo, 'web', 'node_modules', '@supabase', 'supabase-js', 'dist', 'index.mjs');
if (!existsSync(sbPath)) {
  console.log('  - skipped: web/node_modules not installed');
} else {
  const { createClient } = await import(pathToFileURL(sbPath).href);
  const sb = createClient(BASE, anon, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  const si = await sb.auth.signInWithPassword({ email: 'js@auth.test', password: PW });
  ok(!si.error, 'signInWithPassword', si.error?.message);
  let aal = (await sb.auth.mfa.getAuthenticatorAssuranceLevel()).data;
  ok(aal?.currentLevel === 'aal1' && aal.nextLevel === 'aal1', 'getAuthenticatorAssuranceLevel: aal1 → aal1 without factors', JSON.stringify(aal));
  const en = await sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Authenticator 2026-12-31' });
  ok(!en.error && en.data.totp.qr_code.startsWith('data:image/svg+xml;utf-8,<svg'), 'mfa.enroll → data:image/svg+xml QR', en.error?.message);
  const lf0 = (await sb.auth.mfa.listFactors()).data;
  ok(lf0.all.length === 1 && lf0.totp.length === 0, 'listFactors: unverified factor only in "all"');
  const bad = await sb.auth.mfa.challengeAndVerify({ factorId: en.data.id, code: wrongCode(en.data.totp.secret) });
  ok(bad.error && /Invalid/.test(bad.error.message), 'challengeAndVerify with a wrong code → error mentioning "Invalid"', bad.error?.message);
  const cv = await sb.auth.mfa.challengeAndVerify({ factorId: en.data.id, code: totpCode(en.data.totp.secret, stepAt()) });
  ok(!cv.error, 'challengeAndVerify with the right code', cv.error?.message);
  aal = (await sb.auth.mfa.getAuthenticatorAssuranceLevel()).data;
  ok(aal?.currentLevel === 'aal2' && aal.nextLevel === 'aal2' && aal.currentAuthenticationMethods?.[0]?.method === 'totp',
    'getAuthenticatorAssuranceLevel: aal2 after verify', JSON.stringify(aal));
  const lf = (await sb.auth.mfa.listFactors()).data;
  ok(lf.totp.length === 1 && lf.totp[0].status === 'verified', 'listFactors: verified totp');
  const rs = await sb.auth.refreshSession();
  ok(!rs.error && claimsOf(rs.data.session.access_token).aal === 'aal2', 'supabase-js refreshSession keeps aal2', rs.error?.message);
  const un = await sb.auth.mfa.unenroll({ factorId: en.data.id });
  ok(!un.error && un.data?.id === en.data.id, 'mfa.unenroll at aal2', un.error?.message);
  await sb.auth.signOut();
}

// ---------------------------------------------------------------------------
console.log('\nsign-in throttle (client address)');
_throttle.reset();
const failFrom = (xff, i) => signIn(`nobody${i}-${xff.length}@auth.test`, 'x', { 'x-forwarded-for': xff });
configureHttp({ trustProxy: 'xff' });
for (let i = 0; i < 30; i++) await failFrom('1.1.1.1, 203.0.113.9', i);
r = await failFrom('9.9.9.9, 203.0.113.9', 99);
ok(r.status === 429, 'SM_TRUST_PROXY=1: 30 failures from 203.0.113.9 (right-most X-Forwarded-For) → 429 even with a forged left part', r.text);
r = await failFrom('203.0.113.9, 203.0.113.10', 100);
ok(r.status === 400, 'another client address (right-most entry) is not throttled', r.text);
_throttle.reset();
configureHttp({ trustProxy: false });
for (let i = 0; i < 30; i++) await failFrom(`10.0.0.${i}`, 200 + i);
r = await failFrom('10.9.9.9', 300);
ok(r.status === 429, 'SM_TRUST_PROXY off: X-Forwarded-For is ignored — the socket address is throttled');
ok(_throttle.failures.size > 0, 'failures are tracked');
_throttle.prune(Date.now() + 16 * 60_000);
ok(_throttle.failures.size === 0, 'expired failure entries are pruned');
_throttle.reset();
for (let i = 0; i < 8; i++) await signIn('site@auth.test', 'wrong-one');
r = await signIn('site@auth.test', PW);
ok(r.status === 429, '8 wrong passwords for one account → 429 for that account');
_throttle.reset();

// ---------------------------------------------------------------------------
console.log('\nbody limit and errors');
r = await call('POST', '/auth/v1/token?grant_type=password', { raw: JSON.stringify({ email: 'x', password: 'y'.repeat(2 * 1024 * 1024) }) });
ok(r.status === 413 && r.json?.code === 'request_too_large', 'a 2 MiB JSON body → 413 (Content-Length)', r.status);
const chunked = await new Promise((resolve) => {
  const q = http.request(`${BASE}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => {
    let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, t }));
  });
  q.on('error', (e) => resolve({ status: 0, t: e.message }));
  const piece = Buffer.alloc(256 * 1024, 'a');
  for (let i = 0; i < 6; i++) q.write(piece);
  q.end();
});
ok(chunked.status === 413, 'a chunked body over the limit → 413', JSON.stringify(chunked).slice(0, 120));
r = await call('POST', '/auth/v1/token?grant_type=password', { raw: '{"email":' });
ok(r.status === 400 && r.json?.code === 'bad_json', 'malformed JSON → 400 (not 500)', r.text);
const quiet = console.error; console.error = () => {};
let pe = pgError(new TypeError('cannot read secret_column of undefined'));
ok(pe.status === 500 && pe.body.message === 'Internal server error' && !JSON.stringify(pe.body).includes('secret_column'), 'a bug → 500 with a generic message');
pe = pgError(Object.assign(new Error('connection to 10.1.2.3 refused'), { code: '08006' }));
ok(pe.status === 500 && !JSON.stringify(pe.body).includes('10.1.2.3'), 'a connection error (08xxx) → 500, details hidden');
pe = pgError(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
ok(pe.status === 503, 'statement timeout → 503');
pe = pgError(Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
ok(pe.status === 500, 'a Node error code is not mistaken for a SQLSTATE');
console.error = quiet;
pe = pgError(Object.assign(new Error('new row violates row-level security policy for table "x"'), { code: '42501' }));
ok(pe.status === 403 && /row-level security/.test(pe.body.message), 'RLS violation → 403 with its message');
pe = pgError(Object.assign(new Error('Approval limit exceeded'), { code: 'P0001', hint: 'limit' }));
ok(pe.status === 400 && pe.body.message === 'Approval limit exceeded' && pe.body.hint === 'limit', 'raise exception from an RPC → 400 with its message');
pe = pgError(Object.assign(new Error('Two-factor verification required: confirm'), { code: '42501', hint: 'mfa_required' }));
ok(pe.status === 403 && /Two-factor verification required/.test(pe.body.message), 'require_mfa → 403 the web console recognises');
r = await call('GET', '/rest/v1/projects?select=nosuchcolumn', { token: (await signIn('site@auth.test', PW)).json.access_token });
ok(r.status === 400 && /nosuchcolumn/.test(r.json?.message ?? ''), 'a client query error (42703) still passes its message', r.text);

// ---------------------------------------------------------------------------
console.log('\nadmin-users');
const ad1 = (await signIn('admin1@auth.test', PW)).json.access_token;
r = await adminUsers(ad1, { action: 'reset_password', user_id: U.admin2, password: 'a-new-password-1' });
ok(r.status === 403 && /ask the second administrator/.test(r.json?.error ?? ''), 'an admin cannot reset another active admin\'s password', r.text);
r = await adminUsers(ad1, { action: 'set_active', user_id: U.admin2, is_active: false });
ok(r.status === 403 && /second administrator/.test(r.json?.error ?? ''), 'nor deactivate them');
r = await adminUsers(ad1, { action: 'update', user_id: U.admin2, role: 'manager' });
ok(r.status === 403, 'nor change their role');
r = await adminUsers(ad1, { action: 'update', user_id: U.admin2, full_name: 'Second Admin' });
ok(r.status === 200, 'editing another admin\'s name is allowed', r.text);
await db.query('update public.profiles set is_active = false where id = $1', [U.admin2]);
r = await adminUsers(ad1, { action: 'set_active', user_id: U.admin2, is_active: true });
ok(r.status === 200, 'single active administrator: reactivating the other (deactivated) admin is allowed', r.text);

const m1 = (await signIn('manager@auth.test', PW)).json;
r = await adminUsers(ad1, { action: 'reset_password', user_id: U.manager, password: 'reset-by-admin-1' });
ok(r.status === 200, 'admin resets the manager\'s password', r.text);
r = await refresh(m1.refresh_token);
ok(r.status === 400, 'the manager\'s refresh token is revoked by the reset');
ok((await signIn('manager@auth.test', PW)).status === 400 && (await signIn('manager@auth.test', 'reset-by-admin-1')).status === 200,
  'old password refused, new one works');
const st = (await signIn('site@auth.test', PW)).json;
r = await adminUsers(ad1, { action: 'set_active', user_id: U.site, is_active: false });
ok(r.status === 200, 'admin deactivates the site engineer', r.text);
ok((await refresh(st.refresh_token)).status === 400, 'deactivation revokes refresh tokens');
r = await signIn('site@auth.test', PW);
ok(r.status === 400 && r.json?.code === 'user_banned', 'a deactivated user cannot sign in', r.text);
await adminUsers(ad1, { action: 'set_active', user_id: U.site, is_active: true });
await db.query(`update public.profiles set access_expires_on = current_date - 1 where id = $1`, [U.site]);
r = await signIn('site@auth.test', PW);
ok(r.status === 400 && r.json?.code === 'user_banned', 'an account past its end date cannot sign in');
await db.query(`update public.profiles set access_expires_on = null where id = $1`, [U.site]);

await db.query('update public.app_settings set mfa_enforced = true where id = 1');
r = await adminUsers(ad1, { action: 'update', user_id: U.site, full_name: 'Site' });
ok(r.status === 403 && /Two-factor verification required/.test(r.json?.error ?? ''), 'mfa_enforced: admin-users needs aal2', r.text);
const adm = (await signIn('admin1@auth.test', PW)).json;
const f = (await call('POST', '/auth/v1/factors', { token: adm.access_token, body: { factor_type: 'totp' } })).json;
const fch = (await call('POST', `/auth/v1/factors/${f.id}/challenge`, { token: adm.access_token, body: {} })).json;
const up = (await call('POST', `/auth/v1/factors/${f.id}/verify`, { token: adm.access_token, body: { challenge_id: fch.id, code: totpCode(f.totp.secret, stepAt()) } })).json;
r = await adminUsers(up.access_token, { action: 'update', user_id: U.site, full_name: 'Site' });
ok(r.status === 200, 'with an aal2 session it works', r.text);
await db.query('update public.app_settings set mfa_enforced = false where id = 1');

// ---------------------------------------------------------------------------
server.close();
await db.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

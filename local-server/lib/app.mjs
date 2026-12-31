// Wires the modules together: database, migrations, routes, functions, scheduler, HTTP server.
import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { configureAuth, handleAuth } from './auth.mjs';
import { asService, db, driverKind, initDb } from './db.mjs';
import { handleFunctions, loadFunctionModule, loadFunctions, makeContext, setCronTick } from './functions.mjs';
import { HttpError, configureCors, pgError, readJson, send, configureHttp } from './http.mjs';
import { initJwt } from './jwt.mjs';
import { migrate } from './migrate.mjs';
import { configureRest, handleRest, loadCatalog } from './rest.mjs';
import { createScheduler } from './scheduler.mjs';
import { configureStorage, handleStorage } from './storage.mjs';

const digest = (s) => createHash('sha256').update(String(s)).digest();
/** Constant-time comparison of two strings (length-independent: compares SHA-256 digests). */
export const safeEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(digest(a), digest(b));

function cronTickHandler(scheduler, secret) {
  return async (req, res) => {
    if (!secret) throw new HttpError(404, 'Not found');
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const given = req.headers['x-cron-secret'];
    if (!safeEqual(given, secret)) throw new HttpError(401, 'Invalid cron secret');
    let body = {};
    try { body = await readJson(req); } catch { body = {}; }
    const results = await scheduler.tick({ trigger: 'http', only: typeof body?.job === 'string' ? body.job : null });
    return send(res, 200, { ok: true, ran: results });
  };
}

// Database activity → scheduler (set by prepare()). The scheduler uses it to run its per-minute timer only
// while Neon is awake anyway, and to dispatch notifications shortly after writes.
let activityHook = null;
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Does this request reach the database? (Signed downloads and /health do not.) */
export const touchesDb = (method, p) => /^\/(auth|rest|storage)\/v1(\/|$)|^\/functions\/v1\//.test(p)
  && !(READS.has(method) && p.startsWith('/storage/v1/object/sign/'));
/** A successful write that may have created notifications: non-GET /rest/v1, or a function call (not the cron tick). */
export const isWrite = (method, p, status) => status < 400 && !READS.has(method)
  && (p.startsWith('/rest/v1/') || (p.startsWith('/functions/v1/') && p !== '/functions/v1/_cron/tick'));
function noteActivity(req, res, p) {
  if (!activityHook || req.method === 'OPTIONS' || !touchesDb(req.method, p)) return;
  res.once('finish', () => {
    try { activityHook.noteRequest({ write: isWrite(req.method, p, res.statusCode) }); } catch { /* never affects the request */ }
  });
}

/**
 * The HTTP server. It can listen before prepare() finishes: until state.ready is true, /health
 * answers 503 (Railway's healthcheck waits) and every other route 503 as well.
 */
export function createHttpServer({ debug = false, state = { ready: true } } = {}) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    const p = url.pathname;
    try {
      if (req.method === 'OPTIONS') return send(res, 204);
      if (!state.ready) {
        return send(res, 503, { ok: false, service: 'supabase-local', status: state.error ? 'failed' : 'starting' }, { 'Retry-After': '5' });
      }
      if (p === '/' || p === '/health') return send(res, 200, { ok: true, service: 'supabase-local' });
      noteActivity(req, res, p);
      if (p.startsWith('/auth/v1')) return await handleAuth(req, res, p.slice(8), url);
      if (p.startsWith('/rest/v1')) return await handleRest(req, res, p.slice(8), url);
      if (p.startsWith('/storage/v1')) return await handleStorage(req, res, p.slice(11), url);
      if (p.startsWith('/functions/v1/')) return await handleFunctions(req, res, p.slice(13), url);
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (res.headersSent) { res.destroy(); return; }
      if (e instanceof HttpError) {
        if (debug) console.warn(req.method, p, e.status, e.message);
        return send(res, e.status, { message: e.message, error: e.message, ...e.extra });
      }
      const { status, body } = pgError(e);
      console.warn(`${req.method} ${p} → ${status}: ${e.message}`);
      return send(res, status, body);
    }
  });
}

/**
 * Prepare everything (database, migrations, catalog, functions, scheduler) and mark state.ready.
 * Returns { scheduler, anonKey, migrated }. cfg: the object from config.mjs (loadConfig()).
 */
export async function prepare(cfg, { log = console.log, state = { ready: false } } = {}) {
  const anonKey = initJwt(cfg.jwtSecret);
  configureAuth({ accessTtl: cfg.accessTtl, refreshDays: cfg.refreshDays, mfaKey: cfg.mfaKey, mfaIssuer: cfg.mfaIssuer });
  configureHttp({ jsonLimit: cfg.jsonLimit, trustProxy: cfg.trustProxy });
  if (cfg.production && !cfg.mfaKey) log('WARNING: SM_MFA_KEY is not set — authenticator secrets are stored unencrypted.');
  if (cfg.production && !cfg.trustProxy) log('WARNING: SM_TRUST_PROXY is off — behind Railway every visitor shares one sign-in throttle bucket.');
  configureRest({ maxRows: cfg.maxRows });
  const storage = configureStorage({ root: cfg.storageDir });
  log(`Storage: ${storage.backend === 's3' ? 'S3 (S3_ENDPOINT / S3_BUCKET)' : `filesystem (${cfg.storageDir})`}, uploads up to ${Math.round(storage.maxUploadBytes / 1048576)} MB`);
  if (cfg.production && storage.backend !== 's3') log('WARNING: production without S3_* — files are stored on the container disk (lost on redeploy).');
  configureCors({ origins: cfg.allowedOrigins });
  await initDb(cfg.databaseUrl
    ? { databaseUrl: cfg.databaseUrl, directUrl: cfg.databaseUrlDirect, poolMax: cfg.dbPoolMax, ssl: cfg.dbSsl, connectTimeoutMs: cfg.dbConnectTimeoutMs, idleTimeoutMs: cfg.dbIdleTimeoutMs }
    : { dataDir: cfg.dataDir });
  log(`Preparing database (${driverKind() === 'pg' ? 'Postgres via DATABASE_URL' : 'PGlite'})…`);
  const migrated = await migrate({ migrationsDir: cfg.migrationsDir, seedFile: cfg.seedFile, functionsDir: cfg.functionsDir, log });
  await loadCatalog();
  await loadFunctions(cfg.functionsDir);
  const scheduler = createScheduler({
    db, asService, loadFunctionModule,
    makeJobCtx: (name) => makeContext({ name: `job:${name}` }),
    catchupMinutes: cfg.schedCatchupMinutes,
    statementTimeoutMs: cfg.schedStatementTimeoutMs,
    log: console,
  });
  activityHook = scheduler;
  setCronTick(cronTickHandler(scheduler, cfg.cronSecret));
  state.ready = true;
  return { scheduler, anonKey, migrated };
}

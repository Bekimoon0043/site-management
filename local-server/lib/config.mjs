// All environment variables of the API server, read and validated in one place.
//
// Two modes:
//   development  (default)   PGlite in SM_DATA_DIR, JWT secret kept in SM_DATA_DIR/jwt-secret,
//                             demo accounts seeded into an empty database, demo-password banner.
//   production   NODE_ENV=production or DATABASE_URL set
//                             SM_JWT_SECRET (>= 32 chars) is REQUIRED, no demo seeding, no banner.
//
// loadConfig() never prints secrets; problems are thrown as ConfigError with a readable message.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_ROOT = join(SERVER_DIR, '..');

export class ConfigError extends Error {}

const MIN_SECRET = 32;

const int = (env, name, def, { min = -Infinity, max = Infinity } = {}) => {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  return n;
};
const flag = (env, name, def) => {
  const raw = (env[name] ?? '').trim().toLowerCase();
  if (raw === '') return def;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  throw new ConfigError(`${name} must be 1/0 (or true/false)`);
};

/**
 * Auth / HTTP settings (pure: no files, no logging). loadConfig() includes them; lib/auth.mjs and
 * lib/http.mjs also read them as their defaults, so they apply even before configureAuth()/configureHttp().
 *
 *   SM_TRUST_PROXY      0 (default): the client address is the socket peer.
 *                       1 / true: behind ONE reverse proxy (Railway) — the right-most X-Forwarded-For entry.
 *                       cloudflare: CF-Connecting-IP (then X-Forwarded-For) — only when Cloudflare is in front.
 *   SM_JSON_LIMIT       maximum JSON request body in bytes (default 1 MiB) → 413 beyond it.
 *   SM_MFA_KEY          >= 32 characters: TOTP secrets are encrypted at rest (AES-256-GCM) with a key derived from it.
 *                       Unset: secrets are stored as given (like Supabase Auth). Losing the key = everyone re-enrols.
 *   SM_MFA_ISSUER       issuer shown in authenticator apps (default "Site Management").
 *   SM_MFA_ENFORCE      auto (default): switch app_settings.mfa_enforced on ONCE for a production database
 *                       (DATABASE_URL / NODE_ENV=production), never in development. 1: switch it on once on any
 *                       database. 0: never switch it automatically. Administrators change it afterwards (needs aal2).
 */
export function authEnv(env = process.env) {
  const databaseUrl = (env.DATABASE_URL ?? '').trim() || null;
  const production = env.NODE_ENV === 'production' || !!databaseUrl;
  const tp = (env.SM_TRUST_PROXY ?? '').trim().toLowerCase();
  let trustProxy;
  if (tp === '' || ['0', 'false', 'no', 'off'].includes(tp)) trustProxy = false;
  else if (['1', 'true', 'yes', 'on'].includes(tp)) trustProxy = 'xff';
  else if (tp === 'cloudflare') trustProxy = 'cloudflare';
  else throw new ConfigError('SM_TRUST_PROXY must be 0, 1 or cloudflare');

  const mfaKey = (env.SM_MFA_KEY ?? '').trim() || null;
  if (mfaKey && mfaKey.length < MIN_SECRET) throw new ConfigError(`SM_MFA_KEY must be at least ${MIN_SECRET} characters when set.`);

  const me = (env.SM_MFA_ENFORCE ?? 'auto').trim().toLowerCase();
  let mfaEnforceDefault;
  if (me === 'auto' || me === '') mfaEnforceDefault = production;
  else if (['1', 'true', 'yes', 'on'].includes(me)) mfaEnforceDefault = true;
  else if (['0', 'false', 'no', 'off'].includes(me)) mfaEnforceDefault = false;
  else throw new ConfigError('SM_MFA_ENFORCE must be auto, 1 or 0');

  return {
    trustProxy,
    jsonLimit: int(env, 'SM_JSON_LIMIT', 1024 * 1024, { min: 1024, max: 64 * 1024 * 1024 }),
    mfaKey,
    mfaIssuer: (env.SM_MFA_ISSUER ?? '').trim() || 'Site Management',
    mfaEnforceDefault,
  };
}

export function loadConfig(env = process.env) {
  const databaseUrl = (env.DATABASE_URL ?? '').trim() || null;
  const production = env.NODE_ENV === 'production' || !!databaseUrl;
  const dataDir = env.SM_DATA_DIR ? resolve(env.SM_DATA_DIR) : join(SERVER_DIR, 'data');
  const storageDir = env.SM_STORAGE_DIR ? resolve(env.SM_STORAGE_DIR) : join(dataDir, 'storage');

  // JWT secret: production takes it from the environment only; development may keep it in a file.
  let jwtSecret = (env.SM_JWT_SECRET ?? '').trim();
  let jwtSecretSource = 'SM_JWT_SECRET';
  if (production) {
    if (!jwtSecret) throw new ConfigError('SM_JWT_SECRET is required in production (NODE_ENV=production or DATABASE_URL set).');
    if (jwtSecret.length < MIN_SECRET) throw new ConfigError(`SM_JWT_SECRET must be at least ${MIN_SECRET} characters.`);
  } else if (!jwtSecret) {
    const secretFile = join(dataDir, 'jwt-secret');
    mkdirSync(dataDir, { recursive: true });
    if (!existsSync(secretFile)) writeFileSync(secretFile, randomBytes(32).toString('hex'));
    jwtSecret = readFileSync(secretFile, 'utf8').trim();
    jwtSecretSource = secretFile;
  } else if (jwtSecret.length < MIN_SECRET) {
    throw new ConfigError(`SM_JWT_SECRET must be at least ${MIN_SECRET} characters.`);
  }

  const dbSsl = (env.SM_DB_SSL ?? 'auto').trim().toLowerCase();
  if (!['auto', 'require', 'no-verify', 'disable'].includes(dbSsl)) {
    throw new ConfigError('SM_DB_SSL must be one of auto, require, no-verify, disable');
  }

  const cronSecret = (env.CRON_SECRET ?? '').trim() || null;
  if (cronSecret && cronSecret.length < 16) throw new ConfigError('CRON_SECRET must be at least 16 characters when set.');

  // CORS: comma-separated exact origins (scheme://host[:port]); unset = '*'.
  const allowedOrigins = (env.ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean);
  for (const o of allowedOrigins) {
    if (!/^https?:\/\/[^/\s]+$/i.test(o)) throw new ConfigError(`ALLOWED_ORIGINS: "${o}" is not an origin like https://app.example.com`);
  }

  const demo = env.SM_DEMO === 'basic' ? 'basic' : 'rich';

  return Object.freeze({
    production,
    port: int(env, 'PORT', 54321, { min: 0, max: 65535 }),
    bind: env.SM_BIND ?? '0.0.0.0',
    debug: !!env.DEBUG,
    allowedOrigins: allowedOrigins.length ? allowedOrigins : null,
    dataDir,
    storageDir,
    jwtSecret,
    jwtSecretSource,
    accessTtl: 3600,
    refreshDays: int(env, 'SM_REFRESH_DAYS', 30, { min: 1, max: 365 }),
    // auth / http hardening (see authEnv)
    ...authEnv(env),
    maxRows: int(env, 'LOCAL_MAX_ROWS', 1000, { min: 1 }),
    // database
    databaseUrl,
    databaseUrlDirect: (env.DATABASE_URL_UNPOOLED ?? '').trim() || null,   // Neon direct endpoint, used for migrations
    dbPoolMax: int(env, 'SM_DB_POOL_MAX', 5, { min: 1, max: 100 }),
    dbSsl,
    dbConnectTimeoutMs: int(env, 'SM_DB_CONNECT_TIMEOUT_MS', 15000, { min: 1000 }),
    dbIdleTimeoutMs: int(env, 'SM_DB_IDLE_TIMEOUT_MS', 10000, { min: 1000 }),
    // demo data (development only)
    seedDemo: !production,
    demo,
    // functions
    functionsDir: env.SM_FUNCTIONS_DIR ? resolve(env.SM_FUNCTIONS_DIR) : join(SERVER_DIR, 'functions'),
    // scheduler
    scheduler: flag(env, 'SM_SCHEDULER', !!databaseUrl),
    cronSecret,
    schedCatchupMinutes: int(env, 'SM_SCHED_CATCHUP_MINUTES', 1440, { min: 1, max: 10080 }),
    schedStatementTimeoutMs: int(env, 'SM_SCHED_STATEMENT_TIMEOUT_MS', 300000, { min: 1000 }),
    // paths
    migrationsDir: join(REPO_ROOT, 'supabase', 'migrations'),
    seedFile: join(REPO_ROOT, 'supabase', 'seed.sql'),
  });
}

let current = null;
/** The process-wide configuration (loaded on first use). */
export const config = () => (current ??= loadConfig());

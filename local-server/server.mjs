// Supabase-compatible API server: local stand-in for development, and the production API
// (on Railway, with Postgres on Neon).
//
// Serves the subset of the Supabase HTTP API that the web console and mobile app use:
//   /auth/v1      password sign-in, refresh, user, logout                     lib/auth.mjs
//   /rest/v1      PostgREST-style table reads/writes (filters, order, paging,
//                 one-level embeds, upsert) and /rpc/<fn> — executed under RLS
//                 as the signed-in user, exactly like Supabase                 lib/rest.mjs
//   /storage/v1   object upload + signed URLs (files under SM_STORAGE_DIR)     lib/storage.mjs
//   /functions/v1/<name>       modules in local-server/functions/*.mjs        lib/functions.mjs
//   /functions/v1/_cron/tick   run due scheduled jobs (x-cron-secret)         lib/scheduler.mjs
//   /health       200 once migrations are applied (503 while starting)
// Database: PGlite under SM_DATA_DIR (development) or DATABASE_URL (Postgres/Neon) — lib/db.mjs.
// Migrations (supabase/migrations/*.sql) are applied on start — lib/migrate.mjs.
// Environment variables: lib/config.mjs.
//
//   npm run local            (from the repo root; development, PGlite, demo data)
//
// `npm run local:reset` deletes the development database and storage (keeps jwt-secret).

import os from 'node:os';
import { createHttpServer, prepare } from './lib/app.mjs';
import { createAuthUser } from './lib/auth.mjs';
import { ConfigError, loadConfig } from './lib/config.mjs';
import { asUser, db, rawPglite } from './lib/db.mjs';
import { checkPassword } from './lib/passwords.mjs';

export { ANON_KEY } from './lib/jwt.mjs';
export { asUser } from './lib/db.mjs';
export { createAuthUser } from './lib/auth.mjs';

let cfg;
try {
  cfg = loadConfig();
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;
  console.error(`Configuration error: ${e.message}`);
  process.exit(1);
}
if (cfg.production && !cfg.allowedOrigins) {
  console.warn('WARNING: ALLOWED_ORIGINS is not set — CORS allows any origin.');
}

const state = { ready: false, error: null };
const server = createHttpServer({ debug: cfg.debug, state });

// Production listens at once (the healthcheck gets 503 until migrations are done); development
// keeps the old order: prepare, seed, then listen and print the banner.
const listen = () => new Promise((ok) => server.listen(cfg.port, cfg.bind, ok));
if (cfg.production) await listen();

let prepared;
try {
  prepared = await prepare(cfg, { state: {} });
} catch (e) {
  state.error = e;
  console.error(`Startup failed: ${e.message}`);
  process.exit(1);
}
const { scheduler, anonKey } = prepared;

// Development only: seed an empty database — new migrations on an existing one must not re-create the demo.
const demoPw = [];
if (cfg.seedDemo) {
  const empty = (await db.query('select not exists (select 1 from auth.users) as e')).rows[0].e;
  if (empty) {
    const { seedDemo } = await import('./demo.mjs');
    const { seedRichDemo } = await import('./demo-rich.mjs');
    const rich = cfg.demo !== 'basic';
    const raw = rawPglite() ?? db;
    await seedDemo({ db: raw, asUser, createAuthUser }, { activity: !rich });
    if (rich) await seedRichDemo({ db: raw, asUser, createAuthUser });
  }
  for (const u of (await db.query('select email, phone, encrypted_password from auth.users')).rows) {
    if (checkPassword('demo1234', u.encrypted_password)) demoPw.push(u.email ?? u.phone);
  }
}

state.ready = true;
if (cfg.scheduler) scheduler.start();

const shutdown = (sig) => {
  console.log(`${sig}: shutting down`);
  scheduler.stop();
  server.close(() => db.close().finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));

if (cfg.production) {
  console.log(`API server ready on ${cfg.bind}:${cfg.port} (production; scheduler ${cfg.scheduler ? 'on' : 'off'}; ` +
    `cron tick ${cfg.cronSecret ? 'enabled' : 'disabled'})\n  anon key: ${anonKey}`);
} else {
  // SM_BIND=127.0.0.1 keeps the server on this PC only; the default listens on the LAN so phones can connect.
  await listen();
  const lan = Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254')).map((i) => i.address);
  console.log(`
Local Supabase running
  API URL (this PC):  http://localhost:${cfg.port}
  API URL (phone):    ${lan.map((a) => `http://${a}:${cfg.port}`).join('  ') || '(no LAN address found)'}
  anon key:           ${anonKey}

Demo logins (password demo1234):
  admin@site.local · manager@site.local · coordinator@site.local · office@site.local
  site@site.local · store@site.local · procurement@site.local · gate@site.local · client@site.local
  Data directory:     ${cfg.dataDir}
`);
  if (demoPw.length && cfg.bind !== '127.0.0.1' && cfg.bind !== 'localhost') {
    console.warn(`WARNING: ${demoPw.length} account(s) still use the demo password and the server is reachable on the network
  (plain HTTP). Change those passwords on the Users page before real use, or start with SM_BIND=127.0.0.1.`);
  }
}

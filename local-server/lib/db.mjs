// Database driver abstraction.
//
//   initDb({ databaseUrl, ... })   node-postgres Pool (Neon / any Postgres); requests run concurrently
//   initDb({ dataDir })            PGlite persisted under dataDir/pg (development); one connection,
//                                  so every unit of work is serialised
//   initDb({ pglite })             an existing PGlite instance (tests)
//
// Every request runs in ONE transaction on ONE connection:
//   BEGIN
//   set_config('request.jwt.claim.sub' | '.role' | 'request.jwt.claims' | 'request.headers', …, true)
//   SET LOCAL ROLE authenticated | anon        (service_role: stays the connecting owner role)
//   … handler queries …
//   COMMIT / ROLLBACK
// Only transaction-local state is used (set_config(..., true), SET LOCAL), so a transaction-mode
// pooler (Neon's "-pooler" host / PgBouncer) is safe.
//
// Inside tx(), `db.query` / `db.exec` are routed to the transaction's connection automatically
// (AsyncLocalStorage), so code can keep calling db.query(...) without passing a client around.

import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';

const als = new AsyncLocalStorage();

let driver = null;   // { kind: 'pg' | 'pglite', ... }

// PGlite is a single connection: serialise every unit of work.
let chain = Promise.resolve();
export const serial = (fn) => {
  if (driver?.kind === 'pg') return fn();
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
};

function sslOption(url, mode) {
  if (mode === 'disable') return false;
  if (mode === 'no-verify') return { rejectUnauthorized: false };
  if (mode === 'require') return { rejectUnauthorized: true };
  // auto: TLS (verified) for every non-local host — Neon requires it.
  const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
  if (['localhost', '127.0.0.1', '::1', ''].includes(host)) {
    return /[?&]sslmode=(require|verify-ca|verify-full)/.test(url) ? { rejectUnauthorized: true } : false;
  }
  return /[?&]sslmode=disable/.test(url) ? false : { rejectUnauthorized: true };
}

// Our ssl option is authoritative: drop sslmode (pg's parser would override `ssl`) and
// channel_binding (libpq-only) from the URL.
const stripSslParams = (url) => {
  try {
    const u = new URL(url);
    u.searchParams.delete('sslmode');
    u.searchParams.delete('channel_binding');
    return u.toString();
  } catch { return url; }
};

export async function initDb(opts = {}) {
  if (opts.pglite) {
    driver = { kind: 'pglite', pg: opts.pglite };
  } else if (opts.databaseUrl) {
    let pgmod;
    try { pgmod = (await import('pg')).default; } catch {
      throw new Error('DATABASE_URL is set but the "pg" package is not installed (run: npm --prefix local-server install)');
    }
    const pool = new pgmod.Pool({
      connectionString: stripSslParams(opts.databaseUrl),
      ssl: sslOption(opts.databaseUrl, opts.ssl ?? 'auto'),
      max: opts.poolMax ?? 5,
      connectionTimeoutMillis: opts.connectTimeoutMs ?? 15000,
      idleTimeoutMillis: opts.idleTimeoutMs ?? 10000,
      application_name: 'site-management-api',
    });
    // An idle client dropped by the server (Neon scale-to-zero) must not crash the process.
    pool.on('error', (e) => console.warn('database pool: idle connection error:', e.message));
    // Neon: schema migrations should use the direct (unpooled) endpoint, app traffic the pooled one.
    const direct = opts.directUrl
      ? { pgmod, connectionString: stripSslParams(opts.directUrl), ssl: sslOption(opts.directUrl, opts.ssl ?? 'auto'),
          connectionTimeoutMillis: opts.connectTimeoutMs ?? 15000 }
      : null;
    driver = { kind: 'pg', pool, direct };
  } else {
    let PGlite;
    try { ({ PGlite } = await import('@electric-sql/pglite')); } catch {
      throw new Error('No DATABASE_URL and @electric-sql/pglite is not installed (npm install at the repo root)');
    }
    driver = { kind: 'pglite', pg: new PGlite(join(opts.dataDir, 'pg')) };
  }
  return db;
}

export const driverKind = () => driver?.kind ?? null;

/** The raw PGlite instance (development seeding only); null with node-postgres. */
export const rawPglite = () => (driver?.kind === 'pglite' ? driver.pg : null);

const need = () => {
  if (!driver) throw new Error('initDb() has not been called');
  return driver;
};

const normalise = (r) => ({ rows: r.rows ?? [], rowCount: r.rowCount ?? r.affectedRows ?? r.rows?.length ?? 0, fields: r.fields });

/** The current transaction (or null): { client, ctx }. */
export const currentTx = () => als.getStore() ?? null;

export const db = {
  /** Parameterised single statement. Inside tx(): on the transaction's connection; else autocommit. */
  async query(sql, params) {
    const d = need();
    const store = als.getStore();
    if (store) return normalise(await store.client.query(sql, params));
    if (d.kind === 'pg') return normalise(await d.pool.query(sql, params));
    return normalise(await serial(() => d.pg.query(sql, params)));
  },
  /** One or more statements, no parameters (simple query protocol). */
  async exec(sql) {
    const d = need();
    const store = als.getStore();
    if (store) return store.client.exec ? store.client.exec(sql) : store.client.query(sql);
    if (d.kind === 'pg') return d.pool.query(sql);
    return serial(() => d.pg.exec(sql));
  },
  async close() {
    if (!driver) return;
    if (driver.kind === 'pg') await driver.pool.end();
    else await driver.pg.close();
    driver = null;
  },
};

// A connection for one unit of work: pg → pooled client (released after); PGlite → the instance.
async function withConnection(fn) {
  const d = need();
  if (d.kind === 'pglite') {
    const pg = d.pg;
    const client = { query: (s, p) => pg.query(s, p), exec: (s) => pg.exec(s) };
    return serial(() => fn(client));
  }
  const raw = await d.pool.connect();
  const client = { query: (s, p) => raw.query(s, p), exec: (s) => raw.query(s) };
  let broken = null;
  try {
    return await fn(client, (e) => { broken = e; });
  } finally {
    raw.release(broken ?? undefined);
  }
}

/**
 * Run fn in one transaction with the request's identity.
 * ctx = { sub?, role: 'authenticated' | 'anon' | 'service_role', claims?, headers? }
 */
export async function tx(ctx, fn) {
  if (als.getStore()) throw new Error('nested tx(): already inside a transaction');
  return withConnection(async (client, markBroken = () => {}) => {
    await client.exec('begin');
    try {
      const claims = ctx.claims ?? { sub: ctx.sub ?? undefined, role: ctx.role };
      await client.query(
        `select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', $2, true),
                set_config('request.jwt.claims', $3, true), set_config('request.headers', $4, true)`,
        [ctx.sub ?? '', ctx.role, JSON.stringify(claims), JSON.stringify(ctx.headers ?? {})]);
      if (ctx.role === 'authenticated' || ctx.role === 'anon') await client.exec(`set local role ${ctx.role}`);
      if (ctx.statementTimeoutMs) await client.exec(`set local statement_timeout = ${Math.floor(Number(ctx.statementTimeoutMs))}`);
      const out = await als.run({ client, ctx }, fn);
      await client.exec('commit');
      return out;
    } catch (e) {
      try { await client.exec('rollback'); } catch (re) { markBroken(re); }
      throw e;
    }
  });
}

/** Run fn as a signed-in user (RLS applies). */
export const asUser = (userId, fn) => tx({ sub: userId, role: 'authenticated' }, fn);

/**
 * Privileged unit of work: claims role service_role, executed as the connecting (owner) role —
 * which owns the tables, so RLS does not apply, and owns the functions, so it may execute them.
 */
export const asService = (fn, extra = {}) => tx({ role: 'service_role', ...extra }, fn);

/**
 * One privileged statement in its own (autocommit) transaction. Inside asService() it joins that
 * transaction; inside a user/anon transaction it refuses (it would silently run with user rights).
 */
export async function adminQuery(sql, params) {
  const store = als.getStore();
  if (store) {
    if (store.ctx.role !== 'service_role') throw new Error('adminQuery() called inside a user transaction');
    return db.query(sql, params);
  }
  return asService(() => db.query(sql, params));
}

/**
 * Dedicated connection outside the request path (migrations). fn(client) gets
 * { query(sql, params), exec(sql) }; no transaction is opened for you.
 */
export const withDedicatedConnection = (fn) => withConnection((client) => fn(client));

/**
 * Like withDedicatedConnection, but over the direct (unpooled) URL when one was given to initDb
 * (DATABASE_URL_UNPOOLED on Neon) — used for schema migrations. Falls back to the pool otherwise.
 */
export async function withMigrationConnection(fn) {
  const d = need();
  if (d.kind !== 'pg' || !d.direct) return withDedicatedConnection(fn);
  const { pgmod, ...cfg } = d.direct;
  const raw = new pgmod.Client({ ...cfg, application_name: 'site-management-migrate' });
  raw.on('error', (e) => console.warn('migration connection error:', e.message));
  await raw.connect();
  try {
    return await fn({ query: (s, p) => raw.query(s, p), exec: (s) => raw.query(s) });
  } finally {
    await raw.end().catch(() => {});
  }
}

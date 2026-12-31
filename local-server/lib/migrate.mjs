// Applies bootstrap + supabase/migrations/*.sql (once each, by file name, recorded in
// public._local_migrations) + supabase/seed.sql, then the table grants.
//
// Each step runs in its own transaction holding pg_advisory_xact_lock(MIGRATE_LOCK): a second server
// instance starting at the same time waits, then re-checks the ledger and skips what is applied.
// Transaction-scoped locks only (no session state), so a transaction-mode pooler URL works too.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { withMigrationConnection } from './db.mjs';
import { BOOTSTRAP_SQL, GRANTS_SQL, POST_MIGRATION_SQL, mfaDefaultSql } from './bootstrap.mjs';
import { authEnv } from './config.mjs';
import { registerMigrationJobs } from './scheduler.mjs';

export const MIGRATE_LOCK = 7262026001;

/**
 * opts: { migrationsDir, seedFile, functionsDir?, log?, mfaDefault? }
 *   mfaDefault: switch app_settings.mfa_enforced on once (bootstrap.mjs mfaDefaultSql); default from
 *               SM_MFA_ENFORCE (config.mjs authEnv: on for production databases).
 * Returns { fresh: boolean, applied: string[], jobs: string[] }.
 */
export async function migrate({ migrationsDir, seedFile, functionsDir, log = (...a) => console.log(...a), mfaDefault }) {
  if (mfaDefault === undefined) {
    try { mfaDefault = authEnv().mfaEnforceDefault; } catch { mfaDefault = false; }   // loadConfig() reports a bad value
  }
  return withMigrationConnection(async (c) => {
    const step = async (fn) => {
      await c.exec('begin');
      try {
        await c.query('select pg_advisory_xact_lock($1)', [MIGRATE_LOCK]);
        const out = await fn();
        await c.exec('commit');
        return out;
      } catch (e) {
        try { await c.exec('rollback'); } catch { /* connection gone */ }
        throw e;
      }
    };
    const isApplied = async (name) =>
      (await c.query('select 1 from public._local_migrations where name = $1', [name])).rows.length > 0;

    await step(() => c.exec(BOOTSTRAP_SQL));

    const applied = [];
    const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      await step(async () => {
        if (await isApplied(f)) return;
        log('  applying', f);
        try {
          await c.exec(readFileSync(join(migrationsDir, f), 'utf8'));
        } catch (e) {
          e.message = `${f}: ${e.message}`;
          throw e;
        }
        await c.query('insert into public._local_migrations (name) values ($1)', [f]);
        applied.push(f);
      });
    }
    await step(async () => {
      if (await isApplied('seed.sql')) return;
      await c.exec(readFileSync(seedFile, 'utf8'));
      await c.query(`insert into public._local_migrations (name) values ('seed.sql')`);
    });
    await step(() => c.exec(POST_MIGRATION_SQL));
    if (mfaDefault) await step(() => c.exec(mfaDefaultSql(true)));
    await step(() => c.exec(GRANTS_SQL));
    const jobs = await step(() => registerMigrationJobs(c, migrationsDir, { functionsDir }));
    return { fresh: applied.length > 0, applied, jobs };
  });
}

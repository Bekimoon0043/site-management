// The API server's bootstrap + every migration + seed, run as a NON-superuser database owner —
// the situation on Neon (neondb_owner: CREATEROLE, CREATEDB, NOT superuser, no BYPASSRLS).
//
// PGlite always connects as the superuser "postgres", so the owner is simulated: a role
// neon_owner_sim (NOSUPERUSER NOBYPASSRLS CREATEROLE CREATEDB) is made owner of the database
// (public schema owned by pg_database_owner, as on Neon), and the session does SET ROLE to it before
// the server's own migrate() runs. Privilege checks (create role attributes, grants, ownership,
// superuser-only commands, RLS) then use neon_owner_sim. Not emulated: the session user stays a
// superuser (only matters for SET SESSION AUTHORIZATION / pg_read_server_files-type checks, none of
// which the bootstrap or migrations use), Neon's neon_superuser membership, and PgBouncer.
//
// Also covers the in-process scheduler (job capture from migrations, cron parser, run-once claim).
//
//   node supabase/tests/nonsuperuser-migrate.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { randomUUID as uuid } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdirSync } from 'node:fs';
import { adminQuery, asService, asUser, db, initDb, tx } from '../../local-server/lib/db.mjs';
import { migrate } from '../../local-server/lib/migrate.mjs';
import { cronMatches, createScheduler, latestMatch, migrationJobs, parseCron, scanCronCalls } from '../../local-server/lib/scheduler.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(root, '..');
const migrationsDir = join(root, 'migrations');

let passed = 0;
let failed = 0;
const ok = (cond, msg) => {
  if (cond) { passed++; console.log('  ✓', msg); } else { failed++; console.log('  ✗', msg); }
};
async function expectError(promise, pattern, msg) {
  try { await promise; ok(false, `${msg} (no error raised)`); } catch (e) { ok(pattern.test(e.message), `${msg} → "${e.message}"`); }
}

const EXPECTED_JOBS = ['generate-lookahead', 'lookahead-reminders', 'refresh-lookahead', 'run-alert-rules', 'sm-access-expiry',
  'sm-advance-reminders', 'sm-holiday-reminders', 'sm-hse-reminders', 'sm-message-retention', 'sm-notice-reminders',
  'sm-security-reminders', 'sm-warranty-reminders'];

const pg = new PGlite();
try {
  // ---- cron parser ----------------------------------------------------------
  console.log('Cron expressions');
  const at = (s) => new Date(s);
  ok(cronMatches(parseCron('*/15 * * * *'), at('2026-12-31T10:45:00Z')) && !cronMatches(parseCron('*/15 * * * *'), at('2026-12-31T10:44:00Z')), '*/15');
  ok(cronMatches(parseCron('0 3 25 * *'), at('2026-12-25T03:00:00Z')) && !cronMatches(parseCron('0 3 25 * *'), at('2026-12-24T03:00:00Z')), 'day of month');
  ok(cronMatches(parseCron('0 12 * * 5'), at('2027-01-01T12:00:00Z')) && !cronMatches(parseCron('0 12 * * 5'), at('2026-12-31T12:00:00Z')), 'day of week (Friday)');
  ok(cronMatches(parseCron('0 0 * * 7'), at('2027-01-03T00:00:00Z')), 'Sunday as 7');
  ok(cronMatches(parseCron('0 0 1 * 1'), at('2027-01-04T00:00:00Z')) && cronMatches(parseCron('0 0 1 * 1'), at('2027-01-01T00:00:00Z')), 'dom OR dow when both are set');
  ok(cronMatches(parseCron('15 6 * * mon-fri'), at('2026-12-31T06:15:00Z')), 'names and ranges');
  ok(latestMatch(parseCron('15 4 * * *'), at('2026-12-31T04:29:30Z'), 60)?.toISOString() === '2026-12-31T04:15:00.000Z', 'catch-up finds the minute it fell due');
  ok(latestMatch(parseCron('15 4 * * *'), at('2026-12-31T06:29:00Z'), 60) === null, '… but not outside the window');
  for (const bad of ['* * * *', '60 * * * *', '* 24 * * *', '*/0 * * * *', 'a b c d e']) {
    let threw = false; try { parseCron(bad); } catch { threw = true; }
    ok(threw, `rejects "${bad}"`);
  }
  const scanned = scanCronCalls(`-- select cron.schedule('a', '0 1 * * *', $$select x()$$);
    execute $c$select cron.schedule('b', '*/5 * * * *', 'select it''s()')$c$; perform cron.unschedule('a');`);
  ok(scanned.length === 3 && scanned[1].command === "select it's()" && scanned[2].op === 'unschedule', 'scanner reads $$, quoted and unschedule calls');
  const declared = [...migrationJobs(migrationsDir).keys()].sort();
  ok(JSON.stringify(declared) === JSON.stringify(EXPECTED_JOBS), `migrations declare the 12 jobs (${declared.join(', ')})`);

  // ---- simulated Neon owner -------------------------------------------------
  console.log('\nNon-superuser owner');
  await pg.exec(`
    create role neon_owner_sim nosuperuser nobypassrls createrole createdb;
    do $$ begin execute format('alter database %I owner to neon_owner_sim', current_database()); end $$;
    alter schema public owner to pg_database_owner;
    set role neon_owner_sim;`);
  const who = (await pg.query(`select current_user u, current_setting('is_superuser') su,
    (select rolbypassrls from pg_roles where rolname = current_user) b, has_schema_privilege('public', 'create') c`)).rows[0];
  ok(who.u === 'neon_owner_sim' && who.su === 'off' && who.b === false && who.c === true,
    `running as ${who.u} (superuser ${who.su}, bypassrls ${who.b}, create on public ${who.c})`);
  await expectError(pg.exec(`alter system set work_mem = '8MB'`), /permission denied|must be superuser/i, 'control: superuser-only commands are refused');
  await expectError(pg.exec(`create role sim_probe bypassrls`), /permission denied|must have|bypassrls/i, 'control: cannot create BYPASSRLS roles');

  await initDb({ pglite: pg });
  const functionsDir = join(repo, 'local-server', 'functions');
  const t0 = Date.now();
  const m1 = await migrate({ migrationsDir, seedFile: join(root, 'seed.sql'), functionsDir, log: () => {} });
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql'));
  ok(m1.applied.length === files.length, `bootstrap + ${m1.applied.length}/${files.length} migrations + seed applied as the owner (${Math.round((Date.now() - t0) / 1000)} s)`);
  ok((await db.query('select current_user u')).rows[0].u === 'neon_owner_sim', 'still the owner afterwards');

  const roles = (await db.query(`select rolname, rolbypassrls, pg_has_role('neon_owner_sim', rolname, 'SET') can_set
    from pg_roles where rolname in ('anon', 'authenticated', 'service_role') order by 1`)).rows;
  ok(roles.length === 3 && roles.every((r) => r.can_set), `owner may SET ROLE to ${roles.map((r) => r.rolname).join(', ')}`);
  ok(roles.find((r) => r.rolname === 'service_role')?.rolbypassrls === false, 'service_role created without BYPASSRLS (not needed)');
  const forced = (await db.query(`select count(*)::int n from pg_class where relforcerowsecurity`)).rows[0].n;
  ok(forced === 0, 'no table uses FORCE ROW LEVEL SECURITY (the owner is not subject to RLS)');
  const notOwned = (await db.query(`select count(*)::int n from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('public', 'app', 'auth', 'storage', 'app_sched') and c.relkind in ('r', 'v', 'm') and c.relowner <> 'neon_owner_sim'::regrole`)).rows[0].n;
  ok(notOwned === 0, 'every table/view is owned by the owner role');
  const noExec = (await db.query(`select count(*)::int n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'app') and not has_function_privilege(p.oid, 'execute')`)).rows[0].n;
  ok(noExec === 0, 'owner may execute every public/app function (adminQuery)');
  ok((await db.query(`select to_regclass('auth.mfa_factors') is not null t`)).rows[0].t, 'auth.mfa_factors exists');
  ok((await db.query(`select mfa_enforced from public.app_settings where id = 1`)).rows[0].mfa_enforced === false,
    'mfa_enforced stays off on a fresh database (mfa_factors is created after the migrations)');

  // ---- request transactions -------------------------------------------------
  console.log('\nRequest transactions');
  const U = uuid();
  await asService(() => db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, 'sim@test.et', '{"full_name":"Sim"}', '{"role":"site_engineer"}')`, [U]));
  ok((await adminQuery('select count(*)::int n from public.profiles where id = $1', [U])).rows[0].n === 1, 'adminQuery sees the profile the signup trigger made (RLS not applied to the owner)');
  const P = uuid();
  await adminQuery(`insert into public.projects (id, code, name) values ($1, 'SIM', 'Simulated')`, [P]);
  const seen = await asUser(U, async () => ({
    who: (await db.query(`select current_user u, auth.uid() uid, auth.role() r, auth.jwt() ->> 'sub' js`)).rows[0],
    n: (await db.query('select count(*)::int n from public.projects')).rows[0].n,
  }));
  ok(seen.who.u === 'authenticated' && seen.who.uid === U && seen.who.r === 'authenticated' && seen.who.js === U,
    'asUser: SET LOCAL ROLE authenticated, auth.uid()/role()/jwt() from the claims');
  ok(seen.n === 0, 'RLS applies to the user: a non-member sees no projects');
  await adminQuery('insert into public.project_members (project_id, user_id) values ($1, $2)', [P, U]);
  ok((await asUser(U, () => db.query('select count(*)::int n from public.projects'))).rows[0].n === 1, '… and sees it once a member');
  const anon = await tx({ role: 'anon' }, () => db.query(`select current_user u, (select count(*)::int from public.projects) n`));
  ok(anon.rows[0].u === 'anon' && anon.rows[0].n === 0, 'anon role sees nothing');
  ok((await db.query('select current_user u')).rows[0].u === 'neon_owner_sim', 'role resets after each transaction');
  await expectError(asUser(U, () => adminQuery('select 1')), /inside a user transaction/, 'adminQuery refuses to run inside a user transaction');
  await expectError(asService(() => asUser(U, () => 1)), /nested/, 'nested transactions are refused');

  // ---- scheduler --------------------------------------------------------------
  console.log('\nScheduler');
  const jobs = (await db.query('select name, source from app_sched.jobs order by name')).rows;
  ok(EXPECTED_JOBS.every((n) => jobs.some((j) => j.name === n && j.source === 'migrations')), `the 12 migration jobs are registered (${jobs.length} jobs in all)`);
  ok(['dispatch-notifications', 'daily-summary'].every((n) => jobs.some((j) => j.name === n && j.source === 'builtin')), 'built-in JS jobs registered');
  ok((await db.query(`select count(*)::int n from cron.job`)).rows[0].n === jobs.length, 'cron.job stand-in lists them');
  const failures = [];
  for (const j of (await db.query(`select name, command from app_sched.jobs where source = 'migrations' order by name`)).rows) {
    try { await asService(() => db.exec(j.command)); } catch (e) { failures.push(`${j.name}: ${e.message}`); }
  }
  ok(failures.length === 0, `every migration job's SQL runs as the owner${failures.length ? ' — ' + failures.join('; ') : ''}`);
  await db.exec(`create table public.sim_ticks (at timestamptz default now(), who text default current_user)`);
  await db.query(`select cron.schedule('sim-job', '* * * * *', 'insert into public.sim_ticks default values')`);
  await db.query(`select cron.schedule('sim-bad', '* * * * *', 'select 1/0')`);
  const deps = { db, asService, loadFunctionModule: async () => ({}), makeJobCtx: () => ({}), catchupMinutes: 60, log: { warn: () => {} } };
  const s1 = createScheduler(deps);
  const s2 = createScheduler(deps);
  const later = new Date(Date.now() + 2 * 60_000);
  const r1 = await s1.tick({ now: later, only: 'sim-job' });
  const r2 = await s2.tick({ now: later, only: 'sim-job' });
  const r3 = await s1.tick({ now: later, only: 'sim-job' });
  const ticks = (await db.query('select count(*)::int n, min(who) who from public.sim_ticks')).rows[0];
  ok(r1[0]?.status === 'ok' && ticks.n === 1, `due job runs once (as ${ticks.who})`);
  ok(r2.length === 0 || r2[0].status === 'skipped', 'a second instance does not run it again in the same minute');
  ok(r3.length === 0, 'nor does a repeated tick');
  const r4 = await s1.tick({ now: new Date(later.getTime() + 60_000), only: 'sim-job' });
  ok(r4[0]?.status === 'ok', 'it runs again the next minute');
  const r5 = await s1.tick({ now: later, only: 'sim-bad' });
  const bad = (await db.query(`select last_status, last_error, run_count from app_sched.jobs where name = 'sim-bad'`)).rows[0];
  ok(r5[0]?.status === 'error' && bad.last_status === 'error' && /division by zero/.test(bad.last_error) && bad.run_count === 1, 'a failing job records its error');
  ok((await db.query(`select count(*)::int n from app_sched.runs`)).rows[0].n === 3, 'runs are logged');
  ok((await db.query(`select cron.unschedule('sim-bad') u`)).rows[0].u === true, 'cron.unschedule removes a job');

  // ---- idempotent restart -----------------------------------------------------
  console.log('\nRestart');
  const m2 = await migrate({ migrationsDir, seedFile: join(root, 'seed.sql'), functionsDir, log: () => {} });
  ok(m2.applied.length === 0, 'second start applies nothing (bootstrap is idempotent as the owner)');
  ok((await db.query(`select count(*)::int n from app_sched.jobs where name = 'sim-job'`)).rows[0].n === 1, 'runtime cron.schedule jobs survive a restart');
} catch (e) {
  failed++;
  console.error('  ✗ unexpected error:', e);
} finally {
  await pg.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

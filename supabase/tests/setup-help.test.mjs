// "Ask for setup" (migration 20261223000010_setup_help_request.sql): a project member without import rights notifies
// the office engineers and coordinators; at most once a day per topic; non-members are refused.
//
//   node supabase/tests/setup-help.test.mjs
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID as uuid } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = new PGlite();
const STUBS = readFileSync(join(root, 'tests', 'run.mjs'), 'utf8').match(/const STUBS = `([\s\S]*?)`;/)[1];
let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log('  ✓', m); } else { failed++; console.log('  ✗', m); } };
async function as(id, fn) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [id ?? '']);
  await db.exec('set role authenticated');
  try { return await fn(); } finally { await db.exec('reset role'); }
}
const rpc = async (p) => (await db.query(`select public.request_setup_help($1::jsonb) r`, [JSON.stringify(p)])).rows[0].r;

try {
  await db.exec(STUBS);
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(root, 'migrations', f), 'utf8'));
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(`grant select, insert, update, delete on all tables in schema public to authenticated; grant execute on all functions in schema auth to authenticated;`);
  const U = {};
  for (const role of ['admin', 'site_engineer', 'office_engineer', 'coordinator', 'store_keeper', 'manager']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`, [U[role], `${role}@t.et`, { full_name: role }, { role }]);
  }
  const outsider = uuid();
  await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, 'x@t.et', '{"full_name":"Outsider"}', '{"role":"site_engineer"}')`, [outsider]);
  const P = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'T1', 'Test')`, [P]);
    for (const r of ['site_engineer', 'office_engineer', 'coordinator', 'store_keeper', 'manager']) await db.query(`insert into project_members values ($1, $2)`, [P, U[r]]);
  });

  const r1 = await as(U.site_engineer, () => rpc({ project_id: P, topic: 'schedule' }));
  ok(r1.sent === true, 'site engineer asks for the schedule');
  const got = (await db.query(`select pr.role::text role from notifications n join profiles pr on pr.id = n.user_id where n.entity_type = 'setup_request:schedule' order by 1`)).rows.map((r) => r.role);
  ok(got.join() === 'coordinator,office_engineer', `office engineer and coordinator notified (${got.join()})`);
  const r2 = await as(U.site_engineer, () => rpc({ project_id: P, topic: 'schedule' }));
  const n2 = (await db.query(`select count(*)::int c from notifications where entity_type = 'setup_request:schedule'`)).rows[0].c;
  ok(r2.sent === false && n2 === 2, 'asking again the same day sends nothing new');
  ok((await as(U.store_keeper, () => rpc({ project_id: P, topic: 'boq' }))).sent === true, 'another topic / person is sent');
  try { await as(outsider, () => rpc({ project_id: P, topic: 'schedule' })); ok(false, 'non-member refused (no error)'); }
  catch (e) { ok(true, `non-member refused → "${e.message}"`); }
  try { await as(U.site_engineer, () => rpc({ project_id: P, topic: 'payroll' })); ok(false, 'unknown topic refused (no error)'); }
  catch (e) { ok(/Unknown topic/.test(e.message), `unknown topic refused → "${e.message}"`); }
  await db.exec(readFileSync(join(root, 'migrations', '20261223000010_setup_help_request.sql'), 'utf8'));
  ok(true, 'migration re-runs');
} finally {
  await db.close();
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);

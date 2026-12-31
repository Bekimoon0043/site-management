// M02 access & appointments test (migration 20261230000060_access_scoped.sql): appointment windows, account end
// dates, read-only project access, project role limits (never wider), design grant expiry, the second-person rule for
// administrator grants, offboarding checklist and handover, effective-rights preview, access reviews, expiring access.
//
//   node supabase/tests/access-scoped.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';
import { authorize, needsSecondPerson } from '../functions/_shared/user-admin-policy.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = new PGlite();

const STUBS = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
create table auth.users (id uuid primary key, email text, phone text,
  raw_user_meta_data jsonb default '{}', raw_app_meta_data jsonb default '{}');
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create function auth.role() returns text language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.role', true), '') $$;
create schema storage;
create table storage.buckets (id text primary key, name text, public boolean);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as
  $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
grant usage on schema public, auth, storage to anon, authenticated, service_role;
`;
const GRANTS = `
grant select, insert, update, delete on all tables in schema public to authenticated;
grant select on all tables in schema public to anon;
grant execute on all functions in schema auth to authenticated, service_role;
`;

let passed = 0, failed = 0;
const ok = (cond, msg) => { if (cond) { passed++; console.log('  ✓', msg); } else { failed++; console.log('  ✗', msg); } };
async function as(userId, fn) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', '', false)`, [userId ?? '']);
  await db.exec('set role authenticated');
  try { return await fn(); } finally { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claim.sub', '', false)`); }
}
// Internal helpers revoked from 'authenticated' are called the way RPCs call them: as the signed-in user, without the role switch.
async function claim(userId, fn) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  try { return await fn(); } finally { await db.query(`select set_config('request.jwt.claim.sub', '', false)`); }
}
const rpc = async (name, p) => (await db.query(`select public.${name}($1::jsonb) as r`, [JSON.stringify(p)])).rows[0].r;
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
async function expectError(promise, pattern, msg) {
  try { await promise; ok(false, `${msg} (no error raised)`); }
  catch (e) { ok(pattern.test(e.message), `${msg} → "${e.message}"`); }
}
const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };

async function main() {
  console.log('Applying migrations…');
  await db.exec(STUBS);
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    try { await db.exec(readFileSync(join(root, 'migrations', f), 'utf8')); } catch (e) { throw new Error(`${f}: ${e.message}`); }
  }
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);

  const U = {};
  for (const [key, role] of [['admin', 'admin'], ['admin2', 'admin'], ['manager', 'manager'], ['coordinator', 'coordinator'],
    ['office', 'office_engineer'], ['site', 'site_engineer'], ['store', 'store_keeper'], ['finance', 'finance'],
    ['temp', 'site_engineer'], ['viewer', 'office_engineer'], ['consultant', 'consultant']]) {
    U[key] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[key], `${key}@test.et`, { full_name: key }, { role }]);
  }
  const P = uuid(), P2 = uuid(), S = uuid(), S2 = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'ACC', 'Access test'), ($2, 'ACB', 'Second site')`, [P, P2]);
    for (const k of Object.keys(U).filter((k) => !k.startsWith('admin'))) {
      await db.query(`insert into project_members (project_id, user_id) values ($1, $2), ($3, $2)`, [P, U[k], P2]);
    }
    await db.query(`insert into stores (id, project_id, name) values ($1, $2, 'Main'), ($3, $4, 'Main B')`, [S, P, S2, P2]);
  });
  const sees = (u, project) => as(u, async () => (await one(`select count(*)::int c from stores where project_id = $1`, [project])).c > 0);
  const member = (u, project) => as(u, async () => (await one(`select app.is_member($1) m`, [project])).m);

  // =====================================================================
  console.log('\nAppointment window');
  ok(await sees(U.temp, P), 'a member reads the project');
  await as(U.manager, () => rpc('set_appointment', { project_id: P, user_id: U.temp, ends_on: day(-1) }));
  ok(!(await member(U.temp, P)) && !(await sees(U.temp, P)), 'after the end date the appointment closes everything on that project');
  ok(await sees(U.temp, P2), 'other projects are not affected');
  await expectError(as(U.temp, () => db.query(`select app.require_member($1)`, [P])), /not assigned/, 'write RPCs refuse an expired appointment');
  await as(U.manager, () => rpc('set_appointment', { project_id: P, user_id: U.temp, starts_on: day(3) }));
  ok(!(await member(U.temp, P)), 'an appointment that has not started gives no access');
  await as(U.manager, () => rpc('set_appointment', { project_id: P, user_id: U.temp, starts_on: day(-3), ends_on: day(10) }));
  ok(await member(U.temp, P), 'inside the window access is back');
  await expectError(as(U.manager, () => rpc('end_appointment', { project_id: P, user_id: U.temp })), /reason/, 'ending access needs a reason');
  await as(U.manager, () => rpc('end_appointment', { project_id: P, user_id: U.temp, reason: 'Moved to site B' }));
  const ended = await one(`select revoked_at, revoked_by, revoke_reason from project_members where project_id = $1 and user_id = $2`, [P, U.temp]);
  ok(ended.revoked_at && ended.revoked_by === U.manager && ended.revoke_reason === 'Moved to site B', 'ending keeps the row with who and why');
  ok(!(await member(U.temp, P)), 'an ended appointment gives no access');
  await as(U.temp, () => db.query(`update project_members set revoked_at = null where project_id = $1 and user_id = $2`, [P, U.temp])).catch(() => {});
  ok(!(await member(U.temp, P)), '…and it stays closed');
  await as(U.temp, () => db.query(`select 1`));
  ok(await as(U.temp, async () => (await one(`select app.shares_project($1) s`, [U.store])).s), 'still shares the second site with colleagues');

  // =====================================================================
  console.log('\nAccount end date');
  await as(U.admin, () => db.query(`update profiles set access_expires_on = $2 where id = $1`, [U.consultant, day(-1)]));
  ok((await as(U.consultant, async () => (await one(`select app.my_role() r`)).r)) === null, 'after the account end date the account has no role');
  ok((await as(U.consultant, async () => (await one(`select app.is_external() e`)).e)) === true, 'an expired consultant is still fenced as external');
  ok((await as(U.consultant, async () => (await one(`select app.is_participant($1) p`, [P])).p)) === false, 'and is no longer a participant');
  await as(U.manager, () => db.query(`update profiles set access_expires_on = null where id = $1`, [U.consultant])).catch(() => {});
  ok((await one(`select access_expires_on from profiles where id = $1`, [U.consultant])).access_expires_on !== null, 'only an administrator sets account end dates');
  await expectError(as(U.admin, () => db.query(`update profiles set access_expires_on = $2 where id = $1`, [U.admin2, day(5)])),
    /cannot have an end date/, 'administrator accounts have no end date');
  await as(U.admin, () => db.query(`update profiles set access_expires_on = null where id = $1`, [U.consultant]));

  // =====================================================================
  console.log('\nRead-only access');
  await as(U.manager, () => rpc('set_appointment', { project_id: P, user_id: U.viewer, access_level: 'read_only' }));
  ok(await sees(U.viewer, P), 'a read-only member still reads the project');
  await expectError(as(U.viewer, () => db.query(`select app.require_member($1)`, [P])), /read-only/, 'write RPCs refuse a read-only member');
  await as(U.viewer, async () => {
    await db.exec('begin read only');
    try { await db.query(`select app.require_member($1)`, [P]); ok(true, 'read requests (read-only transactions) still pass'); }
    catch (e) { ok(false, `read-only transaction → ${e.message}`); }
    finally { await db.exec('rollback'); }
  });
  await expectError(as(U.viewer, () => db.query(`insert into stores (id, project_id, name) values ($1, $2, 'Side')`, [uuid(), P])),
    /row-level security/, 'direct table writes are blocked on that project');
  await as(U.viewer, () => db.query(`select app.require_member($1)`, [P2]));
  ok(true, 'full access on the other project is unchanged');
  ok((await as(U.office, async () => { await db.query(`select app.require_member($1)`, [P]); return true; })), 'other members write as before');

  // =====================================================================
  console.log('\nProject role limit (never wider)');
  await expectError(as(U.admin, () => rpc('set_appointment', { project_id: P, user_id: U.coordinator, project_role: 'admin' })),
    /cannot be limited/, 'nobody is limited to the administrator role');
  await expectError(as(U.admin, () => rpc('set_appointment', { project_id: P, user_id: U.coordinator, project_role: 'consultant' })),
    /cannot be limited/, 'internal accounts cannot take an external role');
  await expectError(as(U.admin, () => rpc('set_appointment', { project_id: P, user_id: U.consultant, project_role: 'site_engineer' })),
    /cannot be limited/, 'external accounts cannot take an internal role');
  await expectError(as(U.coordinator, () => rpc('set_appointment', { project_id: P, user_id: U.manager, project_role: 'site_engineer' })),
    /administrator/, 'a coordinator cannot change a manager\'s access');
  await expectError(as(U.coordinator, () => rpc('set_appointment', { project_id: P, user_id: U.coordinator, access_level: 'read_only' })),
    /own access/, 'nobody changes their own access');

  ok(await as(U.coordinator, async () => (await one(`select app.can_see_payments($1) v`, [P])).v), 'a coordinator sees payments before the limit');
  await as(U.admin, () => rpc('set_appointment', { project_id: P, user_id: U.coordinator, project_role: 'site_engineer' }));
  ok(!(await as(U.coordinator, async () => (await one(`select app.can_see_payments($1) v`, [P])).v)), 'limited to site engineer: payments hidden on this project');
  ok(await as(U.coordinator, async () => (await one(`select app.can_see_payments($1) v`, [P2])).v), '…still visible on the other project');
  ok(!(await as(U.coordinator, async () => (await one(`select app.can_see_commercial($1) v`, [P])).v)), 'commercial figures hidden too');
  ok(await as(U.coordinator, async () => (await one(`select app.can_see_workforce($1) v`, [P])).v), 'workforce stays: both roles may see it');
  await expectError(claim(U.coordinator, () => db.query(`select app.site_guard($1, 'coordinator', 'manager')`, [P])), /limited to the site engineer/,
    'coordinator-only actions are refused on that project');
  await expectError(claim(U.coordinator, () => db.query(`select app.site_guard($1, 'site_engineer')`, [P])), /not allowed/,
    'and site-engineer-only actions are not gained (account role must qualify too)');
  await claim(U.coordinator, () => db.query(`select app.site_guard($1, 'coordinator')`, [P2]));
  ok(true, 'coordinator actions on the other project still pass');
  await expectError(as(U.coordinator, () => rpc('set_appointment', { project_id: P, user_id: U.site, ends_on: day(30) })),
    /limited to the site engineer/, 'a limited coordinator cannot change the team of that project');
  await as(U.coordinator, () => db.query(`delete from project_members where project_id = $1 and user_id = $2`, [P, U.store]));
  ok(await member(U.store, P), '…not even by direct table writes');
  const before = (await one(`select count(*)::int c from notifications where user_id = $1`, [U.coordinator])).c;
  await as(U.site, () => db.query(`select app.notify_roles_txt($1, '{coordinator}', 'Coordinator item', 'x', 'test', null)`, [P]));
  await as(U.site, () => db.query(`select app.notify_roles_txt($1, '{coordinator}', 'Coordinator item', 'x', 'test', null)`, [P2]));
  ok((await one(`select count(*)::int c from notifications where user_id = $1`, [U.coordinator])).c === before + 1,
    'role notifications follow the limit (only the other project notified)');
  await as(U.site, () => db.query(`select app.notify_roles_txt($1, '{site_engineer}', 'Site item', 'x', 'test', null)`, [P]));
  ok((await one(`select count(*)::int c from notifications where user_id = $1`, [U.coordinator])).c === before + 1,
    'site-engineer notifications are not gained either');
  ok((await as(U.coordinator, async () => (await one(`select app.role_on($1) r`, [P])).r)) === 'site_engineer', 'role_on shows the limit');

  // =====================================================================
  console.log('\nDesign folder grant expiry');
  const F = uuid();
  await db.query(`insert into design_folders (id, project_id, name, created_by) values ($1, $2, 'Structural', $3)`, [F, P, U.admin]).catch(async () => {
    await db.query(`insert into design_folders (id, project_id, name) values ($1, $2, 'Structural')`, [F, P]);
  });
  await db.query(`insert into design_folder_grants (project_id, folder_id, user_id, level, granted_by) values ($1, $2, $3, 'review', $4)`, [P, F, U.site, U.admin]);
  ok((await one(`select app.design_folder_level($1, $2) l`, [F, U.site])).l === 'review', 'a live grant applies');
  await db.query(`update design_folder_grants set expires_on = $2 where folder_id = $1 and user_id = $3`, [F, day(-1), U.site]);
  ok((await one(`select app.design_folder_level($1, $2) l`, [F, U.site])).l === 'view', 'an expired grant falls back to the role default');
  ok((await one(`select app.design_folder_level($1, $2) l`, [F, U.coordinator])).l === 'view', 'a coordinator limited to site engineer gets the lower level');
  ok((await one(`select app.design_folder_level($1, $2) l`, [F, U.manager])).l === 'manage', 'unlimited roles keep their level');

  // =====================================================================
  console.log('\nSecond person for administrator grants');
  await expectError(as(U.admin, () => db.query(`update profiles set role = 'admin' where id = $1`, [U.manager])), /second person/,
    'an administrator cannot make another administrator directly');
  await expectError(as(U.admin, () => db.query(`update profiles set role = 'manager' where id = $1`, [U.admin])), /own role/,
    'nobody changes their own role');
  await expectError(as(U.admin, () => rpc('request_role_change', { user_id: U.admin, to_role: 'manager', reason: 'test' })), /yourself/,
    'no request for oneself');
  const req = await as(U.admin, () => rpc('request_role_change', { user_id: U.office, to_role: 'admin', reason: 'Second admin for leave' }));
  ok(req.status === 'pending', 'the request is pending');
  ok((await one(`select role from profiles where id = $1`, [U.office])).role === 'office_engineer', 'nothing changes yet');
  await expectError(as(U.admin, () => rpc('decide_role_change', { id: req.id, approve: true })), /second administrator/, 'the requester cannot approve');
  await expectError(as(U.office, () => rpc('decide_role_change', { id: req.id, approve: true })), /second administrator/, 'the person it is for cannot approve');
  await expectError(as(U.manager, () => rpc('decide_role_change', { id: req.id, approve: true })), /second administrator/,
    'a manager cannot approve while another administrator exists');
  await as(U.admin2, () => rpc('decide_role_change', { id: req.id, approve: true, note: 'ok' }));
  ok((await one(`select role from profiles where id = $1`, [U.office])).role === 'admin', 'a second administrator approves: role changed');
  ok((await one(`select raw_app_meta_data ->> 'role' r from auth.users where id = $1`, [U.office])).r === 'admin', 'sign-in metadata follows');
  ok((await one(`select status, decided_by from role_change_requests where id = $1`, [req.id])).decided_by === U.admin2, 'decision recorded');
  await expectError(as(U.admin2, () => rpc('decide_role_change', { id: req.id, approve: true })), /already approved/, 'a decided request cannot be reused');
  await expectError(as(U.site, () => rpc('request_role_change', { user_id: U.store, to_role: 'admin', reason: 'x' })), /administrator/,
    'only administrators ask');
  await expectError(as(U.admin, () => db.query(`select current_setting('app.second_person_ok', true)`).then(() => db.query(`update profiles set role = 'admin' where id = $1`, [U.finance]))),
    /second person/, 'the second-person flag does not leak out of the approval');

  // =====================================================================
  console.log('\nOffboarding');
  const T = uuid(), FL = uuid();
  await db.query(`insert into tool_items (id, project_id, tag, name, status, holder_id, created_by) values ($1, $2, 'DR-1', 'Drill', 'issued', $3, $4)`, [T, P, U.store, U.admin]);
  await db.query(`insert into petty_cash_floats (id, project_id, name, custodian_id, float_amount) values ($1, $2, 'Site float', $3, 5000)`, [FL, P, U.store]);
  await db.query(`insert into approval_delegations (project_id, from_user, to_user, valid_from, valid_to, reason, created_by) values ($1, $2, $3, $4, $5, 'leave', $2)`,
    [P, U.store, U.site, day(-1), day(5)]);
  const ck = await as(U.manager, async () => (await one(`select public.offboarding_checklist($1, null) c`, [U.store])).c);
  ok(ck.tools.length === 1 && ck.tools[0].tag === 'DR-1', 'lists tools still held');
  ok(ck.petty_cash.length === 1 && Number(ck.petty_cash[0].float_amount) === 5000, 'lists petty cash floats (amount shown to payment roles)');
  ok(ck.delegations.length === 1 && ck.clear === false, 'lists delegations and is not clear');
  const ckSite = await as(U.coordinator, async () => (await one(`select public.offboarding_checklist($1, $2) c`, [U.store, P2])).c);
  ok(ckSite.tools.length === 0, 'scoped to one project when asked');
  await expectError(as(U.site, () => db.query(`select public.offboarding_checklist($1, null)`, [U.store])), /management/, 'site staff cannot run it');
  const ho = await as(U.manager, () => rpc('handover_pending_work', { from_user: U.store, to_user: U.site, reason: 'Leaving' }));
  ok(ho.delegations_closed === 1, 'handover closes open delegations');
  ok((await one(`select count(*)::int c from audit_log where action = 'handover_pending_work' and record_id = $1`, [U.store])).c === 1, 'handover is audited');

  // =====================================================================
  console.log('\nEffective rights preview and export');
  const ea = await as(U.admin, async () => (await one(`select public.effective_access($1, $2) e`, [U.coordinator, P])).e);
  ok(ea.effective_role === 'site_engineer' && ea.capabilities.payments === false && ea.capabilities.workforce === true,
    'preview shows the limit and what it hides');
  ok(ea.appointment.status === 'active' && Array.isArray(ea.design_folders), 'with appointment status and design folders');
  const eaV = await as(U.admin, async () => (await one(`select public.effective_access($1, $2) e`, [U.viewer, P])).e);
  ok(eaV.capabilities.write === false && eaV.capabilities.internal_records === true, 'read-only shows as no write');
  const back = await as(U.admin, async () => {
    await db.query(`select public.effective_access($1, $2)`, [U.coordinator, P]);
    return (await one(`select auth.uid() u`)).u;
  });
  ok(back === U.admin, 'the caller is restored after the preview');
  await expectError(as(U.coordinator, () => db.query(`select public.effective_access($1, $2)`, [U.site, P])), /administrators and managers/, 'coordinators cannot preview');
  const mx = await as(U.manager, () => all(`select * from public.access_matrix($1)`, [P]));
  ok(mx.some((r) => r.user_id === U.temp && r.status === 'ended') && mx.some((r) => r.user_id === U.viewer && r.access_level === 'read_only'),
    'matrix lists each person with status and access level');
  await expectError(as(U.site, () => db.query(`select * from public.access_matrix(null)`)), /Only management/, 'site staff cannot export it');
  const mxC = await as(U.coordinator, () => all(`select distinct project_id from public.access_matrix(null)`));
  ok(mxC.length === 1 && mxC[0].project_id === P2, 'a coordinator lists only projects where they hold the coordinator role… and are a member');

  // =====================================================================
  console.log('\nAccess review');
  await expectError(as(U.manager, () => rpc('start_access_review', { title: 'Q4' })), /administrator/, 'only administrators run reviews');
  const rv = await as(U.admin, () => rpc('start_access_review', { title: 'Year-end review' }));
  ok(rv.items > 10, `snapshot of live grants (${rv.items} items)`);
  await expectError(as(U.admin, () => rpc('start_access_review', { title: 'Again' })), /Close the open review/, 'one open review at a time');
  const items = await all(`select * from access_review_items where review_id = $1`, [rv.id]);
  const apptSite = items.find((i) => i.kind === 'appointment' && i.user_id === U.site && i.project_id === P2);
  await expectError(as(U.admin, () => rpc('decide_access_review_item', { item_id: apptSite.id, outcome: 'revoked' })), /reason/, 'revoking needs a reason');
  await as(U.admin, () => rpc('decide_access_review_item', { item_id: apptSite.id, outcome: 'revoked', note: 'Not on site B' }));
  ok(!(await member(U.site, P2)) && (await member(U.site, P)), 'revoking an appointment closes only that project');
  const own = items.find((i) => i.kind === 'account' && i.user_id === U.admin);
  await expectError(as(U.admin, () => rpc('decide_access_review_item', { item_id: own.id, outcome: 'revoked', note: 'x' })), /own access/, 'no revoking oneself');
  await expectError(as(U.admin, () => rpc('close_access_review', { id: rv.id })), /still need a decision/, 'cannot close with open items');
  for (const i of items.filter((i) => i.id !== apptSite.id)) await as(U.admin, () => rpc('decide_access_review_item', { item_id: i.id, outcome: 'confirmed' }));
  await as(U.admin, () => rpc('close_access_review', { id: rv.id, note: 'done' }));
  ok((await one(`select closed_by from access_reviews where id = $1`, [rv.id])).closed_by === U.admin, 'review closed and recorded');
  ok((await as(U.site, async () => (await one(`select count(*)::int c from access_review_items`)).c)) === 0, 'reviews are visible to administrators only');

  // =====================================================================
  console.log('\nExpiring access');
  await as(U.admin, () => rpc('set_appointment', { project_id: P, user_id: U.finance, ends_on: day(7) }));
  const ex = await as(U.coordinator, () => all(`select * from public.expiring_access(30)`));
  ok(ex.some((r) => r.user_id === U.finance && r.kind === 'appointment' && r.days_left === 7), 'lists appointments ending soon');
  const sent = (await one(`select app.access_expiry_reminders() n`)).n;
  ok(sent >= 1 && (await one(`select count(*)::int c from notifications where user_id = $1 and entity_type = 'access_expiry'`, [U.finance])).c === 1,
    'reminder sent 7 days ahead');
  await db.query(`select app.access_expiry_reminders()`);
  ok((await one(`select count(*)::int c from notifications where user_id = $1 and entity_type = 'access_expiry'`, [U.finance])).c === 1, 'only once a day');
  await expectError(as(U.site, () => db.query(`select * from public.expiring_access(30)`)), /management/, 'site staff cannot list it');

  // =====================================================================
  console.log('\nNo anonymous access to the new functions');
  const anon = await all(`select p.oid::regprocedure::text f from pg_proc p where p.pronamespace = 'public'::regnamespace
    and p.proname in ('request_role_change','decide_role_change','set_appointment','end_appointment','offboarding_checklist',
      'handover_pending_work','effective_access','access_matrix','start_access_review','decide_access_review_item','close_access_review','expiring_access')
    and has_function_privilege('anon', p.oid, 'execute')`);
  ok(anon.length === 0, 'none executable by anon');

  // =====================================================================
  console.log('\nUser-management policy (Edge Function / local server)');
  const caller = (role) => ({ id: `${role}-id`, role, is_active: true, projects: ['P1'] });
  const target = (role, id = `t-${role}`) => ({ id, role, projects: ['P1'] });
  const pw = 'long-enough-pw';
  const denies = (fn, re, msg) => { try { fn(); ok(false, `${msg} (allowed)`); } catch (e) { ok(re.test(e.message), `${msg} → "${e.message}"`); } };
  denies(() => authorize(caller('admin'), { action: 'create', role: 'admin', password: pw }, null), /second administrator/, 'accounts are not created as administrators');
  denies(() => authorize(caller('admin'), { action: 'update', user_id: 't-manager', role: 'admin' }, target('manager')), /reason/, 'an admin grant needs a reason');
  ok(needsSecondPerson({ action: 'update', role: 'admin' }, target('manager')) && !needsSecondPerson({ action: 'update', role: 'finance' }, target('manager')),
    'only admin grants become requests');
  denies(() => authorize(caller('manager'), { action: 'update', user_id: 't-site_engineer', access_expires_on: '2027-01-31' }, target('site_engineer')),
    /administrator/, 'only administrators set account end dates');
  denies(() => authorize(caller('admin'), { action: 'update', user_id: 'admin-id', access_expires_on: '2027-01-31' }, target('admin', 'admin-id')),
    /own end date/, 'not on themselves');
  denies(() => authorize(caller('admin'), { action: 'update', user_id: 't-admin', access_expires_on: '2027-01-31' }, target('admin')),
    /cannot have an end date/, 'not on administrators');
  try { authorize(caller('admin'), { action: 'update', user_id: 't-consultant', access_expires_on: '2027-01-31' }, target('consultant')); ok(true, 'admin sets a consultant end date'); }
  catch (e) { ok(false, e.message); }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });

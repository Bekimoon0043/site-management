// Security hardening test (migration 20261223000060_security_hardening.sql + supabase/functions/_shared/user-admin-policy.js):
// no anonymous RPCs, two-factor step-up on approving / paying, commercial figures hidden from site roles, audit
// triggers on money detail, worker personal data, approval limits by admin, and who may manage which accounts.
//
//   node supabase/tests/security.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';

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
let aal = '';
async function as(userId, fn) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', '', false),
                         set_config('request.jwt.claim.aal', $2, false)`, [userId ?? '', aal]);
  await db.exec('set role authenticated');
  try { return await fn(); } finally { await db.exec('reset role'); }
}
const withAal = async (level, fn) => { aal = level; try { return await fn(); } finally { aal = ''; } };
const rpc = async (name, p) => (await db.query(`select public.${name}($1::jsonb) as r`, [JSON.stringify(p)])).rows[0].r;
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
async function expectError(promise, pattern, msg) {
  try { await promise; ok(false, `${msg} (no error raised)`); }
  catch (e) { ok(pattern.test(e.message), `${msg} → "${e.message}"`); }
}
const throwsPolicy = (fn, pattern, msg) => {
  try { fn(); ok(false, `${msg} (allowed)`); } catch (e) { ok(pattern.test(e.message), `${msg} → "${e.message}"`); }
};
const allows = (fn, msg) => { try { fn(); ok(true, msg); } catch (e) { ok(false, `${msg} → "${e.message}"`); } };

async function main() {
  console.log('Applying migrations…');
  await db.exec(STUBS);
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    try { await db.exec(readFileSync(join(root, 'migrations', f), 'utf8')); } catch (e) { throw new Error(`${f}: ${e.message}`); }
  }
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);

  const U = {};
  for (const role of ['admin', 'manager', 'coordinator', 'office_engineer', 'site_engineer', 'store_keeper', 'finance', 'security']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  const P = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'SEC', 'Security test')`, [P]);
    for (const r of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members values ($1, $2)`, [P, U[r]]);
  });

  // =====================================================================
  console.log('\nM2 — anonymous callers');
  const anonFns = await all(`select p.oid::regprocedure::text f from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' and has_function_privilege('anon', p.oid, 'execute')`);
  ok(anonFns.length === 0, `no public function is executable by anon${anonFns.length ? ': ' + anonFns.slice(0, 5).map((r) => r.f).join(', ') : ''}`);
  const authFns = await one(`select count(*)::int c from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
    and has_function_privilege('authenticated', p.oid, 'execute')`);
  ok(authFns.c > 100, `signed-in users keep their RPCs (${authFns.c})`);
  ok((await one(`select has_function_privilege('authenticated', 'public.payment_action(jsonb)', 'execute') e`)).e, 'payment_action still callable when signed in');

  // =====================================================================
  console.log('\nM4 — two-factor step-up');
  ok((await one(`select mfa_enforced, mfa_roles::text r from app_settings where id = 1`)).mfa_enforced === false,
    'off where the server has no MFA (local server / tests)');
  const trig = await all(`select c.relname from pg_trigger t join pg_class c on c.oid = t.tgrelid where t.tgname = 'mfa_step_up' order by 1`);
  ok(['client_ipcs', 'labour_payrolls', 'petty_cash_claims', 'sc_certificates', 'supplier_invoices'].every((t) => trig.some((r) => r.relname === t)),
    `step-up triggers on ${trig.map((r) => r.relname).join(', ')}`);
  await expectError(as(U.manager, () => db.query(`update app_settings set mfa_enforced = true where id = 1`)), /administrator/, 'a manager cannot change the two-factor rule');
  await as(U.admin, () => db.query(`update app_settings set mfa_enforced = true where id = 1`));
  ok((await one(`select mfa_enforced from app_settings where id = 1`)).mfa_enforced, 'admin switches it on');

  const IPC = uuid();
  await db.query(`insert into client_ipcs (id, project_id, ipc_no, period_to, status, created_by) values ($1, $2, 1, '2026-12-01', 'checked', $3)`, [IPC, P, U.manager]);
  const asCaller = async (userId, level, sql, params) => {
    await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.aal', $2, false)`, [userId, level]);
    try { return await db.query(sql, params); } finally { await db.query(`select set_config('request.jwt.claim.sub', '', false), set_config('request.jwt.claim.aal', '', false)`); }
  };
  await expectError(asCaller(U.manager, 'aal1', `update client_ipcs set status = 'submitted' where id = $1`, [IPC]), /Two-factor verification required/,
    'approving a payment certificate with a password-only session is refused');
  await asCaller(U.manager, 'aal2', `update client_ipcs set status = 'submitted' where id = $1`, [IPC]);
  ok((await one(`select status from client_ipcs where id = $1`, [IPC])).status === 'submitted', 'with a verified code (aal2) it goes through');
  await expectError(asCaller(U.finance, 'aal1', `update client_ipcs set paid_amount = 1000 where id = $1`, [IPC]), /Two-factor/, 'recording a payment needs the code too');
  await asCaller(U.finance, 'aal1', `update client_ipcs set remarks = 'note' where id = $1`, [IPC]);
  ok((await one(`select remarks from client_ipcs where id = $1`, [IPC])).remarks === 'note', 'other edits do not ask for it');
  await db.query(`update client_ipcs set paid_amount = 500 where id = $1`, [IPC]);
  ok(true, 'system jobs (no signed-in user) are not blocked');
  await expectError(as(U.admin, () => db.query(`update app_settings set mfa_enforced = false where id = 1`)), /Two-factor/,
    'switching it off needs the admin\'s verified session');
  await withAal('aal2', () => as(U.admin, () => db.query(`update app_settings set mfa_enforced = false where id = 1`)));
  ok(!(await one(`select mfa_enforced from app_settings where id = 1`)).mfa_enforced, 'admin with aal2 switches it off');

  // =====================================================================
  console.log('\nM3 — commercial figures');
  const R1 = uuid();
  await as(U.site_engineer, () => rpc('save_rfi', { op_id: uuid(), id: R1, project_id: P, kind: 'rfi', subject: 'Footing level', description: 'Confirm level',
    cost_impact: 'yes', cost_amount: 85000 }));
  ok((await one(`select cost_amount from rfis where id = $1`, [R1])).cost_amount === null, 'the RFI row keeps no amount');
  ok(Number((await one(`select cost_amount from rfi_costs where rfi_id = $1`, [R1])).cost_amount) === 85000, 'the amount is in rfi_costs');
  ok((await as(U.site_engineer, () => all(`select * from rfi_costs`))).length === 0, 'site engineer cannot read RFI costs');
  const skRow = await as(U.store_keeper, () => one(`select cost_amount, subject from v_rfi_register where id = $1`, [R1]));
  ok(skRow?.subject === 'Footing level' && skRow.cost_amount == null, 'store keeper sees the RFI in the register without the amount');
  ok(Number((await as(U.coordinator, () => one(`select cost_amount from rfi_costs where rfi_id = $1`, [R1]))).cost_amount) === 85000,
    'coordinator reads the amount');
  await as(U.site_engineer, () => rpc('save_rfi', { op_id: uuid(), id: R1, project_id: P, subject: 'Footing level', description: 'Confirm level, grid B', cost_impact: 'yes' }));
  ok(Number((await one(`select cost_amount from rfi_costs where rfi_id = $1`, [R1])).cost_amount) === 85000, 'editing without the amount keeps it');
  await expectError(as(U.site_engineer, () => rpc('save_rfi', { op_id: uuid(), id: uuid(), project_id: P, subject: 'x', description: 'y', cost_impact: 'yes' })),
    /Enter the cost amount/, 'impact "yes" still needs an amount');
  await as(U.office_engineer, () => rpc('decide_rfi', { op_id: uuid(), rfi_id: R1, action: 'answer', answer: 'Use -1.50', cost_impact: 'none' }));
  ok(!(await one(`select 1 x from rfi_costs where rfi_id = $1`, [R1])), 'impact changed to "none" clears the amount');

  await db.query(`insert into eot_claims (id, project_id, number, title, cause, event_from, cost_claimed, created_by) values ($1, $2, 'EOT-01', 'Late drawings', 'late_information', '2026-11-01', 120000, $3)`,
    [uuid(), P, U.coordinator]);
  ok((await as(U.coordinator, () => all(`select * from eot_claims`))).length === 1, 'coordinator reads EOT claims');
  ok((await as(U.site_engineer, () => all(`select * from eot_claims`))).length === 0, 'site engineer does not');
  ok((await as(U.security, () => all(`select * from eot_claims`))).length === 0, 'security does not');
  ok((await as(U.site_engineer, () => one(`select project_id from v_completion_dates where project_id = $1`, [P])))?.project_id === P,
    'completion dates (days only) stay visible to site staff');
  await db.query(`insert into risks (id, project_id, number, title, cost_exposure, owner_id, created_by) values ($1, $2, 'R-01', 'Cement shortage', 300000, $3, $4), ($5, $2, 'R-02', 'Rain', 50000, null, $4)`,
    [uuid(), P, U.site_engineer, U.coordinator, uuid()]);
  ok((await as(U.coordinator, () => all(`select * from risks`))).length === 2, 'coordinator reads the risk register');
  const seRisks = await as(U.site_engineer, () => all(`select number from risks`));
  ok(seRisks.length === 1 && seRisks[0].number === 'R-01', 'site engineer sees only the risk they own');
  ok((await as(U.store_keeper, () => all(`select * from risks`))).length === 0, 'store keeper sees none');

  // =====================================================================
  console.log('\nM6 — audit triggers');
  const audited = (await all(`select c.relname from pg_trigger t join pg_class c on c.oid = t.tgrelid where t.tgname = 'audit'`)).map((r) => r.relname);
  const need = ['sc_certificate_lines', 'labour_payroll_lines', 'labour_attendance', 'labour_piecework', 'supplier_invoice_lines', 'client_ipc_lines',
    'variation_lines', 'quotation_line_prices', 'po_line_prices', 'attachments', 'rfi_costs'];
  const missing = need.filter((t) => !audited.includes(t));
  ok(!missing.length, `money detail and attachments are audited${missing.length ? ' — missing ' + missing.join(', ') : ''}`);

  // =====================================================================
  console.log('\nL2 — worker personal data');
  await db.query(`insert into labour_workers (project_id, full_name, daily_rate, id_no, bank_account) values ($1, 'Kebede Ayele', 400, 'ID-123', 'CBE 1000')`, [P]);
  ok((await as(U.site_engineer, () => all(`select * from labour_workers`))).length === 0, 'site engineer cannot read bank account / ID number');
  const roster = await as(U.site_engineer, () => all(`select * from v_worker_roster where project_id = $1`, [P]));
  ok(roster.length === 1 && !('bank_account' in roster[0]) && !('id_no' in roster[0]), 'site engineer gets the roster without personal data');
  ok((await as(U.finance, () => one(`select bank_account from labour_workers`)))?.bank_account === 'CBE 1000', 'finance still reads the bank account');

  // =====================================================================
  console.log('\nL4 — approval limits');
  await expectError(as(U.manager, () => db.query(`insert into approval_limits (project_id, role, max_value) values ($1, 'manager', 99999999)`, [P])),
    /row-level security|permission/, 'a manager cannot raise their own approval limit');
  await as(U.admin, () => db.query(`insert into approval_limits (project_id, role, max_value) values ($1, 'manager', 500000)`, [P]));
  ok(true, 'an administrator sets it');

  // =====================================================================
  console.log('\nH1 — who may manage which accounts (admin-users policy)');
  const { authorize, auditRow, assignableRoles } = await import(pathToFileURL(join(root, 'functions', '_shared', 'user-admin-policy.js')).href);
  const caller = (role, projects = ['P1']) => ({ id: `${role}-id`, role, is_active: true, projects });
  const target = (role, projects = ['P1'], id = `t-${role}`) => ({ id, role, projects });
  const pw = 'longenough1';
  throwsPolicy(() => authorize(caller('site_engineer'), { action: 'create', role: 'store_keeper', password: pw }, null), /Only management/, 'site roles cannot manage users');
  throwsPolicy(() => authorize({ ...caller('manager'), is_active: false }, { action: 'create', role: 'store_keeper', password: pw }, null), /Only management/, 'a deactivated manager cannot');
  throwsPolicy(() => authorize(caller('coordinator'), { action: 'reset_password', user_id: 't-finance', password: pw }, target('finance')), /administrator/,
    'coordinator cannot reset the finance officer\'s password');
  throwsPolicy(() => authorize(caller('coordinator'), { action: 'update', user_id: 'coordinator-id', role: 'manager' }, target('coordinator', ['P1'], 'coordinator-id')),
    /own role/, 'coordinator cannot promote themselves');
  throwsPolicy(() => authorize(caller('manager'), { action: 'update', user_id: 'manager-id', role: 'admin' }, target('manager', ['P1'], 'manager-id')), /own role/,
    'manager cannot change their own role');
  throwsPolicy(() => authorize(caller('manager'), { action: 'create', role: 'finance', password: pw }, null), /cannot create finance/, 'manager cannot create a finance account');
  throwsPolicy(() => authorize(caller('manager'), { action: 'update', user_id: 't-site_engineer', role: 'finance' }, target('site_engineer')), /cannot give the finance role/,
    'manager cannot turn a site engineer into finance');
  throwsPolicy(() => authorize(caller('manager'), { action: 'set_active', user_id: 't-coordinator', is_active: false }, target('coordinator')), /administrator/,
    'manager cannot deactivate a coordinator');
  allows(() => authorize(caller('manager'), { action: 'reset_password', user_id: 't-site_engineer', password: pw }, target('site_engineer', ['P9'])),
    'manager resets a site engineer\'s password in any project');
  throwsPolicy(() => authorize(caller('coordinator'), { action: 'create', role: 'site_engineer', password: pw, project_ids: ['P2'] }, null), /projects you are a member of/,
    'coordinator cannot add users to other projects');
  throwsPolicy(() => authorize(caller('coordinator'), { action: 'create', role: 'site_engineer', password: pw }, null), /one of your projects/,
    'coordinator must put new users in one of their projects');
  allows(() => authorize(caller('coordinator'), { action: 'create', role: 'site_engineer', password: pw, project_ids: ['P1'] }, null), 'coordinator creates a site engineer in their project');
  throwsPolicy(() => authorize(caller('coordinator'), { action: 'reset_password', user_id: 't-store_keeper', password: pw }, target('store_keeper', ['P2'])), /your projects/,
    'coordinator cannot manage users of other projects');
  throwsPolicy(() => authorize(caller('admin'), { action: 'create', role: 'manager', password: 'short1234' }, null), /at least 10/, 'passwords need 10 characters');
  throwsPolicy(() => authorize(caller('admin'), { action: 'set_active', user_id: 'admin-id', is_active: false }, target('admin', [], 'admin-id')), /yourself/,
    'nobody deactivates themselves');
  allows(() => authorize(caller('admin', []), { action: 'update', user_id: 't-manager', role: 'finance' }, target('manager', [])), 'admin changes any role');
  allows(() => authorize(caller('site_engineer'.replace('site_engineer', 'manager')), { action: 'update', user_id: 'manager-id', full_name: 'New name' },
    target('manager', ['P1'], 'manager-id')), 'a manager edits their own name');
  ok(!assignableRoles('coordinator').includes('finance') && assignableRoles('admin').includes('admin'), 'role picker lists only assignable roles');
  const ar = auditRow('admin-id', { action: 'reset_password', user_id: 'x', password: 'secret-value-1' }, 'x');
  ok(ar.user_id === 'admin-id' && ar.action === 'user_reset_password' && !JSON.stringify(ar).includes('secret-value-1'),
    'audit row names the caller and never contains the password');
  await db.query(`insert into audit_log (user_id, table_name, record_id, action, new_data) values ($1, $2, $3, $4, $5)`,
    [U.admin, ar.table_name, ar.record_id, ar.action, ar.new_data]);
  ok(true, 'the audit row fits the audit_log table');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });

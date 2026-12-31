// Billing on accepted quantities + contractual notice register (migrations 20261231000020 / 20261231000021).
// Proposed IPC lines follow QA-accepted quantities (warn / block / off), W04 quantities per BoQ item, notice deadlines,
// issue / acknowledge / respond / close / time-bar, reminders, EOT claims in the register, access.
//
//   node supabase/tests/billing-notices.test.mjs
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = new PGlite();
const MINE = ['20261231000020_billing_acceptance.sql', '20261231000021_contract_notices.sql'];
const OTHERS = ['20261030000001_mr_flow_enums.sql', '20261030000002_mr_flows.sql', '20261030000004_lookahead.sql'];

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
const near = (a, b, eps = 0.01) => a != null && Math.abs(Number(a) - b) <= eps;
async function as(userId, fn) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', '', false)`, [userId ?? '']);
  await db.exec('set role authenticated');
  try { return await fn(); } finally { await db.exec('reset role'); }
}
const rpc = async (name, p) => (await db.query(`select public.${name}($1::jsonb) as r`, [JSON.stringify(p)])).rows[0].r;
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
async function asAnon(fn) {
  await db.query(`select set_config('request.jwt.claim.sub', '', false), set_config('request.jwt.claim.role', 'anon', false)`);
  await db.exec('set role anon');
  try { return await fn(); } finally { await db.exec('reset role'); }
}
async function expectError(promise, pattern, msg) {
  try { await promise; ok(false, `${msg} (no error raised)`); }
  catch (e) { ok(pattern.test(e.message), `${msg} → "${e.message}"`); }
}
const n = (v) => (v == null ? null : Number(v));


async function main() {
  console.log('Applying migrations…');
  await db.exec(STUBS);
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    try {
      await db.exec(readFileSync(join(root, 'migrations', f), 'utf8'));
    } catch (e) {
      if (MINE.includes(f) || !(OTHERS.includes(f) || f.startsWith('20261231'))) throw new Error(`${f}: ${e.message}`);
      console.log('  SKIPPED (parallel work, failed to apply)', f, '—', e.message);
    }
  }
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);

  const U = {};
  for (const role of ['admin', 'coordinator', 'manager', 'office_engineer', 'site_engineer', 'store_keeper', 'consultant']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  const P = uuid(), BL = uuid(), LV = uuid(), EL = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'APT', 'Apartment 2B+G+4')`, [P]);
    for (const r of Object.keys(U).filter((r) => r !== 'admin' && r !== 'consultant')) await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P, U[r]]);
    await db.query(`insert into blocks (id, project_id, code, name) values ($1, $2, 'A', 'Block A')`, [BL, P]);
    await db.query(`insert into levels (id, project_id, block_id, code, name) values ($1, $2, $3, 'B1', 'Basement 1')`, [LV, P, BL]);
    await db.query(`insert into elements (id, project_id, block_id, level_id, code, element_type) values ($1, $2, $3, $4, 'MAT', 'slab')`, [EL, P, BL, LV]);
  });
  await db.exec(`update app_settings set price_roles = array_append(price_roles, 'office_engineer') where id = 1`);

  console.log('\nImport a schedule in the "BoQ in the schedule" format');
  const amt = (q, r) => String(Math.round(q * r * 1.15 * 100) / 100);
  const T = (uid, wbs, lvl, name, s, f, dur, extra = {}) => ({ uid, guid: `G-${uid}`, id: uid, name, wbs, outline_number: wbs, outline_level: lvl,
    is_summary: false, is_milestone: false, start: s, finish: f, duration_days: dur, ...extra });
  const B = (unit, q, r) => ({ custom: { Text1: unit, Number1: String(q), Number2: String(r), Cost1: amt(q, r) }, cost: Number(amt(q, r)) });
  const junk = { custom: { Number1: '45', Number2: '2', Cost1: '999999' } };      // MSP roll-up on summaries
  const file = {
    source: 'mspdi', file_name: 'apt.xml', file_sha256: 'apt-1',
    header: { name: 'Apartment', start_date: '2026-09-01', minutes_per_day: 480, minutes_per_week: 2880, days_per_month: 26, currency_code: 'ETB', baseline_for_ev: 0 },
    calendars: [{ uid: 1, name: 'Apt calendar (6days work week)', is_base: true,
      week: [0, 1, 2, 3, 4, 5, 6].map((dow) => ({ dow, working: dow !== 0, minutes: dow ? 480 : 0 })), exceptions: [] }],
    project_calendar_uid: 1, warnings: [],
    custom_fields: [{ field_id: 188743731, field_name: 'Text1', alias: 'Unit' }, { field_id: 188743767, field_name: 'Number1', alias: 'Qty' },
      { field_id: 188743768, field_name: 'Number2', alias: 'Rate' }, { field_id: 188743786, field_name: 'Cost1', alias: 'Amount' }],
    tasks: [
      { ...T(1, '1.2', 1, 'SUB STRUCTURE', '2026-09-01', '2026-09-26', 22), is_summary: true, ...junk },
      { ...T(2, '1.2.1', 2, '1. EXCAVATION & EARTHWORK', '2026-09-01', '2026-09-10', 9), is_summary: true, ...junk },
      T(3, '1.2.1.1', 3, 'Bulk excavation in ordinary soil to a depth not exceeding 1500mm from RL.', '2026-09-01', '2026-09-05', 5, B('m³', 850, 180)),
      T(4, '1.2.1.2', 3, 'Site clearing', '2026-09-07', '2026-09-08', 2, B('m2', 1200, 35)),
      { ...T(5, '1.2.2', 2, '4. SUB-STRUCTURAL CONCRETE WORK', '2026-09-09', '2026-09-26', 15), is_summary: true, ...junk },
      { ...T(6, '1.2.2.1', 3, 'Concrete C-25 in…', '2026-09-09', '2026-09-26', 15), is_summary: true, ...junk },
      T(7, '1.2.2.1.1', 4, 'a) In Flat Mat slab', '2026-09-09', '2026-09-15', 6, B('m3', 420, 6500)),
      T(8, '1.2.2.1.2', 4, 'b) In retaining wall', '2026-09-16', '2026-09-26', 10, B('M3', 160, 6800)),
      T(9, '1.2.3', 2, 'Reinforcement bar', '2026-09-09', '2026-09-22', 12, B('Kg', 54000, 120)),
      T(10, '1.2.4', 2, 'Sub-structure complete', '2026-09-26', '2026-09-26', 0, { is_milestone: true }),
    ],
    links: [{ pred_uid: 3, succ_uid: 4, type: 'FS', lag_days: 0 }, { pred_uid: 4, succ_uid: 7, type: 'FS', lag_days: 0 },
      { pred_uid: 7, succ_uid: 8, type: 'FS', lag_days: 0 }, { pred_uid: 4, succ_uid: 9, type: 'SS', lag_days: 0 }, { pred_uid: 8, succ_uid: 10, type: 'FS', lag_days: 0 }],
  };
  const SCH = uuid();
  const ri = await as(U.coordinator, () => rpc('import_schedule', { op_id: uuid(), project_id: P, schedule_id: SCH, schedule: file }));
  ok(ri.added === 10, `schedule imported (${ri.added} tasks)`);
  const cal = await one(`select c.use_public_holidays u, c.name, (select count(*)::int from calendar_exceptions e where e.calendar_id = c.id) x
                         from project_calendars c where project_id = $1 and is_default`, [P]);
  ok(cal.u === true && cal.x === 0 && /6days/.test(cal.name), 'imported calendar without exceptions still uses Ethiopian public holidays');
  ok((await one(`select app.is_working_day($1, '2026-09-11') w`, [P])).w === false, 'Enkutatash is a non-working day on the imported calendar');

  await as(U.coordinator, () => rpc('create_boq_from_schedule', { op_id: uuid(), schedule_id: SCH, unit_field: 'Unit', qty_field: 'Qty',
    rate_field: 'Rate', amount_field: 'Amount', vat_included: true }));
  const task = async (uid) => one(`select * from schedule_tasks where schedule_id = $1 and msp_uid = $2`, [SCH, uid]);
  const exc = await task(3), slab = await task(7);
  const lk = async (t) => (await one(`select boq_item_id from task_boq_links where task_id = $1`, [t.id])).boq_item_id;
  const excB = await lk(exc), slabB = await lk(slab);
  const progress = async (t, b, q, d) => {
    const id = uuid();
    await as(U.site_engineer, () => rpc('report_task_progress', { op_id: uuid(), id, task_id: t.id, status_date: d, qty: [{ boq_item_id: b, qty_to_date: q }] }));
    await as(U.office_engineer, () => rpc('verify_task_progress', { op_id: uuid(), progress_id: id, approve: true }));
  };
  await progress(exc, excB, 300, '2026-10-20');
  await progress(slab, slabB, 100, '2026-10-25');


  await as(U.coordinator, () => rpc('save_client_contract', { op_id: uuid(), project_id: P, contract_no: 'AA/HRE/2026/014', client_name: 'Habesha Real Estate PLC',
    contract_sum: 10493000, retention_pct: 5, wht_pct: 3 }));

  // =====================================================================
  console.log('\nQuality acceptance on the mat slab: 100 m3 reported, 80 accepted, 20 rejected');
  const M = uuid(), A1 = uuid();
  await as(U.site_engineer, () => rpc('save_quality_measurement', { id: M, project_id: P, element_id: EL, boq_item_id: slabB, unit: 'm3', reported_qty: 100 }));
  await as(U.office_engineer, () => rpc('propose_quality_acceptance', { id: A1, measurement_id: M, inspected_qty: 100, accepted_qty: 80, remarks: 'Cold joint at grid C' }));
  const rule = await one(`select app.billing_acceptance_rule($1) r`, [P]);
  ok(rule.r === 'warn', 'default rule is warn');

  console.log('\nIPC 1 (warn): proposed lines follow accepted quantities where QA tracks the item');
  const TD = (await one(`select app.local_date(now())::text d`)).d;
  const IPC1 = uuid();
  // acceptance only proposed (not approved) yet → nothing accepted on the slab
  await as(U.office_engineer, () => rpc('save_client_ipc', { op_id: uuid(), id: IPC1, project_id: P, period_to: TD }));
  let L = async (ipc, b) => one(`select * from client_ipc_lines where ipc_id = $1 and boq_item_id = $2`, [ipc, b]);
  let ls = await L(IPC1, slabB), le = await L(IPC1, excB);
  ok(ls && n(ls.accepted_qty) === 0 && n(ls.cum_qty) === 0, `slab under acceptance, nothing approved yet → proposed 0 (got ${ls?.cum_qty})`);
  ok(le && le.accepted_qty === null && n(le.cum_qty) === 300, 'excavation has no QA measurement → proposed from verified progress (300), as before');
  await as(U.coordinator, () => rpc('decide_quality_acceptance', { id: A1, approve: true }));
  await as(U.office_engineer, () => rpc('save_client_ipc', { op_id: uuid(), id: IPC1, project_id: P, refresh: true }));
  ls = await L(IPC1, slabB);
  ok(n(ls.accepted_qty) === 80 && n(ls.cum_qty) === 80 && n(ls.rejected_qty) === 20 && n(ls.verified_qty) === 100,
    `after approval: reported 100, accepted 80, rejected 20 → proposed 80 (got ${ls.cum_qty})`);
  // claim more than accepted: allowed with warn
  await as(U.office_engineer, () => rpc('save_client_ipc', { op_id: uuid(), id: IPC1, project_id: P, lines: [{ boq_item_id: slabB, cum_qty: 95 }] }));
  ls = await L(IPC1, slabB);
  ok(n(ls.cum_qty) === 95 && n(ls.accepted_qty) === 80 && ls.remeasured, 'warn: a re-measured claim of 95 above the accepted 80 is kept (shown as a warning)');

  console.log('\nRule block');
  await expectError(as(U.office_engineer, () => rpc('set_billing_acceptance_rule', { op_id: uuid(), project_id: P, rule: 'block' })), /not allowed/, 'office engineer cannot change the rule');
  await expectError(as(U.manager, () => rpc('set_billing_acceptance_rule', { op_id: uuid(), project_id: P, rule: 'sometimes' })), /warn, block or off/, 'unknown rule refused');
  await as(U.manager, () => rpc('set_billing_acceptance_rule', { op_id: uuid(), project_id: P, rule: 'block' }));
  le = await L(IPC1, excB); ls = await L(IPC1, slabB);
  ok(n(le.accepted_qty) === 0 && n(le.cum_qty) === 0, `block: excavation without acceptance drops to 0 (got ${le.cum_qty})`);
  ok(n(ls.cum_qty) === 95, 'block: the re-measured slab claim is kept until preparing');
  await expectError(as(U.office_engineer, () => rpc('save_client_ipc', { op_id: uuid(), id: IPC1, project_id: P, prepare: true })),
    /only 80 m3 is accepted/, 'block: preparing a certificate above the accepted quantity is refused');
  await as(U.office_engineer, () => rpc('save_client_ipc', { op_id: uuid(), id: IPC1, project_id: P, lines: [{ boq_item_id: slabB, cum_qty: 80 }], prepare: true }));
  ok((await one(`select status from client_ipcs where id = $1`, [IPC1])).status === 'prepared', 'block: 80 m3 (= accepted) can be prepared');
  ok(near((await one(`select claimed from client_ipcs where id = $1`, [IPC1])).claimed.work_cum, 80 * 6500), 'claimed work = accepted 80 m3 × 6,500');

  console.log('\nOff = as before');
  await as(U.manager, () => rpc('set_billing_acceptance_rule', { op_id: uuid(), project_id: P, rule: 'off' }));
  await as(U.coordinator, () => rpc('decide_client_ipc', { op_id: uuid(), ipc_id: IPC1, action: 'return', comment: 'Re-check with the rule off' }));
  await as(U.office_engineer, () => rpc('save_client_ipc', { op_id: uuid(), id: IPC1, project_id: P, refresh: true }));
  le = await L(IPC1, excB);
  ok(le.accepted_qty === null && n(le.cum_qty) === 300, 'off: lines from verified progress, no accepted column');
  await as(U.manager, () => rpc('set_billing_acceptance_rule', { op_id: uuid(), project_id: P, rule: 'warn' }));

  console.log('\nReported vs accepted vs claimed vs certified vs paid');
  const bq = await as(U.office_engineer, () => all(`select * from billing_quantities($1)`, [P]));
  const qs = bq.find((x) => x.boq_item_id === slabB), qe = bq.find((x) => x.boq_item_id === excB);
  ok(qs && n(qs.reported_qty) === 100 && n(qs.accepted_qty) === 80 && n(qs.rejected_qty) === 20 && qs.under_acceptance === true && qs.claimed_ipc === 1,
    'slab: reported 100, accepted 80, rejected 20, on IPC 1');
  ok(qe && qe.under_acceptance === false && qe.accepted_qty === null && n(qe.reported_qty) === 300, 'excavation: not under acceptance');
  await expectError(as(U.site_engineer, () => all(`select * from billing_quantities($1)`, [P])), /access to prices/, 'site engineer without price access cannot read billing quantities');
  await expectError(as(U.consultant, () => all(`select * from billing_quantities($1)`, [P])), /not assigned|access|denied/i, 'consultant cannot read billing quantities');
  await expectError(asAnon(() => all(`select * from billing_quantities($1)`, [P])), /permission|denied/i, 'anonymous callers cannot run it');

  // =====================================================================
  console.log('\nContractual notice register');
  const today = await one(`select app.local_date(now())::text d`); const T0 = today.d;
  const addD = (d, k) => new Date(Date.parse(d) + k * 86400_000).toISOString().slice(0, 10);
  const N1 = uuid();
  await expectError(as(U.site_engineer, () => rpc('save_contract_notice', { id: N1, project_id: P, title: 'x' })), /not allowed/, 'site engineer cannot open a notice');
  await expectError(as(U.office_engineer, () => rpc('save_contract_notice', { id: N1, project_id: P, notice_type: 'delay', title: '' })), /short title/, 'title required');
  const n1 = await as(U.office_engineer, () => rpc('save_contract_notice', { id: N1, project_id: P, notice_type: 'delay', title: 'Late possession of Block B',
    event_date: addD(T0, -25), discovered_on: addD(T0, -24), recipient: 'MH Engineering (Engineer)' }));
  ok(n1.number === 'NTC-001' && n1.deadline === addD(T0, 4), `NTC-001, deadline 28 days from discovery = ${n1.deadline}`);
  const inb = async (u) => as(u, () => all(`select * from v_my_approvals where entity_type = 'contract_notice'`));
  ok((await inb(U.office_engineer)).some((x) => x.entity_id === N1 && /Issue notice by/.test(x.title)), 'owner reminded in the inbox: issue within the week');
  await expectError(as(U.office_engineer, () => rpc('save_contract_notice', { id: uuid(), project_id: P, notice_type: 'delay', title: 'Later', event_date: addD(T0, 10) })),
    /future/, 'event date in the future refused');
  await as(U.coordinator, () => rpc('save_notice_periods', { op_id: uuid(), project_id: P, periods: [{ notice_type: 'delay', notice_days: 21, response_days: 10 }] }));
  ok((await one(`select deadline::text d from contract_notices where id = $1`, [N1])).d === addD(T0, -3), 'a shorter notice period moves the draft deadline (now overdue)');
  ok((await one(`select is_overdue, days_left from v_contract_notices where id = $1`, [N1])).is_overdue === true, 'register flags it overdue');
  ok((await inb(U.coordinator)).some((x) => x.entity_id === N1 && /Notice overdue/.test(x.title) && x.is_urgent), 'coordinator sees the overdue notice, urgent');
  const iss = await as(U.office_engineer, () => rpc('contract_notice_action', { notice_id: N1, action: 'issue', reference: 'LTR/APT/044', delivery_method: 'letter', signatory: 'Project manager' }));
  ok(iss.status === 'issued' && iss.issued_late === true, 'issued late — recorded as late');
  const r1 = await one(`select * from contract_notices where id = $1`, [N1]);
  ok(r1.response_due && String(r1.response_due).length > 0 && r1.reference === 'LTR/APT/044', 'response due set from the response period');
  await expectError(as(U.office_engineer, () => rpc('save_contract_notice', { id: N1, project_id: P, notice_type: 'delay', title: 'Edited' })), /no longer be edited/, 'an issued notice is locked');
  await as(U.office_engineer, () => rpc('contract_notice_action', { notice_id: N1, action: 'acknowledge' }));
  await as(U.office_engineer, () => rpc('contract_notice_action', { notice_id: N1, action: 'respond', response_ref: 'MH/APT/090', note: 'Possession given 5 Jan' }));
  await expectError(as(U.office_engineer, () => rpc('contract_notice_action', { notice_id: N1, action: 'close' })), /why/, 'closing needs a reason');
  await as(U.office_engineer, () => rpc('contract_notice_action', { notice_id: N1, action: 'close', reason: 'Settled by EOT' }));
  ok((await one(`select status from contract_notices where id = $1`, [N1])).status === 'closed', 'issued → acknowledged → responded → closed');

  const N2 = uuid();
  await as(U.office_engineer, () => rpc('save_contract_notice', { id: N2, project_id: P, notice_type: 'claim', title: 'Claim for standing time', event_date: addD(T0, -2) }));
  await expectError(as(U.office_engineer, () => rpc('contract_notice_action', { notice_id: N2, action: 'issue' })), /coordinator or manager/, 'a claim notice is issued by the coordinator or manager');
  await expectError(as(U.office_engineer, () => rpc('contract_notice_action', { notice_id: N2, action: 'time_bar', reason: 'Missed' })), /not allowed/, 'office engineer cannot time-bar');
  await as(U.manager, () => rpc('contract_notice_action', { notice_id: N2, action: 'time_bar', reason: 'Deadline missed, no grounds' }));
  ok((await one(`select status from contract_notices where id = $1`, [N2])).status === 'time_barred', 'manager marks a notice time-barred');
  await as(U.manager, () => rpc('contract_notice_action', { notice_id: N2, action: 'reopen', reason: 'New evidence' }));
  ok((await one(`select status from contract_notices where id = $1`, [N2])).status === 'draft', 'reopened to draft');

  console.log('\nIncoming notice: we must respond');
  const N3 = uuid();
  const n3 = await as(U.office_engineer, () => rpc('save_contract_notice', { id: N3, project_id: P, notice_type: 'defects', direction: 'incoming',
    title: 'Engineer: cracks in retaining wall', sender: 'MH Engineering', issued_on: addD(T0, -13) }));
  ok(n3.status === 'issued' && n3.response_due === addD(T0, 1), `recorded as received, response due ${n3.response_due}`);
  ok((await inb(U.office_engineer)).some((x) => x.entity_id === N3 && /Respond to defects notice/.test(x.title)), 'inbox: respond to the defects notice');
  const rem = await one(`select app.notice_reminders() n`);
  ok(n(rem.n) >= 1, `daily reminders sent (${rem.n})`);
  ok(n((await one(`select app.notice_reminders() n`)).n) === 0, 'reminders go out once a day');

  console.log('\nEOT claims appear in the register');
  const E = uuid();
  await as(U.office_engineer, () => rpc('save_eot_claim', { id: E, project_id: P, title: 'Late lift-pit drawings', cause: 'late_information', event_from: addD(T0, -20) }));
  let en = await one(`select * from contract_notices where eot_claim_id = $1`, [E]);
  ok(en && en.notice_type === 'eot' && en.status === 'draft' && String(en.deadline) !== '', `EOT-001 is in the register as ${en?.number} (draft)`);
  await expectError(as(U.office_engineer, () => rpc('contract_notice_action', { notice_id: en.id, action: 'issue' })), /EOT claim/, 'its notice is sent from the claim');
  await as(U.coordinator, () => rpc('decide_eot_claim', { claim_id: E, action: 'send_notice', notice_ref: 'LTR/APT/050' }));
  en = await one(`select * from contract_notices where eot_claim_id = $1`, [E]);
  ok(en.status === 'issued' && en.reference === 'LTR/APT/050' && en.issued_late === false, 'sending the EOT notice issues it in the register');
  ok(!(await inb(U.coordinator)).some((x) => x.entity_id === en.id), 'EOT notices are not duplicated in the inbox (the claim has its own item)');

  console.log('\nAccess');
  ok((await as(U.site_engineer, () => all(`select * from v_contract_notices where project_id = $1`, [P]))).length >= 4, 'project members read the register');
  ok((await as(U.consultant, () => all(`select * from contract_notices`))).length === 0, 'consultant reads no notices');
  await as(U.office_engineer, () => db.query(`update contract_notices set status = 'closed' where id = $1`, [N3])).catch(() => null);
  ok((await one(`select status from contract_notices where id = $1`, [N3])).status === 'issued', 'no direct writes (status unchanged)');
  await expectError(asAnon(() => rpc('save_contract_notice', { id: uuid(), project_id: P, title: 'x' })), /permission|denied/i, 'anonymous callers cannot save notices');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });

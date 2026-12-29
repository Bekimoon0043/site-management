// Monthly progress report + price adjustment test (migrations 20261223000030_monthly_reports.sql,
// 20261223000031_price_adjustment.sql): figures assembled from schedule / diaries / HSE / quality / RFIs, snapshot,
// draft → submitted → issued workflow, money part for price roles only, client publication, inbox items;
// index series and values, contract formula, IPC adjustment with threshold / lag / provisional indices.
//
//   node supabase/tests/reports-pa.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
const near = (a, b, eps = 0.01) => a != null && Math.abs(Number(a) - b) <= eps;
async function as(userId, fn) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', '', false)`, [userId ?? '']);
  await db.exec('set role authenticated');
  try { return await fn(); } finally { await db.exec('reset role'); }
}
const rpc = async (name, p) => (await db.query(`select public.${name}($1::jsonb) as r`, [JSON.stringify(p)])).rows[0].r;
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
async function expectError(promise, pattern, msg) {
  try { await promise; ok(false, `${msg} (no error raised)`); }
  catch (e) { ok(pattern.test(e.message), `${msg} → "${e.message}"`); }
}
const n = (v) => (v == null ? null : Number(v));

async function main() {
  console.log('Applying migrations…');
  await db.exec(STUBS);
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    try { await db.exec(readFileSync(join(root, 'migrations', f), 'utf8')); }
    catch (e) { throw new Error(`${f}: ${e.message}`); }
  }
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);

  const U = {};
  for (const role of ['admin', 'coordinator', 'manager', 'office_engineer', 'site_engineer', 'store_keeper', 'client']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  const P = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'APT', 'Apartment 2B+G+4')`, [P]);
    for (const r of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members values ($1, $2)`, [P, U[r]]);
  });

  // ---- schedule with BoQ, approved baseline, verified progress in October -----------------------------
  const amt = (q, r) => String(Math.round(q * r * 1.15 * 100) / 100);
  const T = (uid, wbs, lvl, name, s, f, dur, extra = {}) => ({ uid, guid: `G-${uid}`, id: uid, name, wbs, outline_number: wbs, outline_level: lvl,
    is_summary: false, is_milestone: false, start: s, finish: f, duration_days: dur, ...extra });
  const B = (unit, q, r) => ({ custom: { Text1: unit, Number1: String(q), Number2: String(r), Cost1: amt(q, r) }, cost: Number(amt(q, r)) });
  const file = {
    source: 'mspdi', file_name: 'apt.xml', file_sha256: 'apt-mpr',
    header: { name: 'Apartment', start_date: '2026-09-01', minutes_per_day: 480, minutes_per_week: 2880, days_per_month: 26, currency_code: 'ETB', baseline_for_ev: 0 },
    calendars: [{ uid: 1, name: 'Standard (6 days)', is_base: true,
      week: [0, 1, 2, 3, 4, 5, 6].map((dow) => ({ dow, working: dow !== 0, minutes: dow ? 480 : 0 })), exceptions: [] }],
    project_calendar_uid: 1, warnings: [],
    custom_fields: [{ field_id: 188743731, field_name: 'Text1', alias: 'Unit' }, { field_id: 188743767, field_name: 'Number1', alias: 'Qty' },
      { field_id: 188743768, field_name: 'Number2', alias: 'Rate' }, { field_id: 188743786, field_name: 'Cost1', alias: 'Amount' }],
    tasks: [
      { ...T(1, '1', 1, 'SUB STRUCTURE', '2026-09-01', '2026-11-28', 75), is_summary: true },
      T(2, '1.1', 2, 'Bulk excavation', '2026-09-01', '2026-10-31', 52, B('m3', 850, 180)),
      T(3, '1.2', 2, 'Mat slab concrete', '2026-10-01', '2026-11-20', 44, B('m3', 420, 6500)),
      T(4, '1.3', 2, 'Retaining wall', '2026-11-02', '2026-11-28', 23, B('m3', 160, 6800)),
      T(5, '1.4', 2, 'Sub-structure complete', '2026-11-28', '2026-11-28', 0, { is_milestone: true }),
    ],
    links: [{ pred_uid: 2, succ_uid: 4, type: 'FS', lag_days: 0 }, { pred_uid: 4, succ_uid: 5, type: 'FS', lag_days: 0 }],
  };
  const SCH = uuid();
  await as(U.coordinator, () => rpc('import_schedule', { op_id: uuid(), project_id: P, schedule_id: SCH, schedule: file }));
  await as(U.coordinator, () => rpc('create_boq_from_schedule', { op_id: uuid(), schedule_id: SCH, unit_field: 'Unit', qty_field: 'Qty',
    rate_field: 'Rate', amount_field: 'Amount', vat_included: true }));
  const BL = uuid();
  await as(U.coordinator, () => rpc('set_baseline', { op_id: uuid(), id: BL, schedule_id: SCH, source: 'current_plan', cost_source: 'value' }));
  await as(U.manager, () => rpc('approve_baseline', { op_id: uuid(), baseline_id: BL, approve: true }));
  const task = async (uid) => one(`select * from schedule_tasks where schedule_id = $1 and msp_uid = $2`, [SCH, uid]);
  const exc = await task(2), slab = await task(3);
  const lk = async (t) => (await one(`select boq_item_id from task_boq_links where task_id = $1`, [t.id])).boq_item_id;
  const excB = await lk(exc), slabB = await lk(slab);
  const progress = async (t, b, q, d) => {
    const id = uuid();
    await as(U.site_engineer, () => rpc('report_task_progress', { op_id: uuid(), id, task_id: t.id, status_date: d, qty: [{ boq_item_id: b, qty_to_date: q }],
      actual_start: t.planned_start }));
    await as(U.office_engineer, () => rpc('verify_task_progress', { op_id: uuid(), progress_id: id, approve: true }));
  };
  await progress(exc, excB, 300, '2026-10-20');
  await progress(slab, slabB, 100, '2026-10-25');

  // ---- site records in October (inserted directly) -----------------------------------------------------
  const D1 = uuid(), D2 = uuid();
  await db.query(`insert into site_diaries (id, project_id, number, diary_date, created_by, status, weather_am, rain_hours) values
    ($1, $3, 'APT-DY-1', '2026-10-05', $4, 'draft', 'sunny', null), ($2, $3, 'APT-DY-2', '2026-10-06', $4, 'draft', 'rain', 3)`, [D1, D2, P, U.site_engineer]);
  await db.query(`insert into diary_labour (id, diary_id, project_id, trade_name, headcount) values
    (gen_random_uuid(), $1, $3, 'Mason', 10), (gen_random_uuid(), $1, $3, 'Labourer', 20), (gen_random_uuid(), $2, $3, 'Mason', 12)`, [D1, D2, P]);
  await db.query(`insert into diary_delays (id, diary_id, project_id, cause, hours_lost) values (gen_random_uuid(), $1, $2, 'rain', 4)`, [D2, P]);
  await db.query(`insert into diary_equipment (id, diary_id, project_id, equipment, hours_worked) values (gen_random_uuid(), $1, $2, 'Mixer 750 L', 6)`, [D1, P]);
  await db.query(`insert into hse_incidents (id, project_id, number, kind, occurred_at, description, reported_by) values
    (gen_random_uuid(), $1, 'APT-HSE-001', 'near_miss', '2026-10-10 09:00+03', 'Unsecured plank', $2)`, [P, U.site_engineer]);
  await db.query(`insert into toolbox_talks (id, project_id, number, held_on, topic, attendees_count, created_by) values
    (gen_random_uuid(), $1, 'APT-TBT-001', '2026-10-12', 'Working at height', 25, $2)`, [P, U.site_engineer]);
  await db.query(`insert into snags (id, project_id, number, title, severity, raised_by, created_at) values
    (gen_random_uuid(), $1, 'APT-SN-001', 'Honeycombing on slab edge', 'high', $2, '2026-10-08 10:00+03')`, [P, U.site_engineer]);
  await db.query(`insert into rfis (id, project_id, number, subject, description, raised_on, created_by) values
    (gen_random_uuid(), $1, 'RFI-001', 'Slab level at lift pit', 'Confirm level', '2026-10-03', $2)`, [P, U.office_engineer]);
  await db.query(`insert into risks (id, project_id, number, title, likelihood, impact, created_by) values
    (gen_random_uuid(), $1, 'R-001', 'Cement shortage in the rainy season', 4, 4, $2)`, [P, U.coordinator]);

  // =====================================================================
  console.log('\nMonthly progress report');
  const R = uuid();
  await expectError(as(U.site_engineer, () => rpc('save_monthly_report', { op_id: uuid(), id: uuid(), project_id: P, month: '2026-10-01' })),
    /not allowed/, 'site engineer cannot prepare the monthly report');
  await expectError(as(U.office_engineer, () => rpc('save_monthly_report', { op_id: uuid(), id: uuid(), project_id: P, month: '2099-01-01' })),
    /not started/, 'no report for a future month');
  const s1 = await as(U.office_engineer, () => rpc('save_monthly_report', { op_id: uuid(), id: R, project_id: P, month: '2026-10-17' }));
  ok(s1.number === 'MPR-2026-10' && s1.status === 'draft', `office engineer drafts ${s1.number}`);
  const d = (await one(`select data from monthly_reports where id = $1`, [R])).data;
  ok(d.period.from === '2026-10-01' && d.period.to === '2026-10-31' && d.period.next_from === '2026-11-01', 'period is the calendar month, next month follows');
  ok(d.progress?.has_baseline && n(d.progress.pct_earned) > 0 && n(d.progress.pct_planned) > 0,
    `progress planned ${d.progress?.pct_planned} % vs earned ${d.progress?.pct_earned} % from the approved baseline`);
  ok(d.s_curve.length >= 3 && d.s_curve.some((x) => x.earned != null) && d.s_curve.some((x) => x.earned == null), `S-curve ${d.s_curve.length} months, earned up to October only`);
  ok(d.activities.in_progress.length === 2 && d.activities.next_month.some((x) => x.name === 'Retaining wall'),
    'two activities in progress; the retaining wall starts next month');
  ok(n(d.manpower.man_days) === 42 && n(d.manpower.peak) === 30 && d.manpower.by_trade[0].trade === 'Mason' && n(d.manpower.by_trade[0].man_days) === 22 && n(d.manpower.diary_days) === 2,
    `manpower 42 man-days, peak 30 (${JSON.stringify(d.manpower.by_trade)})`);
  ok(d.equipment.diary.length === 1 && n(d.equipment.diary[0].hours_worked) === 6, 'equipment from the diary');
  ok(n(d.weather.rain_days) === 1 && n(d.weather.rain_hours) === 3 && n(d.weather.hours_lost_by_cause.rain) === 4 && n(d.weather.working_days) > 20,
    `weather: 1 rain day, 4 h lost to rain, ${d.weather.working_days} working days`);
  ok(n(d.safety.incidents) === 1 && n(d.safety.by_kind.near_miss) === 1 && n(d.safety.toolbox_talks) === 1 && n(d.safety.toolbox_attendees) === 25,
    'safety: one near miss, one toolbox talk with 25 people');
  ok(n(d.quality.snags_raised) === 1 && n(d.quality.snags_open_by_severity.high) === 1, 'quality: one high snag raised and open');
  ok(n(d.admin.rfis_raised) === 1 && n(d.admin.rfis_open) === 1 && d.admin.risks[0].number === 'R-001' && n(d.admin.risks[0].score) === 16,
    'contract admin: RFI open, top risk scored 16');
  ok((await one(`select count(*)::int c from monthly_report_money where report_id = $1`, [R])).c === 0, 'no money part: the office engineer cannot see prices');
  await expectError(as(U.office_engineer, () => rpc('save_monthly_report', { op_id: uuid(), id: uuid(), project_id: P, month: '2026-10-01' })),
    /already exists/, 'one report per month');
  await expectError(as(U.office_engineer, () => rpc('save_monthly_report', { op_id: uuid(), id: R, project_id: P, photo_ids: [uuid()] })),
    /not a photo of this project/, 'only photos of this project can be picked');
  const PH = uuid();
  await db.query(`insert into attachments (id, project_id, entity_type, entity_id, kind, storage_path, mime_type, created_by)
    values ($1, $2, 'site', $2, 'photo', $3, 'image/jpeg', $4)`, [PH, P, `${P}/site/x.jpg`, U.site_engineer]);
  await as(U.office_engineer, () => rpc('save_monthly_report', { op_id: uuid(), id: R, project_id: P, photo_ids: [PH] }));
  await expectError(as(U.office_engineer, () => rpc('decide_monthly_report', { op_id: uuid(), id: R, action: 'submit' })),
    /executive summary/, 'submitting needs the executive summary');
  await as(U.office_engineer, () => rpc('save_monthly_report', { op_id: uuid(), id: R, project_id: P, summary: 'Excavation 35 % done; mat slab started.',
    issues: 'Rain on 6 Oct.' }));
  await as(U.office_engineer, () => rpc('decide_monthly_report', { op_id: uuid(), id: R, action: 'submit' }));
  const inbox = await as(U.manager, () => all(`select * from v_my_approvals where entity_id = $1`, [R]));
  ok(inbox.length === 1 && /Issue the monthly progress report October 2026/.test(inbox[0].title), `manager inbox: "${inbox[0]?.title}"`);
  await expectError(as(U.office_engineer, () => rpc('save_monthly_report', { op_id: uuid(), id: R, project_id: P, summary: 'x' })), /submitted/,
    'a submitted report is frozen');
  await expectError(as(U.office_engineer, () => rpc('decide_monthly_report', { op_id: uuid(), id: R, action: 'issue' })), /not allowed/,
    'the office engineer cannot issue');
  await expectError(as(U.manager, () => rpc('decide_monthly_report', { op_id: uuid(), id: R, action: 'return' })), /what needs changing/, 'return needs a comment');
  await as(U.manager, () => rpc('decide_monthly_report', { op_id: uuid(), id: R, action: 'return', comment: 'Add the concrete pour photos' }));
  const back = await as(U.office_engineer, () => all(`select * from v_my_approvals where entity_id = $1`, [R]));
  ok(back.length === 1 && /Correct the monthly report/.test(back[0].title), 'returned report is in the preparer inbox');
  await as(U.office_engineer, () => rpc('decide_monthly_report', { op_id: uuid(), id: R, action: 'submit' }));
  const is = await as(U.manager, () => rpc('decide_monthly_report', { op_id: uuid(), id: R, action: 'issue' }));
  ok(is.status === 'issued', 'manager issues the report');
  const money = await as(U.manager, () => one(`select data from monthly_report_money where report_id = $1`, [R]));
  ok(money && n(money.data.evm.bac) > 0 && Array.isArray(money.data.ipcs), 'money part added at issue by the manager (price role)');
  ok((await as(U.office_engineer, () => one(`select count(*)::int c from monthly_report_money`))).c === 0, 'office engineer cannot read the money part');
  ok((await as(U.site_engineer, () => one(`select count(*)::int c from monthly_reports`))).c === 1, 'project members read the issued report');
  ok((await as(U.client, () => one(`select count(*)::int c from monthly_reports`))).c === 0, 'client does not see an unpublished report');
  await expectError(as(U.manager, () => rpc('decide_monthly_report', { op_id: uuid(), id: R, action: 'reopen' })), /why/, 'reopening needs a reason');
  await as(U.manager, () => rpc('decide_monthly_report', { op_id: uuid(), id: R, action: 'reopen', comment: 'Publish to the client' }));
  await as(U.manager, () => rpc('save_monthly_report', { op_id: uuid(), id: R, project_id: P, publish_to_client: true }));
  await as(U.manager, () => rpc('decide_monthly_report', { op_id: uuid(), id: R, action: 'submit' }));
  const is2 = await as(U.manager, () => rpc('decide_monthly_report', { op_id: uuid(), id: R, action: 'issue' }));
  ok(is2.revision === 1, 'reissued as revision 1');
  ok((await as(U.client, () => one(`select count(*)::int c from monthly_reports`))).c === 1, 'client reads the published report');
  ok((await as(U.client, () => one(`select count(*)::int c from monthly_report_money`))).c === 0, 'client never reads the money part');
  await expectError(as(U.client, () => rpc('save_monthly_report', { op_id: uuid(), id: uuid(), project_id: P, month: '2026-09-01' })), /not allowed/,
    'client cannot prepare reports');

  // =====================================================================
  console.log('\nPrice adjustment');
  const sum = n((await one(`select sum(b.quantity * r.rate) s from boq_items b join boq_rates r on r.boq_item_id = b.id where b.project_id = $1`, [P])).s);
  await as(U.coordinator, () => rpc('save_client_contract', { op_id: uuid(), project_id: P, contract_sum: sum, retention_pct: 5, wht_pct: 3 }));
  const ser = async (code) => (await one(`select id from price_index_series where code = $1`, [code])).id;
  const LAB = await ser('ET-LABOUR'), CEM = await ser('ET-CEMENT');
  await expectError(as(U.site_engineer, () => rpc('save_price_index_values', { op_id: uuid(), series_id: LAB, values: [{ month: '2026-08-01', value: 100 }] })),
    /not allowed/, 'site engineer cannot enter indices');
  await as(U.coordinator, () => rpc('save_price_index_values', { op_id: uuid(), series_id: LAB, values: [
    { month: '2026-08-01', value: 100, source_ref: 'CSA bulletin Aug 2026' }, { month: '2026-10-01', value: 110 }] }));
  await as(U.coordinator, () => rpc('save_price_index_values', { op_id: uuid(), series_id: CEM, values: [{ month: '2026-08-01', value: 200 }, { month: '2026-10-01', value: 230 }] }));
  await expectError(as(U.coordinator, () => rpc('save_price_index_values', { op_id: uuid(), series_id: LAB, values: [{ month: '2099-01-01', value: 1 }] })),
    /future/, 'no indices for future months');
  ok((await as(U.client, () => one(`select count(*)::int c from price_index_values`))).c === 0, 'client cannot read indices');
  ok((await as(U.site_engineer, () => one(`select count(*)::int c from price_index_values`))).c === 4, 'staff can read the published indices');
  const terms = [{ series_id: LAB, weight: 0.35 }, { series_id: CEM, weight: 0.5 }];
  await expectError(as(U.coordinator, () => rpc('save_pa_formula', { op_id: uuid(), project_id: P, fixed_part: 0.2, base_month: '2026-08-01', terms })),
    /add up to 1/, 'fixed part + weights must be 1');
  await expectError(as(U.coordinator, () => rpc('save_pa_formula', { op_id: uuid(), project_id: P, fixed_part: 0.15, base_month: '2026-07-01', terms })),
    /base month/, 'base indices must exist');
  await expectError(as(U.office_engineer, () => rpc('save_pa_formula', { op_id: uuid(), project_id: P, fixed_part: 0.15, base_month: '2026-08-01', terms })),
    /not allowed|prices/, 'office engineer cannot set the formula');
  await as(U.coordinator, () => rpc('save_pa_formula', { op_id: uuid(), project_id: P, fixed_part: 0.15, base_month: '2026-08-01', terms }));
  ok((await as(U.office_engineer, () => one(`select count(*)::int c from pa_formulas`))).c === 0, 'formula is price data');

  await db.exec(`update app_settings set price_roles = array_append(price_roles, 'office_engineer') where id = 1`);
  const IPC = uuid();
  await as(U.office_engineer, () => rpc('save_client_ipc', { op_id: uuid(), id: IPC, project_id: P, period_to: '2026-10-31' }));
  const c1 = await as(U.office_engineer, () => rpc('calc_price_adjustment', { op_id: uuid(), ipc_id: IPC }));
  ok(near(c1.work_value, 704000) && near(c1.pn, 1.11, 0.000001) && near(c1.factor, 0.11, 0.000001) && near(c1.adjustment_this, 77440) && !c1.provisional,
    `W 704,000 × (0.15 + 0.35×110/100 + 0.5×230/200 − 1 = 0.11) = ${c1.adjustment_this}`);
  ok((await one(`select price_adjustment pa from client_ipcs where id = $1`, [IPC])).pa == 0, 'calculating alone does not change the IPC');
  const a1 = await as(U.office_engineer, () => rpc('calc_price_adjustment', { op_id: uuid(), ipc_id: IPC, apply: true }));
  const ipc = await one(`select price_adjustment, pa_detail, claimed from client_ipcs where id = $1`, [IPC]);
  ok(near(ipc.price_adjustment, 77440) && near(ipc.claimed.price_adjustment, 77440) && ipc.pa_detail.terms.length === 2 && near(a1.cumulative, 77440),
    'applied: IPC price adjustment and totals updated, working stored');
  await as(U.coordinator, () => rpc('save_pa_formula', { op_id: uuid(), project_id: P, fixed_part: 0.15, base_month: '2026-08-01', terms, threshold_pct: 5 }));
  const c2 = await as(U.office_engineer, () => rpc('calc_price_adjustment', { op_id: uuid(), ipc_id: IPC }));
  ok(near(c2.factor_applied, 0.06, 0.000001) && near(c2.adjustment_this, 42240), `5 % threshold (excess): only 6 % paid = ${c2.adjustment_this}`);
  await as(U.coordinator, () => rpc('save_pa_formula', { op_id: uuid(), project_id: P, fixed_part: 0.15, base_month: '2026-08-01', terms, threshold_pct: 15, threshold_mode: 'full' }));
  ok(near((await as(U.office_engineer, () => rpc('calc_price_adjustment', { op_id: uuid(), ipc_id: IPC }))).adjustment_this, 0), 'below a 15 % threshold nothing is paid');
  await as(U.coordinator, () => rpc('save_pa_formula', { op_id: uuid(), project_id: P, fixed_part: 0.15, base_month: '2026-08-01', terms, lag_months: 1 }));
  const c3 = await as(U.office_engineer, () => rpc('calc_price_adjustment', { op_id: uuid(), ipc_id: IPC }));
  ok(c3.valuation_month === '2026-09-01' && c3.provisional && near(c3.factor, 0, 0.000001),
    'one-month lag: September index not published, August used and the result marked provisional');
  await as(U.office_engineer, () => rpc('save_client_ipc', { op_id: uuid(), id: IPC, project_id: P, prepare: true }));
  await expectError(as(U.office_engineer, () => rpc('calc_price_adjustment', { op_id: uuid(), ipc_id: IPC, apply: true })), /return it to draft/,
    'a prepared IPC is not changed');
  await expectError(as(U.coordinator, () => rpc('save_price_index_values', { op_id: uuid(), series_id: LAB, values: [{ month: '2026-10-01', value: null }] })),
    /not allowed/, 'only the admin deletes an index value');
  await as(U.admin, () => rpc('save_price_index_values', { op_id: uuid(), series_id: LAB, values: [{ month: '2026-10-01', value: null }] }));
  ok((await one(`select count(*)::int c from price_index_values where series_id = $1`, [LAB])).c === 1, 'admin deleted the October labour index');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });

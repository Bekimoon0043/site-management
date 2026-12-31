// Plant & equipment test (migration 20261230000050_plant_equipment.sql, spec M18): hire agreements and invoice matching
// (minimum hours, idle / breakdown terms, mobilisation, review routing, no self-review), fuel issues and consumption flags,
// service plan / overdue / service hold and release, bookings with conflict checks, cost posting to cost control
// (own rate × hours, hire spread by hours, fuel × price), no double posting, frozen logs, reversal, and access.
//
//   node supabase/tests/plant.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';

const MINE = '20261230000050';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = new PGlite();
const STUBS = readFileSync(join(root, 'tests', 'run.mjs'), 'utf8').match(/const STUBS = `([\s\S]*?)`;/)[1];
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
  try { return await fn(); } finally { await db.exec('reset role'); }
}
const rpcOp = async (name, p, op = uuid()) => (await db.query(`select public.${name}($1::jsonb) as r`, [JSON.stringify({ op_id: op, ...p })])).rows[0].r;
const rpc = (name, p) => rpcOp(name, p);
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
async function expectError(promise, pattern, msg) {
  try { await promise; ok(false, `${msg} (no error raised)`); }
  catch (e) { ok(pattern.test(e.message), `${msg} → "${e.message}"`); }
}
const day = (d) => new Date(Date.now() + 3 * 3600e3 + d * 86400e3).toISOString().slice(0, 10);
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.02;

async function main() {
  console.log('Applying migrations…');
  await db.exec(STUBS);
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    try { await db.exec(readFileSync(join(root, 'migrations', f), 'utf8')); }
    catch (e) {
      if (f.startsWith(MINE) || f < '20261230') throw new Error(`${f}: ${e.message}`);
      console.log('  SKIPPED (other module, failed to apply)', f, '—', e.message);
    }
  }
  const mine = readdirSync(join(root, 'migrations')).find((f) => f.startsWith(MINE));
  await db.exec(readFileSync(join(root, 'migrations', mine), 'utf8'));   // re-runnable
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);
  ok(true, 'migrations applied, plant migration re-runs cleanly');

  const U = {};
  for (const role of ['admin', 'coordinator', 'manager', 'office_engineer', 'site_engineer', 'store_keeper', 'finance', 'consultant']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  const P = uuid(), S = uuid(), TA = uuid(), TB = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'PLT', 'Plant test')`, [P]);
    for (const r of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members values ($1, $2)`, [P, U[r]]);
  });
  await db.query(`insert into schedules (id, project_id, code, name) values ($1, $2, 'MASTER', 'Programme')`, [S, P]);
  await db.query(`insert into schedule_tasks (id, project_id, schedule_id, msp_uid, msp_id, wbs, outline_level, sort_order, name, is_summary, planned_start, planned_finish)
    values ($1,$3,$4,1,1,'1',1,1,'Excavation',false,$5,$6), ($2,$3,$4,2,2,'2',1,2,'Backfill',false,$5,$6)`, [TA, TB, P, S, day(-30), day(30)]);

  // =====================================================================
  console.log('\nRegister, rates, hire agreement');
  const EX = uuid(), GEN = uuid();
  await as(U.site_engineer, () => rpc('save_plant', { id: EX, project_id: P, code: 'EX-01', name: 'CAT 320 excavator', category: 'excavator', ownership: 'hired', supplier: 'Abay Rental', last_meter: 1000 }));
  await as(U.site_engineer, () => rpc('save_plant', { id: GEN, project_id: P, code: 'GEN-01', name: 'Generator 100 kVA', category: 'generator', ownership: 'owned', last_meter: 240 }));
  await as(U.site_engineer, () => rpc('set_plant_details', { plant_id: GEN, asset_tag: 'LC-GEN-07', service_interval_hours: 250, last_service_meter: 0, fuel_norm_lph: 4 }));
  ok((await one(`select asset_tag, service_interval_hours from plant_items where id = $1`, [GEN])).asset_tag === 'LC-GEN-07', 'service plan and asset tag saved');

  await expectError(as(U.site_engineer, () => rpc('set_plant_rate', { plant_id: GEN, rate_per_hour: 500, valid_from: day(-30) })), /not allowed/, 'site engineer cannot set plant rates');
  await as(U.coordinator, () => rpc('set_plant_rate', { plant_id: GEN, rate_per_hour: 500, valid_from: day(-30) }));
  await expectError(as(U.coordinator, () => rpc('set_plant_rate', { plant_id: EX, rate_per_hour: 500 })), /hire agreement/, 'hired machine has no internal rate');
  ok((await as(U.site_engineer, () => one(`select count(*)::int n from plant_rates`))).n === 0, 'site engineer cannot read plant rates');
  ok((await as(U.coordinator, () => one(`select count(*)::int n from plant_rates`))).n === 1, 'coordinator reads plant rates');

  const AG = uuid();
  await expectError(as(U.coordinator, () => rpc('save_hire_agreement', { id: uuid(), plant_id: GEN, rate_basis: 'hour', rate: 1, start_date: day(-30) })), /own machine/, 'own machine cannot get a hire agreement');
  await as(U.coordinator, () => rpc('save_hire_agreement', { id: AG, plant_id: EX, rate_basis: 'hour', rate: 1500, min_hours_per_day: 8, idle_chargeable: true,
    breakdown_chargeable: false, mob_charge: 20000, start_date: day(-10), reference: 'AR-2026-14' }));
  await expectError(as(U.coordinator, () => rpc('save_hire_agreement', { id: uuid(), plant_id: EX, rate_basis: 'day', rate: 10000, start_date: day(-10) })), /already has an active/, 'one active hire agreement per machine');
  ok((await one(`select supplier_name from plant_hire_agreements where id = $1`, [AG])).supplier_name === 'Abay Rental', 'supplier taken from the register');

  // =====================================================================
  console.log('\nDaily logs, tasks and fuel');
  const log = (u, p) => as(u, () => rpc('log_plant', { id: uuid(), ...p }));
  await log(U.site_engineer, { plant_id: EX, log_date: day(-5), meter_start: 1000, meter_end: 1009, hours_idle: 1, fuel_litres: 100, work_done: 'Bulk dig' });
  await log(U.site_engineer, { plant_id: EX, log_date: day(-4), meter_start: 1009, meter_end: 1014 });
  await log(U.site_engineer, { plant_id: EX, log_date: day(-3), meter_start: 1014, meter_end: 1014, hours_worked: 0, hours_breakdown: 8, status: 'breakdown', breakdown_note: 'Hydraulic hose burst' });
  await log(U.site_engineer, { plant_id: EX, log_date: day(-2), meter_start: 1014, meter_end: 1022 });
  ok((await one(`select status from plant_items where id = $1`, [EX])).status === 'active', 'excavator active again after the breakdown day');
  const exLogs = await all(`select id, log_date from plant_logs where plant_id = $1 order by log_date`, [EX]);
  for (const l of exLogs) {
    const t = l.log_date.toISOString?.().slice(0, 10) ?? String(l.log_date);
    const task = t === day(-2) ? TB : t === day(-3) ? null : TA;
    if (task) await as(U.site_engineer, () => rpc('set_plant_log_task', { log_id: l.id, task_id: task }));
  }
  await expectError(as(U.site_engineer, () => rpc('set_plant_log_task', { log_id: exLogs[0].id, task_id: uuid() })), /not in this project/, 'task must be in the project schedule');

  await log(U.store_keeper, { plant_id: GEN, log_date: day(-3), meter_start: 240, meter_end: 248 });
  await log(U.store_keeper, { plant_id: GEN, log_date: day(-2), meter_start: 248, meter_end: 248, hours_worked: 0, hours_idle: 8, status: 'idle', idle_reason: 'Standby' });
  const genLog3 = await one(`select id from plant_logs where plant_id = $1 and log_date = $2`, [GEN, day(-3)]);
  await as(U.store_keeper, () => rpc('set_plant_log_task', { log_id: genLog3.id, task_id: TA }));

  const F1 = uuid(), op = uuid();
  await expectError(as(U.consultant, () => rpc('issue_plant_fuel', { id: uuid(), plant_id: GEN, issue_date: day(-3), litres: 50 })), /not allowed|member|assigned/i, 'consultant cannot issue fuel');
  await expectError(as(U.store_keeper, () => rpc('issue_plant_fuel', { id: uuid(), plant_id: GEN, issue_date: day(-3), litres: 0 })), /litres/, 'litres required');
  await as(U.store_keeper, () => rpcOp('issue_plant_fuel', { id: F1, plant_id: GEN, issue_date: day(-3), litres: 50, meter_reading: 248 }, op));
  await as(U.store_keeper, () => rpcOp('issue_plant_fuel', { id: F1, plant_id: GEN, issue_date: day(-3), litres: 50, meter_reading: 248 }, op));
  ok((await one(`select count(*)::int n from plant_fuel_issues where plant_id = $1`, [GEN])).n === 1, 'offline replay of a fuel issue is recorded once');
  await as(U.store_keeper, () => rpc('issue_plant_fuel', { id: uuid(), plant_id: GEN, issue_date: day(-2), litres: 20 }));
  const fr = await as(U.site_engineer, () => all(`select code, d, litres, litres_per_hour, flag from plant_fuel_review($1, $2, $3)`, [P, day(-10), day(0)]));
  const fd = (code, d) => fr.find((r) => r.code === code && (r.d.toISOString?.().slice(0, 10) ?? String(r.d)) === d);
  ok(fd('GEN-01', day(-3))?.flag === 'over_norm' && near(fd('GEN-01', day(-3)).litres_per_hour, 6.25), 'GEN 50 l / 8 h = 6.25 l/h over the 4 l/h norm → flagged');
  ok(fd('GEN-01', day(-2))?.flag === 'zero_hours', 'fuel with zero worked hours → flagged for review');
  ok(near(fd('EX-01', day(-5))?.litres, 100) && fd('EX-01', day(-5)).flag == null, 'daily-log litres count when there is no fuel issue that day');

  // =====================================================================
  console.log('\nHire invoice matching');
  const INV = uuid();
  const bad = await as(U.coordinator, () => rpc('save_hire_invoice', { id: INV, agreement_id: AG, invoice_no: 'AR-501', period_from: day(-5), period_to: day(-2), billed_amount: 71000, includes_mob: true }));
  ok(bad.status === 'query' && near(bad.expected_amount, 59000), `expected 26 chargeable h × 1500 + 20,000 mob = 59,000; invoiced 71,000 → query (${bad.expected_amount})`);
  const calc = (await one(`select calc from plant_hire_invoices where id = $1`, [INV])).calc;
  ok(near(calc.chargeable_hours, 26) && calc.breakdown_days_excluded === 1, 'minimum 8 h/day applied, idle charged, breakdown day not charged');
  const box = await as(U.manager, () => all(`select * from v_my_approvals where entity_id = $1`, [INV]));
  ok(box.length === 1 && box[0].kind === 'plant', 'manager has the invoice query in the approvals inbox');
  ok((await as(U.coordinator, () => all(`select * from v_my_approvals where entity_id = $1`, [INV]))).length === 0, 'not in the inbox of the person who entered it');
  await expectError(as(U.coordinator, () => rpc('review_hire_invoice', { invoice_id: INV, action: 'accept', note: 'looks fine' })), /another person/, 'no self-review');
  await expectError(as(U.manager, () => rpc('review_hire_invoice', { invoice_id: INV, action: 'dispute', note: '' })), /reason/, 'review needs a reason');
  await expectError(as(U.coordinator, () => rpc('post_plant_costs', { id: uuid(), project_id: P, period_from: day(-6), period_to: day(-1) })), /waiting for review/, 'cannot post while an invoice is in query');
  await as(U.manager, () => rpc('review_hire_invoice', { invoice_id: INV, action: 'dispute', note: 'Breakdown day charged — not chargeable under the agreement' }));
  const fixed = await as(U.coordinator, () => rpc('save_hire_invoice', { id: INV, agreement_id: AG, invoice_no: 'AR-501', period_from: day(-5), period_to: day(-2), billed_amount: 59000, includes_mob: true }));
  ok(fixed.status === 'matched', 'corrected invoice matches the logs');
  await expectError(as(U.coordinator, () => rpc('save_hire_invoice', { id: uuid(), agreement_id: AG, invoice_no: 'AR-502', period_from: day(-3), period_to: day(-1), billed_amount: 1 })), /already covers/, 'no second invoice for the same days');
  ok((await as(U.site_engineer, () => one(`select count(*)::int n from plant_hire_invoices`))).n === 0, 'site engineer cannot read hire invoices');

  // =====================================================================
  console.log('\nService plan, bookings, hold');
  let st = (await as(U.site_engineer, () => all(`select * from plant_service_status($1)`, [P]))).find((r) => r.code === 'GEN-01');
  ok(st.state === 'due_soon' && near(st.hours_to_due, 2), `GEN due soon (${st.hours_to_due} h to the 250 h service)`);
  await log(U.store_keeper, { plant_id: GEN, log_date: day(-1), meter_start: 248, meter_end: 252 });
  st = (await as(U.site_engineer, () => all(`select * from plant_service_status($1)`, [P]))).find((r) => r.code === 'GEN-01');
  ok(st.state === 'overdue', 'meter past 250 h → service overdue');
  ok((await as(U.coordinator, () => one(`select count(*)::int n from notifications where entity_id = $1 and title like '%due for service%'`, [GEN]))).n === 1, 'coordinator told the service is due');
  await expectError(as(U.site_engineer, () => rpc('book_plant', { id: uuid(), plant_id: GEN, date_from: day(0), date_to: day(1) })), /overdue for service/, 'overdue machine cannot be booked');
  const SV = uuid();
  await as(U.site_engineer, () => rpc('save_plant_maintenance', { id: SV, plant_id: GEN, kind: 'service', status: 'done', meter_reading: 252, description: '250 h service', work_done: 'Oil, oil filter, air filter' }));
  st = (await as(U.site_engineer, () => all(`select * from plant_service_status($1)`, [P]))).find((r) => r.code === 'GEN-01');
  ok(st.state === 'ok' && near(st.next_due_meter, 502), 'service done → next due at 502 h');

  const B1 = uuid();
  await as(U.site_engineer, () => rpc('book_plant', { id: B1, plant_id: EX, date_from: day(0), date_to: day(2), task_id: TA, operator_name: 'Kebede', purpose: 'Excavation zone B' }));
  await expectError(as(U.office_engineer, () => rpc('book_plant', { id: uuid(), plant_id: EX, date_from: day(2), date_to: day(3) })), /already booked/, 'overlapping booking refused');
  await as(U.office_engineer, () => rpc('book_plant', { id: uuid(), plant_id: EX, date_from: day(3), date_to: day(4) }));
  await expectError(as(U.office_engineer, () => rpc('cancel_plant_booking', { booking_id: B1 })), /Only the person/, 'only the booker or the coordinator cancels');
  await as(U.site_engineer, () => rpc('cancel_plant_booking', { booking_id: B1, reason: 'Zone B not ready' }));
  const REP = uuid();
  await as(U.site_engineer, () => rpc('save_plant_maintenance', { id: REP, plant_id: EX, kind: 'repair', description: 'Track tension' }));
  ok((await one(`select status from plant_items where id = $1`, [EX])).status === 'under_repair', 'open repair → under repair');
  await expectError(as(U.site_engineer, () => rpc('book_plant', { id: uuid(), plant_id: EX, date_from: day(5), date_to: day(5) })), /under repair/, 'machine under repair cannot be booked');
  await as(U.site_engineer, () => rpc('save_plant_maintenance', { id: REP, plant_id: EX, kind: 'repair', status: 'done', description: 'Track tension', work_done: 'Adjusted and greased' }));
  ok((await one(`select status from plant_items where id = $1`, [EX])).status === 'active', 'repair done → active');

  await as(U.site_engineer, () => rpc('book_plant', { id: uuid(), plant_id: GEN, date_from: day(1), date_to: day(2) }));
  const h = await as(U.site_engineer, () => rpc('hold_plant', { plant_id: GEN, reason: 'Oil leak seen at the sump' }));
  ok(h.bookings_cancelled === 1, 'service hold cancels future bookings');
  await as(U.site_engineer, () => rpc('save_plant', { id: GEN, project_id: P, code: 'GEN-01', name: 'Generator 100 kVA', category: 'generator', ownership: 'owned', status: 'active' }));
  ok((await one(`select status from plant_items where id = $1`, [GEN])).status === 'service_hold', 'editing the register does not lift a service hold');
  await expectError(log(U.store_keeper, { plant_id: GEN, log_date: day(0), meter_start: 252, meter_end: 255 }), /service hold/, 'no working hours while on service hold');
  await expectError(as(U.site_engineer, () => rpc('book_plant', { id: uuid(), plant_id: GEN, date_from: day(1), date_to: day(1) })), /service hold/, 'held machine cannot be booked');
  const SV2 = uuid();
  await expectError(as(U.site_engineer, () => rpc('save_plant_maintenance', { id: SV2, plant_id: GEN, kind: 'service', status: 'done', description: 'Sump gasket', work_done: 'Replaced gasket' })),
    /release note/, 'release needs a release note');
  const rel = await as(U.site_engineer, () => rpc('save_plant_maintenance', { id: SV2, plant_id: GEN, kind: 'service', status: 'done', description: 'Sump gasket', work_done: 'Replaced gasket',
    release_note: 'Checked by mechanic Abebe, no leak after 1 h run' }));
  ok(rel.released === true && (await one(`select status from plant_items where id = $1`, [GEN])).status === 'active', 'documented release → active');

  // =====================================================================
  console.log('\nCost posting');
  await as(U.coordinator, () => rpc('set_fuel_price', { project_id: P, valid_from: day(-30), price_per_litre: 120 }));
  const chk = await as(U.coordinator, () => one(`select plant_cost_checks($1, $2, $3) c`, [P, day(-6), day(-1)]));
  ok(chk.c.invoices_in_query === 0 && chk.c.overlapping_posting == null, 'pre-posting checks clean');
  const prev = await as(U.coordinator, () => all(`select * from plant_cost_preview($1, $2, $3)`, [P, day(-6), day(-1)]));
  const sum = (k) => prev.filter((r) => !k || r.kind === k).reduce((s, r) => s + Number(r.amount), 0);
  ok(near(sum('owned'), 6000), `own generator 12 h × 500 = 6,000 (${sum('owned')})`);
  ok(near(sum('hire'), 59000), 'hire invoice 59,000 to cost');
  const hireA = prev.find((r) => r.kind === 'hire' && r.task_id === TA), hireB = prev.find((r) => r.kind === 'hire' && r.task_id === TB);
  ok(near(hireA?.amount, 37545.45) && near(hireB?.amount, 21454.55), 'hire spread by worked hours: excavation 14 h, backfill 8 h');
  ok(near(sum('fuel'), 20400), 'fuel 170 l × 120 = 20,400');
  ok((await as(U.site_engineer, () => all(`select * from plant_cost_preview($1, $2, $3)`, [P, day(-6), day(-1)]))).length === 0, 'site engineer sees no cost preview');
  await expectError(as(U.site_engineer, () => rpc('post_plant_costs', { id: uuid(), project_id: P, period_from: day(-6), period_to: day(-1) })), /not allowed/, 'site engineer cannot post');
  const PC = uuid();
  const post = await as(U.coordinator, () => rpc('post_plant_costs', { id: PC, project_id: P, period_from: day(-6), period_to: day(-1) }));
  ok(post.number === 'PLT-PLC-0001' && near(post.total, 85400), `posted ${post.number}: 85,400`);
  const ce = await one(`select sum(amount) a, count(*)::int n from cost_entries where source = 'plant' and category = 'equipment'`);
  ok(near(ce.a, 85400), `cost_entries carry ${ce.a} as equipment cost`);
  const ac = await one(`select sum(amount) a from app.ac_rows($1, $2) where category = 'equipment'`, [P, day(0)]);
  ok(near(ac.a, 85400), 'cost control (EVM actual cost) includes the plant cost');
  await expectError(as(U.coordinator, () => rpc('post_plant_costs', { id: uuid(), project_id: P, period_from: day(-2), period_to: day(-1) })), /already covers/, 'overlapping period cannot be posted twice');
  await expectError(as(U.site_engineer, () => rpc('log_plant', { id: exLogs[1].id, plant_id: EX, log_date: day(-4), meter_start: 1009, meter_end: 1014, hours_worked: 4 })), /posted/, 'logs in a posted period are frozen');
  await expectError(as(U.store_keeper, () => rpc('issue_plant_fuel', { id: uuid(), plant_id: GEN, issue_date: day(-3), litres: 10 })), /posted/, 'fuel in a posted period is frozen');
  await expectError(as(U.coordinator, () => rpc('save_hire_invoice', { id: INV, agreement_id: AG, invoice_no: 'AR-501', period_from: day(-5), period_to: day(-2), billed_amount: 1 })), /posted/, 'posted invoice cannot change');
  await expectError(as(U.coordinator, () => rpc('reverse_plant_posting', { posting_id: PC, reason: '' })), /reason/, 'reversal needs a reason');
  await as(U.manager, () => rpc('reverse_plant_posting', { posting_id: PC, reason: 'Generator rate was wrong' }));
  ok(near((await one(`select sum(amount) a from cost_entries where source = 'plant'`)).a, 0), 'reversal nets the plant cost to zero');
  ok((await one(`select posting_id from plant_hire_invoices where id = $1`, [INV])).posting_id === null, 'invoice released for the next posting');
  await as(U.site_engineer, () => rpc('log_plant', { id: exLogs[1].id, plant_id: EX, log_date: day(-4), meter_start: 1009, meter_end: 1014, work_done: 'Trim' }));
  ok(true, 'logs editable again after the reversal');
  const post2 = await as(U.coordinator, () => rpc('post_plant_costs', { id: uuid(), project_id: P, period_from: day(-6), period_to: day(-1) }));
  ok(post2.number === 'PLT-PLC-0002' && near((await one(`select sum(amount) a from cost_entries where source = 'plant'`)).a, 85400), 're-posted once: still 85,400 in total, not double');
  await expectError(db.query(`update cost_entries set amount = 1 where source = 'plant'`), /./, 'cost entries stay append-only');

  // =====================================================================
  console.log('\nAccess');
  ok((await as(U.consultant, () => one(`select count(*)::int n from plant_items`))).n === 0, 'consultant sees no plant register');
  ok((await as(U.consultant, () => one(`select count(*)::int n from plant_fuel_issues`))).n === 0, 'consultant sees no fuel issues');
  ok((await as(U.consultant, () => one(`select count(*)::int n from plant_cost_postings`))).n === 0, 'consultant sees no plant cost');
  ok((await as(U.consultant, () => all(`select * from plant_service_status($1)`, [P]))).length === 0, 'consultant gets no service status');
  ok((await as(U.finance, () => one(`select count(*)::int n from plant_cost_postings`))).n === 2, 'finance reads the postings');
  ok((await as(U.site_engineer, () => one(`select count(*)::int n from plant_bookings`))).n >= 3, 'site engineer reads bookings');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

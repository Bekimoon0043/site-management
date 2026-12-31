// Budget versions, forecast and variance test (migration 20261231000010_budget_versions.sql, spec M23 / M24 / A10.3):
// a frozen estimate becomes the original budget split by cost type, hand-entered lines are retired once, the original is
// never changed, a re-frozen estimate is a revision (delta), pending variations are exposure only, an approved variation
// revises the budget, the schedule tasks and the forecast exactly once, ETC never counts an order twice, the variance is
// split into price / quantity / productivity / waste / rework, manual changes need another manager, and access is limited.
//
//   node supabase/tests/budget.test.mjs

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
  const users = { admin: 'admin', coordinator: 'coordinator', procurement: 'procurement', manager: 'manager', manager2: 'manager',
    office_engineer: 'office_engineer', site_engineer: 'site_engineer', client: 'client', consultant: 'consultant' };
  for (const [k, role] of Object.entries(users)) {
    U[k] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[k], `${k}@test.et`, { full_name: k }, { role }]);
  }
  const P = uuid();
  let B1, B2;
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'BUD', 'Budget test')`, [P]);
    for (const k of Object.keys(U).filter((k) => k !== 'admin')) await db.query(`insert into project_members values ($1, $2)`, [P, U[k]]);
    B1 = (await one(`insert into boq_items (project_id, item_no, description, unit, quantity) values ($1, '3.01', 'C25 concrete in slab', 'm3', 30) returning id`, [P])).id;
    B2 = (await one(`insert into boq_items (project_id, item_no, description, unit, quantity) values ($1, '4.01', 'Blockwork 20 cm', 'm2', 200) returning id`, [P])).id;
  });
  const CEM = (await one(`select id from material_specs limit 1`)).id;
  // a hand-entered budget line from before (must be retired, not double counted)
  await db.query(`insert into budget_lines (id, project_id, boq_item_id, description, budget_amount) values ($1, $2, $3, 'old manual', 99999)`, [uuid(), P, B1]);

  console.log('\nFrozen estimate → original budget');
  const E = uuid();
  await as(U.coordinator, () => rpc('save_estimate', { op_id: uuid(), id: E, project_id: P, name: 'Construction budget', from: 'project_boq' }));
  await as(U.coordinator, () => rpc('save_estimate_allowances', { op_id: uuid(), estimate_id: E, allowances: [{ kind: 'overhead', basis: 'direct', pct: 10, seq: 1 }] }));
  const items = await all(`select id, code from estimate_items where estimate_id = $1 order by code`, [E]);
  const i1 = items.find((i) => i.code === '3.01'), i2 = items.find((i) => i.code === '4.01');
  // 3.01: 2 × 100 material + 3 h × 50 labour = 350 direct, +10 % = 385 per m3 → 30 m3 = 11 550 (material 6 600, labour 4 950)
  await as(U.coordinator, () => rpc('save_estimate_item', { op_id: uuid(), id: i1.id, estimate_id: E, code: '3.01', description: 'C25 concrete in slab', unit: 'm3', qty: 30,
    resources: [{ kind: 'material', description: 'Cement', unit: 'bag', factor: 2, rate: 100, material_spec_id: CEM }, { kind: 'labour', description: 'Gang', unit: 'hr', factor: 3, rate: 50 }] }));
  // 4.01: 1 h × 100 labour = 100, +10 % = 110 per m2 → 200 m2 = 22 000
  await as(U.coordinator, () => rpc('save_estimate_item', { op_id: uuid(), id: i2.id, estimate_id: E, code: '4.01', description: 'Blockwork 20 cm', unit: 'm2', qty: 200,
    resources: [{ kind: 'labour', description: 'Mason', unit: 'hr', factor: 1, rate: 100 }] }));
  await as(U.procurement, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'check' }));
  await as(U.coordinator, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'submit' }));
  await as(U.manager, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'approve' }));
  const orig = await one(`select * from budget_versions where project_id = $1 and kind = 'original'`, [P]);
  ok(orig && orig.status === 'approved' && orig.estimate_id === E && near(orig.total, 33550), 'freezing the estimate creates the original budget (33 550 internal cost)');
  const ol = await all(`select category, amount from budget_version_lines where version_id = $1 and boq_item_id = $2 order by category`, [orig.id, B1]);
  ok(ol.length === 2 && near(ol.find((l) => l.category === 'material').amount, 6600) && near(ol.find((l) => l.category === 'labour').amount, 4950),
    'item 3.01 split into material 6 600 and labour 4 950 (additions shared in proportion)');
  const bl = await all(`select budget_amount, managed, deleted_at from budget_lines where project_id = $1 and boq_item_id = $2`, [P, B1]);
  ok(bl.filter((b) => b.managed && !b.deleted_at).length === 1 && near(bl.find((b) => b.managed).budget_amount, 11550)
    && bl.find((b) => !b.managed).deleted_at, 'Procurement budget line kept in step; the old hand-entered line is retired');
  ok(/replaced/.test((await one(`select note from budget_versions where id = $1`, [orig.id])).note ?? ''), 'the version notes the replaced hand-entered line');
  const cc = await all(`select * from v_cost_control where project_id = $1`, [P]);
  ok(near(cc.reduce((s, r) => s + Number(r.budget_amount), 0), 33550), 'cost control (existing view) shows the new budget, counted once');
  ok((await as(U.manager, () => rpc('budget_from_estimate', { estimate_id: E }))).version_id === orig.id, 'using the same estimate again changes nothing');

  console.log('\nThe original is a record');
  await expectError(db.query(`update budget_version_lines set amount = 1 where version_id = $1`, [orig.id]), /kept as a record/, 'original lines cannot be edited');
  await expectError(db.query(`delete from budget_versions where id = $1`, [orig.id]), /cannot be deleted/, 'the original cannot be deleted');
  await expectError(as(U.manager, () => db.query(`insert into budget_versions (project_id, number, kind, source, title) values ($1, 9, 'revision', 'manual', 'x')`, [P])),
    /permission|denied|policy/, 'no direct writes to budget versions');

  console.log('\nPending variation = exposure only');
  const V = uuid();
  await (async () => {
    await db.query(`insert into variations (id, project_id, number, title, status, amount, created_by) values ($1, $2, 'VO-01', 'Extra slab', 'submitted', 2500, $3)`, [V, P, U.coordinator]);
    await db.query(`insert into variation_lines (id, variation_id, project_id, line_no, boq_item_id, item_no, description, unit, qty, rate) values ($1, $2, $3, 1, $4, '3.01', 'Extra slab', 'm3', 5, 500)`, [uuid(), V, P, B1]);
  })();
  let fc = await as(U.manager, () => rpc('cost_forecast', { project_id: P }));
  let r1 = fc.rows.find((r) => r.boq_item_id === B1);
  ok(near(r1.revised, 11550) && near(r1.pending, 1925) && near(fc.totals.pending, 1925), 'pending exposure 5 m3 × 385 = 1 925, not in the revised budget');
  ok(fc.pending_variations.length === 1, 'the variation is listed as pending');

  console.log('\nApproved variation → budget, schedule, forecast (once)');
  const S = uuid(), T = uuid();
  await db.query(`insert into schedules (id, project_id, name, status) values ($1, $2, 'Master', 'active')`, [S, P]);
  await db.query(`insert into schedule_tasks (id, project_id, schedule_id, msp_uid, name, duration_days, planned_start, planned_finish) values ($1, $2, $3, 1, 'Slab pour', 10, '2026-12-01', '2026-12-10')`, [T, P, S]);
  await db.query(`insert into task_boq_links (project_id, task_id, boq_item_id, qty_share) values ($1, $2, $3, 30)`, [P, T, B1]);
  await expectError(as(U.site_engineer, () => rpc('set_variation_schedule_effect', { variation_id: V, schedule_task_id: T, extra_days: 3 })), /not found/,
    'a site engineer cannot set the schedule effect');
  await as(U.coordinator, () => rpc('set_variation_schedule_effect', { variation_id: V, schedule_task_id: T, extra_days: 3 }));
  const before = fc.totals.forecast;
  await (() => db.query(`update variations set status = 'approved', approved_by = $2, approved_at = now() where id = $1`, [V, U.manager]))();
  const vv = await one(`select * from budget_versions where variation_id = $1`, [V]);
  ok(vv && vv.kind === 'revision' && vv.status === 'approved' && near(vv.total, 1925), 'a revision of +1 925 is added from the variation');
  const t = await one(`select duration_days, planned_finish::text pf from schedule_tasks where id = $1`, [T]);
  const link = await one(`select qty_share from task_boq_links where task_id = $1 and boq_item_id = $2`, [T, B1]);
  ok(near(t.duration_days, 13) && t.pf === '2026-12-13' && near(link.qty_share, 35), 'the task gets 3 more days and 5 m3 more quantity');
  const imp = await one(`select * from variation_impacts where variation_id = $1`, [V]);
  ok(imp && near(imp.budget_change, 1925) && near(imp.forecast_before, before) && Number(imp.forecast_after) > Number(imp.forecast_before),
    'the impact record links the variation to the budget, tasks and forecast');
  await db.query(`select app.variation_apply($1)`, [V]);
  ok((await one(`select count(*)::int c from budget_versions where variation_id = $1`, [V])).c === 1 && near(link.qty_share, 35)
    && near((await one(`select qty_share from task_boq_links where task_id = $1`, [T])).qty_share, 35), 'applying it again changes nothing');
  fc = await as(U.manager, () => rpc('cost_forecast', { project_id: P }));
  r1 = fc.rows.find((r) => r.boq_item_id === B1);
  ok(near(r1.original, 11550) && near(r1.revised, 13475) && near(r1.budget_qty, 35) && near(r1.pending, 0), 'original 11 550 kept, revised 13 475 for 35 m3');

  console.log('\nETC and forecast');
  // 10 m3 accepted; actual cost: 2 400 cement (24 bags at 100) + labour 40 h at 60 = 2 400
  const EL = uuid(), M = uuid();
  await db.query(`insert into elements (id, project_id, code, element_type) values ($1, $2, 'S12B', 'slab')`, [EL, P]);
  await db.query(`insert into quality_measurements (id, project_id, number, element_id, boq_item_id, unit, reported_qty, reported_by) values ($1, $2, 'QM-1', $3, $4, 'm3', 10, $5)`, [M, P, EL, B1, U.site_engineer]);
  await db.query(`insert into quality_acceptances (id, project_id, number, measurement_id, seq, effect_key, inspected_qty, accepted_qty, rejected_qty, status) values ($3, $1, 'QA-1', $2, 1, 'qm1:1', 10, 10, 0, 'approved')`, [P, M, uuid()]);
  await db.query(`insert into cost_entries (id, project_id, number, entry_date, category, boq_item_id, description, qty, uom, rate, amount) values
    ($1, $2, 'CE-1', '2026-12-05', 'labour', $3, 'Gang', 40, 'hr', 60, 2400),
    ($4, $2, 'CE-2', '2026-12-05', 'material_direct', $3, 'Cement bought direct', null, null, null, 2400)`, [uuid(), P, B1, uuid()]);
  fc = await as(U.manager, () => rpc('cost_forecast', { project_id: P }));
  r1 = fc.rows.find((r) => r.boq_item_id === B1);
  ok(near(r1.done_qty, 10) && r1.done_source === 'accepted', 'work done is the accepted quantity (10 m3)');
  ok(near(r1.actual, 4800) && near(r1.etc, 25 * 385) && near(r1.forecast, 4800 + 9625) && near(r1.vac, 13475 - 14425),
    'ETC = 25 m3 × 385 = 9 625; forecast = actual 4 800 + ETC; variance at completion −950');
  ok(near(r1.earned, 3850), 'earned value = 10 m3 × 385');
  const r2 = fc.rows.find((r) => r.boq_item_id === B2);
  ok(near(r2.etc, 22000) && near(r2.forecast, 22000), 'an item not started forecasts its full budget');

  console.log('\nVariance split');
  const vr = await as(U.manager, () => rpc('cost_variances', { project_id: P }));
  const v1 = vr.rows.find((r) => r.boq_item_id === B1);
  // labour: 40 h vs allowed 10 × 3 = 30 h → productivity +10 × 50 = +500; price 2 400 − 40 × 50 = +400
  ok(v1 && near(v1.productivity, 500) && near(v1.price, 400), 'labour: productivity +500 (10 extra hours), price +400 (paid 60 not 50)');
  ok(near(v1.variance, v1.price + v1.quantity + v1.productivity + v1.waste + v1.rework + v1.other), 'the parts add up to actual − earned');
  ok(vr.has_norms === true, 'norms come from the estimate behind the budget');
  const det = await as(U.manager, () => rpc('cost_variance_detail', { project_id: P, boq_item_id: B1 }));
  ok(det.actual.length >= 2 && det.actual.some((a) => a.ref === 'CE-1') && det.budget.length >= 3, 'drill-down lists the cost entries and budget lines behind it');

  console.log('\nOpen orders are not counted twice');
  const ce = await one(`select count(*)::int c from v_committed_cost where project_id = $1`, [P]);
  ok(ce.c === 0 && near(r1.committed, 0), 'no open orders yet: ETC is the remaining work only');

  console.log('\nRe-frozen estimate → revision (change only)');
  const rv = await as(U.coordinator, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'revise', note: 'More blockwork' }));
  const i2b = await one(`select id from estimate_items where estimate_id = $1 and code = '4.01'`, [rv.id]);
  await as(U.coordinator, () => rpc('save_estimate_item', { op_id: uuid(), id: i2b.id, estimate_id: rv.id, code: '4.01', description: 'Blockwork 20 cm', unit: 'm2', qty: 250,
    resources: [{ kind: 'labour', description: 'Mason', unit: 'hr', factor: 1, rate: 100 }] }));
  await as(U.procurement, () => rpc('estimate_action', { op_id: uuid(), id: rv.id, action: 'check' }));
  await as(U.coordinator, () => rpc('estimate_action', { op_id: uuid(), id: rv.id, action: 'submit' }));
  await as(U.manager2, () => rpc('estimate_action', { op_id: uuid(), id: rv.id, action: 'approve' }));
  const rev = await one(`select * from budget_versions where estimate_id = $1`, [rv.id]);
  ok(rev && rev.kind === 'revision', 'freezing version 2 makes a revision, the original stays');
  fc = await as(U.manager, () => rpc('cost_forecast', { project_id: P }));
  const r2b = fc.rows.find((r) => r.boq_item_id === B2);
  ok(near(r2b.original, 22000) && near(r2b.revised, 27500) && near(r2b.budget_qty, 250), 'blockwork: original 22 000, revised 27 500 for 250 m2');
  // the variation change on 3.01 is not in estimate v2, so re-basing removes it (the frozen estimate is the budget)
  ok(near(fc.rows.find((r) => r.boq_item_id === B1).revised, 11550), 're-basing on the new estimate replaces earlier changes on 3.01');

  console.log('\nManual budget change: another manager approves');
  const MR = uuid();
  await as(U.coordinator, () => rpc('save_budget_revision', { id: MR, project_id: P, title: 'Move 1 000 from blockwork to slab',
    lines: [{ boq_item_id: B2, category: 'labour', amount: -1000 }, { boq_item_id: B1, category: 'labour', amount: 1000 }] }));
  ok(near((await one(`select total from budget_versions where id = $1`, [MR])).total, 0), 'a transfer between items totals zero');
  await as(U.coordinator, () => rpc('budget_revision_action', { id: MR, action: 'submit' }));
  ok((await as(U.manager, () => all(`select * from v_my_approvals where entity_type = 'budget_version'`))).length === 1, 'the manager sees it in the approvals inbox');
  await expectError(as(U.coordinator, () => rpc('budget_revision_action', { id: MR, action: 'approve' })), /project manager/, 'a coordinator cannot approve');
  await expectError(as(U.manager, () => rpc('budget_revision_action', { id: MR, action: 'reject' })), /why/, 'rejecting needs a reason');
  await as(U.manager, () => rpc('budget_revision_action', { id: MR, action: 'approve' }));
  fc = await as(U.manager, () => rpc('cost_forecast', { project_id: P, group: 'cost_code' }));
  ok(near(fc.totals.revised, 11550 + 27500) && fc.rows.length >= 1 && fc.rows[0].label === 'No cost code', 'totals unchanged by a transfer; items without a code roll up under "No cost code"');
  const bl1 = await one(`select budget_amount from budget_lines where project_id = $1 and boq_item_id = $2 and managed and deleted_at is null`, [P, B1]);
  ok(near(bl1.budget_amount, 12550), 'Procurement budget line follows the approved transfer');
  const MR2 = uuid();
  await as(U.manager, () => rpc('save_budget_revision', { id: MR2, project_id: P, title: 'Self', lines: [{ boq_item_id: B1, category: 'other', amount: 10 }] }));
  await as(U.manager, () => rpc('budget_revision_action', { id: MR2, action: 'submit' }));
  await expectError(as(U.manager, () => rpc('budget_revision_action', { id: MR2, action: 'approve' })), /another manager/, 'nobody approves their own change');

  console.log('\nAccess');
  await expectError(as(U.consultant, () => rpc('cost_forecast', { project_id: P })), /cannot see costs/, 'a consultant cannot read the forecast');
  await expectError(as(U.client, () => rpc('cost_variances', { project_id: P })), /cannot see costs/, 'a client cannot read variances');
  ok((await as(U.consultant, () => one(`select count(*)::int c from budget_versions`))).c === 0
    && (await as(U.site_engineer, () => one(`select count(*)::int c from budget_version_lines`))).c === 0, 'consultants and site engineers see no budget rows');
  await expectError(as(U.site_engineer, () => rpc('save_budget_revision', { project_id: P, title: 'x', lines: [] })), /cannot change/, 'a site engineer cannot change the budget');
  const anon = await one(`select count(*)::int c from information_schema.role_routine_grants where grantee = 'anon' and routine_name in
    ('cost_forecast','cost_variances','cost_variance_detail','save_budget_revision','budget_revision_action','budget_from_estimate','set_variation_schedule_effect','budget_version_lines_of')`);
  ok(anon.c === 0, 'none of the new functions can be called without signing in');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });

// Estimating / rate analysis test (migration 20261230000020_estimating.sql, spec M10): rate build-up
// (2 × 100 + 3 × 50 = 350, +10 % on direct = 385), ordered additions with waste / freight never applied twice,
// tender vs internal cost vs selling price, validated import (errors → nothing written), working → checked →
// submitted → frozen with independence checks, frozen versions read-only and reproducible, revisions, scenarios,
// inbox items and access (no price access / client / consultant → nothing).
//
//   node supabase/tests/estimating.test.mjs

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
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'EST', 'Estimating test')`, [P]);
    for (const k of Object.keys(U).filter((k) => k !== 'admin')) await db.query(`insert into project_members values ($1, $2)`, [P, U[k]]);
    await db.query(`insert into boq_items (project_id, item_no, description, unit, quantity) values
      ($1, '3.01', 'C25 concrete in slab', 'm3', 30), ($1, '3.02', 'Formwork to slab soffit', 'm2', 120)`, [P]);
  });

  console.log('\nCreate from the project BoQ');
  const E = uuid();
  await expectError(as(U.office_engineer, () => rpc('save_estimate', { op_id: uuid(), id: uuid(), project_id: P, name: 'X' })),
    /price access/, 'an office engineer without price access cannot prepare an estimate');
  const c = await as(U.coordinator, () => rpc('save_estimate', { op_id: uuid(), id: E, project_id: P, name: 'Tender estimate', from: 'project_boq' }));
  ok(c.ok && c.items === 2, 'estimate created with the 2 project BoQ items');
  const allow = await all(`select kind, pct from estimate_allowances where estimate_id = $1 order by seq`, [E]);
  ok(allow.length === 7 && allow.find((a) => a.kind === 'tax' && near(a.pct, 15)), 'default additions listed, VAT 15 %');
  const items = await all(`select id, code from estimate_items where estimate_id = $1 order by code`, [E]);
  const slab = items.find((i) => i.code === '3.01'), form = items.find((i) => i.code === '3.02');

  console.log('\nRate build-up (spec independent check)');
  await as(U.coordinator, () => rpc('save_estimate_allowances', { op_id: uuid(), estimate_id: E, allowances: [] }));
  const r1 = await as(U.coordinator, () => rpc('save_estimate_item', { op_id: uuid(), id: slab.id, estimate_id: E, code: '3.01',
    description: 'C25 concrete in slab', unit: 'm3', qty: 30, resources: [
      { kind: 'material', description: 'Ready-mix C25', unit: 'm3', factor: 2, rate: 100, price_source: 'Quote ABC', price_date: '2026-12-01' },
      { kind: 'labour', description: 'Concrete gang', unit: 'hr', factor: 3, rate: 50 }] }));
  ok(near(r1.direct, 350) && near(r1.internal_cost, 350) && !r1.incomplete, 'two units at 100 + three hours at 50 = direct 350');
  await as(U.coordinator, () => rpc('save_estimate_allowances', { op_id: uuid(), estimate_id: E,
    allowances: [{ kind: 'overhead', basis: 'direct', pct: 10, seq: 1 }] }));
  let s = await as(U.coordinator, () => rpc('estimate_summary', { id: E }));
  let si = s.items.find((i) => i.code === '3.01');
  ok(near(si.rates.internal_cost, 385), '10 % on direct cost gives 385');
  ok(s.items.find((i) => i.code === '3.02').incomplete && s.totals.incomplete_items === 1, 'item without build-up is incomplete');
  ok(si.in_project_boq === true, 'item is matched to the project BoQ');

  await expectError(as(U.coordinator, () => rpc('save_estimate_allowances', { op_id: uuid(), estimate_id: E,
    allowances: [{ kind: 'overhead', basis: 'direct', pct: 10, seq: 1 }, { kind: 'overhead', basis: 'running', pct: 5, seq: 2 }] })),
  /only be applied once/, 'the same addition cannot be listed twice');

  // waste: a material line with its own waste % is excluded from the waste addition; freight only on undelivered lines
  await as(U.coordinator, () => rpc('save_estimate_item', { op_id: uuid(), id: slab.id, estimate_id: E, code: '3.01',
    description: 'C25 concrete in slab', unit: 'm3', qty: 30, resources: [
      { kind: 'material', description: 'Cement', unit: 'bag', factor: 7, rate: 1000, waste_pct: 5, delivered: false },
      { kind: 'material', description: 'Sand', unit: 'm3', factor: 0.5, rate: 2000, delivered: true },
      { kind: 'labour', description: 'Concrete gang', unit: 'hr', factor: 3, rate: 50 }] }));
  await as(U.coordinator, () => rpc('save_estimate_allowances', { op_id: uuid(), estimate_id: E, allowances: [
    { kind: 'waste', pct: 10, seq: 1 }, { kind: 'freight', pct: 10, seq: 2 }, { kind: 'overhead', basis: 'running', pct: 10, seq: 3 },
    { kind: 'profit', basis: 'running', pct: 10, seq: 4 }, { kind: 'tax', pct: 15, seq: 5 }] }));
  s = await as(U.coordinator, () => rpc('estimate_summary', { id: E }));
  si = s.items.find((i) => i.code === '3.01');
  // direct = 7×1000×1.05 + 0.5×2000 + 150 = 7350 + 1000 + 150 = 8500; waste 10 % of sand 1000 = 100; freight 10 % of cement 7350 = 735
  // overhead 10 % of running 9335 = 933.5 → cost 10268.5; profit 1026.85 → tender 11295.35; VAT 1694.30 → 12989.65
  const bd = Object.fromEntries(si.rates.breakdown.map((b) => [b.kind, b]));
  ok(near(si.rates.direct, 8500) && near(bd.waste.base, 1000) && near(bd.freight.base, 7350),
    'waste only on material without its own waste %, freight only on material not priced delivered');
  ok(near(si.rates.internal_cost, 10268.5) && near(si.rates.tender, 11295.35) && near(si.rates.tender_incl_tax, 12989.65),
    'internal cost, tender and tender incl. VAT shown separately');

  console.log('\nSelling price is separate');
  const tenderBefore = s.totals.tender;
  await as(U.coordinator, () => rpc('save_estimate', { op_id: uuid(), id: E, project_id: P, selling_margin_pct: 40 }));
  s = await as(U.coordinator, () => rpc('estimate_summary', { id: E }));
  si = s.items.find((i) => i.code === '3.01');
  ok(near(si.rates.selling, 10268.5 * 1.4) && near(s.totals.tender, tenderBefore) && near(si.rates.internal_cost, 10268.5),
    'changing the selling margin leaves internal cost and tender unchanged');

  console.log('\nImport validation');
  const bad = await as(U.coordinator, () => rpc('estimate_import', { op_id: uuid(), estimate_id: E, rows: [
    { code: '4.01', description: 'Blockwork 20 cm', unit: 'm2', qty: '200' },
    { code: '4.01', description: 'Duplicate', unit: 'm2', qty: '1' },
    { code: '4.02', description: 'Plaster', unit: 'furlong', qty: '50' },
    { code: '4.03', description: 'Paint', unit: 'm2', qty: '' }] }));
  ok(!bad.ok && bad.errors.length === 3 && bad.errors.some((e) => e.row === 2 && /twice/.test(e.problem))
    && bad.errors.some((e) => e.row === 3 && /not recognised/.test(e.problem)) && bad.errors.some((e) => e.row === 4 && /Quantity/.test(e.problem)),
  'duplicate code, unknown unit and missing quantity reported by row');
  ok((await one(`select count(*)::int c from estimate_items where estimate_id = $1`, [E])).c === 2, 'a failed import changes nothing');
  const dry = await as(U.coordinator, () => rpc('estimate_import', { op_id: uuid(), estimate_id: E, dry_run: true, rows: [
    { code: '4.01', description: 'Blockwork 20 cm', unit: 'm2', qty: '200' }, { code: '3.02', description: 'Formwork to slab soffit', unit: 'm2', qty: '130' }] }));
  ok(dry.ok && dry.added === 1 && dry.updated === 1 && (await one(`select count(*)::int c from estimate_items where estimate_id = $1`, [E])).c === 2,
    'preview counts added / updated rows without writing');
  const imp = await as(U.coordinator, () => rpc('estimate_import', { op_id: uuid(), estimate_id: E, rows: [
    { code: '4.01', description: 'Blockwork 20 cm', unit: 'm2', qty: '200' }, { code: '3.02', description: 'Formwork to slab soffit', unit: 'm2', qty: '130' }] }));
  ok(imp.ok && near((await one(`select qty from estimate_items where id = $1`, [form.id])).qty, 130), 'import adds new and updates existing items');
  const block = await one(`select id from estimate_items where estimate_id = $1 and code = '4.01'`, [E]);
  ok((await one(`select totals from estimates where id = $1`, [E])).totals?.items === 3, 'working versions keep current totals for the list');

  console.log('\nCheck → submit → freeze');
  await expectError(as(U.coordinator, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'check' })), /other than the preparer/,
    'the preparer cannot check their own estimate');
  await as(U.procurement, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'check' }));
  await expectError(as(U.coordinator, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'submit' })), /item\(s\) still have no rate/,
    'an estimate with incomplete items cannot be submitted');
  // completing items after the check sends the version back to working
  for (const [it, code, desc, unit, qty] of [[form, '3.02', 'Formwork to slab soffit', 'm2', 130], [block, '4.01', 'Blockwork 20 cm', 'm2', 200]]) {
    await as(U.coordinator, () => rpc('save_estimate_item', { op_id: uuid(), id: it.id, estimate_id: E, code, description: desc, unit, qty,
      resources: [{ kind: 'labour', description: 'Gang', unit: 'hr', factor: 1, rate: 100 }] }));
  }
  ok((await one(`select status from estimates where id = $1`, [E])).status === 'working', 'editing a checked estimate returns it to working');
  await as(U.procurement, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'check' }));
  await as(U.coordinator, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'submit' }));
  await expectError(as(U.coordinator, () => rpc('save_estimate_item', { op_id: uuid(), id: block.id, estimate_id: E, code: '4.01',
    description: 'Blockwork', unit: 'm2', qty: 1 })), /cannot be changed/, 'a submitted estimate is read-only');
  const inbox = await as(U.manager, () => all(`select * from v_my_approvals where entity_type = 'estimate'`));
  ok(inbox.length === 1 && inbox[0].kind === 'office', 'the manager sees the estimate in the approvals inbox');
  ok((await as(U.coordinator, () => all(`select * from v_my_approvals where entity_type = 'estimate'`))).length === 0, 'the submitter does not');
  await expectError(as(U.coordinator, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'approve' })), /project manager/,
    'only a manager freezes');
  await expectError(as(U.manager, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'return' })), /what needs correcting/,
    'returning needs a reason');
  const tot = (await as(U.manager, () => rpc('estimate_summary', { id: E }))).totals;
  await as(U.manager, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'approve' }));
  const fe = await one(`select status, totals from estimates where id = $1`, [E]);
  ok(fe.status === 'frozen' && near(fe.totals.tender, tot.tender), 'approved estimate is frozen with its totals stored');

  // price change in a direct write is blocked; the frozen numbers are kept
  await expectError(db.query(`update estimate_resources set rate = 999 where estimate_id = $1`, [E]), /cannot be changed/,
    'resources of a frozen version cannot be changed, even directly');
  await expectError(as(U.coordinator, () => rpc('save_estimate_allowances', { op_id: uuid(), estimate_id: E, allowances: [] })), /frozen/,
    'additions of a frozen version cannot be changed');

  console.log('\nRevision and scenario');
  const rv = await as(U.coordinator, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'revise', note: 'Steel price rise' }));
  const v2 = await one(`select * from estimates where id = $1`, [rv.id]);
  ok(v2.version === 2 && v2.prior_id === E && v2.status === 'working'
    && (await one(`select count(*)::int c from estimate_items where estimate_id = $1`, [rv.id])).c === 3, 'revise makes version 2 as a working copy');
  await expectError(as(U.coordinator, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'revise' })), /already in progress/,
    'only one revision at a time');
  const v2slab = await one(`select id from estimate_items where estimate_id = $1 and code = '3.01'`, [rv.id]);
  await as(U.coordinator, () => rpc('save_estimate_item', { op_id: uuid(), id: v2slab.id, estimate_id: rv.id, code: '3.01',
    description: 'C25 concrete in slab', unit: 'm3', qty: 32, resources: [{ kind: 'labour', description: 'Gang', unit: 'hr', factor: 1, rate: 200 }] }));
  const s1 = await as(U.coordinator, () => rpc('estimate_summary', { id: E }));
  ok(near(s1.items.find((i) => i.code === '3.01').rates.direct, 8500) && near(s1.totals.tender, tot.tender),
    'the frozen version still shows its own rates after the revision changes');
  const sc = await as(U.coordinator, () => rpc('estimate_action', { op_id: uuid(), id: E, action: 'scenario', name: 'Precast option' }));
  const scen = await one(`select * from estimates where id = $1`, [sc.id]);
  ok(scen.is_scenario && scen.status === 'working', 'scenario copy created');
  await as(U.procurement, () => rpc('estimate_action', { op_id: uuid(), id: sc.id, action: 'check' }));
  await expectError(as(U.coordinator, () => rpc('estimate_action', { op_id: uuid(), id: sc.id, action: 'submit' })), /not submitted/,
    'a scenario is never submitted');

  console.log('\nSecond freeze supersedes the first; self-approval blocked');
  await as(U.procurement, () => rpc('estimate_action', { op_id: uuid(), id: rv.id, action: 'check' }));
  await as(U.manager, () => rpc('estimate_action', { op_id: uuid(), id: rv.id, action: 'submit' }));
  await expectError(as(U.manager, () => rpc('estimate_action', { op_id: uuid(), id: rv.id, action: 'approve' })), /another manager/,
    'a manager cannot approve the estimate they submitted');
  await as(U.manager2, () => rpc('estimate_action', { op_id: uuid(), id: rv.id, action: 'approve' }));
  ok((await one(`select status from estimates where id = $1`, [E])).status === 'superseded'
    && (await one(`select status from estimates where id = $1`, [rv.id])).status === 'frozen', 'v2 frozen, v1 superseded');

  console.log('\nAccess');
  for (const k of ['office_engineer', 'site_engineer', 'client', 'consultant']) {
    const n = await as(U[k], async () => (await one(`select (select count(*) from estimates)::int + (select count(*) from estimate_items)::int
      + (select count(*) from estimate_resources)::int + (select count(*) from estimate_allowances)::int as c`)).c);
    ok(n === 0, `${k} reads no estimate data`);
  }
  await expectError(as(U.client, () => rpc('estimate_summary', { id: E })), /not found/, 'a client cannot open an estimate summary');
  ok((await as(U.coordinator, () => one(`select count(*)::int c from estimates`))).c === 3, 'the coordinator reads the 3 versions');
  // with price access granted, the office engineer may prepare
  await db.query(`update app_settings set price_roles = array_append(price_roles, 'office_engineer') where id = 1`);
  const oe = await as(U.office_engineer, () => rpc('save_estimate', { op_id: uuid(), id: uuid(), project_id: P, name: 'Variation 3 estimate' }));
  ok(oe.ok, 'an office engineer with price access prepares an estimate');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });

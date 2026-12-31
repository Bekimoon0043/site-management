// Site custody test (migration 20261230000010_custody.sql, spec M16): store issue → named holder's custody at a
// location, partial receipt, verified use (independent), returns counted in by the store, handovers between holders,
// damage with photo, witnessed counts, shortage cases that block closure, allowance vs actual, held offline
// conflicts, cost recognised once on verified use (cost-on-use projects) and unchanged legacy costing otherwise.
//
//   node supabase/tests/custody.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = new PGlite();
const MINE = '20261230000010_custody.sql';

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
const near = (a, b, eps = 0.001) => a != null && Math.abs(Number(a) - b) <= eps;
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
    catch (e) {
      // other 30 Dec modules are written in parallel; mine must apply
      if (f === MINE || f < '20261230') throw new Error(`${f}: ${e.message}`);
      console.log('  SKIPPED (parallel work, failed to apply)', f, '—', e.message);
    }
  }
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);

  const U = {};
  for (const role of ['admin', 'manager', 'coordinator', 'site_engineer', 'office_engineer', 'store_keeper', 'consultant']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  U.foreman = uuid(); U.foreman2 = uuid();
  await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, 'f1@test.et', '{"full_name":"Foreman Abebe"}', '{"role":"site_engineer"}'), ($2, 'f2@test.et', '{"full_name":"Foreman Belay"}', '{"role":"site_engineer"}')`, [U.foreman, U.foreman2]);

  const P = uuid(), P2 = uuid(), B = uuid(), LV = uuid(), LV2 = uuid(), S1 = uuid(), E1 = uuid(), E2 = uuid(), EX = uuid();
  await db.query(`insert into projects (id, code, name) values ($1, 'OLY', 'Olympia'), ($2, 'LEG', 'Legacy site')`, [P, P2]);
  for (const r of Object.keys(U).filter((r) => r !== 'admin')) {
    await db.query(`insert into project_members (project_id, user_id) values ($1, $2), ($3, $2)`, [P, U[r], P2]);
  }
  await db.query(`insert into blocks (id, project_id, code, name) values ($1, $2, 'A', 'Tower A')`, [B, P]);
  await db.query(`insert into levels (id, project_id, block_id, code, name) values ($1, $3, $4, '12', 'Floor 12'), ($2, $3, $4, '13', 'Floor 13')`, [LV, LV2, P, B]);
  await db.query(`insert into stores (id, project_id, name, store_type) values ($1, $2, 'Main store', 'main')`, [S1, P]);
  await db.query(`insert into elements (id, project_id, block_id, level_id, code, element_type) values ($1, $4, $5, $6, 'S12B', 'slab'), ($2, $4, $5, $6, 'C12-1', 'column'), ($3, $4, $5, $7, 'S13B', 'slab')`, [E1, E2, EX, P, B, LV, LV2]);
  const CEM = (await one(`select s.id from material_specs s join materials m on m.id = s.material_id where m.name = 'Cement' and s.grade = 'OPC 42.5'`)).id;
  await db.query(`update material_specs set wastage_pct = 3 where id = $1`, [CEM]);
  await db.query(`insert into spec_prices (material_spec_id, unit_price) values ($1, 1000) on conflict (material_spec_id) do update set unit_price = 1000`, [CEM]);
  // slab S12B: 100 m³ at 4 bags per m³ → 400 bags planned
  await db.query(`insert into element_takeoffs (project_id, element_id, material_spec_id, planned_qty) values ($1, $2, $3, 400)`, [P, E1, CEM]);
  await db.query(`select app.post_ledger($1, $2, $3, 1000, 'available', 'opening', 'opening', $4, 'OPEN-1', null, null, null, null, now())`, [P, S1, CEM, uuid()]);

  const sk = (fn, p) => as(U.store_keeper, () => rpc(fn, p));
  const issue = async (to, qty, element = E1, sign = false) => {
    const id = uuid(), line = uuid();
    await sk('post_miv', { op_id: uuid(), id, project_id: P, store_id: S1, number: `OLY-MIV-${String(id).slice(0, 4)}`, issued_to: to,
      is_emergency: true, emergency_reason: 'Pour 04 tonight', receiver_signature: sign ? 'signed' : '',
      lines: [{ id: line, material_spec_id: CEM, element_id: element, qty }] });
    return { id, line };
  };
  const bal = async (holder = U.foreman, level = LV) => one(`select * from v_custody_balance where project_id = $1 and holder_id = $2 and material_spec_id = $3 and level_id = $4`, [P, holder, CEM, level]);
  const fm = (fn, p) => as(U.foreman, () => rpc(fn, p));
  const act = (user, p) => as(user, () => rpc('custody_action', { op_id: uuid(), ...p }));
  const storeQty = async () => Number((await one(`select app.stock_qty($1, $2) q`, [S1, CEM])).q);

  // =====================================================================
  console.log('\nCost on use: switch on while nothing is in the field');
  await expectError(as(U.site_engineer, () => rpc('set_custody_costing', { project_id: P, on: true })), /not allowed/, 'only manager / admin switch costing');
  ok((await as(U.manager, () => rpc('set_custody_costing', { project_id: P, on: true }))).on === true, 'manager turns on cost-on-use for Olympia');

  console.log('\nF01 dispatch 200, accept 190, 10 stays in transit with the store');
  const d1 = await issue(U.foreman, 200);
  ok(near(await storeQty(), 800), 'store stock 1000 → 800 at issue');
  const line = await one(`select * from custody_lines where id = $1`, [d1.line]);
  ok(line && line.holder_id === U.foreman && line.level_id === LV && line.status === 'in_transit' && line.cost_on_use, 'custody line for Foreman Abebe at Tower A · Floor 12, in transit, cost on use');
  const issueCost = await one(`select c.is_consumption, c.value from stock_ledger l join stock_ledger_costs c on c.ledger_id = l.id where l.doc_line_id = $1`, [d1.line]);
  ok(issueCost && issueCost.is_consumption === false && near(issueCost.value, -200000, 0.01), 'F17 dispatch adds no consumption (inventory 200 000 moves to the field)');
  await expectError(act(U.store_keeper, { action: 'accept', line_id: d1.line, qty: 190 }), /Only .* can accept/, 'F02 the issuer cannot acknowledge the handoff');
  await expectError(act(U.foreman, { action: 'accept', line_id: d1.line, qty: 210 }), /still in transit/, 'cannot accept more than dispatched');
  await act(U.foreman, { action: 'accept', line_id: d1.line, qty: 190, note: '10 bags short on the truck' });
  let b = await bal();
  ok(near(b.expected, 190) && near(b.incoming, 10), `expected 190 in custody, 10 in transit (got ${b.expected} / ${b.incoming})`);
  ok((await one(`select status from mivs where id = $1`, [d1.id])).status === 'acknowledged', 'issue voucher acknowledged');
  const inboxF = await as(U.foreman, () => all(`select * from v_my_approvals where kind = 'custody'`));
  ok(inboxF.some((r) => r.entity_type === 'custody_line'), 'the remaining 10 stay in the foreman\'s inbox to accept');
  await act(U.foreman, { action: 'accept', line_id: d1.line, qty: 10 });
  b = await bal();
  ok(near(b.expected, 200) && near(b.incoming, 0), 'the late 10 arrive → 200 in custody, nothing in transit');

  console.log('\nF06 offline conflict: two uses of 60 against 48 are held, never negative');
  // (run after the example below; set up first the worked example)

  console.log('\nWorked example: use 135, return 12, damage 5 → expected 48');
  const U1 = uuid();
  await fm('custody_record', { id: U1, project_id: P, kind: 'use', material_spec_id: CEM, element_id: E1, qty: 135, note: 'Pour 04' });
  ok((await fm('custody_record', { id: U1, project_id: P, kind: 'use', material_spec_id: CEM, element_id: E1, qty: 135 })).replayed === true, 'replaying the same entry is a no-op');
  await expectError(act(U.foreman, { action: 'verify', move_id: U1 }), /someone other/, 'the holder cannot verify their own use');
  ok(!(await one(`select 1 x from custody_costs where move_id = $1`, [U1])), 'no cost before independent verification');
  await act(U.site_engineer, { action: 'verify', move_id: U1 });
  const c1 = await one(`select * from custody_costs where move_id = $1`, [U1]);
  ok(c1 && near(c1.qty, 135) && near(c1.amount, 135000, 0.01), `F17 verified 135 @ 1 000 → cost 135 000 once (${c1?.amount})`);
  const R1 = uuid();
  await fm('custody_record', { id: R1, project_id: P, kind: 'return', material_spec_id: CEM, block_id: B, level_id: LV, qty: 12, store_id: S1, cause: 'Surplus after pour' });
  b = await bal();
  ok(near(b.expected, 53) && near(b.leaving, 12), 'return of 12 leaves custody, in transit to the store');
  ok((await as(U.store_keeper, () => all(`select * from v_my_approvals where kind = 'custody' and entity_type = 'custody_return'`))).length === 1, 'store keeper inbox: count in the return');
  await expectError(act(U.store_keeper, { action: 'confirm_return', move_id: R1, good_qty: 13 }), /More than/, 'store cannot count in more than declared');
  await act(U.store_keeper, { action: 'confirm_return', move_id: R1, good_qty: 12 });
  ok(near(await storeQty(), 812), 'F09 store stock restored by 12 (812)');
  const rtnCost = await one(`select c.is_consumption, c.value from custody_moves m join stock_ledger l on l.doc_id = m.mrn_id join stock_ledger_costs c on c.ledger_id = l.id where m.id = $1`, [R1]);
  ok(rtnCost && rtnCost.is_consumption === false && near(rtnCost.value, 12000, 0.01), 'returned 12 restore 12 000 of inventory, not a cost credit');
  const D1 = uuid();
  await fm('custody_record', { id: D1, project_id: P, kind: 'damage', material_spec_id: CEM, block_id: B, level_id: LV, qty: 5, cause: 'Rain soaked bags' });
  b = await bal();
  ok(near(b.expected, 48 + 5) && near(b.loss_pending, 5), 'damage reported: still in the expected balance until approved');
  await expectError(act(U.manager, { action: 'approve', move_id: D1 }), /photo/, 'F16 damage cannot be approved without its photo');
  await db.query(`update custody_moves set evidence_path = 'OLY/custody/d1.jpg' where id = $1`, [D1]);
  await act(U.manager, { action: 'approve', move_id: D1 });
  b = await bal();
  ok(near(b.expected, 48), `expected custody = 200 − 135 − 12 − 5 = 48 (${b.expected})`);
  const dc = await one(`select amount from custody_costs where move_id = $1`, [D1]);
  ok(dc && near(dc.amount, 5000, 0.01), 'F11 approved damage 5 costs 5 000 separately');

  console.log('\nF14 count 45 → shortage 3 investigated, expected stays 48');
  await expectError(fm('custody_count', { id: uuid(), project_id: P, material_spec_id: CEM, block_id: B, level_id: LV, counted: 45, witness_id: U.foreman }), /witness/, 'the holder cannot witness their own count');
  const K1 = uuid();
  const k = await fm('custody_count', { id: K1, project_id: P, material_spec_id: CEM, block_id: B, level_id: LV, counted: 45, witness_id: U.site_engineer });
  ok(near(k.expected, 48) && near(k.difference, -3) && k.case_id, `count: expected ${k.expected}, counted 45, case opened`);
  b = await bal();
  ok(near(b.expected, 48) && near(b.disputed, 3) && near(b.last_counted, 45), 'balance keeps 48 expected, 3 disputed, last counted 45');
  await expectError(as(U.site_engineer, () => rpc('custody_close', { op_id: uuid(), project_id: P, holder_id: U.foreman, material_spec_id: CEM })), /Cannot close yet: .*custody.*open discrepancies/, 'F18 closure blocked while stock and a dispute remain');
  ok((await as(U.manager, () => all(`select * from v_my_approvals where kind = 'custody' and entity_type = 'custody_case'`))).length === 1, 'manager inbox: shortage case');

  console.log('\nF12 allowance vs use: 30 m³ accepted at 4 bags allows 120, used 135 → 15 excess');
  await db.query(`update elements set progress_pct = 30 where id = $1`, [E1]);
  const v = await as(U.site_engineer, () => one(`select * from v_custody_usage where element_id = $1`, [E1]));
  ok(v && near(v.allowance, 120) && near(v.verified_use, 135) && near(v.excess, 15) && near(v.losses, 0), `allowance ${v?.allowance}, used ${v?.verified_use}, excess ${v?.excess} (damage kept apart)`);
  const U2 = uuid();
  await fm('custody_record', { id: U2, project_id: P, kind: 'use', material_spec_id: CEM, element_id: E1, qty: 1 });
  await act(U.office_engineer, { action: 'verify', move_id: U2 });
  const vc = await one(`select * from custody_cases where kind = 'usage_variance' and element_id = $1 and status = 'open'`, [E1]);
  ok(vc && near(vc.qty, 16) && vc.owner_id === U.foreman && vc.due_at, `F13 one alert for the above-limit use (excess ${vc?.qty}) with owner and due date`);
  ok(near((await bal()).expected, 47), 'expected now 47 (one more bag verified)');

  console.log('\nF06 two offline uses of 30 + 30 against 47 → the second is held');
  const H1 = uuid(), H2 = uuid();
  const r1 = await fm('custody_record', { id: H1, project_id: P, kind: 'use', material_spec_id: CEM, element_id: E2, qty: 30, event_at: new Date(Date.now() - 3600e3).toISOString() });
  const r2 = await fm('custody_record', { id: H2, project_id: P, kind: 'use', material_spec_id: CEM, element_id: E2, qty: 30 });
  ok(r1.status === 'reported' && r2.status === 'held', `first reported, second held (${r1.status} / ${r2.status})`);
  b = await bal();
  ok(near(b.expected, 17) && near(b.held, 30), 'confirmed balance 17, never negative; 30 held for review');
  await expectError(act(U.foreman, { action: 'resubmit', move_id: H2 }), /Still more/, 'resubmitting the full 30 still fails');
  await act(U.foreman, { action: 'resubmit', move_id: H2, qty: 12 });
  ok((await one(`select status, qty from custody_moves where id = $1`, [H2])).status === 'reported', 'resubmitted at 12 → reported');

  console.log('\nF08 handover to another foreman: receiver confirms, a retry cannot double it');
  const T1 = uuid();
  await fm('custody_record', { id: T1, project_id: P, kind: 'transfer', material_spec_id: CEM, block_id: B, level_id: LV, qty: 2, to_holder_id: U.foreman2 });
  ok(!(await bal(U.foreman2)), 'nothing with Foreman Belay until he accepts');
  await expectError(act(U.foreman, { action: 'accept_transfer', move_id: T1 }), /Only the receiver/, 'the sender cannot accept for the receiver');
  await act(U.foreman2, { action: 'accept_transfer', move_id: T1 });
  await expectError(act(U.foreman2, { action: 'accept_transfer', move_id: T1 }), /not waiting/, 'a second accept is refused');
  ok(near((await bal(U.foreman2)).expected, 2) && near((await bal()).expected, 3), 'Belay holds 2; Abebe keeps 3 (the disputed bags) after use and handover');
  const sameOp = uuid();
  const T2 = uuid();
  await as(U.foreman2, () => rpc('custody_record', { id: T2, project_id: P, kind: 'transfer', material_spec_id: CEM, block_id: B, level_id: LV, qty: 1, to_element_id: EX }));
  ok(near((await bal(U.foreman2, LV2)).expected, 1), 'moving within one holder\'s custody to Floor 13 needs no acceptance');
  void sameOp;

  console.log('\nShortage resolution and close');
  await act(U.site_engineer, { action: 'verify', move_id: H1 });
  await act(U.site_engineer, { action: 'verify', move_id: H2 });
  const caseId = k.case_id;
  await expectError(act(U.foreman, { action: 'resolve_case', case_id: caseId, resolution: 'write_off', note: 'x' }), /not allowed|cannot resolve/, 'the holder cannot write off his own shortage');
  await act(U.manager, { action: 'resolve_case', case_id: caseId, resolution: 'write_off', note: 'Investigated — bags stolen from the floor, police report 44' });
  const wo = await one(`select m.kind, m.qty, c.amount from custody_cases k join custody_moves m on m.id = k.move_id join custody_costs c on c.move_id = m.id where k.id = $1`, [caseId]);
  ok(wo && wo.kind === 'loss' && near(wo.qty, -3) && near(wo.amount, 3000, 0.01), 'write-off posts the 3-bag loss (3 000) once');
  b = await bal();
  ok(near(b.expected, -3 + 3, 0.001) || near(b.expected, 0), `Abebe's Floor 12 custody now ${b.expected}`);
  await act(U.manager, { action: 'resolve_case', case_id: vc.id, resolution: 'explained', note: 'Over-excavated edge thickened the slab' });
  const cl = await as(U.site_engineer, () => rpc('custody_close', { op_id: uuid(), project_id: P, holder_id: U.foreman, material_spec_id: CEM }));
  ok(cl.ok, 'F15/F18 close succeeds once everything is reconciled');
  const close = await one(`select * from custody_closes where id = $1`, [cl.id]);
  ok(close && near(close.received_qty, 200) && near(close.used_qty, 178) && near(close.returned_qty, 12) && near(close.transferred_qty, 2) && near(close.lost_qty, 8),
    `custody statement: received ${close?.received_qty}, used ${close?.used_qty}, returned ${close?.returned_qty}, handed over ${close?.transferred_qty}, lost ${close?.lost_qty}`);

  console.log('\nReversal of verified use restores custody and reverses the cost');
  await act(U.manager, { action: 'reverse_use', move_id: H2, reason: 'Wrong column booked' });
  const rv = await one(`select sum(amount) a from custody_costs where move_id = $1`, [H2]);
  ok(near(rv.a, 0, 0.01), 'reversed use nets to zero cost');
  ok(near((await bal()).expected, 12), 'the 12 bags are back in Abebe\'s custody');

  console.log('\nCost control counts material once');
  const ac = await one(`select sum(amount) a from app.material_alloc($1)`, [P]);
  // used 135 + 1 + 30 + 12 − 12 (reversed) = 166 bags → 166 000; damage 5 000; write-off 3 000
  ok(near(ac.a, 174000, 0.5), `EVM material AC = ${ac.a} (166 000 verified use + 5 000 damage + 3 000 shortage; the issue itself is not cost)`);
  const mc = await as(U.manager, () => one(`select sum(used_value) u, sum(wastage_value) w from v_material_cost where project_id = $1`, [P]));
  ok(near(mc.u, 174000, 0.5) && near(mc.w, 8000, 0.5), `material actuals ${mc.u}, of which losses ${mc.w}`);
  const val = await as(U.manager, () => one(`select * from v_custody_value where project_id = $1`, [P]));
  ok(val && near(val.used_value, 166000, 0.5) && near(val.loss_value, 8000, 0.5), 'productive use and losses valued separately');

  console.log('\nCosting cannot be switched with stock in the field');
  await expectError(as(U.manager, () => rpc('set_custody_costing', { project_id: P, on: false })), /still in custody/, 'switch refused while 12 bags are on site');

  console.log('\nLegacy project: issue is the cost (unchanged), custody is tracking only');
  const S2 = uuid(), EL = uuid();
  await db.query(`insert into stores (id, project_id, name) values ($1, $2, 'Legacy store')`, [S2, P2]);
  await db.query(`insert into elements (id, project_id, code, element_type) values ($1, $2, 'F1', 'footing')`, [EL, P2]);
  await db.query(`select app.post_ledger($1, $2, $3, 100, 'available', 'opening', 'opening', $4, 'OPEN-2', null, null, null, null, now())`, [P2, S2, CEM, uuid()]);
  const LID = uuid(), LL = uuid();
  await sk('post_miv', { op_id: uuid(), id: LID, project_id: P2, store_id: S2, number: 'LEG-MIV-1', issued_to: U.foreman, receiver_signature: 'signed',
    is_emergency: true, emergency_reason: 'x', lines: [{ id: LL, material_spec_id: CEM, element_id: EL, qty: 20 }] });
  const lc = await one(`select c.is_consumption from stock_ledger l join stock_ledger_costs c on c.ledger_id = l.id where l.doc_line_id = $1`, [LL]);
  ok(lc.is_consumption === true, 'legacy issue still counts as consumption');
  const lb = await one(`select expected from v_custody_balance where project_id = $1 and holder_id = $2`, [P2, U.foreman]).catch(() => null);
  ok((await as(U.foreman, () => one(`select expected from v_custody_balance where project_id = $1 and holder_id = $2`, [P2, U.foreman])))?.expected == 20, 'signed at the counter → 20 in custody at once');
  void lb;
  const LU = uuid();
  await fm('custody_record', { id: LU, project_id: P2, kind: 'use', material_spec_id: CEM, element_id: EL, qty: 20 });
  await act(U.site_engineer, { action: 'verify', move_id: LU });
  ok(!(await one(`select 1 x from custody_costs where move_id = $1`, [LU])), 'legacy: verified use posts no second cost');
  await expectError(sk('reverse_document', { op_id: uuid(), doc_type: 'miv', doc_id: LID, reason: 'test' }), /already in custody|return/, 'an issue already in custody cannot be reversed');

  console.log('\nAccess');
  const ext = await as(U.consultant, async () => ({
    l: await one(`select count(*)::int n from custody_lines`), m: await one(`select count(*)::int n from custody_moves`),
    b: await one(`select count(*)::int n from v_custody_balance`), c: await one(`select count(*)::int n from custody_costs`),
  }));
  ok(ext.l.n === 0 && ext.m.n === 0 && ext.b.n === 0 && ext.c.n === 0, 'consultant sees no custody records or costs');
  const seCost = await as(U.site_engineer, () => one(`select count(*)::int n from custody_costs`));
  ok(seCost.n === 0, 'site engineer sees quantities but no custody costs');
  ok((await as(U.foreman, () => one(`select count(*)::int n from custody_moves where project_id = $1`, [P]))).n > 5, 'project members see the custody ledger');
  await expectError(as(U.foreman, () => db.query(`insert into custody_moves (id, project_id, holder_id, material_spec_id, kind, qty, status, recorded_by) values ($1, $2, $3, $4, 'receive', 100, 'confirmed', $3)`, [uuid(), P, U.foreman, CEM])), /permission|denied|policy/, 'no direct writes to the custody ledger');
  await expectError(as(U.foreman, () => rpc('custody_record', { id: uuid(), project_id: P, kind: 'use', material_spec_id: CEM, element_id: EL, qty: 1 })), /element/, 'F03 a location of another project is rejected');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

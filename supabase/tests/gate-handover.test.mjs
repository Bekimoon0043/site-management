// Gate & handover test (migrations 20261231000070_gate_control.sql, 20261231000071_handover.sql):
//   gate  — expected deliveries without prices, check-in paired to a PO and closed by the GRN, unexpected arrivals flagged,
//           visitor log (briefing required, host notified, privacy), single-use exit pass inside its time window
//           (second exit / expired pass refused and recorded), security report.
//   handover — systems with commissioning tests (failed → retest → commissioned), handover pack checklist with live checks
//           (open snags, systems not commissioned), manager override with reason, warranty start + DLP, warranty claims
//           (due dates, repair verified by someone else, cost only for price roles), inbox items.
//
//   node supabase/tests/gate-handover.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = new PGlite();
const STUBS = readFileSync(join(root, 'tests', 'run.mjs'), 'utf8').match(/const STUBS = `([\s\S]*?)`;/)[1];
const GRANTS = `
grant select, insert, update, delete on all tables in schema public to authenticated;
grant select on all tables in schema public to anon;
grant execute on all functions in schema auth to authenticated, service_role;
`;
const MINE = ['20261231000070', '20261231000071'];

let passed = 0, failed = 0;
const ok = (cond, msg) => { if (cond) { passed++; console.log('  ✓', msg); } else { failed++; console.log('  ✗', msg); } };
async function as(userId, fn) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', '', false)`, [userId ?? '']);
  await db.exec('set role authenticated');
  try { return await fn(); } finally { await db.exec('reset role'); }
}
const rpc = async (name, p) => (await db.query(`select public.${name}($1::jsonb) as r`, [JSON.stringify({ op_id: uuid(), ...p })])).rows[0].r;
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
async function expectError(promise, pattern, msg) {
  try { await promise; ok(false, `${msg} (no error raised)`); }
  catch (e) { ok(pattern.test(e.message), `${msg} → "${e.message}"`); }
}
const inbox = (u, id) => as(u, () => all(`select * from v_my_approvals where entity_id = $1`, [id]));
const day = (d) => new Date(Date.now() + d * 86400e3).toISOString().slice(0, 10);

async function main() {
  console.log('Applying migrations…');
  await db.exec(STUBS);
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    try { await db.exec(readFileSync(join(root, 'migrations', f), 'utf8')); }
    catch (e) {
      if (MINE.some((m) => f.startsWith(m)) || f < '20261231') throw new Error(`${f}: ${e.message}`);
      console.log('  SKIPPED (other module, failed to apply)', f, '—', e.message);
    }
  }
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => MINE.some((m) => f.startsWith(m)))) await db.exec(readFileSync(join(root, 'migrations', f), 'utf8'));
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);
  ok(true, 'migrations applied, gate & handover migrations re-run cleanly');

  const U = {};
  for (const role of ['admin', 'coordinator', 'manager', 'office_engineer', 'site_engineer', 'store_keeper', 'procurement', 'security', 'consultant', 'client']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  U.site2 = uuid();
  await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, 'site2@test.et', '{"full_name":"Site Two"}', '{"role":"site_engineer"}')`, [U.site2]);
  const P = uuid(), P2 = uuid(), S = uuid(), S2 = uuid(), B = uuid(), B2 = uuid(), L1 = uuid(), SUP = uuid(), SUB = uuid();
  await db.query(`insert into projects (id, code, name) values ($1, 'TWR', 'Tower'), ($2, 'OTH', 'Other')`, [P, P2]);
  for (const r of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P, U[r]]);
  await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P2, U.store_keeper]);
  await db.query(`insert into stores (id, project_id, name) values ($1, $2, 'Main store'), ($3, $4, 'Other store')`, [S, P, S2, P2]);
  await db.query(`insert into blocks (id, project_id, code, name) values ($1, $3, 'A', 'Block A'), ($2, $3, 'B', 'Block B')`, [B, B2, P]);
  await db.query(`insert into levels (id, project_id, block_id, code, name) values ($1, $2, $3, 'L1', 'Level 1')`, [L1, P, B]);
  await db.query(`insert into suppliers (id, name) values ($1, 'Mugher Cement')`, [SUP]);
  await db.query(`insert into subcontractors (id, name) values ($1, 'Lift Co PLC')`, [SUB]);
  const CEM = (await one(`select s.id from material_specs s join materials m on m.id = s.material_id where m.name = 'Cement' and s.grade = 'OPC 42.5'`)).id;

  // =====================================================================
  console.log('\nExpected deliveries');
  const PO = uuid(), PO2 = uuid(), POF = uuid();
  await db.query(`insert into purchase_orders (id, project_id, number, supplier_id, delivery_store_id, status, expected_date, created_by)
                  values ($1, $4, 'TWR-PO-0001', $5, $6, 'sent', $7, $8), ($2, $4, 'TWR-PO-0002', $5, $6, 'approved', $9, $8), ($3, $4, 'TWR-PO-0003', $5, $6, 'sent', $10, $8)`,
    [PO, PO2, POF, P, SUP, S, day(0), U.procurement, day(-2), day(5)]);
  await db.query(`insert into po_lines (id, po_id, project_id, line_no, material_spec_id, qty, uom) values
                  (gen_random_uuid(), $1, $4, 1, $5, 200, 'bag'), (gen_random_uuid(), $2, $4, 1, $5, 100, 'bag'), (gen_random_uuid(), $3, $4, 1, $5, 50, 'bag')`, [PO, PO2, POF, P, CEM]);
  const exp = await as(U.security, () => all(`select * from gate_expected_deliveries($1)`, [P]));
  ok(exp.length === 2 && exp.some((r) => r.number === 'TWR-PO-0001' && !r.overdue) && exp.some((r) => r.number === 'TWR-PO-0002' && r.overdue),
    'guard sees today\'s PO and the overdue one — not next week\'s');
  ok(exp[0].lines[0].qty !== undefined && !JSON.stringify(exp).match(/price|rate|amount/i), 'lines show material and quantity only, no prices');
  await expectError(as(U.client, () => all(`select * from gate_expected_deliveries($1)`, [P])), /not allowed/i, 'client cannot see the gate list');
  await expectError(as(U.security, () => all(`select * from gate_expected_deliveries($1)`, [P2])), /not assigned|not a member|member/i, 'not for another project');

  console.log('\nCheck-in at the gate');
  const A1 = uuid();
  await expectError(as(U.security, () => rpc('gate_check_in', { id: A1, project_id: P, kind: 'po', po_id: PO })), /plate/, 'plate required');
  const a1 = await as(U.security, () => rpc('gate_check_in', { id: A1, project_id: P, kind: 'po', po_id: PO, vehicle_plate: '3-a 12345', driver_name: 'Abebe', delivery_note_no: 'DN-77' }));
  ok(a1.number === 'TWR-ARR-0001' && a1.status === 'waiting', `vehicle checked in against the PO (${a1.number})`);
  const again = await as(U.security, () => rpc('gate_check_in', { id: A1, project_id: P, kind: 'po', po_id: PO, vehicle_plate: '3-a 12345' }));
  ok(again.number === a1.number, 'offline retry returns the same arrival');
  ok((await one(`select count(*)::int c from notifications where entity_id = $1 and user_id = $2`, [A1, U.store_keeper])).c === 1, 'store keeper told the delivery is waiting');
  ok((await inbox(U.store_keeper, A1)).length === 1, 'waiting delivery in the store keeper inbox');
  ok((await as(U.security, () => all(`select * from gate_expected_deliveries($1)`, [P]))).find((r) => r.number === 'TWR-PO-0001').arrival_status === 'waiting',
    'gate list shows it arrived');
  await db.query(`insert into grns (id, project_id, number, store_id, supplier_id, po_id, vehicle_plate, received_at, created_by) values ($1, $2, 'TWR-GRN-0001', $3, $4, $5, '3-A12345', now(), $6)`,
    [uuid(), P, S, SUP, PO, U.store_keeper]);
  ok((await one(`select status, grn_id is not null g from gate_arrivals where id = $1`, [A1])).status === 'received', 'posting the GRN for that PO closes the arrival');
  ok((await inbox(U.store_keeper, A1)).length === 0, '…and clears the inbox');

  const AU = uuid();
  await expectError(as(U.security, () => rpc('gate_check_in', { id: AU, project_id: P, kind: 'unexpected', vehicle_plate: 'AA-1', supplier_name: 'Unknown' })), /what the vehicle is bringing/, 'unexpected arrival needs a note');
  await as(U.security, () => rpc('gate_check_in', { id: AU, project_id: P, kind: 'unexpected', vehicle_plate: 'AA-1', supplier_name: 'Sand trader', note: '1 truck of sand' }));
  ok((await one(`select count(*)::int c from alerts where rule = 'unexpected_delivery' and entity_id = $1`, [AU])).c === 1, 'unexpected delivery raises an alert');
  ok((await inbox(U.coordinator, AU)).length === 1, 'unexpected delivery reaches the coordinator inbox');
  await expectError(as(U.security, () => rpc('gate_arrival_action', { arrival_id: AU, action: 'turn_away' })), /why/, 'turning away needs a reason');
  await as(U.security, () => rpc('gate_arrival_action', { arrival_id: AU, action: 'turn_away', reason: 'Nobody ordered sand' }));
  ok((await one(`select status from gate_arrivals where id = $1`, [AU])).status === 'turned_away', 'guard turns it away');
  await expectError(as(U.security, () => rpc('gate_check_in', { id: uuid(), project_id: P, kind: 'po', po_id: uuid(), vehicle_plate: 'X' })), /purchase order of this project/, 'unknown PO refused');
  ok((await as(U.consultant, () => all(`select id from gate_arrivals`))).length === 0, 'consultant reads no gate arrivals');

  // =====================================================================
  console.log('\nVisitors');
  const V = uuid();
  await expectError(as(U.security, () => rpc('visitor_in', { id: V, project_id: P, name: 'Hanna', purpose: 'Site visit', host_id: U.site_engineer })), /safety briefing/, 'briefing required before entry');
  await expectError(as(U.site_engineer, () => rpc('visitor_in', { id: V, project_id: P, name: 'Hanna', purpose: 'Site visit', host_id: U.site_engineer, briefing_ack: true })), /not allowed/, 'only the gate signs visitors in');
  const v = await as(U.security, () => rpc('visitor_in', { id: V, project_id: P, name: 'Hanna Tesfaye', company: 'Consult PLC', purpose: 'Rebar inspection',
    host_id: U.site_engineer, id_number: 'ID-123', phone: '0911', briefing_ack: true, ppe_issued: 'Helmet, vest' }));
  ok(v.number === 'TWR-VIS-0001' && v.status === 'on_site', 'visitor signed in');
  ok((await one(`select count(*)::int c from notifications where entity_id = $1 and user_id = $2`, [V, U.site_engineer])).c === 1, 'host notified');
  ok((await as(U.site_engineer, () => all(`select id from site_visitors`))).length === 1, 'host sees their visitor');
  ok((await as(U.store_keeper, () => all(`select id from site_visitors`))).length === 0, 'others cannot read the visitor log (ID numbers)');
  await as(U.security, () => rpc('visitor_out', { visitor_id: V }));
  const vo = await as(U.security, () => rpc('visitor_out', { visitor_id: V }));
  ok(vo.already === true && (await one(`select status from site_visitors where id = $1`, [V])).status === 'left', 'signed out; a second sign-out is harmless');

  // =====================================================================
  console.log('\nExit pass: one use, time window');
  const GP = uuid();
  await as(U.store_keeper, () => rpc('save_gate_pass', { id: GP, project_id: P, number: 'TWR-GP-0001', pass_type: 'non_returnable', destination: 'Scrap buyer',
    purpose: 'Scrap sale', submit: true, lines: [{ id: uuid(), description: 'Empty bags', qty: 300, uom: 'pcs' }] }));
  await as(U.coordinator, () => rpc('gate_pass_action', { gate_pass_id: GP, action: 'approve' }));
  const gp = await one(`select valid_from, valid_until from gate_passes where id = $1`, [GP]);
  ok(gp.valid_from && gp.valid_until && (new Date(gp.valid_until) - new Date(gp.valid_from)) === 24 * 3600e3, 'approval sets a 24-hour exit window');
  const ex1 = await as(U.security, () => rpc('verify_gate_pass', { id: uuid(), gate_pass_id: GP, matches: true }));
  ok(ex1.matched && ex1.status === 'exited', 'first exit accepted');
  const ex2 = await as(U.security, () => rpc('verify_gate_pass', { id: uuid(), gate_pass_id: GP, matches: true }));
  ok(ex2.refused === true && /one exit only/.test(ex2.reason), `second exit refused: "${ex2.reason}"`);
  ok((await one(`select count(*)::int c from gate_events where gate_pass_id = $1 and event = 'exit_refused'`, [GP])).c === 1, 'refusal recorded');
  ok((await one(`select count(*)::int c from alerts where rule = 'gate_pass_refused' and entity_id = $1 and severity = 'critical'`, [GP])).c === 1, 'reuse attempt raises a critical alert');

  const GP2 = uuid();
  await as(U.store_keeper, () => rpc('save_gate_pass', { id: GP2, project_id: P, number: 'TWR-GP-0002', pass_type: 'returnable', destination: 'Yard', purpose: 'Repair',
    expected_return: day(-1), submit: true, lines: [{ id: uuid(), description: 'Scaffold', qty: 10, uom: 'pcs' }] }));
  await as(U.coordinator, () => rpc('gate_pass_action', { gate_pass_id: GP2, action: 'approve' }));
  await expectError(as(U.security, () => rpc('set_gate_pass_window', { gate_pass_id: GP2, valid_until: new Date(Date.now() + 9 * 86400e3).toISOString() })), /not allowed|requester/i, 'guard cannot change the window');
  await expectError(as(U.coordinator, () => rpc('set_gate_pass_window', { gate_pass_id: GP2, valid_until: new Date(Date.now() + 9 * 86400e3).toISOString() })), /at most 7 days/, 'window at most 7 days');
  await db.query(`update gate_passes set valid_from = now() - interval '3 days', valid_until = now() - interval '1 hour' where id = $1`, [GP2]);
  const exp2 = await as(U.security, () => rpc('verify_gate_pass', { id: uuid(), gate_pass_id: GP2, matches: true }));
  ok(exp2.refused && /expired/.test(exp2.reason) && exp2.status === 'approved', `expired pass refused: "${exp2.reason}"`);
  await as(U.store_keeper, () => rpc('set_gate_pass_window', { gate_pass_id: GP2, valid_from: new Date().toISOString(), valid_until: new Date(Date.now() + 3600e3).toISOString() }));
  ok((await as(U.security, () => rpc('verify_gate_pass', { id: uuid(), gate_pass_id: GP2, matches: true }))).status === 'exited', 'requester renews the window → exit accepted');

  console.log('\nSecurity report');
  const rep = await as(U.coordinator, async () => (await one(`select gate_report($1, $2::date, $3::date) r`, [P, day(-7), day(0)])).r);
  ok(rep.refused.length === 2, 'refused exits listed');
  ok(rep.unpaired.some((x) => x.kind === 'unexpected'), 'unexpected / unpaired delivery listed');
  ok(rep.overdue_returnables.some((x) => x.number === 'TWR-GP-0002' && x.days_late >= 1), 'overdue returnable listed');
  ok(Array.isArray(rep.after_hours) && rep.visitors_on_site === 0, 'after-hours list and visitors on site returned');
  await expectError(as(U.site_engineer, async () => one(`select gate_report($1, $2::date, $3::date) r`, [P, day(-7), day(0)])), /not allowed/, 'site engineer cannot read gate reports');

  // =====================================================================
  console.log('\nCommissioning');
  const SYS = uuid(), SYSB = uuid();
  await expectError(as(U.store_keeper, () => rpc('save_commissioning_system', { id: SYS, project_id: P, name: 'Lift L1' })), /cannot change commissioning/, 'store keeper cannot register systems');
  const sys = await as(U.site_engineer, () => rpc('save_commissioning_system', { id: SYS, project_id: P, name: 'Passenger lift L1', category: 'lift', block_id: B,
    subcontractor_id: SUB, warranty_months: 24, installed_on: day(-10) }));
  ok(sys.number === 'TWR-SYS-0001', 'lift registered');
  await as(U.site_engineer, () => rpc('save_commissioning_system', { id: SYSB, project_id: P, name: 'Booster pump', category: 'pump', block_id: B2 }));
  await expectError(as(U.coordinator, () => rpc('commission_system', { system_id: SYS })), /at least one commissioning test/, 'no tests → cannot commission');
  const T1 = uuid();
  await as(U.site_engineer, () => rpc('save_commissioning_test', { id: T1, system_id: SYS, title: 'Load test', procedure: '125% rated load', required_witnesses: 'Consultant, lift subcontractor' }));
  ok((await one(`select status from commissioning_systems where id = $1`, [SYS])).status === 'testing', 'planned test → testing');
  await expectError(as(U.site_engineer, () => rpc('save_commissioning_test', { id: T1, system_id: SYS, title: 'Load test', result: 'failed' })), /witnessed/, 'result needs the witness');
  await as(U.site_engineer, () => rpc('save_commissioning_test', { id: T1, system_id: SYS, title: 'Load test', result: 'failed', witnessed_by: 'Consultant A', remarks: 'Brake slipped' }));
  await expectError(as(U.coordinator, () => rpc('commission_system', { system_id: SYS })), /failed test/, 'failed test blocks commissioning');
  await expectError(as(U.site_engineer, () => rpc('save_commissioning_test', { id: T1, system_id: SYS, title: 'Load test', result: 'passed', witnessed_by: 'x' })), /retest/, 'a recorded result cannot be overwritten');
  await as(U.site_engineer, () => rpc('save_commissioning_test', { id: uuid(), system_id: SYS, retest_of: T1, result: 'passed', witnessed_by: 'Consultant A' }));
  ok((await one(`select status from commissioning_systems where id = $1`, [SYS])).status === 'tested', 'retest passed → tested');
  await expectError(as(U.site_engineer, () => rpc('commission_system', { system_id: SYS })), /not allowed/, 'site engineer cannot declare commissioned');
  await as(U.coordinator, () => rpc('commission_system', { system_id: SYS }));
  ok((await one(`select status from commissioning_systems where id = $1`, [SYS])).status === 'commissioned', 'coordinator commissions the lift');

  // =====================================================================
  console.log('\nHandover pack');
  const H = uuid();
  const h = await as(U.office_engineer, () => rpc('save_handover_pack', { id: H, project_id: P, title: 'Block A apartments', block_id: B, handover_to: 'Client', dlp_months: 12 }));
  ok(h.number === 'TWR-HO-0001' && (await one(`select count(*)::int c from handover_pack_items where pack_id = $1`, [H])).c === 9, 'pack created with the 9-item checklist');
  await db.query(`insert into snags (id, project_id, number, title, block_id, level_id, raised_by) values ($1, $2, 'TWR-SN-1', 'Cracked tile', $3, $4, $5)`, [uuid(), P, B, L1, U.site_engineer]);
  await db.query(`insert into snags (id, project_id, number, title, block_id, raised_by) values ($1, $2, 'TWR-SN-2', 'Block B door', $3, $4)`, [uuid(), P, B2, U.site_engineer]);
  let st = await as(U.coordinator, async () => (await one(`select handover_pack_status($1) r`, [H])).r);
  ok(st.open_snags === 1 && st.systems_not_commissioned === 0 && st.systems_total === 1 && st.ready === false, 'live checks: 1 open snag in Block A (Block B ignored), lift commissioned');
  const items = st.items;
  const keys = items.find((i) => i.kind === 'keys');
  await expectError(as(U.site_engineer, () => rpc('handover_item_action', { item_id: keys.id, status: 'done' })), /number of keys/, 'keys need a count');
  for (const i of items) {
    const detail = i.kind === 'keys' ? '48 keys, 12 cards' : i.kind === 'meter_readings' ? 'EEP 10234 kWh, AAWSA 512 m3' : i.kind === 'training' ? 'Not needed' : 'ok';
    await as(U.site_engineer, () => rpc('handover_item_action', { item_id: i.id, status: i.kind === 'training' ? 'not_applicable' : 'done', detail }));
  }
  st = await as(U.coordinator, async () => (await one(`select handover_pack_status($1) r`, [H])).r);
  ok(st.items_outstanding === 1 && st.ready === false, 'open-defects item stays outstanding while the snag is open');
  await expectError(as(U.coordinator, () => rpc('hand_over_pack', { pack_id: H, received_by_name: 'Client rep' })), /checklist is not complete/, 'incomplete checklist blocks handover');
  await expectError(as(U.coordinator, () => rpc('hand_over_pack', { pack_id: H, received_by_name: 'Client rep', override_reason: 'Client accepted the tile snag list' })), /Only a manager/, 'coordinator cannot override');
  const ho = await as(U.manager, () => rpc('hand_over_pack', { pack_id: H, received_by_name: 'Client rep', override_reason: 'Client accepted the open tile snag to be fixed in DLP' }));
  ok(ho.status === 'handed_over' && ho.override === true, 'manager hands over with a written reason');
  const sysAfter = await one(`select status, warranty_starts_on, warranty_expires_on from commissioning_systems where id = $1`, [SYS]);
  ok(sysAfter.status === 'handed_over' && sysAfter.warranty_starts_on && sysAfter.warranty_expires_on, 'lift handed over and its 24-month warranty started');
  ok((await one(`select dlp_ends_on is not null d from handover_packs where id = $1`, [H])).d, 'defects-liability period end date set');
  await expectError(as(U.site_engineer, () => rpc('handover_item_action', { item_id: keys.id, status: 'pending' })), /closed/, 'a handed-over pack is closed');

  // =====================================================================
  console.log('\nWarranty claims');
  const W = uuid();
  await expectError(as(U.site_engineer, () => rpc('save_warranty_claim', { id: W, project_id: P, defect: 'Lift door', responsible_type: 'subcontractor' })), /subcontractor responsible/, 'subcontractor needed');
  const wc = await as(U.site_engineer, () => rpc('save_warranty_claim', { id: W, project_id: P, system_id: SYS, pack_id: H, defect: 'Lift door does not close on L3',
    priority: 'urgent', responsible_type: 'subcontractor', subcontractor_id: SUB, reported_by_name: 'Apartment 3B' }));
  const wrow = await one(`select response_due, repair_due, block_id, owner_id from warranty_claims where id = $1`, [W]);
  ok(wc.number === 'TWR-WC-0001' && wrow.block_id === B && wrow.owner_id === U.site_engineer, 'claim registered, location from the system, owner = reporter');
  ok(wrow.repair_due.toISOString?.().slice(0, 10) === day(3) || String(wrow.repair_due).includes(day(3).slice(5)), 'urgent: repair due in 3 days');
  ok((await inbox(U.site_engineer, W)).length === 1, 'claim in the owner\'s inbox');
  await as(U.site_engineer, () => rpc('warranty_claim_action', { claim_id: W, action: 'acknowledge' }));
  await expectError(as(U.site_engineer, () => rpc('warranty_claim_action', { claim_id: W, action: 'repaired' })), /what was repaired/, 'repair note required');
  await as(U.site_engineer, () => rpc('warranty_claim_action', { claim_id: W, action: 'repaired', note: 'Door sensor replaced by Lift Co' }));
  await expectError(as(U.site_engineer, () => rpc('warranty_claim_action', { claim_id: W, action: 'verify' })), /Someone other/, 'the person who recorded the repair cannot verify it');
  ok((await inbox(U.site2, W)).length === 1 && (await inbox(U.site_engineer, W)).length === 0, 'verification goes to someone else');
  await as(U.site2, () => rpc('warranty_claim_action', { claim_id: W, action: 'verify', note: 'Checked 10 cycles' }));
  await as(U.site2, () => rpc('warranty_claim_action', { claim_id: W, action: 'close' }));
  ok((await one(`select status from warranty_claims where id = $1`, [W])).status === 'closed', 'verified and closed');
  await expectError(as(U.site_engineer, () => rpc('warranty_claim_action', { claim_id: W, action: 'cost', repair_cost: 5000 })), /see prices/, 'site engineer cannot record cost');
  await as(U.manager, () => rpc('warranty_claim_action', { claim_id: W, action: 'cost', repair_cost: 5000, recovery_status: 'to_recover' }));
  ok((await as(U.site_engineer, () => one(`select repair_cost from v_warranty_claims where id = $1`, [W]))).repair_cost === null, 'cost hidden from non-price roles in the view');
  ok(Number((await as(U.manager, () => one(`select repair_cost from v_warranty_claims where id = $1`, [W]))).repair_cost) === 5000, 'manager sees the cost');
  const W2 = uuid();
  await as(U.site_engineer, () => rpc('save_warranty_claim', { id: W2, project_id: P, defect: 'Paint peeling', reported_on: day(-20), owner_id: U.site_engineer }));
  ok((await as(U.site_engineer, () => one(`select is_overdue from v_warranty_claims where id = $1`, [W2]))).is_overdue === true, 'old claim shows overdue');
  ok((await one(`select app.warranty_reminders() n`)).n >= 1, 'daily reminder runs');
  await expectError(as(U.coordinator, () => rpc('warranty_claim_action', { claim_id: W2, action: 'reject' })), /why the claim is rejected/, 'reject needs a reason');

  console.log('\nAccess');
  for (const r of ['consultant', 'client']) {
    const n = await as(U[r], async () => ({ s: (await all(`select id from commissioning_systems`)).length, h: (await all(`select id from handover_packs`)).length,
      w: (await all(`select id from warranty_claims`)).length }));
    ok(n.s + n.h + n.w === 0, `${r} reads no commissioning, handover or warranty records`);
  }
  await expectError(as(U.site_engineer, () => db.query(`insert into warranty_claims (id, project_id, number, defect, reported_on, response_due, repair_due) values ($1, $2, 'X', 'x', current_date, current_date, current_date)`, [uuid(), P])),
    /permission|denied|policy/, 'no direct writes');
  for (const f of ['gate_check_in', 'visitor_in', 'verify_gate_pass', 'save_warranty_claim', 'hand_over_pack']) {
    const g = await one(`select has_function_privilege('anon', 'public.${f}(jsonb)', 'execute') a`);
    ok(g.a === false, `anon cannot run ${f}`);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });

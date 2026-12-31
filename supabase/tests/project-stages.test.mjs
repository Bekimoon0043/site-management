// Project stages test (migration 20261231000050_project_stages.sql, spec M03): recorded stage decisions,
// allowed transitions, the on-hold block on new requests / RFQs / orders / store issues (receipts still allowed),
// restart with a readiness note and named restart authority, defects period, the closure checklist with a manager
// override, admin-only reopening, and that the stage cannot be changed by a direct update.
//
//   node supabase/tests/project-stages.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = new PGlite();
const MINE = '20261231000050_project_stages.sql';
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
const checklist = async (pid) => (await db.query(`select public.project_closure_checklist($1::uuid) as r`, [pid])).rows[0].r;
const rpc = async (name, p) => (await db.query(`select public.${name}($1::jsonb) as r`, [JSON.stringify(p)])).rows[0].r;
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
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
      // other 31 Dec modules are written in parallel; mine must apply
      if (f === MINE || f < '20261231') throw new Error(`${f}: ${e.message}`);
      console.log('  SKIPPED (parallel work, failed to apply)', f, '—', e.message);
    }
  }
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);

  const U = {};
  for (const role of ['admin', 'manager', 'coordinator', 'procurement', 'store_keeper', 'site_engineer', 'consultant']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  U.manager2 = uuid();
  await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, 'm2@test.et', '{"full_name":"Second manager"}', '{"role":"manager"}')`, [U.manager2]);
  const P = uuid(), ST = uuid(), EL = uuid();
  await db.query(`insert into projects (id, code, name) values ($1, 'TWR', 'Tower')`, [P]);
  for (const r of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P, U[r]]);
  await db.query(`insert into stores (id, project_id, name, store_type) values ($1, $2, 'Main store', 'main')`, [ST, P]);
  await db.query(`insert into elements (id, project_id, code, element_type) values ($1, $2, 'S1', 'slab')`, [EL, P]);
  const CEM = (await one(`select id from material_specs limit 1`)).id;
  const S = [uuid(), uuid(), uuid()];
  for (const [i, s] of S.entries()) await db.query(`insert into suppliers (id, name) values ($1, $2)`, [s, `Supplier ${i + 1}`]);
  await db.query(`select app.post_ledger($1, $2, $3, 500, 'available', 'opening', 'opening', $4, 'OPEN-1', null, null, null, null, now())`, [P, ST, CEM, uuid()]);

  const stage = (user, p) => as(user, () => rpc('set_project_stage', { op_id: uuid(), project_id: P, ...p }));
  const rfq = (n) => as(U.procurement, () => rpc('save_rfq', { op_id: uuid(), id: uuid(), project_id: P, number: `TWR-RFQ-T-00${n}`, title: 'Cement',
    send: true, lines: [{ id: uuid(), material_spec_id: CEM, qty: 100 }], suppliers: S.map((s) => ({ id: uuid(), supplier_id: s, sent_via: 'phone' })) }));
  const miv = (n) => as(U.store_keeper, () => rpc('post_miv', { op_id: uuid(), id: uuid(), project_id: P, store_id: ST, number: `TWR-MIV-T-00${n}`,
    issued_to: U.site_engineer, is_emergency: true, emergency_reason: 'Pour tonight', lines: [{ id: uuid(), material_spec_id: CEM, element_id: EL, qty: 5 }] }));
  const mrInsert = (n) => db.query(`insert into material_requests (id, project_id, number, requested_by, requester_role, required_date)
    values ($1, $2, $3, $4, 'site_engineer', current_date + 7)`, [uuid(), P, `TWR-MR-T-00${n}`, U.site_engineer]);

  // =====================================================================
  console.log('\nExisting projects keep working');
  const p0 = await one(`select stage, stage_since from projects where id = $1`, [P]);
  ok(p0.stage === 'execution' && p0.stage_since, 'a project starts in execution with a stage date');
  await rfq(1);
  ok(true, 'RFQ sent while in execution');
  await miv(1);
  ok(true, 'store issue while in execution');

  // a PO that exists before the hold, to receive against later
  const R3 = uuid(), RL3 = uuid(), Q3 = [uuid(), uuid(), uuid()], PO = uuid();
  await as(U.procurement, () => rpc('save_rfq', { op_id: uuid(), id: R3, project_id: P, number: 'TWR-RFQ-T-0003', title: 'Rebar', send: true,
    delivery_store_id: ST, lines: [{ id: RL3, material_spec_id: CEM, qty: 200 }], suppliers: S.map((s) => ({ id: uuid(), supplier_id: s, sent_via: 'phone' })) }));
  for (const [i, pr] of [116, 119, 117].entries()) {
    await as(U.procurement, () => rpc('record_quotation', { op_id: uuid(), id: uuid(), rfq_id: R3, supplier_id: S[i], number: `TWR-QT-T-01${i}`,
      quote_date: '2026-11-03', delivery_days: 5, lines: [{ id: Q3[i], rfq_line_id: RL3, unit_price: pr }] }));
  }
  await as(U.coordinator, () => rpc('award_rfq', { op_id: uuid(), rfq_id: R3, create_po: true, pos: [{ id: PO, number: 'TWR-PO-T-0001', supplier_id: S[0] }],
    awards: [{ id: uuid(), rfq_line_id: RL3, quotation_line_id: Q3[0] }] }));
  let po = await one(`select status from purchase_orders where id = $1`, [PO]);
  if (po.status === 'submitted') await as(U.manager, () => rpc('po_action', { op_id: uuid(), po_id: PO, action: 'approve' }));
  ok((await one(`select status from purchase_orders where id = $1`, [PO])).status === 'approved', 'PO approved before the hold');

  console.log('\nWho may change the stage, and to what');
  await expectError(stage(U.site_engineer, { stage: 'suspended', reason: 'Payment delay' }), /not allowed/i, 'a site engineer cannot change the stage');
  await expectError(stage(U.manager, { stage: 'closed', reason: 'Done already' }), /cannot move to closed/, 'execution cannot jump to closed');
  await expectError(stage(U.manager, { stage: 'suspended', reason: '' }), /reason/, 'a reason is required');
  await expectError(db.query(`update projects set stage = 'suspended' where id = $1`, [P]), /Project settings/, 'the stage cannot be changed by a direct update');
  await expectError(as(U.manager, () => db.query(`insert into project_stage_events (project_id, to_stage, reason, effective_date) values ($1, 'closed', 'x', current_date)`, [P])),
    /permission|denied|policy/, 'no direct writes to the stage history');

  console.log('\nOn hold: new commitments blocked, receipts and settlements allowed');
  const s1 = await stage(U.manager, { stage: 'suspended', reason: 'Client payment delayed — site on hold', restart_by: U.manager2 });
  ok(s1.ok && s1.stage === 'suspended', 'manager puts the project on hold, naming who may restart it');
  const p1 = await one(`select stage, resume_stage, restart_by from projects where id = $1`, [P]);
  ok(p1.stage === 'suspended' && p1.resume_stage === 'execution' && p1.restart_by === U.manager2, 'project remembers where to resume and who restarts it');
  ok((await one(`select count(*)::int n from notifications where user_id = $1 and title like 'TWR is now on hold'`, [U.store_keeper])).n === 1, 'the team is told the project is on hold');
  await expectError(rfq(2), /on hold .* new requests for quotation/, 'a new RFQ is refused');
  await expectError(miv(2), /on hold .* new store issues/, 'a new store issue is refused');
  await expectError(mrInsert(1), /on hold .* new material requests/, 'a new material request is refused');
  await expectError(as(U.procurement, () => rpc('po_action', { op_id: uuid(), po_id: PO, action: 'send' })), /on hold/, 'sending an approved PO to the supplier is refused');
  const pl = await one(`select id from po_lines where po_id = $1`, [PO]);
  await db.query(`update purchase_orders set status = 'sent' where id = $1`, [PO]).catch(() => {});
  ok((await one(`select status from purchase_orders where id = $1`, [PO])).status === 'approved', 'the hold also covers direct status changes');
  ok(await one(`select app.project_open_for($1, 'settlement') as v`, [P]).then((r) => r.v === true), 'settlements (payroll, certificates for work done) stay open on hold');
  ok(await one(`select app.project_open_for($1, 'commitment') as v`, [P]).then((r) => r.v === false), 'commitments are closed on hold');
  // receipt against the existing PO is allowed (store keeper)
  await db.query(`select set_config('app.stage_change', 'on', false)`);
  await db.query(`update projects set stage = 'execution' where id = $1`, [P]);
  await as(U.procurement, () => rpc('po_action', { op_id: uuid(), po_id: PO, action: 'send' }));
  await db.query(`update projects set stage = 'suspended' where id = $1`, [P]);
  await db.query(`select set_config('app.stage_change', '', false)`);
  await as(U.store_keeper, () => rpc('post_grn', { op_id: uuid(), id: uuid(), project_id: P, number: 'TWR-GRN-T-0001', store_id: ST, po_id: PO,
    received_at: new Date().toISOString(), lines: [{ id: uuid(), material_spec_id: CEM, po_line_id: pl.id, qty_delivered: 50 }] }));
  ok((await one(`select status from purchase_orders where id = $1`, [PO])).status === 'partially_received', 'a delivery against an existing order is still received on hold');

  console.log('\nRestart');
  await expectError(stage(U.manager2, { stage: 'execution', reason: 'Payment received' }), /ready to restart/, 'restart needs a readiness note');
  await expectError(stage(U.manager, { stage: 'execution', reason: 'Payment received', readiness_note: 'Crews back, safety briefing done, cement on site' }),
    /Only Second manager may restart/, 'only the named restart authority (or an admin) restarts');
  const s2 = await stage(U.manager2, { stage: 'execution', reason: 'Payment received', readiness_note: 'Crews back, safety briefing done, cement on site' });
  ok(s2.stage === 'execution', 'the named manager restarts the project');
  const ev = await one(`select readiness_note, from_stage, decided_by from project_stage_events where project_id = $1 and to_stage = 'execution'`, [P]);
  ok(ev && ev.from_stage === 'suspended' && /safety briefing/.test(ev.readiness_note) && ev.decided_by === U.manager2, 'restart decision recorded with the readiness note');
  await rfq(4);
  ok(true, 'RFQs can be sent again after the restart');

  console.log('\nHandover, defects period and closure checklist');
  await stage(U.manager, { stage: 'handover', reason: 'Practical completion of Tower A' });
  const s3 = await stage(U.manager, { stage: 'defects', reason: 'Handed over to the client', defects_ends_on: '2027-12-31' });
  ok(s3.stage === 'defects' && s3.defects_ends_on === '2027-12-31', 'defects period with its end date');
  const cl = await as(U.coordinator, () => checklist(P));
  const item = (k) => cl.items.find((i) => i.key === k);
  ok(!cl.clear && cl.blocking > 0, `checklist shows ${cl.blocking} blocking item(s)`);
  ok(item('purchase_orders')?.count >= 1, 'open purchase orders are listed');
  ok(item('stock')?.count >= 1, 'store stock left is listed');
  ok(item('defects_period')?.blocking === true, 'a running defects period blocks closing');
  ok(!cl.items.some((i) => 'amount' in i), 'the checklist carries counts only, no amounts');
  await expectError(as(U.consultant, () => checklist(P)), /not allowed|not assigned|denied/i, 'external accounts do not see the checklist');
  await expectError(stage(U.manager, { stage: 'closed', reason: 'Final account agreed' }), /still block closing/, 'cannot close with open items and no override');
  const s4 = await stage(U.manager, { stage: 'closed', reason: 'Final account agreed', override_reason: 'Remaining stock transferred to Bole site by memo 14' });
  ok(s4.stage === 'closed', 'manager closes with a written override');
  const ce = await one(`select override_reason, checklist from project_stage_events where project_id = $1 and to_stage = 'closed'`, [P]);
  ok(/memo 14/.test(ce.override_reason) && Array.isArray(ce.checklist) && ce.checklist.length > 5, 'override and a snapshot of the checklist are kept');

  console.log('\nClosed');
  await expectError(rfq(5), /closed .* new requests for quotation/, 'a closed project refuses new RFQs');
  ok(await one(`select app.project_open_for($1, 'settlement') as v`, [P]).then((r) => r.v === false), 'a closed project refuses new payrolls and certificates too');
  await expectError(stage(U.manager, { stage: 'defects', reason: 'Client claim after closing' }), /Only an admin can reopen/, 'a manager cannot reopen a closed project');
  await db.query(`insert into project_members (project_id, user_id) values ($1, $2) on conflict do nothing`, [P, U.admin]);
  const s5 = await as(U.admin, () => rpc('set_project_stage', { op_id: uuid(), project_id: P, stage: 'defects', reason: 'Client warranty claim on the lift' }));
  ok(s5.stage === 'defects', 'an admin reopens it into the defects period');
  ok((await one(`select count(*)::int n from project_stage_events where project_id = $1`, [P])).n === 6, 'every decision is in the history (6)');

  console.log('\nIdempotency and access');
  const op = uuid();
  const a1 = await as(U.manager, () => rpc('set_project_stage', { op_id: op, project_id: P, stage: 'handover', reason: 'Re-inspection of the lift' }));
  const a2 = await as(U.manager, () => rpc('set_project_stage', { op_id: op, project_id: P, stage: 'handover', reason: 'Re-inspection of the lift' }));
  ok(a1.id === a2.id, 'a retried stage change (same op_id) is applied once');
  const an = await one(`select has_function_privilege('anon', 'public.set_project_stage(jsonb)', 'execute') a, has_function_privilege('anon', 'public.project_closure_checklist(uuid)', 'execute') b`);
  ok(!an.a && !an.b, 'anonymous callers cannot run the stage functions');
  const hist = await as(U.consultant, () => one(`select count(*)::int n from project_stage_events`));
  ok(hist.n === 0, 'external accounts do not read the stage history');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });

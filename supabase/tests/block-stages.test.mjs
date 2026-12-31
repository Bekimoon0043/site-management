// Block stages test (migration 20261231000094_block_stages.sql): a stage per block with recorded decisions,
// allowed moves, the project overriding its blocks, the block hold on new requests / store issues / RFQ and PO
// lines tagged to the block, handover linked to the block's handover pack, admin-only reopening, and the project
// closing only when every block is closed.
//
//   node supabase/tests/block-stages.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = new PGlite();
const MINE = '20261231000094_block_stages.sql';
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
  const P = uuid(), ST = uuid(), BA = uuid(), BB = uuid(), ELA = uuid(), ELB = uuid();
  await db.query(`insert into projects (id, code, name) values ($1, 'TWR', 'Tower')`, [P]);
  for (const r of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P, U[r]]);
  await db.query(`insert into stores (id, project_id, name, store_type) values ($1, $2, 'Main store', 'main')`, [ST, P]);
  await db.query(`insert into blocks (id, project_id, code, name) values ($1, $3, 'A', 'Tower A'), ($2, $3, 'B', 'Tower B')`, [BA, BB, P]);
  await db.query(`insert into elements (id, project_id, block_id, code, element_type) values ($1, $3, $4, 'A-S1', 'slab'), ($2, $3, $5, 'B-S1', 'slab')`, [ELA, ELB, P, BA, BB]);
  const CEM = (await one(`select id from material_specs limit 1`)).id;
  const S = [uuid(), uuid(), uuid()];
  for (const [i, s] of S.entries()) await db.query(`insert into suppliers (id, name) values ($1, $2)`, [s, `Supplier ${i + 1}`]);
  await db.query(`select app.post_ledger($1, $2, $3, 500, 'available', 'opening', 'opening', $4, 'OPEN-1', null, null, null, null, now())`, [P, ST, CEM, uuid()]);

  const bstage = (user, block, p) => as(user, () => rpc('set_block_stage', { op_id: uuid(), block_id: block, ...p }));
  const pstage = (user, p) => as(user, () => rpc('set_project_stage', { op_id: uuid(), project_id: P, ...p }));
  let n = 0;
  const miv = (el) => as(U.store_keeper, () => rpc('post_miv', { op_id: uuid(), id: uuid(), project_id: P, store_id: ST, number: `TWR-MIV-T-${++n}`,
    issued_to: U.site_engineer, is_emergency: true, emergency_reason: 'Pour tonight', lines: [{ id: uuid(), material_spec_id: CEM, element_id: el, qty: 5 }] }));
  const mrInsert = (block, id = uuid()) => db.query(`insert into material_requests (id, project_id, block_id, number, requested_by, requester_role, required_date)
    values ($1, $2, $3, $4, $5, 'site_engineer', current_date + 7)`, [id, P, block, `TWR-MR-T-${++n}`, U.site_engineer]);
  const mrLine = async (mr) => { const id = uuid();
    await db.query(`insert into mr_lines (id, mr_id, project_id, line_no, material_spec_id, qty) values ($1, $2, $3, 1, $4, 10)`, [id, mr, P, CEM]); return id; };
  const rfqWithLine = (mrl) => as(U.procurement, () => rpc('save_rfq', { op_id: uuid(), id: uuid(), project_id: P, number: `TWR-RFQ-T-${++n}`, title: 'Cement',
    send: true, lines: [{ id: uuid(), material_spec_id: CEM, qty: 10, mr_line_id: mrl }], suppliers: S.map((s) => ({ id: uuid(), supplier_id: s, sent_via: 'phone' })) }));

  // =====================================================================
  console.log('\nBlocks start without a stage of their own');
  const b0 = await one(`select stage from blocks where id = $1`, [BA]);
  ok(b0.stage === null, 'a block has no stage of its own at first');
  ok((await one(`select app.block_effective_stage($1) s`, [BA])).s === 'execution', 'its effective stage is the project stage');
  const MRA0 = uuid();
  await mrInsert(BA, MRA0);
  const MRL_A0 = await mrLine(MRA0);
  await db.query(`update material_requests set status = 'approved' where id = $1`, [MRA0]);
  const MRA1 = uuid();
  await mrInsert(BA, MRA1);
  await miv(ELA);
  ok(true, 'requests and store issues for the block work as before');

  // a PO raised from block B's request before B is closed off, to test sending later
  const MRB0 = uuid();
  await mrInsert(BB, MRB0);
  const MRL_B0 = await mrLine(MRB0);
  const POB = uuid();
  await db.query(`insert into purchase_orders (id, project_id, number, supplier_id, delivery_store_id, status, created_by) values ($1, $2, 'TWR-PO-T-B', $3, $4, 'draft', $5)`,
    [POB, P, S[0], ST, U.procurement]);
  await db.query(`insert into po_lines (id, po_id, project_id, line_no, material_spec_id, qty, mr_line_id) values ($1, $2, $3, 1, $4, 10, $5)`, [uuid(), POB, P, CEM, MRL_B0]);

  console.log('\nWho may change a block stage, and to what');
  await expectError(bstage(U.site_engineer, BA, { stage: 'suspended', reason: 'Crane down' }), /not allowed/i, 'a site engineer cannot change a block stage');
  await expectError(bstage(U.manager, BA, { stage: 'closed', reason: 'Done already' }), /cannot move to closed/, 'a block without a stage cannot jump to closed');
  await expectError(bstage(U.manager, BA, { stage: 'execution', reason: '' }), /reason/, 'a reason is required');
  await expectError(db.query(`update blocks set stage = 'closed' where id = $1`, [BA]), /Project stage → Blocks/, 'the block stage cannot be changed by a direct update');
  await expectError(as(U.manager, () => db.query(`insert into block_stage_events (project_id, block_id, to_stage, reason, effective_date) values ($1, $2, 'closed', 'x', current_date)`, [P, BA])),
    /permission|denied|policy/, 'no direct writes to the block stage history');
  await db.query(`update blocks set name = 'Tower A (residential)' where id = $1`, [BA]);
  ok((await one(`select name from blocks where id = $1`, [BA])).name === 'Tower A (residential)', 'other block fields still edit normally');

  const e1 = await bstage(U.manager, BA, { stage: 'execution', reason: 'Superstructure under way' });
  ok(e1.ok && e1.stage === 'execution', 'manager sets block A to execution');
  const e2 = await bstage(U.manager, BB, { stage: 'execution', reason: 'Foundations started' });
  ok(e2.stage === 'execution', 'block B in execution too');

  console.log('\nBlock on hold: only that block refuses new commitments');
  await bstage(U.manager, BA, { stage: 'suspended', reason: 'Crane breakdown on Tower A', restart_by: U.manager2 });
  const bs = await one(`select stage, resume_stage, restart_by from blocks where id = $1`, [BA]);
  ok(bs.stage === 'suspended' && bs.resume_stage === 'execution' && bs.restart_by === U.manager2, 'block remembers where to resume and who restarts it');
  ok((await one(`select count(*)::int n from notifications where user_id = $1 and title = 'TWR block A is now on hold'`, [U.store_keeper])).n === 1, 'the team is told');
  await expectError(mrInsert(BA), /block A .* on hold .* new material requests/, 'a new material request for block A is refused');
  await expectError(miv(ELA), /block A .* new store issues/, 'a store issue to an element of block A is refused');
  await mrInsert(BB);
  await miv(ELB);
  ok(true, 'block B still takes requests and store issues');
  await mrInsert(null);
  ok(true, 'requests not tagged to a block are not affected');
  await expectError(db.query(`update material_requests set status = 'submitted' where id = $1`, [MRA1]), /block A/, 'moving an existing block A request forward is refused');
  await expectError(rfqWithLine(MRL_A0), /block A .* new requests for quotation/, 'an RFQ line raised from a block A request is refused');

  console.log('\nRestart');
  await expectError(bstage(U.manager2, BA, { stage: 'execution', reason: 'Crane repaired' }), /ready to restart/, 'restart needs a readiness note');
  await expectError(bstage(U.manager, BA, { stage: 'execution', reason: 'Crane repaired', readiness_note: 'Crane inspected and certified, crew back' }),
    /Only Second manager may restart this block/, 'only the named restart authority (or an admin) restarts');
  await bstage(U.manager2, BA, { stage: 'execution', reason: 'Crane repaired', readiness_note: 'Crane inspected and certified, crew back' });
  ok((await one(`select stage from blocks where id = $1`, [BA])).stage === 'execution', 'the named manager restarts block A');
  await mrInsert(BA);
  ok(true, 'block A takes new requests again');

  console.log('\nThe project overrides its blocks');
  await pstage(U.manager, { stage: 'suspended', reason: 'Client payment delayed — site on hold' });
  ok((await one(`select app.block_effective_stage($1) s`, [BB])).s === 'suspended', 'while the project is on hold every block is effectively on hold');
  await bstage(U.manager, BB, { stage: 'suspended', reason: 'Tower B also paused' });
  await expectError(bstage(U.manager, BB, { stage: 'execution', reason: 'Back to work', readiness_note: 'Crews and materials ready again' }),
    /cannot start or restart work until the project does/, 'a block cannot restart while the project is on hold');
  await pstage(U.manager, { stage: 'execution', reason: 'Payment received', readiness_note: 'Crews back, safety briefing done, cement on site' });
  await bstage(U.manager, BB, { stage: 'execution', reason: 'Back to work', readiness_note: 'Crews and materials ready again' });
  ok((await one(`select stage from blocks where id = $1`, [BB])).stage === 'execution', 'after the project restarts, the block restarts');

  console.log('\nHandover links the block to its handover pack');
  const HO = uuid();
  await as(U.coordinator, () => rpc('save_handover_pack', { op_id: uuid(), id: HO, project_id: P, title: 'Block B — offices', block_id: BB, dlp_months: 6 }));
  const h1 = await bstage(U.manager, BB, { stage: 'handover', reason: 'Practical completion of Tower B' });
  ok(h1.handover_pack_id === HO, 'moving block B to handover links it to its handover pack');
  ok((await one(`select handover_pack_id from block_stage_events where id = $1`, [h1.id])).handover_pack_id === HO, 'the link is kept in the history');
  await expectError(db.query(`update purchase_orders set status = 'submitted' where id = $1`, [POB]), /block B .* new purchase orders/,
    'a purchase order for block B requests cannot be submitted while B is in handover');
  await expectError(mrInsert(BB), /block B .* handover/, 'new requests for block B are refused in handover');
  await expectError(bstage(U.manager, BB, { stage: 'defects', reason: 'Client took the keys' }), /Hand over .* first/, 'the defects period needs the pack handed over');
  await db.query(`update handover_pack_items set status = 'done' where pack_id = $1`, [HO]);
  await as(U.manager, () => rpc('hand_over_pack', { op_id: uuid(), pack_id: HO, received_by_name: 'Client rep', override_reason: 'Accepted by client with snag list' }));
  const d1 = await bstage(U.manager, BB, { stage: 'defects', reason: 'Handed over to the client' });
  const hp = await one(`select dlp_ends_on::text d from handover_packs where id = $1`, [HO]);
  ok(d1.stage === 'defects' && d1.defects_ends_on === hp.d, `block B defects period ends with its pack's DLP (${hp.d})`);

  console.log('\nThe project closes only when every block is closed');
  await bstage(U.manager, BA, { stage: 'handover', reason: 'Tower A complete' });
  await bstage(U.manager, BA, { stage: 'defects', reason: 'Tower A handed over', defects_ends_on: '2026-12-01' });
  await pstage(U.manager, { stage: 'handover', reason: 'Practical completion' });
  await pstage(U.manager, { stage: 'defects', reason: 'Handed over', defects_ends_on: '2026-12-01' });
  await expectError(pstage(U.manager, { stage: 'closed', reason: 'Final account agreed', override_reason: 'Remaining items handled by memo 14' }),
    /2 block\(s\) are not closed yet: A \(defects period\), B \(defects period\)/, 'the project cannot close while blocks are open');
  await bstage(U.manager, BA, { stage: 'closed', reason: 'Tower A defects period over' });
  await bstage(U.manager, BB, { stage: 'closed', reason: 'Tower B defects period over' });
  const BC = uuid();
  await db.query(`insert into blocks (id, project_id, code, name) values ($1, $2, 'C', 'Car park')`, [BC, P]);
  const pc = await pstage(U.manager, { stage: 'closed', reason: 'Final account agreed', override_reason: 'Remaining items handled by memo 14' });
  ok(pc.stage === 'closed', 'the project closes once every block with a stage is closed (blocks without a stage do not count)');

  console.log('\nClosed blocks and projects');
  await expectError(bstage(U.admin, BA, { stage: 'defects', reason: 'Lift claim' }), /not assigned|reopen the project/, 'no block changes on a closed project');
  await db.query(`insert into project_members (project_id, user_id) values ($1, $2) on conflict do nothing`, [P, U.admin]);
  await as(U.admin, () => rpc('set_project_stage', { op_id: uuid(), project_id: P, stage: 'defects', reason: 'Client warranty claim on the lift' }));
  await expectError(bstage(U.manager, BA, { stage: 'defects', reason: 'Lift claim in Tower A' }), /Only an admin can reopen a closed block/, 'a manager cannot reopen a closed block');
  const ra = await bstage(U.admin, BA, { stage: 'defects', reason: 'Lift claim in Tower A' });
  ok(ra.stage === 'defects', 'an admin reopens the block into the defects period');
  ok((await one(`select count(*)::int n from block_stage_events where block_id = $1`, [BA])).n === 7, 'every block A decision is in the history (7)');

  console.log('\nIdempotency and access');
  const op = uuid();
  const a1 = await as(U.manager, () => rpc('set_block_stage', { op_id: op, block_id: BA, stage: 'handover', reason: 'Re-inspection of the lift' }));
  const a2 = await as(U.manager, () => rpc('set_block_stage', { op_id: op, block_id: BA, stage: 'handover', reason: 'Re-inspection of the lift' }));
  ok(a1.id === a2.id, 'a retried block stage change (same op_id) is applied once');
  const list = await as(U.coordinator, () => one(`select public.project_block_stages($1) r`, [P]));
  const la = list.r.find((b) => b.code === 'A'), lc = list.r.find((b) => b.code === 'C');
  ok(list.r.length === 3 && la.stage === 'handover' && la.open_for_commitments === false && lc.stage === null && lc.effective_stage === 'defects',
    'the block list shows each block with its own and effective stage');
  const an = await one(`select has_function_privilege('anon', 'public.set_block_stage(jsonb)', 'execute') a, has_function_privilege('anon', 'public.project_block_stages(uuid)', 'execute') b`);
  ok(!an.a && !an.b, 'anonymous callers cannot run the block stage functions');
  await expectError(as(U.consultant, () => one(`select public.project_block_stages($1) r`, [P])), /not allowed|not assigned|denied/i, 'external accounts do not see the block list');
  const hist = await as(U.consultant, () => one(`select count(*)::int n from block_stage_events`));
  ok(hist.n === 0, 'external accounts do not read the block stage history');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });

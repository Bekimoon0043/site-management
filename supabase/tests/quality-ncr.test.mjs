// M19 Quality (20261230000030_quality_acceptance_ncr.sql): partial acceptance by quantity (85 of 100 → 85 eligible,
// retest awards only the remaining 15), accepted quantity caps earned progress, NCR lifecycle with independent
// disposition approval and verification, rework cost visibility, ITP hold points with consultant witness, external
// consultant access through the 'quality' module, approvals inbox, re-runnable migration.
//
//   node supabase/tests/quality-ncr.test.mjs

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
grant select, insert on storage.objects to authenticated;
grant execute on all functions in schema auth to authenticated, service_role;
`;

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
const num = (v) => Number(v);
async function expectError(promise, pattern, msg) {
  try { await promise; ok(false, `${msg} (no error raised)`); }
  catch (e) { ok(pattern.test(e.message), `${msg} → "${e.message}"`); }
}

async function main() {
  console.log('Applying migrations…');
  await db.exec(STUBS);
  const files = readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    try { await db.exec(readFileSync(join(root, 'migrations', f), 'utf8')); }
    catch (e) { throw new Error(`${f}: ${e.message}`); }
  }
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);

  const U = {};
  for (const role of ['admin', 'manager', 'coordinator', 'office_engineer', 'site_engineer', 'store_keeper', 'consultant', 'supervisor']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  const P = uuid(), B = uuid(), L1 = uuid();
  const E = { S1: uuid(), C1: uuid() };
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'OLY', 'Olympia')`, [P]);
    for (const r of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P, U[r]]);
    await db.query(`insert into blocks (id, project_id, code, name) values ($1, $2, 'A', 'Tower A')`, [B, P]);
    await db.query(`insert into levels (id, project_id, block_id, code, name) values ($1, $2, $3, 'L12', 'Floor 12')`, [L1, P, B]);
    await db.query(`insert into elements (id, project_id, block_id, level_id, code, element_type) values ($1, $2, $3, $4, 'S12B', 'slab'), ($5, $2, $3, $4, 'C1', 'column')`,
      [E.S1, P, B, L1, E.C1]);
  });
  const acts = async (el) => all(`select id, seq, name, is_hold_point, verified_pct, reported_pct from element_activities where element_id = $1 order by seq`, [el]);
  const s1 = await acts(E.S1);
  const casting = s1.find((a) => /cast/i.test(a.name)) ?? s1[s1.length - 1];
  ok(!!casting, `slab activity for the measurement: "${casting?.name}"`);
  const vq = async (m) => one(`select * from v_accepted_quantities where measurement_id = $1`, [m]);

  // =========================================================================
  console.log('\nMeasurement & partial acceptance (100 m² → 85 accepted, 15 rejected)');
  const M = uuid();
  const m1 = await as(U.site_engineer, () => rpc('save_quality_measurement', { id: M, project_id: P, element_id: E.S1, element_activity_id: casting.id,
    unit: 'm2', reported_qty: 100, location_text: 'Zone B pour 04' }));
  ok(m1.ok && /^OLY-QM-0001$/.test(m1.number), `measurement recorded with server number ${m1.number}`);
  await expectError(as(U.store_keeper, () => rpc('save_quality_measurement', { id: uuid(), project_id: P, element_id: E.S1, unit: 'm2', reported_qty: 5 })),
    /not allowed|role/i, 'store keeper cannot record measured quantities');
  // site engineer reports & office engineer verifies 100 % the normal way → capped at the accepted share (0 until accepted)
  const pid = uuid();
  await as(U.site_engineer, () => rpc('report_progress', { id: pid, element_activity_id: casting.id, pct_complete: 100, report_date: new Date().toISOString().slice(0, 10) })).catch(() => null);
  await as(U.office_engineer, () => rpc('verify_progress', { progress_id: pid, approve: true })).catch(() => null);
  ok(num((await one(`select verified_pct from element_activities where id = $1`, [casting.id])).verified_pct) === 0,
    'verified progress on a measured activity stays at the accepted share (0 before acceptance)');

  const A1 = uuid();
  await expectError(as(U.site_engineer, () => rpc('propose_quality_acceptance', { id: uuid(), measurement_id: M, inspected_qty: 100, accepted_qty: 85 })),
    /QA|consultant/i, 'site engineer cannot record the inspection outcome');
  await expectError(as(U.office_engineer, () => rpc('propose_quality_acceptance', { id: uuid(), measurement_id: M, inspected_qty: 120, accepted_qty: 100 })),
    /exceeds/, 'cannot inspect more than measured');
  await expectError(as(U.office_engineer, () => rpc('propose_quality_acceptance', { id: uuid(), measurement_id: M, inspected_qty: 100, accepted_qty: 85, rejected_qty: 10 })),
    /equal/, 'accepted + rejected must equal inspected');
  const pr1 = await as(U.office_engineer, () => rpc('propose_quality_acceptance', { id: A1, measurement_id: M, inspected_qty: 100, accepted_qty: 85, remarks: 'Honeycombing at edge strip' }));
  ok(pr1.ok && num(pr1.rejected_qty) === 15, 'QA records 85 accepted / 15 rejected');
  const inbox = await as(U.coordinator, () => all(`select * from v_my_approvals where kind = 'quality'`));
  ok(inbox.some((r) => r.entity_id === A1 && r.actions.includes('approve')), 'coordinator inbox shows the quantity to accept');
  ok(!(await as(U.office_engineer, () => all(`select * from v_my_approvals where kind = 'quality' and entity_type = 'quality_acceptance'`))).length,
    'proposer does not get its own acceptance in the inbox');
  await expectError(as(U.office_engineer, () => rpc('decide_quality_acceptance', { id: A1, approve: true })), /not allowed|role/i, 'office engineer cannot approve acceptance');
  const d1 = await as(U.coordinator, () => rpc('decide_quality_acceptance', { id: A1, approve: true }));
  ok(d1.status === 'approved' && d1.ncr_id, `approved; NCR ${d1.ncr_number} opened for the rejected portion`);
  const q1 = await vq(M);
  ok(num(q1.accepted_qty) === 85 && num(q1.rejected_open_qty) === 15 && num(q1.uninspected_qty) === 0 && num(q1.eligible_pct) === 85 && q1.status === 'partly_accepted',
    'v_accepted_quantities: 85 accepted, 15 rejected open, 85 % eligible');
  ok(num((await one(`select verified_pct from element_activities where id = $1`, [casting.id])).verified_pct) === 85, 'earned progress = 85 % (rejected work excluded)');
  await db.query(`update element_activities set verified_pct = 100 where id = $1`, [casting.id]);
  ok(num((await one(`select verified_pct from element_activities where id = $1`, [casting.id])).verified_pct) === 85, 'any later verification is capped at the accepted share');
  const ncr = await one(`select * from quality_ncrs where id = $1`, [d1.ncr_id]);
  ok(ncr.blocking && num(ncr.affected_qty) === 15 && ncr.status === 'open' && ncr.measurement_id === M, 'NCR: 15 m² affected, blocking, linked to the measurement');

  // =========================================================================
  console.log('\nNCR lifecycle (disposition → rework → retest evidence → independent verification)');
  await expectError(as(U.office_engineer, () => rpc('propose_quality_acceptance', { id: uuid(), measurement_id: M, accepted_qty: 15 })),
    /blocking NCR/, 'retest blocked while the blocking NCR is open');
  await expectError(as(U.site_engineer, () => rpc('quality_ncr_action', { id: ncr.id, action: 'disposition', disposition: 'rework' })), /QA/, 'site engineer cannot set the disposition');
  const dr = await as(U.office_engineer, () => rpc('quality_ncr_action', { id: ncr.id, action: 'disposition', disposition: 'rework', root_cause: 'Poor vibration', corrective_action: 'Break out and recast edge strip' }));
  ok(dr.status === 'in_progress' && dr.disposition_status === 'approved', 'rework disposition starts corrective work at once');
  await expectError(as(U.site_engineer, () => rpc('quality_ncr_action', { id: ncr.id, action: 'ready' })), /retest evidence/, 'ready needs retest evidence');
  const rd = await as(U.site_engineer, () => rpc('quality_ncr_action', { id: ncr.id, action: 'ready', comment: 'Recast 12 Jan; cubes taken' }));
  ok(rd.status === 'verification', 'site engineer marks corrective work done → verification');
  const fl = await as(U.office_engineer, () => rpc('quality_ncr_action', { id: ncr.id, action: 'fail', comment: 'Surface still honeycombed' }));
  ok(fl.status === 'in_progress', 'failed verification reopens the NCR');
  await as(U.site_engineer, () => rpc('quality_ncr_action', { id: ncr.id, action: 'ready', comment: 'Repaired again' }));
  const vf = await as(U.office_engineer, () => rpc('quality_ncr_action', { id: ncr.id, action: 'verify', comment: 'OK' }));
  ok(vf.status === 'closed', 'QA verifies and closes the NCR');
  const ev = await all(`select action from quality_ncr_events where ncr_id = $1 order by created_at, action`, [ncr.id]);
  ok(ev.length >= 6 && ev.some((e) => e.action === 'reopened') && ev.some((e) => e.action === 'closed'), `NCR history kept (${ev.length} events)`);
  await expectError(db.query(`update quality_ncr_events set comment = 'x' where ncr_id = $1`, [ncr.id]), /immutable|not allowed/i, 'NCR history is append-only');

  console.log('\nRetest awards only the remaining 15');
  await expectError(as(U.office_engineer, () => rpc('propose_quality_acceptance', { id: uuid(), measurement_id: M, inspected_qty: 20, accepted_qty: 20 })),
    /exceeds/, 'cannot re-inspect the already accepted 85');
  const A2 = uuid();
  await as(U.office_engineer, () => rpc('propose_quality_acceptance', { id: A2, measurement_id: M, accepted_qty: 15 }));
  await as(U.manager, () => rpc('decide_quality_acceptance', { id: A2, approve: true }));
  const q2 = await vq(M);
  ok(num(q2.accepted_qty) === 100 && num(q2.rejected_open_qty) === 0 && q2.status === 'accepted', 'measurement fully accepted (85 + 15)');
  ok(num((await one(`select verified_pct from element_activities where id = $1`, [casting.id])).verified_pct) === 100, 'earned progress now 100 %');
  await expectError(as(U.office_engineer, () => rpc('propose_quality_acceptance', { id: uuid(), measurement_id: M, accepted_qty: 1 })),
    /Nothing left/, 'nothing left to accept');
  const rv = await as(U.manager, () => rpc('reverse_quality_acceptance', { id: A2, reason: 'Overstated — area re-measured' }));
  ok(rv.status === 'reversed' && num((await vq(M)).accepted_qty) === 85 && num((await one(`select verified_pct from element_activities where id = $1`, [casting.id])).verified_pct) === 85,
    'reversal of an overstated increment brings earned progress back to 85 %');

  // =========================================================================
  console.log('\nAccept-as-is needs independent approval; self-approval blocked');
  const N2 = uuid();
  const n2 = await as(U.site_engineer, () => rpc('save_quality_ncr', { id: N2, project_id: P, element_id: E.S1, title: 'Slab level 8 mm high', classification: 'minor', blocking: false, affected_qty: 4, unit: 'm2' }));
  ok(/^OLY-NCR-0002$/.test(n2.number), `site engineer raises ${n2.number}`);
  await expectError(as(U.office_engineer, () => rpc('quality_ncr_action', { id: N2, action: 'disposition', disposition: 'accept_as_is' })), /justification/, 'accept as is needs a justification');
  const aa = await as(U.coordinator, () => rpc('quality_ncr_action', { id: N2, action: 'disposition', disposition: 'accept_as_is', disposition_note: 'Within screed tolerance' }));
  ok(aa.disposition_status === 'proposed', 'accept-as-is proposed');
  await expectError(as(U.coordinator, () => rpc('quality_ncr_action', { id: N2, action: 'approve_disposition' })), /Another person/, 'proposer cannot approve its own disposition');
  const ap = await as(U.manager, () => rpc('quality_ncr_action', { id: N2, action: 'approve_disposition', comment: 'Agreed' }));
  ok(ap.status === 'verification', 'approved concession goes to verification');

  // =========================================================================
  console.log('\nRework cost');
  await expectError(as(U.site_engineer, () => rpc('save_quality_ncr_cost', { ncr_id: ncr.id, cost_type: 'labour', amount: 1000 })), /not allowed|role/i, 'site engineer cannot record cost');
  await as(U.coordinator, () => rpc('save_quality_ncr_cost', { ncr_id: ncr.id, cost_type: 'labour', amount: 4500, description: 'Breaking out, 3 labourers × 1 day' }));
  await as(U.coordinator, () => rpc('save_quality_ncr_cost', { ncr_id: ncr.id, cost_type: 'material', amount: 12000, description: 'Concrete C-25' }));
  const rc = await as(U.coordinator, () => one(`select * from v_quality_rework_costs where ncr_id = $1`, [ncr.id]));
  ok(num(rc.total) === 16500 && num(rc.labour) === 4500 && num(rc.material) === 12000, 'rework cost per NCR: 16,500 (labour 4,500 + material 12,000)');
  ok((await as(U.site_engineer, () => all(`select * from quality_ncr_costs`))).length === 0, 'site engineer does not see rework cost');
  ok((await as(U.coordinator, () => rpc('quality_summary', { project_id: P }))).rework_cost == 16500, 'summary shows rework cost to price roles');

  // =========================================================================
  console.log('\nExternal consultant through the quality module');
  ok((await as(U.consultant, () => all(`select * from quality_ncrs`))).length === 0 && (await as(U.consultant, () => all(`select * from v_accepted_quantities`))).length === 0,
    'consultant sees no quality records before the administrator opens the module');
  await expectError(as(U.consultant, () => rpc('quality_summary', { project_id: P })), /not assigned/, 'no summary either');
  await expectError(as(U.manager, () => rpc('set_module_access', { project_id: P, user_id: U.consultant, module: 'quality', granted: true })), /administrator/, 'only admin opens modules');
  await as(U.admin, () => rpc('set_module_access', { project_id: P, user_id: U.consultant, module: 'quality', granted: true }));
  await expectError(as(U.admin, () => rpc('set_module_access', { project_id: P, user_id: U.consultant, module: 'payroll', granted: true })), /Unknown module/, 'unknown modules refused');
  ok((await as(U.consultant, () => all(`select * from quality_ncrs`))).length === 2, 'consultant reads the project NCRs');
  ok((await as(U.consultant, () => all(`select * from v_accepted_quantities`))).length === 1, 'consultant reads accepted quantities');
  ok((await as(U.consultant, () => all(`select * from v_quality_elements`))).length === 2, 'consultant reads element labels only via v_quality_elements');
  ok((await as(U.consultant, () => all(`select * from quality_ncr_costs`))).length === 0 && (await as(U.consultant, () => all(`select * from v_quality_rework_costs`))).length === 0,
    'consultant never sees rework cost');
  ok((await as(U.consultant, () => all(`select * from elements`))).length === 0, 'internal elements table stays closed');
  ok((await as(U.consultant, () => rpc('quality_summary', { project_id: P }))).rework_cost === null, 'summary hides cost from consultant');
  ok((await as(U.consultant, () => all(`select * from v_my_approvals where kind = 'quality'`))).some((r) => r.entity_id === N2 && r.actions.includes('verify')),
    'consultant inbox: corrective work to verify');
  const cv = await as(U.consultant, () => rpc('quality_ncr_action', { id: N2, action: 'verify', comment: 'Concession accepted on site' }));
  ok(cv.status === 'closed', 'consultant verifies and closes the concession');
  const N3 = uuid();
  await as(U.consultant, () => rpc('save_quality_ncr', { id: N3, project_id: P, element_id: E.C1, title: 'Cover below 40 mm', classification: 'major' }));
  ok((await one(`select raised_by from quality_ncrs where id = $1`, [N3])).raised_by === U.consultant, 'consultant raises an NCR');
  await expectError(as(U.consultant, () => rpc('decide_quality_acceptance', { id: A1, approve: true })), /not assigned|not allowed|role/i, 'consultant cannot approve accepted quantity (internal PM decision)');
  ok((await as(U.supervisor, () => all(`select * from quality_ncrs`))).length === 0, 'supervisor without the module sees nothing');

  // =========================================================================
  console.log('\nITP hold point with consultant witness');
  const REBAR = (await one(`select id from checklist_templates where code = 'REBAR' and project_id is null`)).id;
  const c1 = await acts(E.C1);
  const hold = c1.find((a) => a.is_hold_point);
  ok(!!hold, `column hold point "${hold?.name}"`);
  const ITP = uuid();
  await expectError(as(U.office_engineer, () => rpc('save_quality_itp', { id: uuid(), project_id: P, code: 'X', name: 'x', items: [{ operation: 'Rebar', check_kind: 'hold' }] })),
    /needs the checklist/, 'a hold item must name the checklist that releases it');
  await as(U.office_engineer, () => rpc('save_quality_itp', { id: ITP, project_id: P, code: 'ITP-RC-COL', name: 'RC columns', element_types: ['column'],
    activity_names: [hold.name], items: [
      { seq: 1, operation: 'Reinforcement fixing', check_kind: 'hold', checklist_template_id: REBAR, consultant_witness: true, required_documents: ['BBS', 'Mill certificate'], witness_parties: ['consultant'] },
      { seq: 2, operation: 'Concrete placing', check_kind: 'surveillance', acceptance_criteria: 'Slump 75–100 mm' },
    ] }));
  await expectError(as(U.office_engineer, () => rpc('quality_itp_action', { id: ITP, action: 'approve' })), /not allowed|role/i, 'office engineer cannot approve the ITP');
  await as(U.coordinator, () => rpc('quality_itp_action', { id: ITP, action: 'approve' }));
  ok((await one(`select status from quality_itps where id = $1`, [ITP])).status === 'approved', 'coordinator approves the ITP');
  const items = async (code) => (await all(`select i.id, i.item_type, i.min_value from checklist_template_items i join checklist_templates t on t.id = i.template_id
    where t.code = $1 and t.project_id is null and i.deleted_at is null order by i.seq`, [code])).map((i) => ({ id: uuid(), template_item_id: i.id,
    ...(i.item_type === 'value' ? { value_num: i.min_value != null ? num(i.min_value) + 5 : 150 } : { response: 'pass' }) }));
  const FORM = (await one(`select id from checklist_templates where code = 'FORMWORK' and project_id is null`)).id;
  const I1 = uuid();
  const r1 = await as(U.office_engineer, async () => rpc('submit_inspection', { id: I1, project_id: P, number: 'OLY-INS-X-0001', template_id: REBAR,
    element_id: E.C1, element_activity_id: hold.id, items: await items('REBAR') }));
  const r2 = await as(U.office_engineer, async () => rpc('submit_inspection', { id: uuid(), project_id: P, number: 'OLY-INS-X-0002', template_id: FORM,
    element_id: E.C1, element_activity_id: hold.id, items: await items('FORMWORK') }));
  ok(r1.result === 'pass' && r2.result === 'pass' && r2.hold_point_cleared === false && JSON.stringify(r2.pending_checklists).includes('consultant witness'),
    'both checklists passed, hold point still closed: consultant witness pending');
  await expectError(as(U.consultant, () => rpc('witness_inspection', { inspection_id: I1, outcome: 'disagree' })), /why/, 'disagreeing needs a reason');
  await as(U.consultant, () => rpc('witness_inspection', { inspection_id: I1, outcome: 'agree', comment: 'Witnessed' }));
  ok(num((await one(`select verified_pct from element_activities where id = $1`, [hold.id])).verified_pct) === 100, 'witnessed pass clears the hold point');
  ok((await as(U.consultant, () => all(`select * from v_quality_inspections where id = $1`, [I1])))[0]?.witness_count === 1, 'consultant sees the inspection with its witness');

  // =========================================================================
  console.log('\nRe-run');
  const mig = files.find((f) => f.startsWith('20261230000030'));
  await db.exec(readFileSync(join(root, 'migrations', mig), 'utf8'));
  ok((await as(U.consultant, () => all(`select * from quality_ncrs`))).length === 3, 'migration re-runs cleanly and keeps access');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });

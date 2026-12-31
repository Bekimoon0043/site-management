// Safety test (migration 20261230000040_safety.sql): stop-work (raise by anyone incl. consultant, immediate block on progress /
// material issue / permit approval in scope, request lift → only the HSE authority lifts), safety officers, corrective actions
// (owner → done → verified by someone else, overdue inbox + reminder), observations (→ action), safety walks (issues open
// actions) and injury details hidden from everyone but the HSE authority and the reporter.
//
//   node supabase/tests/safety.test.mjs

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
const MINE = '20261230000040';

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
      if (f.startsWith(MINE) || f < '20261230') throw new Error(`${f}: ${e.message}`);
      console.log('  SKIPPED (other module, failed to apply)', f, '—', e.message);
    }
  }
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => f.startsWith(MINE))) await db.exec(readFileSync(join(root, 'migrations', f), 'utf8'));
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);
  ok(true, 'migrations applied, safety migration re-runs cleanly');

  const U = {};
  for (const role of ['admin', 'coordinator', 'manager', 'office_engineer', 'site_engineer', 'store_keeper', 'procurement', 'consultant']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  U.site2 = uuid();
  await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, 'site2@test.et', '{"full_name":"site2"}', '{"role":"site_engineer"}')`, [U.site2]);
  const P = uuid(), P2 = uuid(), B = uuid(), L2 = uuid(), E = uuid(), E2 = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'TWR', 'Tower'), ($2, 'OTH', 'Other')`, [P, P2]);
    for (const r of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P, U[r]]);
    await db.query(`insert into blocks (id, project_id, code, name) values ($1, $2, 'A', 'Block A')`, [B, P]);
    await db.query(`insert into levels (id, project_id, block_id, code, name) values ($1, $2, $3, 'L2', 'Level 2')`, [L2, P, B]);
    await db.query(`insert into elements (id, project_id, block_id, level_id, code, element_type) values ($1, $2, $3, $4, 'C12', 'column'), ($5, $2, $3, null, 'F1', 'footing')`,
      [E, P, B, L2, E2]);
  });
  const actOf = async (el) => (await one(`select id from element_activities where element_id = $1 order by seq limit 1`, [el]))?.id
    ?? (await one(`insert into element_activities (id, project_id, element_id, seq, name) values (gen_random_uuid(), $1, $2, 1, 'Work') returning id`, [P, el])).id;
  const EA = await actOf(E);
  const progress = (el, act) => db.query(`insert into progress_updates (id, project_id, element_id, element_activity_id, report_date, pct_complete, reported_by)
    values ($1, $2, $3, $4, current_date, 10, $5)`, [uuid(), P, el, act, U.site_engineer]);

  // =====================================================================
  console.log('\nSafety officers');
  await expectError(as(U.store_keeper, () => rpc('set_safety_officer', { project_id: P, user_id: U.store_keeper })), /not allowed|permission|role/i, 'store keeper cannot appoint a safety officer');
  await expectError(as(U.manager, () => rpc('set_safety_officer', { project_id: P, user_id: U.consultant })), /internal member/, 'a consultant cannot be the safety officer');
  await as(U.manager, () => rpc('set_safety_officer', { project_id: P, user_id: U.site2 }));
  ok((await as(U.site2, () => one(`select app.is_hse_authority($1) a`, [P]))).a === true, 'manager appoints a site engineer as safety officer → HSE authority');
  ok((await as(U.site_engineer, () => one(`select app.is_hse_authority($1) a`, [P]))).a === false, 'other site engineers are not');

  // =====================================================================
  console.log('\nStop-work');
  const S1 = uuid();
  await expectError(as(U.store_keeper, () => rpc('raise_stop_work', { id: S1, project_id: P, scope: 'level', reason: 'x' })), /Choose the level/, 'scope target required');
  await expectError(as(U.store_keeper, () => rpc('raise_stop_work', { id: S1, project_id: P, scope: 'level', level_id: L2, reason: ' ' })), /why work must stop/, 'reason required');
  const st = await as(U.store_keeper, () => rpc('raise_stop_work', { id: S1, project_id: P, scope: 'level', level_id: L2, location_text: 'Block A, Level 2',
    category: 'unsafe_condition', reason: 'Edge protection missing on slab edge', restart_conditions: 'Guard rails all round, checked by safety officer' }));
  ok(st.number === 'TWR-STOP-0001' && st.status === 'active', `anyone on the project can stop work (${st.number}, store keeper)`);
  const again = await as(U.store_keeper, () => rpc('raise_stop_work', { id: S1, project_id: P, scope: 'level', level_id: L2, reason: 'retry' }));
  ok(again.number === st.number, 'offline retry with the same id returns the same order');
  const n = await as(U.site_engineer, () => one(`select is_critical from notifications where entity_id = $1 and user_id = $2`, [S1, U.site_engineer]));
  ok(n?.is_critical === true, 'site engineers get a critical STOP WORK notification');
  ok((await as(U.site2, () => one(`select count(*)::int c from notifications where entity_id = $1 and user_id = $2`, [S1, U.site2]))).c >= 1, 'the safety officer is notified');
  ok((await inbox(U.coordinator, S1)).length === 1 && (await inbox(U.site2, S1))[0]?.is_urgent === true, 'stop in force is in the HSE authority inbox (urgent)');
  ok((await inbox(U.site_engineer, S1)).length === 0, '…not in other site engineers\' inbox');

  await expectError(progress(E, EA), /stopped here by stop-work order TWR-STOP-0001/, 'progress on an element on the stopped level is refused at once');
  const EA2 = await actOf(E2);
  await progress(E2, EA2);
  ok(true, 'progress elsewhere (other level) still allowed');

  const W = uuid();
  await as(U.site_engineer, () => rpc('request_permit', { id: W, project_id: P, permit_type: 'work_at_height', description: 'Fix edge protection', element_id: E,
    valid_from: new Date().toISOString(), valid_to: new Date(Date.now() + 4 * 3600e3).toISOString(), precautions: [{ text: 'Harness', done: true }] }));
  await expectError(as(U.coordinator, () => rpc('permit_action', { permit_id: W, action: 'approve', precautions: [{ text: 'Harness', done: true }] })),
    /stopped here/, 'a permit on the stopped scope cannot be approved');

  await expectError(as(U.site_engineer, () => rpc('stop_work_action', { stop_id: S1, action: 'lift', note: 'done' })), /Only a safety officer/, 'site engineer cannot lift');
  await expectError(as(U.site_engineer, () => rpc('stop_work_action', { stop_id: S1, action: 'request_lift', note: '' })), /Add a note/, 'request to lift needs a note');
  await as(U.site_engineer, () => rpc('stop_work_action', { stop_id: S1, action: 'request_lift', note: 'Guard rails installed all round' }));
  ok((await one(`select status from stop_work_orders where id = $1`, [S1])).status === 'lift_requested', 'anyone may ask to lift → lift requested');
  await expectError(progress(E, EA), /stopped here/, 'still stopped while lifting is only requested');
  await as(U.site2, () => rpc('stop_work_action', { stop_id: S1, action: 'decline', note: 'Toe boards missing' }));
  ok((await one(`select status from stop_work_orders where id = $1`, [S1])).status === 'active', 'safety officer declines → back in force');
  const lifted = await as(U.site2, () => rpc('stop_work_action', { stop_id: S1, action: 'lift', note: 'Rails and toe boards checked, photos attached' }));
  ok(lifted.status === 'lifted', 'safety officer lifts it with the restart check');
  await progress(E, EA);
  ok(true, 'progress allowed again after lifting');
  ok((await inbox(U.coordinator, S1)).length === 0, 'inbox item gone once lifted');
  await expectError(as(U.site2, () => rpc('stop_work_action', { stop_id: S1, action: 'lift', note: 'x' })), /already lifted/, 'cannot lift twice');

  // whole-site stop by a consultant
  const S2 = uuid();
  const cs = await as(U.consultant, () => rpc('raise_stop_work', { id: S2, project_id: P, scope: 'project', reason: 'Crane operating in high wind' }));
  ok(cs.status === 'active', 'a consultant can stop the whole site');
  ok((await as(U.consultant, () => all(`select id from stop_work_orders`))).length === 2, 'the consultant sees stop-work orders on its project');
  await expectError(progress(E2, EA2), /stopped here/, 'whole-site stop blocks progress everywhere on the project');
  await expectError(as(U.consultant, () => rpc('stop_work_action', { stop_id: S2, action: 'lift', note: 'x' })), /Only a safety officer/, 'consultant cannot lift');
  await as(U.manager, () => rpc('stop_work_action', { stop_id: S2, action: 'lift', note: 'Wind dropped below 40 km/h' }));
  ok((await one(`select status from stop_work_orders where id = $1`, [S2])).status === 'lifted', 'manager lifts it');
  await expectError(as(U.procurement, () => rpc('raise_stop_work', { id: uuid(), project_id: P2, scope: 'project', reason: 'x' })), /not assigned/, 'not on another project');

  // =====================================================================
  console.log('\nCorrective actions');
  const A1 = uuid();
  await expectError(as(U.store_keeper, () => rpc('save_hse_action', { id: A1, project_id: P, title: 'x' })), /Only site engineers/, 'store keeper cannot open actions');
  const a1 = await as(U.coordinator, () => rpc('save_hse_action', { id: A1, project_id: P, title: 'Replace damaged scaffold boards', owner: U.site_engineer, due_date: day(-1), priority: 'high' }));
  ok(a1.number === 'TWR-CA-0001', `coordinator opens an action (${a1.number})`);
  const it = (await inbox(U.site_engineer, A1))[0];
  ok(it?.is_urgent === true && /Overdue/.test(it.title), 'overdue action is urgent in the owner\'s inbox');
  const rem = await one(`select app.hse_overdue_reminders() n`);
  ok(rem.n === 1 && (await one(`select app.hse_overdue_reminders() n`)).n === 0, 'daily reminder sent once per day');
  await expectError(as(U.office_engineer, () => rpc('hse_action_update', { action_id: A1, action: 'done', note: 'x' })), /Only the action owner/, 'only the owner reports done');
  await as(U.site_engineer, () => rpc('hse_action_update', { action_id: A1, action: 'done', note: '12 boards replaced' }));
  await expectError(as(U.site_engineer, () => rpc('hse_action_update', { action_id: A1, action: 'verify' })), /Only whoever raised it|other than/, 'owner cannot verify own work');
  ok((await inbox(U.coordinator, A1))[0]?.actions?.includes('verify'), 'creator gets verify in the inbox');
  await expectError(as(U.coordinator, () => rpc('hse_action_update', { action_id: A1, action: 'reopen' })), /still missing/, 'reopen needs a note');
  await as(U.coordinator, () => rpc('hse_action_update', { action_id: A1, action: 'reopen', note: 'Two boards still cracked' }));
  await as(U.site_engineer, () => rpc('hse_action_update', { action_id: A1, action: 'done', note: 'All replaced' }));
  const v = await as(U.coordinator, () => rpc('hse_action_update', { action_id: A1, action: 'verify', note: 'Checked' }));
  ok(v.status === 'verified', 'reopen → done → verified');

  // =====================================================================
  console.log('\nObservations and safety walks');
  const O1 = uuid();
  const o = await as(U.store_keeper, () => rpc('report_observation', { id: O1, project_id: P, kind: 'unsafe_condition', risk: 'high', description: 'Open rebar starters without caps' }));
  ok(o.number === 'TWR-OBS-0001' && o.status === 'open', 'anyone reports an observation');
  ok((await inbox(U.site2, O1))[0]?.is_urgent === true, 'high risk → urgent for the HSE authority');
  await expectError(as(U.site_engineer, () => rpc('observation_action', { observation_id: O1, action: 'close', note: 'x' })), /Only a safety officer/, 'site engineer cannot close it');
  const oa = await as(U.site2, () => rpc('observation_action', { observation_id: O1, action: 'to_action', owner: U.site_engineer, due_date: day(2) }));
  ok(oa.status === 'action' && oa.action_id, 'safety officer turns it into a corrective action');
  const ca = await one(`select * from hse_actions where id = $1`, [oa.action_id]);
  ok(ca.source_type === 'observation' && ca.priority === 'high' && ca.owner === U.site_engineer, 'action carries source, priority and owner');
  await as(U.site_engineer, () => rpc('hse_action_update', { action_id: oa.action_id, action: 'done', note: 'Caps fitted' }));
  await as(U.site2, () => rpc('hse_action_update', { action_id: oa.action_id, action: 'verify' }));
  ok((await one(`select status from safety_observations where id = $1`, [O1])).status === 'closed', 'verifying the action closes the observation');
  const good = await as(U.store_keeper, () => rpc('report_observation', { id: uuid(), project_id: P, kind: 'good_practice', description: 'Crew wore harnesses' }));
  ok(good.status === 'closed', 'good practice is recorded closed');

  const SW = uuid();
  await expectError(as(U.site_engineer, () => rpc('save_safety_walk', { id: SW, project_id: P, walk_date: day(0), items: [] })), /at least one/, 'walk needs items');
  const w = await as(U.site_engineer, () => rpc('save_safety_walk', { id: SW, project_id: P, walk_date: day(0), area: 'Block A',
    items: [{ text: 'Housekeeping', result: 'ok' }, { text: 'Edge protection', result: 'issue', note: 'Missing at stair' }, { text: 'Fire extinguishers', result: 'na' }, { text: 'PPE', result: 'issue' }] }));
  ok(w.issues === 2 && Number(w.score_pct) === 33.3, `walk scored (${w.score_pct}% with 2 issues)`);
  ok((await one(`select count(*)::int c from hse_actions where source_id = $1`, [SW])).c === 2, 'each issue opened an action');
  await as(U.site_engineer, () => rpc('save_safety_walk', { id: SW, project_id: P, walk_date: day(0), area: 'Block A', items: [{ text: 'Housekeeping', result: 'ok' }] }));
  ok((await one(`select count(*)::int c from hse_actions where source_id = $1`, [SW])).c === 2, 'editing the walk does not duplicate actions');

  // =====================================================================
  console.log('\nInjury details');
  const I = uuid();
  await as(U.store_keeper, () => rpc('report_incident', { id: I, project_id: P, kind: 'injury', severity: 'moderate', occurred_at: new Date(Date.now() - 3600e3).toISOString(),
    description: 'Cut hand on rebar', injured_name: 'Abebe K.', injured_trade: 'Bar bender', injured_party: 'own', body_part: 'Left hand', first_aid: true }));
  ok((await one(`select injured_name, body_part from hse_incidents where id = $1`, [I])).injured_name === null, 'name and body part are not stored on the incident row');
  const asSite = await as(U.site_engineer, () => all(`select * from hse_incident_private where incident_id = $1`, [I]));
  ok(asSite.length === 0, 'site engineer cannot read injury details');
  const asMgr = await as(U.manager, () => one(`select * from hse_incident_private where incident_id = $1`, [I]));
  ok(asMgr?.injured_name === 'Abebe K.' && asMgr.body_part === 'Left hand', 'manager reads the injury details');
  ok((await as(U.site2, () => one(`select injured_name from hse_incident_private where incident_id = $1`, [I])))?.injured_name === 'Abebe K.', 'safety officer reads them');
  ok((await as(U.store_keeper, () => one(`select injured_name from hse_incident_private where incident_id = $1`, [I])))?.injured_name === 'Abebe K.', 'the reporter reads own report');
  await as(U.store_keeper, () => rpc('report_incident', { id: I, project_id: P, kind: 'injury', severity: 'moderate', occurred_at: new Date(Date.now() - 3600e3).toISOString(),
    description: 'Cut hand on rebar', injured_name: 'Abebe Kebede', injured_party: 'own', body_part: 'Left hand' }));
  ok((await one(`select injured_name from hse_incident_private where incident_id = $1`, [I])).injured_name === 'Abebe Kebede', 'editing the report updates the private details');
  const aud = await one(`select count(*)::int c from audit_log where new_data::text like '%Abebe%' or old_data::text like '%Abebe%'`);
  ok(aud.c === 0, 'the name never reaches the audit log');
  ok((await as(U.consultant, () => all(`select * from hse_incident_private`))).length === 0 && (await as(U.consultant, () => all(`select * from hse_actions`))).length === 0,
    'consultant reads no injury details or action register');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });

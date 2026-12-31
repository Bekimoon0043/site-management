// Drawing revision impact, site acknowledgement, superseded-drawing guard and the weekly release gate
// (migration 20261231000060_drawing_impact_release.sql).
//
//   node supabase/tests/drawing-release.test.mjs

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
// As a signed-in user but without RLS (direct inserts that the app makes through its own functions).
async function asUid(userId, fn) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId ?? '']);
  try { return await fn(); } finally { await db.query(`select set_config('request.jwt.claim.sub', '', false)`); }
}
const rpcAs = (u, name, p) => as(u, async () => (await db.query(`select public.${name}($1::jsonb) as r`, [JSON.stringify({ op_id: uuid(), ...p })])).rows[0].r);
const fnAs = (u, sql, params = []) => as(u, async () => (await db.query(sql, params)).rows[0]?.r);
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
  for (const role of ['admin', 'manager', 'coordinator', 'office_engineer', 'site_engineer', 'client', 'consultant']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  U.site2 = uuid();
  await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, 'site2@test.et', '{"full_name":"site2"}', '{"role":"site_engineer"}')`, [U.site2]);
  const P = uuid(), E = uuid(), E2 = uuid(), S = uuid(), T = uuid(), T2 = uuid(), D = uuid(), TPL = uuid();
  await db.query(`insert into projects (id, code, name) values ($1, 'APT', 'Apartment')`, [P]);
  for (const r of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P, U[r]]);
  await db.query(`insert into elements (id, project_id, code, element_type, drawing_ref) values ($1, $2, 'C1', 'column', 'S-101, A-200'), ($3, $2, 'B7', 'beam', null)`, [E, P, E2]);
  await db.query(`insert into schedules (id, project_id, name) values ($1, $2, 'Main')`, [S, P]);
  await db.query(`insert into schedule_tasks (id, project_id, schedule_id, msp_uid, name, planned_start, planned_finish) values
    ($1, $3, $4, 1, 'Columns level 1', '2027-01-04', '2027-01-09'), ($2, $3, $4, 2, 'Beams level 1', '2027-01-04', '2027-01-09')`, [T, T2, P, S]);
  await db.query(`insert into task_element_links (project_id, task_id, element_id) values ($1, $2, $3), ($1, $4, $5)`, [P, T, E, T2, E2]);
  await db.query(`insert into checklist_templates (id, project_id, code, name) values ($1, $2, 'COL', 'Column check')`, [TPL, P]);
  const INS = uuid();
  await db.query(`insert into inspections (id, project_id, number, template_id, element_id, status, requested_by, requested_at)
    values ($1, $2, 'APT-INS-001', $3, $4, 'requested', $5, now())`, [INS, P, TPL, E, U.site_engineer]);

  // Published look-ahead for January with both tasks; the site engineer is responsible for both.
  const PL = uuid(), W1 = uuid(), I1 = uuid(), I2 = uuid(), C1 = uuid(), C2 = uuid();
  await db.query(`select set_config('app.lookahead_today', '2026-12-31', false)`);
  await db.query(`insert into lookahead_plans (id, project_id, period_year, period_month, period_label, period_start, period_end, horizon_end, status)
    values ($1, $2, 2027, 1, '2027-01', '2027-01-01', '2027-01-31', '2027-02-14', 'published')`, [PL, P]);
  await db.query(`insert into lookahead_weeks (id, plan_id, project_id, week_no, week_start, week_end, working_days) values ($1, $2, $3, 1, '2027-01-04', '2027-01-09', 6)`, [W1, PL, P]);
  await db.query(`insert into lookahead_items (id, plan_id, project_id, schedule_task_id, element_id, name, window_role, responsible_id, readiness)
    values ($1, $3, $4, $5, $6, 'Columns level 1', 'starting', $7, 'ready'), ($2, $3, $4, $8, $9, 'Beams level 1', 'starting', $7, 'ready')`,
    [I1, I2, PL, P, T, E, U.site_engineer, T2, E2]);
  await db.query(`insert into weekly_commitments (id, item_id, week_id, plan_id, project_id, description, committed_by, readiness_at_commit)
    values ($1, $2, $4, $5, $6, 'Cast columns C1', $7, 'ready'), ($3, $8, $4, $5, $6, 'Cast beam B7', $7, 'ready')`,
    [C1, I1, C2, W1, PL, P, U.site_engineer, I2]);

  console.log('\nRevision impact');
  await rpcAs(U.office_engineer, 'save_document', { id: D, project_id: P, doc_no: 'S-101', title: 'Columns layout', discipline: 'structural', revision: { rev: 'A' } });
  ok((await one(`select count(*)::int n from drawing_revision_impacts`)).n === 0, 'first revision of a drawing has no impact list');
  await rpcAs(U.office_engineer, 'save_document', { id: D, project_id: P, doc_no: 'S-101', title: 'Columns layout', revision: { rev: 'B' } });
  const RB = (await one(`select id from document_revisions where document_id = $1 and rev = 'B'`, [D])).id;
  const RA = (await one(`select id from document_revisions where document_id = $1 and rev = 'A'`, [D])).id;
  const imp = await all(`select entity_type, entity_id, owner_id, via from drawing_revision_impacts where revision_id = $1`, [RB]);
  const has = (t, id) => imp.some((i) => i.entity_type === t && i.entity_id === id);
  ok(has('element', E) && imp.find((i) => i.entity_id === E).via === 'drawing_ref', 'element C1 found through its drawing reference "S-101, A-200"');
  ok(!has('element', E2), 'element B7 (other drawing) is not affected');
  ok(has('task', T) && !has('task', T2), 'task of the affected element is listed, the other task is not');
  ok(has('inspection', INS), 'the open inspection on C1 is listed');
  ok(has('lookahead_item', I1) && imp.find((i) => i.entity_id === I1).owner_id === U.site_engineer, 'look-ahead item listed with its responsible engineer as owner');
  const note = await one(`select title from notifications where user_id = $1 and entity_type = 'document_revision' and entity_id = $2`, [U.site_engineer, RB]);
  ok(note && /S-101 rev B changes your work/.test(note.title), 'responsible engineer is told the new revision changes their work');

  // Explicit link to the beam task, then refresh.
  await rpcAs(U.office_engineer, 'save_drawing_link', { project_id: P, document_id: D, task_id: T2 });
  await rpcAs(U.office_engineer, 'refresh_drawing_impact', { revision_id: RB });
  ok((await one(`select count(*)::int n from drawing_revision_impacts where revision_id = $1 and entity_type = 'task' and entity_id = $2 and via = 'link'`, [RB, T2])).n === 1,
    'explicit link adds the beam task after refresh');
  await expectError(rpcAs(U.site_engineer, 'save_drawing_link', { project_id: P, document_id: D, task_id: T2 }), /permission|not allowed|role|only/i, 'site engineer cannot add drawing links');
  await expectError(rpcAs(U.office_engineer, 'save_drawing_link', { project_id: P, document_id: D }), /Choose a task/, 'a link needs a task, element or location');

  const view = await fnAs(U.coordinator, `select public.get_drawing_impact($1) r`, [RB]);
  ok(view.previous_rev === 'A' && view.current === true && view.impacts.length >= 5, 'impact view shows previous rev and the list');
  ok(view.acknowledgements.some((a) => a.user_id === U.site_engineer && !a.acked_at), 'site engineer shows as not yet acknowledged');
  await expectError(fnAs(U.client, `select public.get_drawing_impact($1) r`, [RB]), /not available|not assigned|permission/i, 'client cannot open the impact list');
  ok((await as(U.consultant, () => one(`select count(*)::int n from drawing_revision_impacts`))).n === 0, 'consultant sees no impact rows');

  console.log('\nAcknowledgement');
  const todo = await fnAs(U.site_engineer, `select public.my_drawings_to_acknowledge($1) r`, [P]);
  ok(todo.length === 1 && todo[0].rev === 'B', 'site engineer has S-101 rev B to acknowledge');
  await expectError(rpcAs(U.site_engineer, 'acknowledge_drawing', { revision_id: RA }), /superseded/, 'a superseded revision cannot be acknowledged');

  console.log('\nRelease gate');
  let chk = await fnAs(U.coordinator, `select public.release_check($1) r`, [W1]);
  const b1 = chk.items.find((x) => x.commitment_id === C1).blockers;
  ok(b1.some((b) => b.check === 'drawing' && /not yet acknowledged/.test(b.label)), 'columns blocked: reissued drawing not acknowledged');
  ok(b1.some((b) => b.check === 'inspection'), 'columns blocked: open inspection on C1');
  await expectError(rpcAs(U.site_engineer, 'release_week', { week_id: W1 }), /permission|not allowed|role|only/i, 'site engineer cannot release the week');
  let rel = await rpcAs(U.coordinator, 'release_week', { week_id: W1 });
  ok(rel.blocked >= 1, 'release_week blocks commitments with open checks');
  ok((await one(`select release_status from weekly_commitments where id = $1`, [C1])).release_status === 'blocked', 'columns stay visible as blocked');
  ok((await one(`select jsonb_array_length(release_blockers) n from weekly_commitments where id = $1`, [C1])).n >= 1, 'blocked commitment keeps its reasons');

  // Clear the blockers: acknowledge, finish the inspection.
  await rpcAs(U.site_engineer, 'acknowledge_drawing', { revision_id: RB, note: 'Old prints withdrawn' });
  ok((await fnAs(U.site_engineer, `select public.my_drawings_to_acknowledge($1) r`, [P])).length === 0, 'nothing left to acknowledge');
  await db.query(`update inspections set status = 'completed', result = 'pass' where id = $1`, [INS]);
  rel = await rpcAs(U.coordinator, 'release_week', { week_id: W1 });
  ok((await one(`select release_status from weekly_commitments where id = $1`, [C1])).release_status === 'released', 'columns released once ready');
  ok((await one(`select count(*)::int n from notifications where user_id = $1 and entity_type = 'lookahead_week' and title like 'Released for week 1%'`, [U.site_engineer])).n >= 1,
    'responsible engineer is told the work is released');
  const mine = await fnAs(U.site_engineer, `select public.my_released_work($1) r`, [P]);
  ok(mine.some((m) => m.commitment_id === C1), 'released work shows on the site engineer list');
  ok(!(await fnAs(U.site2, `select public.my_released_work($1) r`, [P])).some((m) => m.commitment_id === C1), 'other engineers do not see it');

  // Stop-work blocks release.
  await db.query(`insert into stop_work_orders (id, project_id, number, scope, element_id, reason, raised_by) values ($1, $2, 'APT-STOP-1', 'element', $3, 'Formwork unsafe', $4)`, [uuid(), P, E2, U.site_engineer]);
  chk = await fnAs(U.coordinator, `select public.release_check($1) r`, [W1]);
  ok(chk.items.find((x) => x.commitment_id === C2).blockers.some((b) => b.check === 'stop_work'), 'stop-work on B7 blocks the beam work');
  rel = await rpcAs(U.coordinator, 'release_week', { week_id: W1, commitment_ids: [C2] });
  ok(rel.released === 0 && (await one(`select release_status from weekly_commitments where id = $1`, [C2])).release_status === 'blocked', 'beam work not released');

  // No responsible engineer → blocker.
  await db.query(`update lookahead_items set responsible_id = null where id = $1`, [I2]);
  chk = await fnAs(U.coordinator, `select public.release_check($1) r`, [W1]);
  ok(chk.items.find((x) => x.commitment_id === C2).blockers.some((b) => b.check === 'responsible'), 'a task without a responsible engineer cannot be released');

  console.log('\nSuperseded-drawing guard');
  // warn (default): citing a superseded revision is allowed but flagged.
  const INS2 = uuid();
  await asUid(U.site_engineer, () => db.query(`insert into inspections (id, project_id, number, template_id, element_id, status, requested_by, drawing_revision_id)
    values ($1, $2, 'APT-INS-002', $3, $4, 'requested', $5, $6)`, [INS2, P, TPL, E, U.site_engineer, RA]));
  ok((await one(`select drawing_superseded from inspections where id = $1`, [INS2])).drawing_superseded === true, 'warn mode: citing rev A is recorded and flagged');
  const cite = await rpcAs(U.site_engineer, 'cite_drawing', { entity_type: 'inspection', entity_id: INS2, revision_id: RB });
  ok(cite.superseded === false && (await one(`select drawing_superseded from inspections where id = $1`, [INS2])).drawing_superseded === false, 'citing the current revision clears the flag');
  await expectError(rpcAs(U.site_engineer, 'set_drawing_rule', { project_id: P, rule: 'block' }), /permission|not allowed|role|only/i, 'site engineer cannot change the drawing rule');
  await rpcAs(U.manager, 'set_drawing_rule', { project_id: P, rule: 'block' });
  await expectError(rpcAs(U.site_engineer, 'cite_drawing', { entity_type: 'inspection', entity_id: INS2, revision_id: RA }), /superseded by rev B/, 'block mode: citing rev A is refused');
  // site2 has not acknowledged rev B: cannot request an inspection on C1.
  await expectError(asUid(U.site2, () => db.query(`insert into inspections (id, project_id, number, template_id, element_id, status, requested_by)
    values ($1, $2, 'APT-INS-003', $3, $4, 'requested', $5)`, [uuid(), P, TPL, E, U.site2])), /S-101 rev B was reissued — acknowledge it/, 'block mode: work on C1 waits until the person acknowledges rev B');
  await rpcAs(U.site2, 'acknowledge_drawing', { revision_id: RB });
  await asUid(U.site2, () => db.query(`insert into inspections (id, project_id, number, template_id, element_id, status, requested_by)
    values ($1, $2, 'APT-INS-003', $3, $4, 'requested', $5)`, [uuid(), P, TPL, E, U.site2]));
  ok(true, 'after acknowledging, site2 can request the inspection');
  // Elements without a reissued drawing are not affected.
  await asUid(U.site2, () => db.query(`insert into inspections (id, project_id, number, template_id, element_id, status, requested_by)
    values ($1, $2, 'APT-INS-004', $3, $4, 'requested', $5)`, [uuid(), P, TPL, E2, U.site2]));
  ok(true, 'block mode leaves other elements alone');

  console.log('\nPPC history and P6 source');
  await db.query(`update lookahead_weeks set status = 'closed', committed_count = 2, completed_count = 1, ppc = 50 where id = $1`, [W1]);
  await db.query(`update weekly_commitments set outcome = 'not_completed', rnc_code = 'materials' where id = $1`, [C2]);
  await db.query(`select set_config('app.lookahead_today', '2027-01-12', false)`);
  const h = await fnAs(U.coordinator, `select public.ppc_history($1, 12) r`, [P]);
  ok(h.weeks.length === 1 && Number(h.weeks[0].ppc) === 50 && h.weeks[0].released === 1, 'PPC history shows the week, PPC and released count');
  ok(h.reasons.some((r) => r.code === 'materials' && r.count === 1), 'reasons for missed work are counted');
  await db.query(`insert into schedule_versions (project_id, schedule_id, version_no, source) values ($1, $2, 99, 'p6')`, [P, S]);
  ok(true, "schedule versions accept source 'p6'");

  console.log('\nAccess');
  await db.exec('set role anon');
  try { await expectError(db.query(`select public.release_check($1)`, [W1]), /permission|denied/i, 'anonymous callers cannot run release_check'); }
  finally { await db.exec('reset role'); }
  await expectError(as(U.site_engineer, () => db.query(`insert into drawing_links (project_id, document_id, task_id) values ($1, $2, $3)`, [P, D, T])), /permission|denied|policy/i, 'no direct writes to drawing links');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });

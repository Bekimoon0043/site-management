// Design section (20261228000010_external_access.sql, 20261228000011_design.sql): external roles closed out of the
// internal system, folder access control by the administrator, register & revisions (WIP visibility, supersede),
// review rounds (parallel / sequential, outcome codes, resubmission), comments & mentions, transmittals,
// design change register, publishing to the Drawings register, approvals inbox, file visibility.
//
//   node supabase/tests/design.test.mjs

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
const count = async (sql, params = []) => Number((await one(`select count(*)::int n from (${sql}) x`, params)).n);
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
  for (const role of ['admin', 'manager', 'coordinator', 'office_engineer', 'site_engineer', 'store_keeper', 'client',
                      'architect', 'consultant', 'supervisor']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  U.consultant2 = uuid();
  await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, 'c2@test.et', '{"full_name":"consultant2"}', '{"role":"consultant"}')`, [U.consultant2]);
  U.outsider = uuid();
  await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, 'out@test.et', '{"full_name":"outsider"}', '{"role":"architect"}')`, [U.outsider]);
  const P = uuid(), P2 = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'APT', 'Apartment'), ($2, 'OTH', 'Other')`, [P, P2]);
    for (const r of Object.keys(U).filter((r) => r !== 'admin' && r !== 'outsider')) await db.query(`insert into project_members values ($1, $2)`, [P, U[r]]);
    await db.query(`insert into project_members values ($1, $2)`, [P2, U.outsider]);
  });

  // ---------------------------------------------------------------------------
  console.log('\nExternal roles are closed out of the internal system');
  // a few internal records the consultant must not see
  await db.query(`insert into elements (id, project_id, code, element_type) values ($1, $2, 'C1', 'column')`, [uuid(), P]);
  await db.query(`insert into public.attachments (id, project_id, entity_type, entity_id, kind, storage_path, created_by)
                  values ($1, $2, 'payment', $3, 'document', $4, $5)`, [uuid(), P, uuid(), `${P}/payment/x.pdf`, U.admin]);
  const ext = await as(U.consultant, async () => ({
    projects: await count(`select * from projects`),
    elements: await count(`select * from elements`),
    attachments: await count(`select * from attachments`),
    member: (await one(`select app.is_member($1) m, app.is_participant($1) p`, [P])),
  }));
  ok(ext.projects === 1, 'consultant sees its own project in the picker');
  ok(ext.elements === 0 && ext.attachments === 0, 'consultant reads no internal records (elements, attachments)');
  ok(ext.member.m === false && ext.member.p === true, 'consultant is a participant but not an internal member');

  // Sweep every public table and view: as the consultant only the allowed ones return rows.
  const relations = await all(`select c.relname, c.relkind from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r','v') and has_table_privilege('authenticated', c.oid, 'select') order by 1`);
  const allowed = new Set(['projects', 'project_members', 'profiles', 'app_settings', 'notifications', 'v_my_approvals', 'v_design_folders',
    'v_design_documents', 'user_module_access', 'public_holidays']);
  // msg_* / message* tables belong to the messages module (20261228000030), which decides its own visibility.
  const otherModule = (name) => name.startsWith('msg_') || name.startsWith('message');
  const leaks = [];
  await as(U.consultant, async () => {
    for (const r of relations) {
      try {
        const n = await count(`select * from public.${r.relname}`);
        if (n > 0 && !allowed.has(r.relname) && !r.relname.startsWith('design_') && !otherModule(r.relname)) leaks.push(`${r.relname}(${n})`);
      } catch { /* a view that raises for this role reads nothing */ }
    }
  });
  ok(leaks.length === 0, `consultant reads nothing else in ${relations.length} tables / views${leaks.length ? ': ' + leaks.join(', ') : ''}`);
  const prof = await as(U.consultant, () => all(`select id from profiles`));
  ok(!prof.some((p) => p.id === U.outsider) && prof.some((p) => p.id === U.site_engineer),
    'consultant sees the people on its projects, not other projects’ people');
  await expectError(as(U.consultant, () => rpc('save_document', { id: uuid(), project_id: P, doc_no: 'X', title: 'x' })),
    /not assigned|not allowed/, 'consultant cannot use internal RPCs');

  // ---------------------------------------------------------------------------
  console.log('\nFolders & administrator access control');
  ok((await as(U.consultant, () => rpc('design_ensure_folders', { project_id: P }))).created === 0, 'external account does not create the default folders');
  const made = await as(U.office_engineer, () => rpc('design_ensure_folders', { project_id: P }));
  ok(made.created === 7, 'office engineer creates the 7 discipline folders');
  const F = Object.fromEntries((await all(`select discipline, id from design_folders where project_id = $1`, [P])).map((r) => [r.discipline, r.id]));
  ok((await as(U.consultant, () => count(`select * from design_folders`))) === 0, 'consultant sees no folder before a grant');
  ok((await as(U.site_engineer, () => one(`select app.design_folder_level($1) l`, [F.architectural]))).l === 'view', 'site engineer views by default');
  ok((await as(U.store_keeper, () => one(`select app.design_folder_level($1) l`, [F.architectural]))).l === 'none', 'store keeper sees nothing by default');
  await expectError(as(U.manager, () => rpc('set_design_grant', { project_id: P, folder_id: F.architectural, role: 'consultant', level: 'review' })),
    /Only the administrator/, 'only the administrator changes access (not the manager)');
  await expectError(as(U.admin, () => rpc('set_design_grant', { project_id: P, folder_id: F.architectural, role: 'client', level: 'view' })),
    /cannot be given/, 'client role cannot get design rights');
  await expectError(as(U.admin, () => rpc('set_design_grant', { project_id: P, folder_id: F.architectural, user_id: U.outsider, level: 'view' })),
    /Add the user to the project/, 'grant needs project membership');
  await as(U.admin, async () => {
    await rpc('set_design_grant', { project_id: P, folder_id: F.architectural, role: 'architect', level: 'upload' });
    await rpc('set_design_grant', { project_id: P, folder_id: F.architectural, role: 'consultant', level: 'approve' });
    await rpc('set_design_grant', { project_id: P, folder_id: F.architectural, role: 'supervisor', level: 'view' });
    await rpc('set_design_grant', { project_id: P, folder_id: F.architectural, user_id: U.consultant2, level: 'comment' });
  });
  ok((await as(U.consultant2, () => one(`select app.design_folder_level($1) l`, [F.architectural]))).l === 'comment', 'a user grant beats the role grant');
  ok((await as(U.consultant, () => one(`select app.design_folder_level($1) l`, [F.structural]))).l === 'none', 'grants are per folder');
  const sub = await as(U.office_engineer, () => rpc('save_design_folder', { id: uuid(), project_id: P, parent_id: F.architectural, name: 'Facades' }));
  ok((await as(U.consultant, () => one(`select app.design_folder_level($1) l`, [sub.id]))).l === 'approve', 'sub-folders inherit the parent’s grants');
  await expectError(as(U.architect, () => rpc('save_design_folder', { id: uuid(), project_id: P, parent_id: F.architectural, name: 'X' })),
    /manage/, 'upload level cannot add folders');
  const log = await as(U.admin, () => count(`select * from design_access_log where project_id = $1`, [P]));
  ok(log === 4, 'every access change is logged');
  ok((await as(U.consultant, () => count(`select * from design_access_log`))) === 0, 'only the administrator reads the access log');
  const matrix = await as(U.admin, () => all(`select * from design_access_matrix($1) where folder_id = $2`, [P, F.architectural]));
  ok(matrix.find((m) => m.user_id === U.consultant2)?.source === 'user' && matrix.find((m) => m.user_id === U.consultant)?.level === 'approve',
    'access matrix shows effective level and its source');
  await expectError(as(U.coordinator, () => all(`select * from design_access_matrix($1)`, [P])), /Only the administrator/, 'matrix is administrator-only');

  // ---------------------------------------------------------------------------
  console.log('\nRegister, revisions and WIP visibility');
  const D = uuid(), R1 = uuid();
  await expectError(as(U.consultant2, () => rpc('save_design_document', { id: uuid(), project_id: P, folder_id: F.architectural, doc_no: 'A-1', title: 'x' })),
    /upload rights/, 'comment level cannot upload');
  await expectError(as(U.architect, () => rpc('save_design_document', { id: uuid(), project_id: P, folder_id: F.structural, doc_no: 'S-1', title: 'x' })),
    /upload rights/, 'architect cannot upload to a folder without a grant');
  const saved = await as(U.architect, () => rpc('save_design_document', { id: D, project_id: P, folder_id: F.architectural, doc_no: 'A-101',
    title: 'Ground floor plan', doc_type: 'drawing', originator: 'Studio X', revision: { id: R1 } }));
  ok(saved.revision_id === R1, 'architect registers A-101 with its first revision');
  ok((await one(`select rev, state, status, suitability from design_revisions where id = $1`, [R1])).rev === 'P01', 'first revision code is P01');
  ok((await as(U.consultant, () => count(`select * from design_documents`))) === 0, 'WIP is hidden from the consultant (view+ only sees shared)');
  ok((await as(U.office_engineer, () => count(`select * from design_documents`))) === 1, 'the author team (upload+) sees WIP');
  await expectError(as(U.architect, () => rpc('set_design_revision_state', { id: R1, state: 'shared' })), /Upload the file/, 'sharing needs the file');
  const fileOk = async (who, revision) => as(who, async () => {
    await db.query(`insert into public.attachments (id, project_id, entity_type, entity_id, kind, storage_path, mime_type, created_by)
                    values ($1, $2, 'design_revision', $3, 'drawing', $4, 'application/pdf', $5)`, [uuid(), P, revision, `${P}/design_revision/${uuid()}.pdf`, who]);
  });
  await expectError(fileOk(U.consultant2, R1), /row-level security/, 'comment level cannot attach a revision file');
  await fileOk(U.architect, R1);
  ok(true, 'architect attaches the revision file');
  const shared = await as(U.architect, () => rpc('set_design_revision_state', { id: R1, state: 'shared' }));
  ok(shared.state === 'shared', 'architect shares P01');
  ok((await as(U.consultant, () => count(`select * from v_design_documents`))) === 1, 'shared revision is visible to the consultant');
  ok((await as(U.supervisor, () => count(`select * from attachments where entity_type = 'design_revision'`))) === 1, 'view level reads the file');
  ok((await as(U.store_keeper, () => count(`select * from attachments where entity_type = 'design_revision'`))) === 0, 'no grant → no file');
  const path = (await one(`select storage_path from attachments where entity_type = 'design_revision' and entity_id = $1`, [R1])).storage_path;
  ok((await as(U.supervisor, () => one(`select app.storage_path_visible($1) v`, [path]))).v === true, 'storage: viewer may download');
  ok((await as(U.store_keeper, () => one(`select app.storage_path_visible($1) v`, [path]))).v === false, 'storage: store keeper may not');
  ok((await as(U.outsider, () => one(`select app.storage_path_visible($1) v`, [path]))).v === false, 'storage: other project’s architect may not');
  await expectError(as(U.architect, () => rpc('save_design_document', { id: uuid(), project_id: P, folder_id: F.architectural, doc_no: 'A-101', title: 'dup' })),
    /already in the register/, 'document numbers are unique per project');

  // ---------------------------------------------------------------------------
  console.log('\nComments');
  const C1 = uuid();
  await expectError(as(U.supervisor, () => rpc('save_design_comment', { id: uuid(), revision_id: R1, body: 'x' })), /view-only/, 'view level cannot comment');
  await as(U.consultant2, () => rpc('save_design_comment', { id: C1, revision_id: R1, body: 'Door swing clashes with the column', page: 1, x: 0.4, y: 0.6,
    mentions: [U.architect, U.store_keeper] }));
  ok((await one(`select count(*)::int n from notifications where user_id = $1 and entity_type = 'design_document'`, [U.architect])).n >= 1,
    '@mention notifies the architect');
  ok((await one(`select count(*)::int n from notifications where user_id = $1 and entity_type = 'design_document'`, [U.store_keeper])).n === 0,
    '@mention of someone without access is not delivered');
  await as(U.architect, () => rpc('save_design_comment', { id: uuid(), revision_id: R1, parent_id: C1, body: 'Swing reversed in P02' }));
  ok((await one(`select status from design_comments where id = $1`, [C1])).status === 'answered', 'a reply from someone else marks the thread answered');
  await expectError(as(U.architect, () => rpc('set_design_comment_status', { id: C1, status: 'closed' })), /author or a reviewer/,
    'upload level cannot close someone else’s comment');
  ok((await as(U.supervisor, () => count(`select * from design_comments`))) === 2, 'view level reads comments');

  // ---------------------------------------------------------------------------
  console.log('\nReview round (parallel) → C → resubmission → approval for construction (sequential)');
  const V1 = uuid();
  await expectError(as(U.architect, () => rpc('submit_design_review', { id: uuid(), revision_id: R1, purpose: 'for_review', reviewers: [{ user_id: U.supervisor }] })),
    /cannot be a reviewer/, 'a view-level person cannot be a reviewer');
  await expectError(as(U.architect, () => rpc('submit_design_review', { id: uuid(), revision_id: R1, purpose: 'for_review', reviewers: [{ user_id: U.architect }] })),
    /own submission/, 'cannot review your own submission');
  const sub1 = await as(U.architect, () => rpc('submit_design_review', { id: V1, revision_id: R1, purpose: 'for_review', mode: 'parallel',
    reviewers: [{ user_id: U.consultant }, { user_id: U.coordinator }] }));
  ok(sub1.number === 'DR-0001', 'review DR-0001 opened');
  ok((await one(`select status, suitability from design_revisions where id = $1`, [R1])).suitability === 'S3', 'revision is under review, suitability S3');
  const inbox = await as(U.consultant, () => all(`select * from v_my_approvals where kind = 'design'`));
  ok(inbox.length === 1 && inbox[0].actions.includes('review'), 'review is in the consultant’s Approvals inbox');
  await expectError(as(U.consultant, () => rpc('decide_design_review', { review_id: V1, outcome: 'C' })), /comment is required/, 'C needs a comment');
  await expectError(as(U.supervisor, () => rpc('decide_design_review', { review_id: V1, outcome: 'A' })), /not a reviewer/, 'non-reviewer cannot decide');
  await expectError(as(U.architect, () => rpc('add_design_revision', { id: uuid(), document_id: D })), /under review/, 'no new revision while under review');
  let d1 = await as(U.coordinator, () => rpc('decide_design_review', { review_id: V1, outcome: 'A' }));
  ok(d1.review_status === 'open', 'parallel round stays open until all reviewers decide');
  d1 = await as(U.consultant, () => rpc('decide_design_review', { review_id: V1, outcome: 'C', comment: 'Revise the door schedule' }));
  ok(d1.review_status === 'completed' && d1.outcome === 'C', 'worst outcome wins: C');
  ok((await one(`select status from design_revisions where id = $1`, [R1])).status === 'revise_resubmit', 'P01 → revise & resubmit');
  ok((await as(U.architect, () => all(`select * from v_my_approvals where kind = 'design'`))).some((x) => x.actions.includes('resubmit')),
    'resubmit task in the architect’s inbox');
  ok((await count(`select * from design_comments where review_id = $1`, [V1])) === 1, 'the review comment is recorded as a comment');
  const R2 = uuid();
  const nr = await as(U.architect, () => rpc('add_design_revision', { id: R2, document_id: D }));
  ok(nr.rev === 'P02', 'next revision is P02');
  const r1 = await one(`select superseded_at, state from design_revisions where id = $1`, [R1]);
  const r2 = await one(`select resubmits_review_id, previous_revision_id from design_revisions where id = $1`, [R2]);
  ok(r1.superseded_at !== null && r2.resubmits_review_id === V1 && r2.previous_revision_id === R1, 'P01 superseded; P02 linked to DR-0001');
  ok((await one(`select count(*)::int n from notifications where user_id = $1 and title like 'Resubmitted%'`, [U.consultant])).n === 1,
    'the reviewer who asked for changes is told of the resubmission');
  await fileOk(U.architect, R2);
  await expectError(as(U.architect, () => rpc('submit_design_review', { id: uuid(), revision_id: R2, purpose: 'for_construction', reviewers: [{ user_id: U.consultant2 }] })),
    /approve level/, 'for construction needs reviewers with approve level');
  await as(U.admin, () => rpc('set_design_grant', { project_id: P, folder_id: F.architectural, user_id: U.manager, level: 'approve' }));
  const V2 = uuid();
  await as(U.architect, () => rpc('submit_design_review', { id: V2, revision_id: R2, purpose: 'for_construction', mode: 'sequential',
    reviewers: [{ user_id: U.consultant }, { user_id: U.manager }], due_date: '2099-01-31' }));
  ok((await one(`select status from design_review_steps where review_id = $1 and reviewer_id = $2`, [V2, U.manager])).status === 'waiting',
    'sequential: the second reviewer waits');
  await expectError(as(U.manager, () => rpc('decide_design_review', { review_id: V2, outcome: 'A' })), /earlier reviewers/, 'cannot jump the sequence');
  await as(U.consultant, () => rpc('decide_design_review', { review_id: V2, outcome: 'B', comment: 'Minor: fix the north arrow' }));
  ok((await one(`select status from design_review_steps where review_id = $1 and reviewer_id = $2`, [V2, U.manager])).status === 'pending',
    'sequential: next reviewer activated');
  const d2 = await as(U.manager, () => rpc('decide_design_review', { review_id: V2, outcome: 'A' }));
  ok(d2.outcome === 'B', 'final outcome B (approved with comments)');
  const r2b = await one(`select status, state, suitability from design_revisions where id = $1`, [R2]);
  ok(r2b.status === 'approved_with_comments' && r2b.state === 'published' && r2b.suitability === 'A1', 'P02 published for construction (A1)');

  // sequential round stops at the first C/D
  const D3 = uuid(), R3 = uuid(), V3 = uuid();
  await as(U.architect, () => rpc('save_design_document', { id: D3, project_id: P, folder_id: F.architectural, doc_no: 'A-201', title: 'Sections', revision: { id: R3 } }));
  await fileOk(U.architect, R3);
  await as(U.architect, () => rpc('submit_design_review', { id: V3, revision_id: R3, purpose: 'for_approval', mode: 'sequential',
    reviewers: [{ user_id: U.consultant }, { user_id: U.manager }] }));
  const d3 = await as(U.consultant, () => rpc('decide_design_review', { review_id: V3, outcome: 'D', comment: 'Wrong grid' }));
  ok(d3.review_status === 'completed' && d3.outcome === 'D', 'sequential round ends at D');
  ok((await one(`select status from design_review_steps where review_id = $1 and reviewer_id = $2`, [V3, U.manager])).status === 'skipped',
    'remaining reviewers skipped');

  // ---------------------------------------------------------------------------
  console.log('\nPublish to the Drawings register');
  await expectError(as(U.architect, () => rpc('publish_design_to_drawings', { revision_id: R2 })), /office engineer or management/,
    'architect cannot issue to site');
  await expectError(as(U.office_engineer, () => rpc('publish_design_to_drawings', { revision_id: R3 })), /approved for construction/,
    'a rejected revision cannot be issued');
  const pub = await as(U.office_engineer, () => rpc('publish_design_to_drawings', { revision_id: R2 }));
  const pd = await one(`select d.doc_no, d.doc_type, r.rev, r.status from project_documents d join document_revisions r on r.document_id = d.id where r.id = $1`,
    [pub.document_revision_id]);
  ok(pd?.doc_no === 'A-101' && pd.rev === 'P02' && pd.status === 'for_construction', 'A-101 P02 is a new sheet revision in the Drawings register');
  await expectError(as(U.office_engineer, () => rpc('publish_design_to_drawings', { revision_id: R2 })), /already in the Drawings/, 'no duplicate issue');
  ok((await as(U.site_engineer, () => count(`select * from project_documents where doc_no = 'A-101'`))) === 1, 'site engineer sees the issued drawing');

  // drawings module for an external account
  ok((await as(U.supervisor, () => count(`select * from project_documents`))) === 0, 'supervisor does not see the Drawings register by default');
  await expectError(as(U.admin, () => rpc('set_module_access', { project_id: P, user_id: U.site_engineer, module: 'drawings', granted: true })),
    /Internal roles/, 'module grants are for external accounts');
  await as(U.admin, () => rpc('set_module_access', { project_id: P, user_id: U.supervisor, module: 'drawings', granted: true }));
  ok((await as(U.supervisor, () => count(`select * from project_documents`))) === 1, 'granted supervisor reads the Drawings register');
  ok((await as(U.supervisor, () => count(`select * from elements`))) === 0, '… and still nothing else');
  await as(U.admin, () => rpc('set_module_access', { project_id: P, user_id: U.supervisor, module: 'drawings', granted: false }));
  ok((await as(U.supervisor, () => count(`select * from project_documents`))) === 0, 'revoking the module closes it again');

  // ---------------------------------------------------------------------------
  console.log('\nTransmittals');
  const T = uuid();
  const D4 = uuid(), R4 = uuid();
  await as(U.architect, () => rpc('save_design_document', { id: D4, project_id: P, folder_id: F.architectural, doc_no: 'A-301', title: 'Door schedule',
    doc_type: 'specification', revision: { id: R4 } }));
  await fileOk(U.architect, R4);
  await expectError(as(U.consultant2, () => rpc('send_design_transmittal', { id: uuid(), project_id: P, subject: 'x', purpose: 'for_information',
    revision_ids: [R2], recipients: [U.site_engineer] })), /upload rights/, 'comment level cannot transmit');
  const tr = await as(U.architect, () => rpc('send_design_transmittal', { id: T, project_id: P, subject: 'Door package', purpose: 'for_information',
    message: 'For your files', recipient_company: 'Consulting Eng.', revision_ids: [R4], recipients: [U.store_keeper] }));
  ok(tr.number === 'TR-0001' && tr.items === 1, 'transmittal TR-0001 sent');
  ok((await one(`select state from design_revisions where id = $1`, [R4])).state === 'shared', 'transmitting a WIP revision shares it');
  ok((await as(U.store_keeper, () => count(`select * from design_revisions where id = $1`, [R4]))) === 1, 'recipient opens the transmitted revision without a folder grant');
  ok((await as(U.store_keeper, () => count(`select * from design_revisions where id = $1`, [R2]))) === 0, '… but not other documents');
  ok((await as(U.store_keeper, () => all(`select * from v_my_approvals where kind = 'design'`))).some((x) => x.actions.includes('acknowledge')),
    'acknowledge task in the recipient’s inbox');
  await expectError(as(U.site_engineer, () => rpc('acknowledge_design_transmittal', { id: T })), /not a recipient/, 'only recipients acknowledge');
  await as(U.store_keeper, () => rpc('acknowledge_design_transmittal', { id: T }));
  ok((await one(`select acknowledged_at from design_transmittal_recipients where transmittal_id = $1`, [T])).acknowledged_at !== null, 'receipt acknowledged');

  // ---------------------------------------------------------------------------
  console.log('\nDesign change register');
  const DC = uuid();
  await expectError(as(U.supervisor, () => rpc('save_design_change', { id: uuid(), project_id: P, title: 'x' })), /comment rights/, 'view level cannot raise a change');
  const dc = await as(U.consultant2, () => rpc('save_design_change', { id: DC, project_id: P, title: 'Move stair core 600 mm', origin: 'site_condition',
    reason: 'Existing sewer line', cost_impact: true, time_impact: true, time_days: 5, document_ids: [D] }));
  ok(dc.number === 'DC-0001', 'design change DC-0001 raised');
  ok((await as(U.coordinator, () => all(`select * from v_my_approvals where kind = 'design' and entity_type = 'design_change'`))).length === 1,
    'coordinator has the change to decide');
  await expectError(as(U.office_engineer, () => rpc('decide_design_change', { id: DC, decision: 'approved' })), /management or a consultant/,
    'office engineer cannot approve design changes');
  await expectError(as(U.consultant2, () => rpc('decide_design_change', { id: DC, decision: 'approved' })), /management or a consultant|raised/,
    'the raiser cannot approve');
  await expectError(as(U.consultant, () => rpc('decide_design_change', { id: DC, decision: 'rejected' })), /reason/, 'rejection needs a reason');
  await as(U.consultant, () => rpc('decide_design_change', { id: DC, decision: 'approved', note: 'Agreed' }));
  await as(U.architect, () => rpc('decide_design_change', { id: DC, decision: 'implemented' }));
  ok((await one(`select status from design_changes where id = $1`, [DC])).status === 'implemented', 'change approved by the consultant and implemented');

  // ---------------------------------------------------------------------------
  console.log('\nHistory & cleanup');
  const acts = await as(U.consultant, () => all(`select action from design_activity where document_id = $1 order by created_at`, [D]));
  ok(['create', 'revision', 'submit', 'outcome', 'publish', 'change'].every((a) => acts.some((x) => x.action === a)), 'document history records every step');
  await expectError(as(U.architect, () => rpc('delete_design_document', { id: D })), /manage/, 'upload level cannot delete');
  await as(U.office_engineer, () => rpc('delete_design_document', { id: D4 }));
  ok((await as(U.consultant, () => count(`select * from design_documents where id = $1`, [D4]))) === 0, 'deleted document leaves the register');
  ok((await as(U.client, () => count(`select * from design_documents`))) === 0, 'client sees no design documents');
  ok((await as(U.outsider, () => count(`select * from design_documents`))) === 0, 'other project’s architect sees nothing');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });

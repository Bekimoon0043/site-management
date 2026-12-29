// Project communications (migration 20261228000030_messages.sql): channels (open / members only), private groups,
// direct messages only within a shared project, record discussions that follow the record's own access, formal
// letters, mentions → notifications, attachments, the edit window, pins, archive, admin controls, export, retention.
//
//   node supabase/tests/messages.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const MINE = ['20261228000030_messages.sql'];
const db = new PGlite();
const STUBS = readFileSync(join(root, 'tests', 'run.mjs'), 'utf8').match(/const STUBS = `([\s\S]*?)`;/)[1];
const GRANTS = `
grant select, insert, update, delete on all tables in schema public to authenticated;
grant select on all tables in schema public to anon;
grant select, insert, update, delete on storage.objects to authenticated;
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
async function expectError(promise, pattern, msg) {
  try { await promise; ok(false, `${msg} (no error raised)`); }
  catch (e) { ok(pattern.test(e.message), `${msg} → "${e.message}"`); }
}
const canRead = (u, conv) => as(u, async () => (await all('select id from msg_conversations where id = $1', [conv])).length === 1);
const msgsSeen = (u, conv) => as(u, () => all('select id, body from msg_messages where conversation_id = $1 order by created_at', [conv]));
const notes = (u, conv) => all(`select * from notifications where user_id = $1 and entity_type = 'conversation' and entity_id = $2 order by created_at`, [u, conv]);
const send = (u, conv, body, extra = {}) => as(u, () => rpc('msg_send', { id: uuid(), conversation_id: conv, body, ...extra }));
const day = (d) => new Date(Date.now() + 3 * 3600e3 + d * 86400e3).toISOString().slice(0, 10);

async function main() {
  console.log('Applying migrations…');
  await db.exec(STUBS);
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    try { await db.exec(readFileSync(join(root, 'migrations', f), 'utf8')); }
    catch (e) {
      if (MINE.includes(f) || f < '20261228') throw new Error(`${f}: ${e.message}`);
      console.log('  SKIPPED (other module, failed to apply)', f, '—', e.message);
    }
  }
  for (const f of MINE) await db.exec(readFileSync(join(root, 'migrations', f), 'utf8'));   // re-runnable
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);
  ok(true, 'migrations applied, messages migration re-runs cleanly');

  const U = {};
  const roles = { admin: 'admin', manager: 'manager', coordinator: 'coordinator', office: 'office_engineer', site: 'site_engineer',
    store: 'store_keeper', finance: 'finance', architect: 'architect', consultant: 'consultant', supervisor: 'supervisor', client: 'client',
    outsider: 'site_engineer' };
  for (const [k, role] of Object.entries(roles)) {
    U[k] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[k], `${k}@test.et`, { full_name: k[0].toUpperCase() + k.slice(1) }, { role }]);
  }
  const P = uuid(), P2 = uuid();
  await db.query(`insert into projects (id, code, name) values ($1, 'TWR', 'Tower'), ($2, 'OTH', 'Other')`, [P, P2]);
  for (const k of Object.keys(U).filter((k) => !['admin', 'outsider'].includes(k))) {
    await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P, U[k]]);
  }
  await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P2, U.outsider]);

  // =====================================================================
  console.log('\nGeneral channel and channels');
  const general = (await one(`select id from msg_conversations where project_id = $1 and is_default`, [P]))?.id;
  ok(!!general, 'a new project gets its General channel automatically');
  ok((await as(U.site, () => rpc('msg_ensure_project', { project_id: P }))).general_id === general, 'msg_ensure_project returns the same General channel');
  ok(await canRead(U.site, general) && await canRead(U.store, general) && await canRead(U.finance, general), 'internal project members read General');
  ok(!(await canRead(U.architect, general)) && !(await canRead(U.consultant, general)) && !(await canRead(U.client, general)),
    'architect, consultant and client do not see General');
  ok(!(await canRead(U.outsider, general)), 'someone from another project does not see it');
  await expectError(as(U.outsider, () => rpc('msg_ensure_project', { project_id: P })), /not assigned/, 'outsider cannot touch this project');

  await expectError(as(U.site, () => rpc('msg_create_conversation', { id: uuid(), project_id: P, kind: 'channel', name: 'Random' })),
    /Only the administrator, a manager or a coordinator/, 'site engineer cannot create channels');
  const DR = uuid();
  await as(U.coordinator, () => rpc('msg_create_conversation', { id: DR, project_id: P, kind: 'channel', name: 'Design review',
    topic: 'Architect and consultant comments', open_internal: false, member_ids: [U.architect, U.consultant, U.office] }));
  ok(await canRead(U.architect, DR) && await canRead(U.consultant, DR) && await canRead(U.office, DR), 'members-only channel: listed people read it');
  ok(!(await canRead(U.site, DR)) && !(await canRead(U.supervisor, DR)), 'members-only channel: others do not');
  ok(await canRead(U.admin, DR), 'the administrator oversees every channel');
  await expectError(as(U.manager, () => rpc('msg_create_conversation', { id: uuid(), project_id: P, kind: 'channel', name: 'design REVIEW' })),
    /already exists/, 'channel names are unique per project');
  await expectError(as(U.coordinator, () => rpc('msg_create_conversation', { id: uuid(), project_id: P, kind: 'channel', name: 'X', member_ids: [U.outsider] })),
    /must be on this project/, 'people from another project cannot be added');
  const SITE = uuid();
  await as(U.manager, () => rpc('msg_create_conversation', { id: SITE, project_id: P, kind: 'channel', name: 'Site coordination' }));
  ok(await canRead(U.store, SITE) && !(await canRead(U.architect, SITE)), 'open channel: internal members yes, external no');

  // =====================================================================
  console.log('\nMessages, threads, mentions');
  const m1 = await send(U.office, DR, 'Rev B of A-101 is uploaded — please review the stair core.', { mentions: [U.architect, U.site] });
  ok(m1.ok && !!m1.created_at, 'office engineer posts in Design review');
  ok((await notes(U.architect, DR)).length === 1, 'mentioned architect is notified');
  ok((await notes(U.site, DR)).length === 0, 'a mention of someone outside the conversation is ignored (no notification, no leak)');
  ok((await one('select mentions from msg_messages where id = $1', [m1.id])).mentions.length === 1, 'only readable mentions are stored');
  const r1 = await send(U.architect, DR, 'Stair widened to 1.4 m, see Rev C.', { parent_id: m1.id });
  ok(r1.parent_id === m1.id, 'architect replies in the thread');
  ok((await notes(U.office, DR)).length === 1, 'thread starter is notified of the reply');
  const r2 = await send(U.consultant, DR, 'Agreed.', { parent_id: r1.id });
  ok(r2.parent_id === m1.id, 'a reply to a reply stays in the same thread (one level)');
  ok((await one('select reply_count from msg_messages where id = $1', [m1.id])).reply_count === 2, 'thread reply count');
  ok((await msgsSeen(U.site, DR)).length === 0, 'non-members cannot read the messages');
  await expectError(send(U.site, DR, 'hello'), /Conversation not found/, 'non-members cannot post');
  const opId = uuid(), mid = uuid();
  const a1 = await as(U.office, () => db.query(`select public.msg_send($1::jsonb) as r`, [JSON.stringify({ op_id: opId, id: mid, conversation_id: DR, body: 'Offline retry' })]));
  const a2 = await as(U.office, () => db.query(`select public.msg_send($1::jsonb) as r`, [JSON.stringify({ op_id: opId, id: mid, conversation_id: DR, body: 'Offline retry' })]));
  ok(a1.rows[0].r.id === a2.rows[0].r.id && (await all('select id from msg_messages where id = $1', [mid])).length === 1, 'resending the same outbox op is idempotent');
  await expectError(send(U.office, DR, ' '), /Write a message/, 'empty message rejected');
  await expectError(send(U.office, DR, 'x'.repeat(8001)), /8000/, 'over-long message rejected');

  // =====================================================================
  console.log('\nPrivate groups and direct messages');
  const G = uuid();
  await as(U.site, () => rpc('msg_create_conversation', { id: G, project_id: P, kind: 'group', name: 'Level 3 pour', member_ids: [U.store, U.supervisor] }));
  ok(await canRead(U.store, G) && await canRead(U.supervisor, G), 'group members (incl. the consultant supervisor) read the group');
  ok(!(await canRead(U.office, G)), 'others do not read a private group');
  await expectError(as(U.site, () => rpc('msg_create_conversation', { id: uuid(), project_id: P, kind: 'group', name: 'Solo' })),
    /at least one other person/, 'a group needs another person');
  await expectError(as(U.store, () => rpc('msg_set_members', { conversation_id: G, add: [U.office] })), /Only the owner or a manager/, 'members cannot add people');
  await as(U.site, () => rpc('msg_set_members', { conversation_id: G, add: [U.office] }));
  ok(await canRead(U.office, G), 'the owner adds a member');
  await as(U.store, () => rpc('msg_set_members', { conversation_id: G, remove: [U.store] }));
  ok(!(await canRead(U.store, G)), 'a member can leave');
  await send(U.site, G, 'Pour moved to Thursday');
  ok((await notes(U.supervisor, G)).length === 1, 'group members are notified');
  await send(U.site, G, 'Pump booked');
  ok((await notes(U.supervisor, G)).length === 1, 'while unread, no second notification (no spam)');

  const dm = (await as(U.site, () => rpc('msg_open_direct', { project_id: P, user_id: U.architect }))).id;
  ok(!!dm && (await as(U.architect, () => rpc('msg_open_direct', { project_id: P, user_id: U.site }))).id === dm, 'one direct conversation per pair and project');
  ok(await canRead(U.architect, dm) && !(await canRead(U.office, dm)), 'only the two people read a direct message');
  ok(!(await canRead(U.admin, dm)), "the administrator does not read other people's direct messages");
  await expectError(as(U.site, () => rpc('msg_open_direct', { project_id: P, user_id: U.outsider })), /not on this project/, 'no direct message to someone off the project');
  await expectError(as(U.outsider, () => rpc('msg_open_direct', { project_id: P, user_id: U.site })), /not assigned/, 'outsider cannot start one either');
  await send(U.site, dm, 'Can you confirm the lintel level?');
  const dmNote = (await notes(U.architect, dm))[0];
  ok(dmNote && /Message from Site/.test(dmNote.title), `direct message notifies the other person ("${dmNote?.title}")`);

  // unread + read state
  const unread = async (u, conv) => (await as(u, () => one('select unread from v_my_conversations where id = $1', [conv])))?.unread;
  ok(await unread(U.architect, dm) === 1, 'unread count 1');
  ok((await as(U.architect, () => rpc('msg_unread_total', { project_id: P }))) >= 1, 'unread total for the sidebar badge');
  await as(U.architect, () => rpc('msg_mark_read', { conversation_id: dm }));
  ok(await unread(U.architect, dm) === 0, 'mark read clears the count');
  ok((await notes(U.architect, dm)).every((n) => n.read_at), 'and marks its notifications read');
  const titles = await as(U.architect, () => all('select kind, title from v_my_conversations where project_id = $1 order by kind', [P]));
  ok(titles.some((t) => t.kind === 'direct' && t.title === 'Site'), 'direct conversation is titled with the other person');
  ok(!titles.some((t) => t.id === general) && titles.length === 2, `architect lists only their conversations (${titles.map((t) => t.kind).join(', ')})`);

  // =====================================================================
  console.log('\nEdit window, delete, moderation, pins, archive');
  const e1 = await send(U.office, SITE, 'Crane inspection at 9');
  await as(U.office, () => rpc('msg_edit', { message_id: e1.id, body: 'Crane inspection at 10' }));
  ok((await one('select body, edited_at from msg_messages where id = $1', [e1.id])).edited_at, 'author edits within the window');
  ok((await one('select old_body from msg_message_edits where message_id = $1', [e1.id])).old_body === 'Crane inspection at 9', 'the old text is kept');
  ok((await as(U.site, () => all('select * from msg_message_edits where message_id = $1', [e1.id]))).length === 0, 'others cannot read the edit history');
  await expectError(as(U.site, () => rpc('msg_edit', { message_id: e1.id, body: 'hack' })), /your own/, "cannot edit someone else's message");
  await db.query(`update msg_messages set created_at = now() - interval '20 minutes' where id = $1`, [e1.id]);
  await expectError(as(U.office, () => rpc('msg_edit', { message_id: e1.id, body: 'late' })), /15 minutes/, 'edit window (15 min) enforced');
  await expectError(as(U.office, () => rpc('msg_delete', { message_id: e1.id })), /15 minutes/, 'delete window enforced');
  await as(U.admin, () => rpc('msg_delete', { message_id: e1.id }));
  const del = await one('select body, deleted_at from msg_messages where id = $1', [e1.id]);
  ok(del.deleted_at && del.body === '', 'administrator removes a message at any time (moderation)');
  ok((await one(`select action from msg_message_edits where message_id = $1 order by id desc limit 1`, [e1.id])).action === 'moderate', 'moderation is recorded');
  await expectError(as(U.store, () => rpc('msg_admin_settings', { edit_window_minutes: 60 })), /permission|not allowed|role/i, 'only the administrator changes settings');

  const pinMe = await send(U.store, SITE, 'Safety induction every Monday 7:30');
  await expectError(as(U.store, () => rpc('msg_pin', { message_id: pinMe.id, pinned: true })), /Only a manager/, 'members cannot pin in a channel');
  await as(U.coordinator, () => rpc('msg_pin', { message_id: pinMe.id, pinned: true }));
  ok(!!(await one('select pinned_at from msg_messages where id = $1', [pinMe.id])).pinned_at, 'coordinator pins it');
  const dm2 = (await as(U.store, () => rpc('msg_open_direct', { project_id: P, user_id: U.site }))).id;
  const dmMsg = await send(U.store, dm2, 'Cement stock is low');
  await as(U.site, () => rpc('msg_pin', { message_id: dmMsg.id, pinned: true }));
  ok(!!(await one('select pinned_at from msg_messages where id = $1', [dmMsg.id])).pinned_at, 'any participant pins in a direct conversation');

  await expectError(as(U.manager, () => rpc('msg_update_conversation', { conversation_id: general, archived: true })), /cannot be archived/, 'General cannot be archived');
  await expectError(as(U.store, () => rpc('msg_update_conversation', { conversation_id: SITE, archived: true })), /cannot change/, 'members cannot archive');
  await as(U.manager, () => rpc('msg_update_conversation', { conversation_id: SITE, archived: true }));
  await expectError(send(U.store, SITE, 'still there?'), /archived/, 'no posting in an archived channel');
  ok(await canRead(U.store, SITE), 'archived channel stays readable');
  await as(U.manager, () => rpc('msg_update_conversation', { conversation_id: SITE, archived: false, topic: 'Daily site coordination' }));
  ok((await send(U.store, SITE, 'back')).ok, 'unarchived channel accepts messages');

  // =====================================================================
  console.log('\nRecord discussions and record links');
  const DOC = uuid();
  await db.query(`insert into project_documents (id, project_id, doc_no, title, created_by) values ($1, $2, 'A-101', 'Ground floor plan', $3)`, [DOC, P, U.office]);
  const rec = (await as(U.site, () => rpc('msg_open_record', { project_id: P, entity_type: 'project_document', entity_id: DOC }))).id;
  ok((await as(U.office, () => rpc('msg_open_record', { project_id: P, entity_type: 'project_document', entity_id: DOC }))).id === rec, 'one discussion per record');
  ok(await canRead(U.store, rec) && !(await canRead(U.architect, rec)), 'record discussion: readable by those who can see the drawing register, not external roles');
  await expectError(as(U.architect, () => rpc('msg_open_record', { project_id: P, entity_type: 'project_document', entity_id: DOC })),
    /not open to you/, 'architect cannot open a discussion on an internal record');
  await expectError(as(U.site, () => rpc('msg_open_record', { project_id: P, entity_type: 'project_document', entity_id: uuid() })),
    /not open to you/, 'unknown record rejected');
  await send(U.site, rec, 'Grid C dimension conflicts with structure');
  await send(U.office, rec, 'Raised RFI');
  ok((await notes(U.site, rec)).length === 1, 'earlier participants of a record discussion are notified');
  const rt = await as(U.site, () => one('select title from v_my_conversations where id = $1', [rec]));
  ok(rt.title === 'A-101 — Ground floor plan', `record discussion is titled from the record ("${rt.title}")`);
  const linkMsg = await send(U.office, DR, 'See the drawing', { links: [{ entity_type: 'project_document', entity_id: DOC }] });
  ok((await one('select links from msg_messages where id = $1', [linkMsg.id])).links.length === 1, 'a message can link a record (only the reference is stored)');
  const prevArch = await as(U.architect, () => rpc('msg_link_preview', { project_id: P, links: [{ entity_type: 'project_document', entity_id: DOC }] }));
  const prevOffice = await as(U.office, () => rpc('msg_link_preview', { project_id: P, links: [{ entity_type: 'project_document', entity_id: DOC }] }));
  ok(prevOffice[0].visible && prevOffice[0].title === 'A-101 — Ground floor plan', 'link card shows the title to someone with access');
  ok(prevArch[0].visible === false && prevArch[0].title === null, 'link card shows "no access" (no title) to the architect');
  await expectError(send(U.office, DR, 'bad', { links: [{ entity_type: 'DROP TABLE', entity_id: DOC }] }), /Invalid linked record type/, 'link types are validated');

  // design documents: the design module decides (app.design_can_view)
  const DD = uuid();
  const designFnExists = !!(await one(`select to_regprocedure('app.design_can_view(uuid)') is not null or to_regprocedure('app.design_can_view(uuid,uuid)') is not null as e`)).e;
  if (!designFnExists) {
    await expectError(as(U.architect, () => rpc('msg_open_record', { project_id: P, entity_type: 'design_document', entity_id: DD })),
      /not open to you/, 'design documents are denied while the design module is absent');
    await db.exec(`create function app.design_can_view(p_doc uuid, p_user uuid) returns boolean language sql stable as
      $$ select p_user in ('${U.architect}'::uuid, '${U.consultant}'::uuid) $$`);
    const dd = (await as(U.architect, () => rpc('msg_open_record', { project_id: P, entity_type: 'design_document', entity_id: DD }))).id;
    ok(await canRead(U.consultant, dd) && !(await canRead(U.site, dd)), 'design document discussion follows app.design_can_view (architect + consultant only)');
    await db.exec('drop function app.design_can_view(uuid, uuid)');
    ok(!(await canRead(U.consultant, dd)), 'and is closed again when the rule says no');
  } else {
    ok(true, 'design module present: design-document discussions use its app.design_can_view (covered by its own tests)');
  }

  // =====================================================================
  console.log('\nAttachments');
  const att = await send(U.site, G, 'Photo of the formwork');
  const ATT = uuid(), path = `${P}/message/${ATT}.jpg`;
  ok(await as(U.site, async () => (await one(`select app.msg_storage_ok($1, true) as ok`, [path])).ok), 'project member may upload a message file');
  ok(!(await as(U.outsider, async () => (await one(`select app.msg_storage_ok($1, true) as ok`, [path])).ok)), 'outsider may not upload into the project');
  await expectError(as(U.supervisor, () => db.query(`insert into attachments (id, project_id, entity_type, entity_id, kind, storage_path, created_by)
    values ($1, $2, 'message', $3, 'photo', $4, $5)`, [uuid(), P, att.id, path, U.supervisor])), /row-level security|policy/i, 'only the author attaches files to a message');
  await as(U.site, () => db.query(`insert into attachments (id, project_id, entity_type, entity_id, kind, storage_path, created_by)
    values ($1, $2, 'message', $3, 'photo', $4, $5)`, [ATT, P, att.id, path, U.site]));
  ok((await as(U.supervisor, () => all('select id from attachments where id = $1', [ATT]))).length === 1, 'group members see the attachment');
  ok((await as(U.finance, () => all('select id from attachments where id = $1', [ATT]))).length === 0, 'project members outside the group do not');
  ok(await as(U.supervisor, async () => (await one(`select app.msg_storage_ok($1, false) as ok`, [path])).ok), 'group member may download the file');
  ok(!(await as(U.finance, async () => (await one(`select app.msg_storage_ok($1, false) as ok`, [path])).ok)), 'others may not download it');

  // =====================================================================
  console.log('\nFormal letters');
  const L1 = uuid();
  await expectError(as(U.coordinator, () => rpc('msg_send_letter', { id: uuid(), project_id: P, subject: 'Late', body: 'x', to: [U.consultant], reply_by: day(-2) })),
    /past/, 'reply date cannot be in the past');
  await expectError(as(U.coordinator, () => rpc('msg_send_letter', { id: uuid(), project_id: P, subject: 'No one', body: 'x', to: [] })),
    /at least one person/, 'a letter needs an addressee');
  const lt = await as(U.coordinator, () => rpc('msg_send_letter', { id: L1, project_id: P, subject: 'Request for approval of revised stair design',
    body: 'Dear Sir,\nPlease approve the revised stair design (A-101 Rev C) by the date below.', to: [U.consultant], cc: [U.architect], reply_by: day(5) }));
  ok(lt.number === 'TWR-LTR-0001', `letter numbered ${lt.number}`);
  ok(await canRead(U.consultant, lt.conversation_id) && await canRead(U.architect, lt.conversation_id), 'addressee and copy read the letter');
  ok(!(await canRead(U.site, lt.conversation_id)), 'others on the project do not');
  const ln = await notes(U.consultant, lt.conversation_id);
  ok(ln.length === 1 && ln[0].title.startsWith('Letter TWR-LTR-0001'), 'the addressee is notified with the letter number');
  ok((await notes(U.architect, lt.conversation_id))[0]?.title.startsWith('Copy of letter'), 'the copy recipient is notified');
  await expectError(as(U.coordinator, () => rpc('msg_edit', { message_id: L1, body: 'changed' })), /cannot be changed/, 'a sent letter cannot be edited');
  await expectError(as(U.coordinator, () => rpc('msg_delete', { message_id: L1 })), /cannot be deleted/, 'nor deleted');
  await send(U.architect, lt.conversation_id, 'Drawings attached for reference.');
  ok((await one('select status from msg_letters where message_id = $1', [L1])).status === 'open', 'a reply from the copy recipient does not answer the letter');
  await send(U.consultant, lt.conversation_id, 'Approved with comments — see marked-up sheet.');
  const lr = await one('select status, replied_by from msg_letters where message_id = $1', [L1]);
  ok(lr.status === 'replied' && lr.replied_by === U.consultant, 'the addressee\'s reply marks it replied');
  await expectError(as(U.consultant, () => rpc('msg_letter_action', { message_id: L1, action: 'close' })), /Only the sender or a manager/, 'the addressee cannot close it');
  await as(U.coordinator, () => rpc('msg_letter_action', { message_id: L1, action: 'close' }));
  ok((await one('select status from msg_letters where message_id = $1', [L1])).status === 'closed', 'the sender closes it');
  const det = await as(U.consultant, () => rpc('msg_conversation_detail', { conversation_id: lt.conversation_id }));
  ok(det.letter?.number === 'TWR-LTR-0001' && det.letter.to_names[0] === 'Consultant', 'conversation detail carries the letter with names');
  const lt2 = await as(U.consultant, () => rpc('msg_send_letter', { id: uuid(), project_id: P, subject: 'Site instruction SI-04', body: 'Provide test cubes for slab S3.', to: [U.manager] }));
  ok(lt2.number === 'TWR-LTR-0002', 'consultants send letters to the contractor too');

  // =====================================================================
  console.log('\nClients and the administrator');
  const CG = uuid();
  await as(U.coordinator, () => rpc('msg_create_conversation', { id: CG, project_id: P, kind: 'group', name: 'Client updates', member_ids: [U.client, U.manager] }));
  ok(await canRead(U.client, CG), 'a client reads a group they were added to');
  ok((await msgsSeen(U.client, general)).length === 0, 'but not General');
  ok((await send(U.client, CG, 'When is the next site visit?')).ok, 'the client can write in it');

  await expectError(as(U.manager, () => rpc('msg_admin_set_user', { user_id: U.store, enabled: false })), /permission|not allowed|role/i, 'only the administrator switches messaging off');
  await as(U.admin, () => rpc('msg_admin_set_user', { user_id: U.store, enabled: false, note: 'Left the project' }));
  ok(!(await canRead(U.store, general)), 'with messaging off the person reads nothing');
  await expectError(send(U.store, general, 'hi'), /switched off/, 'and cannot send');
  await expectError(as(U.site, () => rpc('msg_open_direct', { project_id: P, user_id: U.store })), /switched off/, 'and cannot be messaged');
  await as(U.admin, () => rpc('msg_admin_set_user', { user_id: U.store, enabled: true }));
  ok(await canRead(U.store, general), 'switched on again');

  await expectError(as(U.manager, () => rpc('msg_export', { conversation_id: general })), /Only the administrator/, 'only the administrator exports chat');
  const ex = await as(U.admin, () => rpc('msg_export', { conversation_id: DR }));
  ok(ex.messages.length >= 4 && ex.conversation.title === 'Design review', `admin exports a conversation (${ex.messages.length} messages)`);
  ok((await as(U.coordinator, () => rpc('msg_export', { conversation_id: lt.conversation_id }))).letter.number === 'TWR-LTR-0001', 'the sender exports their letter');

  const people = await as(U.architect, () => rpc('msg_people', { project_id: P }));
  ok(people.some((x) => x.id === U.consultant) && !people.some((x) => x.id === U.outsider), 'people list = this project only');

  // search
  const s1 = await as(U.office, () => rpc('msg_search', { project_id: P, q: 'stair' }));
  ok(s1.length >= 1 && s1.every((r) => r.conversation_id === DR), `search finds messages in conversations you read (${s1.length})`);
  const s2 = await as(U.site, () => rpc('msg_search', { project_id: P, q: 'stair' }));
  ok(s2.length === 0, 'search never returns messages from conversations you cannot read');
  await expectError(as(U.office, () => rpc('msg_search', { project_id: P, q: 'a' })), /at least 2/, 'search needs 2 characters');

  // retention
  const oldMsg = await send(U.office, general, 'Old news');
  await db.query(`update msg_messages set created_at = now() - interval '400 days' where id = $1`, [oldMsg.id]);
  await db.query(`update msg_messages set created_at = now() - interval '400 days' where id = $1`, [L1]);
  await as(U.admin, () => rpc('msg_admin_settings', { retention_days: 365 }));
  const ret = await as(U.admin, () => rpc('msg_run_retention', {}));
  ok(ret.removed >= 1 && !(await one('select id from msg_messages where id = $1', [oldMsg.id])), `retention removes old chat (${ret.removed})`);
  ok(!!(await one('select id from msg_messages where id = $1', [L1])), 'letters are never purged');
  await expectError(as(U.admin, () => rpc('msg_admin_settings', { retention_days: 5 })), /check|retention/i, 'retention at least 30 days');
  await as(U.admin, () => rpc('msg_admin_settings', { retention_days: null }));

  // direct table writes are closed
  await expectError(as(U.site, () => db.query(`insert into msg_messages (id, conversation_id, project_id, author_id, body) values ($1, $2, $3, $4, 'x')`,
    [uuid(), general, P, U.site])), /row-level security|policy/i, 'messages cannot be inserted directly (RPCs only)');
  const upd = await as(U.site, () => db.query(`update msg_messages set body = 'forged' where author_id <> $1`, [U.site]));
  ok((upd.affectedRows ?? 0) === 0, 'nor changed directly');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });

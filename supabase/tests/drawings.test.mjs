// Drawings with pins (migration 20261223000020_drawing_pins.sql): sheet upload rights, pins linked to records,
// raising a snag from the plan, carry-forward to a new revision, read-only superseded sheets, client isolation.
//
//   node supabase/tests/drawings.test.mjs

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
  for (const role of ['admin', 'coordinator', 'office_engineer', 'site_engineer', 'store_keeper', 'client']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  U.site2 = uuid();
  await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, 'site2@test.et', '{"full_name":"site2"}', '{"role":"site_engineer"}')`, [U.site2]);
  const P = uuid(), P2 = uuid(), E = uuid(), E2 = uuid(), D = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'APT', 'Apartment'), ($2, 'OTH', 'Other')`, [P, P2]);
    for (const r of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members values ($1, $2)`, [P, U[r]]);
  });
  await db.query(`insert into elements (id, project_id, code, element_type) values ($1, $2, 'C1', 'column'), ($3, $4, 'Z1', 'column')`, [E, P, E2, P2]);

  console.log('\nSheets');
  await as(U.office_engineer, () => rpc('save_document', { id: D, project_id: P, doc_no: 'S-101', title: 'Ground floor slab', discipline: 'structural',
    revision: { rev: 'A', status: 'for_construction' } }));
  const revA = (await one(`select id from document_revisions where document_id = $1 and rev = 'A'`, [D])).id;
  const sheet = (user, entity = 'document_revision', id = revA) => as(user, () => db.query(
    `insert into attachments (id, project_id, entity_type, entity_id, kind, storage_path, mime_type, created_by) values ($1, $2, $3, $4, 'drawing', $5, 'application/pdf', $6)`,
    [uuid(), P, entity, id, `${P}/${entity}/${uuid()}.pdf`, user]));
  await sheet(U.office_engineer);
  ok((await one(`select count(*)::int c from attachments where entity_type = 'document_revision' and entity_id = $1`, [revA])).c === 1, 'office engineer uploads the sheet file');
  await expectError(sheet(U.site_engineer), /row-level security/, 'site engineer cannot upload a sheet file');
  await expectError(as(U.site_engineer, () => db.query(`insert into storage.objects (bucket_id, name) values ('attachments', $1)`, [`${P}/document_revision/x.pdf`])),
    /row-level security/, 'site engineer cannot upload a sheet into storage either');
  await as(U.office_engineer, () => db.query(`insert into storage.objects (bucket_id, name) values ('attachments', $1)`, [`${P}/document_revision/y.pdf`]));
  ok(true, 'office engineer can store the sheet file');

  console.log('\nPins');
  const pin = (user, p) => as(user, () => rpc('save_drawing_pin', { revision_id: revA, x: 0.4, y: 0.6, ...p }));
  await expectError(pin(U.site_engineer, { id: uuid() }), /Write what the pin is about/, 'a note pin needs a note');
  await expectError(pin(U.site_engineer, { id: uuid(), note: 'x', x: 1.2 }), /on the sheet/, 'pin must be on the sheet');
  const N = uuid();
  const n1 = await pin(U.site_engineer, { id: N, note: 'Crack at grid C/4', x: 0.25, y: 0.75 });
  ok(n1.origin_id === N && n1.entity_type === 'note', 'site engineer drops a note pin');
  await expectError(pin(U.store_keeper, { id: uuid(), note: 'x' }), /not allowed/, 'store keeper cannot place pins');

  const SN = uuid();
  const s1 = await pin(U.site_engineer, { id: uuid(), x: 0.5, y: 0.5, new_snag: { id: SN, number: 'APT-SNG-D001-0001', title: 'Honeycombing at C4', severity: 'high' } });
  const snag = await one(`select * from snags where id = $1`, [SN]);
  ok(s1.entity_type === 'snag' && s1.entity_id === SN && snag?.location_text === 'S-101 rev A' && snag.status === 'open', 'snag raised from the plan and pinned');
  await expectError(pin(U.site_engineer, { id: uuid(), entity_type: 'snag', entity_id: SN }), /already pinned/, 'one pin per record per sheet');
  await expectError(pin(U.site_engineer, { id: uuid(), entity_type: 'element', entity_id: E2 }), /not in this project/, 'cannot pin a record of another project');
  const EP = await pin(U.office_engineer, { id: uuid(), entity_type: 'element', entity_id: E, x: 0.1, y: 0.2 });
  const RF = uuid();
  await db.query(`insert into rfis (id, project_id, number, subject, description, raised_on, created_by) values ($1, $2, 'RFI-001', 'Beam depth at B2', 'Confirm depth', '2026-12-01', $3)`, [RF, P, U.office_engineer]);
  await pin(U.office_engineer, { id: uuid(), entity_type: 'rfi', entity_id: RF, x: 0.7, y: 0.3 });

  const view = await as(U.store_keeper, () => all(`select * from v_drawing_pins where revision_id = $1 order by created_at`, [revA]));
  ok(view.length === 4, `every project member sees the pins (${view.length})`);
  const vs = view.find((v) => v.entity_type === 'snag');
  ok(vs?.label === 'APT-SNG-D001-0001 · Honeycombing at C4' && vs.status === 'open' && vs.is_open && vs.severity === 'high', 'pin shows the snag number, status and severity');
  ok(view.find((v) => v.entity_type === 'rfi')?.label === 'RFI-001 · Beam depth at B2', 'RFI pin labelled');
  ok((await as(U.client, () => one(`select count(*)::int c from drawing_pins`))).c === 0, 'client portal users see no pins');
  ok((await as(U.client, () => one(`select count(*)::int c from v_drawing_pins`))).c === 0, 'nor through the view');

  await expectError(as(U.site2, () => rpc('save_drawing_pin', { id: N, x: 0.3, y: 0.3 })), /Only the person who placed the pin/, 'another site engineer cannot move my pin');
  await as(U.office_engineer, () => rpc('save_drawing_pin', { id: N, x: 0.3, y: 0.3, note: 'Crack at grid C/4 — widened' }));
  const moved = await one(`select x, y, note from drawing_pins where id = $1`, [N]);
  ok(Number(moved.x) === 0.3 && moved.note.endsWith('widened'), 'office engineer moves and re-notes it');
  await as(U.coordinator, () => db.query(`update drawing_pins set x = 0.9 where id = $1`, [N]));
  ok(Number((await one(`select x from drawing_pins where id = $1`, [N])).x) === 0.3, 'a direct table update changes nothing: pins change only through the RPC');

  console.log('\nPin photos');
  await expectError(sheet(U.store_keeper, 'drawing_pin', N), /row-level security/, 'store keeper cannot add photos to a pin');
  await sheet(U.site_engineer, 'drawing_pin', N);
  ok((await one(`select count(*)::int c from attachments where entity_type = 'drawing_pin' and entity_id = $1`, [N])).c === 1, 'site engineer adds a photo to the pin');

  console.log('\nNew revision');
  await as(U.office_engineer, () => rpc('save_document', { id: D, project_id: P, doc_no: 'S-101', title: 'Ground floor slab', revision: { rev: 'B' } }));
  const revB = (await one(`select id from document_revisions where document_id = $1 and rev = 'B'`, [D])).id;
  const carried = await all(`select * from drawing_pins where revision_id = $1 and deleted_at is null`, [revB]);
  ok(carried.length === 4 && carried.every((c) => c.needs_check && c.carried_from), `pins carried to rev B to be checked (${carried.length})`);
  const cn = carried.find((c) => c.origin_id === N);
  ok(cn && Number(cn.x) === 0.3 && cn.entity_type === 'note', 'carried note keeps its position and origin (photos follow)');
  ok(carried.find((c) => c.entity_type === 'snag')?.entity_id === SN, 'snag pin carried');
  await expectError(pin(U.site_engineer, { id: uuid(), note: 'late' }), /superseded/, 'superseded rev A is read-only for new pins');
  await expectError(as(U.office_engineer, () => rpc('delete_drawing_pin', { id: N })), /superseded/, 'and pins on it cannot be removed');
  await as(U.site_engineer, () => rpc('save_drawing_pin', { id: cn.id, x: 0.31, y: 0.3 }));
  ok((await one(`select needs_check from drawing_pins where id = $1`, [cn.id])).needs_check === false, 'confirming the position clears the check flag');

  console.log('\nRemove');
  const cEl = carried.find((c) => c.entity_type === 'element');
  await expectError(as(U.site_engineer, () => rpc('delete_drawing_pin', { id: cEl.id })), /Only the person who placed the pin/, 'site engineer cannot remove the office pin');
  await as(U.site_engineer, () => rpc('delete_drawing_pin', { id: cn.id }));
  ok((await one(`select count(*)::int c from v_drawing_pins where id = $1`, [cn.id])).c === 0, 'removed pin leaves the view (kept in the table for audit)');
  ok((await one(`select count(*)::int c from v_drawing_pins where revision_id = $1`, [revA])).c === 4, 'rev A pins are untouched history');
  void EP;

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });

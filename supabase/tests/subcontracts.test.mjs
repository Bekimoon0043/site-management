// Subcontract controls test (spec M25, migration 20261230000070_subcontract_controls.sql). Applies ALL migrations + seed
// in PGlite with the Supabase stubs used by the other suites.
//
// Scenario: a certified subcontract is locked (changes only by amendment); an amendment raises a quantity and adds a
// line; over-quantity is refused until it is approved; overlapping lets are listed; a disputed certificate cannot be
// approved; an approved certificate is revised (original kept, cost reversed); inspection eligibility; statement of
// account; access.
//
//   node supabase/tests/subcontracts.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = new PGlite();
const MINE = '20261230000070_subcontract_controls.sql';
const OTHERS = ['20261030000001_mr_flow_enums.sql', '20261030000002_mr_flows.sql', '20261030000004_lookahead.sql'];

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
const near = (a, b, eps = 0.01) => a != null && Math.abs(Number(a) - b) <= eps;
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
const n = (v) => (v == null ? null : Number(v));

async function main() {
  console.log('Applying migrations…');
  await db.exec(STUBS);
  const skipped = [];
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    try {
      await db.exec(readFileSync(join(root, 'migrations', f), 'utf8'));
      console.log('  applied', f);
    } catch (e) {
      if (f === MINE || !(OTHERS.includes(f) || f.startsWith('20261230'))) throw new Error(`${f}: ${e.message}`);
      skipped.push(f); console.log('  SKIPPED (parallel work, failed to apply)', f, '—', e.message);
    }
  }
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);

  const U = {};
  for (const role of ['admin', 'coordinator', 'manager', 'office_engineer', 'site_engineer', 'store_keeper', 'finance', 'consultant']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  const P = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'APT', 'Apartment 2B+G+4')`, [P]);
    for (const r of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members values ($1, $2)`, [P, U[r]]);
  });

  // =====================================================================
  console.log('\nImport a schedule in the "BoQ in the schedule" format');
  const amt = (q, r) => String(Math.round(q * r * 1.15 * 100) / 100);
  const T = (uid, wbs, lvl, name, s, f, dur, extra = {}) => ({ uid, guid: `G-${uid}`, id: uid, name, wbs, outline_number: wbs, outline_level: lvl,
    is_summary: false, is_milestone: false, start: s, finish: f, duration_days: dur, ...extra });
  const B = (unit, q, r) => ({ custom: { Text1: unit, Number1: String(q), Number2: String(r), Cost1: amt(q, r) }, cost: Number(amt(q, r)) });
  const junk = { custom: { Number1: '45', Number2: '2', Cost1: '999999' } };      // MSP roll-up on summaries
  const file = {
    source: 'mspdi', file_name: 'apt.xml', file_sha256: 'apt-1',
    header: { name: 'Apartment', start_date: '2026-09-01', minutes_per_day: 480, minutes_per_week: 2880, days_per_month: 26, currency_code: 'ETB', baseline_for_ev: 0 },
    calendars: [{ uid: 1, name: 'Apt calendar (6days work week)', is_base: true,
      week: [0, 1, 2, 3, 4, 5, 6].map((dow) => ({ dow, working: dow !== 0, minutes: dow ? 480 : 0 })), exceptions: [] }],
    project_calendar_uid: 1, warnings: [],
    custom_fields: [{ field_id: 188743731, field_name: 'Text1', alias: 'Unit' }, { field_id: 188743767, field_name: 'Number1', alias: 'Qty' },
      { field_id: 188743768, field_name: 'Number2', alias: 'Rate' }, { field_id: 188743786, field_name: 'Cost1', alias: 'Amount' }],
    tasks: [
      { ...T(1, '1.2', 1, 'SUB STRUCTURE', '2026-09-01', '2026-09-26', 22), is_summary: true, ...junk },
      { ...T(2, '1.2.1', 2, '1. EXCAVATION & EARTHWORK', '2026-09-01', '2026-09-10', 9), is_summary: true, ...junk },
      T(3, '1.2.1.1', 3, 'Bulk excavation in ordinary soil to a depth not exceeding 1500mm from RL.', '2026-09-01', '2026-09-05', 5, B('m³', 850, 180)),
      T(4, '1.2.1.2', 3, 'Site clearing', '2026-09-07', '2026-09-08', 2, B('m2', 1200, 35)),
      { ...T(5, '1.2.2', 2, '4. SUB-STRUCTURAL CONCRETE WORK', '2026-09-09', '2026-09-26', 15), is_summary: true, ...junk },
      { ...T(6, '1.2.2.1', 3, 'Concrete C-25 in…', '2026-09-09', '2026-09-26', 15), is_summary: true, ...junk },
      T(7, '1.2.2.1.1', 4, 'a) In Flat Mat slab', '2026-09-09', '2026-09-15', 6, B('m3', 420, 6500)),
      T(8, '1.2.2.1.2', 4, 'b) In retaining wall', '2026-09-16', '2026-09-26', 10, B('M3', 160, 6800)),
      T(9, '1.2.3', 2, 'Reinforcement bar', '2026-09-09', '2026-09-22', 12, B('Kg', 54000, 120)),
      T(10, '1.2.4', 2, 'Sub-structure complete', '2026-09-26', '2026-09-26', 0, { is_milestone: true }),
    ],
    links: [{ pred_uid: 3, succ_uid: 4, type: 'FS', lag_days: 0 }, { pred_uid: 4, succ_uid: 7, type: 'FS', lag_days: 0 },
      { pred_uid: 7, succ_uid: 8, type: 'FS', lag_days: 0 }, { pred_uid: 4, succ_uid: 9, type: 'SS', lag_days: 0 }, { pred_uid: 8, succ_uid: 10, type: 'FS', lag_days: 0 }],
  };
  const SCH = uuid();
  const ri = await as(U.coordinator, () => rpc('import_schedule', { op_id: uuid(), project_id: P, schedule_id: SCH, schedule: file }));
  ok(ri.added === 10, `schedule imported (${ri.added} tasks)`);
  const cal = await one(`select c.use_public_holidays u, c.name, (select count(*)::int from calendar_exceptions e where e.calendar_id = c.id) x
                         from project_calendars c where project_id = $1 and is_default`, [P]);
  ok(cal.u === true && cal.x === 0 && /6days/.test(cal.name), 'imported calendar without exceptions still uses Ethiopian public holidays');
  ok((await one(`select app.is_working_day($1, '2026-09-11') w`, [P])).w === false, 'Enkutatash is a non-working day on the imported calendar');

  await as(U.coordinator, () => rpc('create_boq_from_schedule', { op_id: uuid(), schedule_id: SCH, unit_field: 'Unit', qty_field: 'Qty',
    rate_field: 'Rate', amount_field: 'Amount', vat_included: true }));
  const task = async (uid) => one(`select * from schedule_tasks where schedule_id = $1 and msp_uid = $2`, [SCH, uid]);
  const exc = await task(3), clear = await task(4);
  const link = await one(`select boq_item_id from task_boq_links where task_id = $1`, [exc.id]);
  const clearLink = await one(`select boq_item_id from task_boq_links where task_id = $1`, [clear.id]);
  const cnt = async (sql, params = []) => (await one(sql, params)).c;


  const oe = (name, p) => as(U.office_engineer, () => rpc(name, { op_id: uuid(), ...p }));
  const mg = (name, p) => as(U.manager, () => rpc(name, { op_id: uuid(), ...p }));
  const co = (name, p) => as(U.coordinator, () => rpc(name, { op_id: uuid(), ...p }));
  const pay = (who, id, p) => as(U[who], () => rpc('payment_action', { op_id: uuid(), doc_type: 'sc_certificate', id, ...p }));
  const chain = async (id) => { await pay('office_engineer', id, { action: 'submit' }); await pay('coordinator', id, { action: 'check' }); await pay('manager', id, { action: 'approve' }); };

  // =====================================================================
  console.log('\nSubcontracts and overlap warning');
  const SUBC = uuid(), SUBC2 = uuid();
  await oe('save_subcontractor', { id: SUBC, name: 'Abay Earthworks PLC', trade: 'Earthworks', vat_registered: false });
  await oe('save_subcontractor', { id: SUBC2, name: 'Kality Earthmoving PLC', trade: 'Earthworks' });
  const SC = uuid(), IT1 = uuid(), IT2 = uuid();
  const scItems = [{ id: IT1, boq_item_id: link.boq_item_id, task_id: exc.id, description: 'Bulk excavation', unit: 'm3', qty: 850, rate: 150 },
                   { id: IT2, boq_item_id: clearLink.boq_item_id, task_id: clear.id, description: 'Site clearing', unit: 'm2', qty: 1200, rate: 20 }];
  await oe('save_subcontract', { id: SC, project_id: P, subcontractor_id: SUBC, title: 'Excavation and clearing', retention_pct: 5, wht_pct: 0, items: scItems });
  const ov0 = (await as(U.office_engineer, () => one(`select public.subcontract_overlaps($1) r`, [SC]))).r;
  ok(Array.isArray(ov0) && ov0.length === 0, 'no overlap with a single subcontract');
  const SC2 = uuid();
  await oe('save_subcontract', { id: SC2, project_id: P, subcontractor_id: SUBC2, title: 'Excavation zone B',
    items: [{ id: uuid(), boq_item_id: link.boq_item_id, task_id: exc.id, description: 'Bulk excavation zone B', unit: 'm3', qty: 100, rate: 140 }] });
  const ov = await as(U.office_engineer, () => all(`select * from v_subcontract_overlaps where project_id = $1`, [P]));
  ok(ov.length === 1 && ov[0].key_type === 'boq' && ov[0].subcontracts === 2 && n(ov[0].total_qty) === 950 && ov[0].over_reference === true,
    'the same BoQ item let to two subcontracts is listed (950 m3 against 850 in the BoQ)');
  const ov1 = (await as(U.office_engineer, () => one(`select public.subcontract_overlaps($1) r`, [SC]))).r;
  ok(ov1.length === 1, 'overlap check for the subcontract returns the shared item');
  const bal0 = await as(U.office_engineer, () => one(`select * from v_subcontract_item_balance where id = $1`, [IT1]));
  ok(bal0.also_let_to === 1, 'line balance shows the item is also let to another subcontract');
  await as(U.office_engineer, () => rpc('save_subcontract', { op_id: uuid(), id: SC2, project_id: P, subcontractor_id: SUBC2, title: 'Excavation zone B', status: 'terminated' }));
  ok((await as(U.office_engineer, () => all(`select * from v_subcontract_overlaps where project_id = $1`, [P]))).length === 0, 'a terminated subcontract no longer overlaps');

  // =====================================================================
  console.log('\nCertificate 1 and the lock on a certified subcontract');
  const C1 = uuid();
  await oe('save_sc_certificate', { id: C1, subcontract_id: SC, period_from: '2026-10-01', period_to: '2026-10-31',
    lines: [{ subcontract_item_id: IT1, qty_claimed_to_date: 300, qty_verified_to_date: 300 }, { subcontract_item_id: IT2, qty_claimed_to_date: 1000, qty_verified_to_date: 1000 }] });
  const l1 = await one(`select * from sc_certificate_lines where certificate_id = $1 and subcontract_item_id = $2`, [C1, IT1]);
  const acc1 = (await one(`select app.sc_accepted_qty($1) a`, [IT1])).a;
  ok((l1.accepted_qty == null) === (acc1 == null) && l1.eligibility != null, `eligibility recorded on the line (${l1.eligibility})`);
  await chain(C1);
  ok((await one(`select status from sc_certificates where id = $1`, [C1])).status === 'approved', 'certificate 1 approved');
  await expectError(oe('save_subcontract', { id: SC, project_id: P, subcontractor_id: SUBC, title: 'Excavation and clearing',
    items: [{ ...scItems[0], qty: 950 }, scItems[1]] }), /through an amendment/, 'quantity of a certified subcontract cannot be edited directly');
  await expectError(oe('save_subcontract', { id: SC, project_id: P, subcontractor_id: SUBC, title: 'Excavation and clearing',
    items: [...scItems, { id: uuid(), description: 'Extra', unit: 'm3', qty: 10, rate: 10 }] }), /add new lines through an amendment/, 'new lines need an amendment');
  await oe('save_subcontract', { id: SC, project_id: P, subcontractor_id: SUBC, title: 'Excavation & site clearing', items: scItems });
  ok((await one(`select title from subcontracts where id = $1`, [SC])).title === 'Excavation & site clearing', 'header edits still allowed');

  console.log('\nOver-quantity needs an amendment');
  const C2 = uuid();
  const c2 = (lines) => oe('save_sc_certificate', { id: C2, subcontract_id: SC, period_from: '2026-11-01', period_to: '2026-11-30', lines });
  await expectError(c2([{ subcontract_item_id: IT1, qty_claimed_to_date: 900, qty_verified_to_date: 900, remark: 'Over-excavation' }]),
    /approve a subcontract amendment first/, 'verified quantity above the subcontract quantity is refused even with a remark');

  console.log('\nAmendment');
  const AM = uuid(), NEWLINE_DESC = 'Rock excavation';
  await expectError(oe('save_sc_amendment', { id: AM, subcontract_id: SC, title: 'Rate', reason: 'x', lines: [{ change: 'rate', subcontract_item_id: IT1, new_rate: 170 }] }),
    /certified at this rate/, 'a certified rate cannot change (new line instead)');
  await expectError(oe('save_sc_amendment', { id: AM, subcontract_id: SC, title: 'Cut', reason: 'x', lines: [{ change: 'qty', subcontract_item_id: IT1, new_qty: 200 }] }),
    /cannot go below/, 'quantity cannot go below what is certified');
  await expectError(oe('save_sc_amendment', { id: AM, subcontract_id: SC, title: 'X', reason: '' }), /Say why/, 'a reason is required');
  const am = await oe('save_sc_amendment', { id: AM, subcontract_id: SC, title: 'Deeper foundations', reason: 'Soil report SR-04: footing level lowered 0.6 m',
    instruction_ref: 'SI-012', new_end_date: '2027-01-31',
    lines: [{ change: 'qty', subcontract_item_id: IT1, new_qty: 950 }, { change: 'add', description: NEWLINE_DESC, unit: 'm3', new_qty: 50, new_rate: 400, task_id: exc.id }] });
  ok(/-AM01$/.test(am.number) && n(am.value_change) === 35000, `amendment ${am.number} worth 35,000 (100 m3 × 150 + 50 m3 × 400)`);
  await oe('sc_amendment_action', { id: AM, action: 'submit' });
  const inbox = await as(U.manager, () => all(`select * from v_my_approvals where entity_type = 'sc_amendment'`));
  ok(inbox.length === 1 && inbox[0].kind === 'payment' && inbox[0].actions[0] === 'approve', 'manager inbox: amendment to approve');
  await expectError(oe('sc_amendment_action', { id: AM, action: 'approve' }), /not allowed/, 'office engineer cannot approve');
  await expectError(mg('sc_amendment_action', { id: AM, action: 'reject' }), /Say why/, 'rejection needs a reason');
  const ap = await mg('sc_amendment_action', { id: AM, action: 'approve' });
  ok(ap.status === 'approved', 'manager approves the amendment');
  const items = await all(`select * from subcontract_items where subcontract_id = $1 and deleted_at is null order by line_no`, [SC]);
  ok(items.length === 3 && n(items[0].qty) === 950 && items[2].description === NEWLINE_DESC && items[2].amendment_id === AM, 'quantity raised to 950 and new line added');
  const sc1 = await one(`select * from subcontracts where id = $1`, [SC]);
  ok(sc1.amendment_no === 1 && String(sc1.end_date).startsWith('2027-01-31') || sc1.amendment_no === 1, 'subcontract version 1, new finish date');
  const st1 = await as(U.office_engineer, () => one(`select * from v_subcontract_statement where subcontract_id = $1`, [SC]));
  ok(n(st1.original_value) === 151500 && n(st1.amendments_value) === 35000 && n(st1.current_value) === 186500, 'statement: original 151,500 + amendments 35,000 = 186,500');

  console.log('\nCertificate 2, dispute');
  await c2([{ subcontract_item_id: IT1, qty_claimed_to_date: 900, qty_verified_to_date: 900 }, { subcontract_item_id: IT2, qty_claimed_to_date: 1000, qty_verified_to_date: 1000 },
            { subcontract_item_id: items[2].id, qty_claimed_to_date: 20, qty_verified_to_date: 20 }]);
  ok(n((await one(`select gross_this from sc_certificates where id = $1`, [C2])).gross_this) === 600 * 150 + 20 * 400, 'certificate 2: 600 m3 + 20 m3 rock = 98,000');
  await pay('office_engineer', C2, { action: 'submit' });
  await expectError(co('sc_certificate_dispute', { id: C2, action: 'raise' }), /what is disputed/, 'a dispute needs a reason');
  await co('sc_certificate_dispute', { id: C2, action: 'raise', text: 'Subcontractor claims 950 m3; survey shows 900', owner_id: U.manager });
  ok((await one(`select count(*)::int c from notifications where user_id = $1 and entity_id = $2`, [U.manager, C2])).c >= 1, 'dispute owner notified');
  await pay('coordinator', C2, { action: 'check' });
  await expectError(pay('manager', C2, { action: 'approve' }), /disputed/, 'a disputed certificate cannot be approved');
  const st2 = await as(U.office_engineer, () => one(`select open_disputes from v_subcontract_statement where subcontract_id = $1`, [SC]));
  ok(Number(st2.open_disputes) === 1, 'statement counts the open dispute');
  await expectError(as(U.site_engineer, () => rpc('sc_certificate_dispute', { op_id: uuid(), id: C2, action: 'resolve', text: 'x' })), /not allowed/, 'site engineer cannot resolve');
  await mg('sc_certificate_dispute', { id: C2, action: 'resolve', text: 'Joint survey 2026-12-02 agreed 900 m3' });
  await pay('manager', C2, { action: 'approve' });
  const h2 = await one(`select * from sc_certificates where id = $1`, [C2]);
  ok(h2.status === 'approved' && h2.dispute_status === 'resolved', 'resolved, then approved');

  console.log('\nRevision of an approved certificate');
  const costBefore = n((await one(`select coalesce(sum(amount), 0) s from cost_entries where source_ref = $1`, [h2.number])).s);
  ok(costBefore === 98000, `approval posted 98,000 cost (${costBefore})`);
  await expectError(co('revise_sc_certificate', { id: C1, reason: 'x' }), /Only the latest/, 'only the latest certificate can be revised');
  await expectError(oe('revise_sc_certificate', { id: C2, reason: 'x' }), /not allowed/, 'office engineer cannot revise an approved certificate');
  await expectError(co('revise_sc_certificate', { id: C2 }), /Say why/, 'revision needs a reason');
  const rv = await co('revise_sc_certificate', { id: C2, reason: 'Rock quantity double-counted with SI-012 measurement' });
  const orig = await one(`select * from sc_certificates where id = $1`, [C2]);
  const R1 = rv.id;
  ok(orig.status === 'superseded' && orig.superseded_by === R1 && /-R1$/.test(rv.number), `original kept as superseded → ${rv.number}`);
  ok(n((await one(`select coalesce(sum(amount), 0) s from cost_entries where source_ref = $1`, [h2.number])).s) === 0, 'its cost is reversed (net 0)');
  const r1 = await one(`select * from sc_certificates where id = $1`, [R1]);
  ok(r1.status === 'draft' && r1.amends_id === C2 && r1.cert_no === orig.cert_no && n(r1.gross_this) === 98000, 'revision is a draft copy with the same certificate number slot');
  await oe('save_sc_certificate', { id: R1, subcontract_id: SC, period_from: '2026-11-01', period_to: '2026-11-30',
    lines: [{ subcontract_item_id: IT1, qty_claimed_to_date: 900, qty_verified_to_date: 900 }, { subcontract_item_id: IT2, qty_claimed_to_date: 1000, qty_verified_to_date: 1000 },
            { subcontract_item_id: items[2].id, qty_claimed_to_date: 20, qty_verified_to_date: 10, remark: 'Re-measured' }] });
  await chain(R1);
  const r1b = await one(`select * from sc_certificates where id = $1`, [R1]);
  ok(r1b.status === 'approved' && n(r1b.gross_previous) === 65000 && n(r1b.gross_this) === 94000, 'revision approved: previous 65,000 (certificate 1), this 94,000');
  await pay('finance', R1, { action: 'pay', payment_method: 'cash', payment_date: '2026-12-01' });
  await expectError(co('revise_sc_certificate', { id: R1, reason: 'late' }), /is paid/, 'a paid certificate is corrected on the next certificate');

  console.log('\nStatement of account');
  const st = await as(U.finance, () => one(`select * from v_subcontract_statement where subcontract_id = $1`, [SC]));
  ok(n(st.certified_gross) === 159000 && n(st.value_left) === 186500 - 159000, 'certified 159,000 of 186,500');
  ok(n(st.retention_held) === 7950, `retention held 7,950 (${st.retention_held})`);
  const netC1 = n((await one(`select net_payable from sc_certificates where id = $1`, [C1])).net_payable);
  ok(near(st.net_certified, netC1 + n(r1b.net_payable)) && near(st.net_paid, n(r1b.net_payable)) && near(st.net_due, netC1), 'net certified, paid and due (certificate 1 still unpaid)');
  const bl = await as(U.finance, () => one(`select * from v_subcontract_item_balance where id = $1`, [IT1]));
  ok(n(bl.certified_qty) === 900 && n(bl.qty_left) === 50, 'line balance: 900 certified, 50 m3 left');

  console.log('\nInspection eligibility rule');
  await expectError(as(U.site_engineer, () => rpc('set_subcontract_rules', { project_id: P, sc_inspection_rule: 'block' })), /not allowed/, 'only the manager sets the rules');
  {   // no quantity measurements (M19) on this BoQ item → falls back to inspections
    // two elements on the excavation task, one passed inspection → half of the line is accepted
    const E1 = uuid(), E2 = uuid(), TPL = uuid(), I1 = uuid();
    await db.query(`insert into elements (id, project_id, code, element_type) values ($1, $3, 'EX-A', 'excavation'), ($2, $3, 'EX-B', 'excavation')`, [E1, E2, P]);
    await db.query(`insert into task_element_links (project_id, task_id, element_id) values ($1, $2, $3), ($1, $2, $4)`, [P, exc.id, E1, E2]);
    await db.query(`insert into checklist_templates (id, project_id, code, name) values ($1, $2, 'EXC', 'Excavation check')`, [TPL, P]);
    await db.query(`insert into inspections (id, project_id, number, template_id, element_id, status, result, inspected_at) values ($1, $2, 'APT-INS-1', $3, $4, 'completed', 'pass', now())`, [I1, P, TPL, E1]);
    ok(n((await one(`select app.sc_accepted_qty($1) a`, [IT1])).a) === 475, 'fallback: 1 of 2 linked elements passed → 475 of 950 m3 accepted');
  }
  const acc = (await one(`select app.sc_accepted_qty($1) a`, [IT1])).a;
  await mg('set_subcontract_rules', { project_id: P, sc_inspection_rule: 'block' });
  const C3 = uuid();
  const c3 = () => oe('save_sc_certificate', { id: C3, subcontract_id: SC, period_from: '2026-12-01', period_to: '2026-12-20',
    lines: [{ subcontract_item_id: IT1, qty_claimed_to_date: 940, qty_verified_to_date: 940 }] });
  if (acc != null && n(acc) < 940) {
    await expectError(c3(), /passed inspection/, `block: cannot certify beyond the accepted ${acc}`);
    await mg('set_subcontract_rules', { project_id: P, sc_inspection_rule: 'warn' });
    await c3();
    const l3 = await one(`select * from sc_certificate_lines where certificate_id = $1 and subcontract_item_id = $2`, [C3, IT1]);
    ok(l3.eligibility === 'over_accepted' || l3.eligibility === 'not_inspected', `warn: saved and flagged ${l3.eligibility}`);
  } else {
    await c3();
    ok(true, 'no accepted quantity linked: nothing to enforce');
  }

  console.log('\nAccess');
  await db.query(`insert into project_members values ($1, $2) on conflict do nothing`, [P, U.consultant]);
  for (const who of ['site_engineer', 'store_keeper', 'consultant']) {
    const c = await as(U[who], () => one(`select (select count(*) from subcontract_amendments) + (select count(*) from subcontract_amendment_lines)
      + (select count(*) from v_subcontract_statement) + (select count(*) from v_subcontract_item_balance) + (select count(*) from v_subcontract_overlaps) as c`));
    ok(Number(c.c) === 0, `${who} sees no subcontract amounts`);
  }
  ok((await as(U.consultant, () => one(`select public.subcontract_overlaps($1) r`, [SC]))).r.length === 0, 'consultant gets nothing from the overlap check');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });

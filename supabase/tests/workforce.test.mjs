// Workforce test (migration 20261223000040_workforce.sql): worker register (badge, status, induction, certificates per
// trade), gate check by signed ID-card QR / badge, crews and crew time cards (offline phone → approval), ghost-worker
// controls, payroll hand-off from approved time cards, productivity per task, inbox items and access rules.
//
//   node supabase/tests/workforce.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = new PGlite();
const MINE = '20261223000040_workforce.sql';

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
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    try { await db.exec(readFileSync(join(root, 'migrations', f), 'utf8')); }
    catch (e) {
      // other 23 Dec features are written in parallel; mine must apply
      if (f === MINE || f < '20261223') throw new Error(`${f}: ${e.message}`);
      console.log('  SKIPPED (parallel work, failed to apply)', f, '—', e.message);
    }
  }
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);

  const U = {};
  for (const role of ['admin', 'coordinator', 'manager', 'office_engineer', 'site_engineer', 'store_keeper', 'finance', 'security']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  U.site2 = uuid();
  await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, 'site2@test.et', '{"full_name":"site2"}', '{"role":"site_engineer"}')`, [U.site2]);
  const P = uuid(), P2 = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name, site_lat, site_lng, site_radius_m) values ($1, 'APT', 'Apartment', 8.9806, 38.7578, 250)`, [P]);
    await db.query(`insert into projects (id, code, name) values ($1, 'OTH', 'Other site')`, [P2]);
    for (const r of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members values ($1, $2)`, [P, U[r]]);
  });
  const today = (await one(`select app.local_date(now())::text d`)).d;
  const day = (k) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + k); return d.toISOString().slice(0, 10); };

  // a small schedule for task links
  const file = {
    source: 'mspdi', file_name: 'w.xml', file_sha256: 'w-1',
    header: { name: 'W', start_date: day(-30), minutes_per_day: 480, minutes_per_week: 2880, days_per_month: 26, currency_code: 'ETB', baseline_for_ev: 0 },
    calendars: [{ uid: 1, name: 'Std', is_base: true, week: [0, 1, 2, 3, 4, 5, 6].map((dow) => ({ dow, working: dow !== 0, minutes: dow ? 480 : 0 })), exceptions: [] }],
    project_calendar_uid: 1, warnings: [], custom_fields: [],
    tasks: [
      { uid: 1, guid: 'G1', id: 1, name: 'Blockwork ground floor', wbs: '1', outline_number: '1', outline_level: 1, is_summary: false, is_milestone: false, start: day(-20), finish: day(20), duration_days: 30 },
      { uid: 2, guid: 'G2', id: 2, name: 'Steel stair', wbs: '2', outline_number: '2', outline_level: 1, is_summary: false, is_milestone: false, start: day(-20), finish: day(20), duration_days: 30 },
    ], links: [],
  };
  await as(U.coordinator, () => rpc('import_schedule', { op_id: uuid(), project_id: P, schedule_id: uuid(), schedule: file }));
  const T1 = (await one(`select id from schedule_tasks where project_id = $1 and msp_uid = 1`, [P])).id;
  const T2 = (await one(`select id from schedule_tasks where project_id = $1 and msp_uid = 2`, [P])).id;
  const trade = async (name) => (await one(`select id from labour_trades where name = $1`, [name])).id;

  // =====================================================================
  console.log('\nWorker register');
  const W = { kebede: uuid(), almaz: uuid(), tadesse: uuid(), ghost: uuid() };
  const oe = (name, p) => as(U.office_engineer, () => rpc(name, { op_id: uuid(), ...p }));
  const se = (name, p) => as(U.site_engineer, () => rpc(name, { op_id: uuid(), ...p }));
  await oe('save_labour_worker', { id: W.kebede, project_id: P, full_name: 'Kebede Ayele', trade_id: await trade('Mason'), daily_rate: 400, tin: '0011', phone: '0911000001', id_no: 'AA-123' });
  await oe('save_labour_worker', { id: W.almaz, project_id: P, full_name: 'Almaz Tesfaye', trade_id: await trade('Welder'), daily_rate: 600, tin: '0012' });
  await oe('save_labour_worker', { id: W.tadesse, project_id: P, full_name: 'Tadesse Bekele', trade_id: await trade('Daily labourer'), daily_rate: 300 });
  await oe('save_labour_worker', { id: W.ghost, project_id: P, full_name: 'Ghost Worker', trade_id: await trade('Mason'), daily_rate: 400 });
  const badges = await all(`select full_name, badge_no from labour_workers where project_id = $1 order by badge_no`, [P]);
  ok(badges.map((b) => b.badge_no).join(',') === 'W-0001,W-0002,W-0003,W-0004', `badges numbered per project (${badges.map((b) => b.badge_no)})`);
  ok((await one(`select required_certs from labour_trades where name = 'Welder'`)).required_certs.join() === 'welding', 'welders need a welding certificate');
  const st = async (w, d = today) => (await one(`select app.worker_site_status($1, $2::date) s`, [w, d])).s;
  ok((await st(W.kebede)).status === 'not_inducted', 'a new worker is not inducted yet');

  await expectError(se('save_worker_profile', { worker_id: W.ghost, status: 'suspended' }), /reason/, 'suspending needs a reason');
  const sp = await se('save_worker_profile', { worker_id: W.ghost, emergency_name: 'Wife', emergency_phone: '0911999999', badge_no: 'W-0004' });
  ok(sp.badge_no === 'W-0004', 'site engineer updates the emergency contact');
  await expectError(se('save_worker_profile', { worker_id: W.ghost, badge_no: 'W-0001' }), /already used/, 'badge numbers are unique');

  console.log('\nInduction & certificates');
  await expectError(se('record_induction', { id: uuid(), worker_id: W.kebede, inducted_on: today, topics: [] }), /topics/, 'induction needs the topics covered');
  await expectError(se('record_induction', { id: uuid(), worker_id: W.kebede, inducted_on: day(1), topics: ['PPE'] }), /future/, 'no future induction');
  const ind = await se('record_induction', { id: uuid(), worker_id: W.kebede, inducted_on: day(-3), topics: ['Site rules', 'PPE', 'Emergency exits'] });
  ok(ind.site_status.status === 'allowed', 'inducted mason is allowed on site');
  await se('record_induction', { id: uuid(), worker_id: W.tadesse, inducted_on: day(-3), topics: ['Site rules'] });
  await se('record_induction', { id: uuid(), worker_id: W.almaz, inducted_on: day(-3), topics: ['Site rules', 'Hot work'] });
  ok((await st(W.almaz)).status === 'cert_missing', 'inducted welder without a welding certificate is not allowed');
  const oldCert = uuid();
  await se('save_worker_certificate', { id: oldCert, worker_id: W.almaz, cert_type: 'welding', cert_no: 'TVET-1', issued_on: '2023-01-01', expires_on: '2025-12-31' });
  ok((await st(W.almaz)).status === 'cert_expired', 'expired welding certificate blocks the welder');
  await expectError(se('save_worker_certificate', { id: uuid(), worker_id: W.almaz, cert_type: 'plumbing' }), /certificate type/, 'unknown certificate type rejected');
  await expectError(se('save_worker_certificate', { id: uuid(), worker_id: W.almaz, cert_type: 'welding', issued_on: day(-10), expires_on: day(-20) }), /before it was issued/, 'expiry before issue rejected');
  const newCert = uuid();
  const nc = await se('save_worker_certificate', { id: newCert, worker_id: W.almaz, cert_type: 'welding', cert_no: 'TVET-2', issuer: 'Federal TVET', issued_on: day(-5), expires_on: day(20) });
  ok(nc.site_status.status === 'allowed' && nc.site_status.warnings.some((w) => /welding certificate expires/.test(w)), 'renewed certificate allows the welder, with an expiry warning');
  const inboxSE = await as(U.site_engineer, () => all(`select * from v_my_approvals where kind = 'workforce'`));
  ok(inboxSE.length === 1 && inboxSE[0].entity_id === newCert && /Certificate expires/.test(inboxSE[0].title),
    `site engineer's inbox: only the latest certificate expiring soon ("${inboxSE[0]?.title}")`);

  console.log('\nRoster & personal data');
  const roster = await as(U.site_engineer, () => all(`select * from v_worker_roster where project_id = $1 order by badge_no`, [P]));
  ok(roster.length === 4 && !('daily_rate' in roster[0]) && !('phone' in roster[0]) && !('id_no' in roster[0]), 'roster lists the workers without pay or personal data');
  const ra = roster.find((r) => r.id === W.almaz);
  const isoD = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
  ok(ra.inducted && ra.required_certs.join() === 'welding' && isoD(ra.cert_expires_on) === day(20) && ra.certs_missing.length === 0,
    'roster carries induction and the renewed certificate expiry (not the old expired one)');
  ok((await as(U.security, () => all(`select * from v_worker_roster`))).length === 0, 'security does not get the roster');
  ok((await as(U.store_keeper, () => all(`select * from v_worker_roster`))).length === 0, 'store keeper does not get the roster');
  ok((await as(U.security, () => all(`select * from labour_workers`))).length === 0, 'security cannot read worker records');

  console.log('\nGate check');
  const code = async (w) => (await as(U.coordinator, () => rpc('sign_qr', { project_id: P, entity_type: 'labour_worker', entity_id: w }))).code;
  const kebedeCode = await code(W.kebede);
  const g1 = await as(U.security, () => rpc('worker_gate_check', { project_id: P, code: kebedeCode }));
  ok(g1.ok && g1.status === 'allowed' && g1.worker.badge_no === 'W-0001' && !('phone' in g1.worker), `ID card scan: ${g1.worker?.full_name} allowed`);
  const g2 = await as(U.security, () => rpc('worker_gate_check', { project_id: P, badge_no: 'w-0004' }));
  ok(g2.ok && g2.status === 'not_inducted', 'badge lookup: ghost worker refused (not inducted)');
  const gp = await as(U.coordinator, () => rpc('sign_qr', { project_id: P, entity_type: 'gate_pass', entity_id: uuid() }));
  ok((await as(U.security, () => rpc('worker_gate_check', { project_id: P, code: gp.code }))).ok === false, 'a gate-pass QR is not accepted as an ID card');
  ok((await as(U.security, () => rpc('worker_gate_check', { project_id: P, code: kebedeCode.slice(0, -2) + (kebedeCode.endsWith('AA') ? 'BB' : 'AA') }))).ok === false, 'a tampered QR is rejected');
  const other = await as(U.admin, () => rpc('sign_qr', { project_id: P2, entity_type: 'labour_worker', entity_id: W.kebede }));
  ok((await as(U.security, () => rpc('worker_gate_check', { project_id: P, code: other.code }))).ok === false, 'an ID card of another project is rejected');
  ok((await one(`select count(*)::int c from worker_gate_scans where project_id = $1`, [P])).c === 2, 'gate checks are logged');
  ok((await as(U.security, () => all(`select * from worker_gate_scans`))).length === 2, 'the guard sees their own scans');
  await expectError(as(U.store_keeper, () => rpc('worker_gate_check', { project_id: P, badge_no: 'W-0001' })), /not allowed/, 'store keeper cannot check workers');

  console.log('\nCrews & time cards');
  const CREW = uuid();
  await se('save_crew', { id: CREW, project_id: P, name: 'Block crew A', leader_worker_id: W.kebede, default_task_id: T1, member_ids: [W.kebede, W.tadesse, W.ghost] });
  ok((await one(`select count(*)::int c from crew_members where crew_id = $1`, [CREW])).c === 3, 'crew with 3 members');
  await expectError(se('save_crew', { id: uuid(), project_id: P, name: 'block crew a' }), /already exists/, 'crew names are unique');
  const TC = uuid();
  const far = { gps_lat: 9.03, gps_lng: 38.74, gps_accuracy_m: 15 };   // ~6 km away
  await expectError(se('save_time_card', { id: TC, project_id: P, crew_id: CREW, work_date: day(1), lines: [{ worker_id: W.kebede, day_value: 1 }] }), /future/, 'no time card for tomorrow');
  await expectError(se('save_time_card', { id: TC, project_id: P, crew_id: CREW, work_date: day(-9), lines: [{ worker_id: W.kebede, day_value: 1 }] }), /older than 7 days/, 'late cards go through the office');
  await expectError(se('save_time_card', { id: TC, project_id: P, crew_id: CREW, work_date: today, task_id: T1, ...far,
    lines: [{ worker_id: W.kebede, day_value: 1 }, { worker_id: W.ghost, day_value: 1 }] }), /Ghost Worker \(W-0004\).*No site induction/, 'a worker without induction cannot be booked (ghost worker)');
  await expectError(se('save_time_card', { id: TC, project_id: P, crew_id: CREW, work_date: today, lines: [{ worker_id: W.kebede, day_value: 0.25 }] }), /half or full day/, 'only half or full days');
  const s1 = await se('save_time_card', { id: TC, project_id: P, crew_id: CREW, work_date: today, task_id: T1, ...far,
    lines: [{ worker_id: W.kebede, day_value: 1, ot_hours: 2 }, { worker_id: W.tadesse, day_value: 0.5 }] });
  ok(s1.status === 'submitted' && s1.workers === 2 && n(s1.man_days) === 1.5 && s1.gps_outside === true && /^APT-TC-/.test(s1.number),
    `${s1.number}: 2 workers, 1.5 man-days, flagged as recorded off site`);
  const FIXED = uuid();
  const again = await as(U.site_engineer, () => rpc('save_time_card', { op_id: FIXED, id: TC, project_id: P, crew_id: CREW, work_date: today, task_id: T1,
    lines: [{ worker_id: W.kebede, day_value: 1, ot_hours: 2 }, { worker_id: W.tadesse, day_value: 0.5 }] }));
  const replay = await as(U.site_engineer, () => rpc('save_time_card', { op_id: FIXED, id: TC, project_id: P, lines: [] }));
  ok(replay.number === again.number, 'phone retries are idempotent (same op_id)');
  await expectError(as(U.site2, () => rpc('save_time_card', { op_id: uuid(), id: uuid(), project_id: P, work_date: today, lines: [{ worker_id: W.kebede, day_value: 1 }] })),
    /Kebede Ayele \(W-0001\) is already on Block crew A/, 'the same worker cannot be on two cards the same day');
  await expectError(as(U.site2, () => rpc('save_time_card', { op_id: uuid(), id: uuid(), project_id: P, crew_id: CREW, work_date: today, lines: [{ worker_id: W.almaz, day_value: 1 }] })),
    /already has time card/, 'one card per crew per day');
  await expectError(as(U.site2, () => rpc('save_time_card', { op_id: uuid(), id: TC, project_id: P, crew_id: CREW, work_date: today, lines: [{ worker_id: W.almaz, day_value: 1 }] })),
    /Only the person who recorded/, 'another site engineer cannot change my card');
  const TC2 = uuid();
  await as(U.site2, () => rpc('save_time_card', { op_id: uuid(), id: TC2, project_id: P, work_date: today, task_id: T2,
    lines: [{ worker_id: W.almaz, day_value: 1 }], gps_lat: 8.9807, gps_lng: 38.7579, gps_accuracy_m: 10 }));
  ok((await one(`select gps_outside from time_cards where id = $1`, [TC2])).gps_outside === false, 'card recorded at the site is inside the geofence');
  const crewDays = await as(U.site_engineer, () => all(`select * from v_task_crew_days where project_id = $1 order by task_id`, [P]));
  ok(crewDays.some((r) => r.task_id === T1 && n(r.man_days) === 1.5 && r.workers === 2), 'productivity: 1.5 man-days on blockwork today');

  console.log('\nApproval');
  const inboxC = await as(U.coordinator, () => all(`select * from v_my_approvals where kind = 'workforce' and entity_type = 'time_card'`));
  ok(inboxC.length === 2 && inboxC.find((r) => r.entity_id === TC)?.is_urgent === true && /recorded off site/.test(inboxC.find((r) => r.entity_id === TC).title),
    'coordinator inbox: 2 cards, the off-site one urgent');
  await expectError(se('time_card_action', { time_card_id: TC, action: 'approve' }), /not allowed/, 'site engineer cannot approve');
  await expectError(as(U.coordinator, () => rpc('time_card_action', { op_id: uuid(), time_card_id: TC, action: 'return' })), /correcting/, 'return needs a comment');
  await as(U.coordinator, () => rpc('time_card_action', { op_id: uuid(), time_card_id: TC, action: 'return', comment: 'Take the GPS at the site gate' }));
  const back = await as(U.site_engineer, () => all(`select * from v_my_approvals where kind = 'workforce' and entity_type = 'time_card'`));
  ok(back.length === 1 && back[0].status === 'returned' && /GPS at the site gate/.test(back[0].title), 'returned card is back in the recorder inbox');
  await se('save_time_card', { id: TC, project_id: P, crew_id: CREW, work_date: today, task_id: T1, gps_lat: 8.9806, gps_lng: 38.7578, gps_accuracy_m: 8,
    lines: [{ worker_id: W.kebede, day_value: 1, ot_hours: 2 }, { worker_id: W.tadesse, day_value: 0.5 }] });
  const resub = await one(`select status, gps_outside, return_comment from time_cards where id = $1`, [TC]);
  ok(resub.status === 'submitted' && resub.gps_outside === false && resub.return_comment === null, 'corrected card resubmitted from the site');
  await as(U.coordinator, () => rpc('time_card_action', { op_id: uuid(), time_card_id: TC, action: 'approve' }));
  await as(U.office_engineer, () => rpc('time_card_action', { op_id: uuid(), time_card_id: TC2, action: 'approve' }));
  await expectError(se('save_time_card', { id: TC, project_id: P, crew_id: CREW, work_date: today, lines: [{ worker_id: W.kebede, day_value: 0.5 }] }), /approved/, 'approved card is locked');

  console.log('\nPayroll hand-off');
  // yesterday: an approved card for Kebede and Almaz; then a payroll for the last week built from approved cards
  const TC3 = uuid();
  await se('save_time_card', { id: TC3, project_id: P, crew_id: CREW, work_date: day(-1), lines: [{ worker_id: W.kebede, day_value: 1 }, { worker_id: W.tadesse, day_value: 1, task_id: T2 }] });
  await as(U.coordinator, () => rpc('time_card_action', { op_id: uuid(), time_card_id: TC3, action: 'approve' }));
  await expectError(se('get_time_card_attendance', { project_id: P, period_from: day(-6), period_to: today }), /not allowed/, 'site engineer does not build payrolls');
  const att = await oe('get_time_card_attendance', { project_id: P, period_from: day(-6), period_to: day(-1) });
  ok(att.length === 2 && att.every((a) => a.work_date === day(-1)) && att.find((a) => a.worker_id === W.tadesse).task_id === T2,
    'approved days of the period come back for the payroll (with their task)');
  const PR = uuid();
  const pr = await oe('save_payroll', { id: PR, project_id: P, period_from: day(-6), period_to: day(-1), tax_pct: 15,
    attendance: att.map((a) => ({ worker_id: a.worker_id, work_date: a.work_date, day_value: n(a.day_value), ot_hours: n(a.ot_hours), task_id: a.task_id })) });
  ok(pr.workers === 2 && n(pr.gross) === 700, `payroll ${pr.number} from time cards: 2 workers, gross 700`);
  ok((await oe('get_time_card_attendance', { project_id: P, period_from: day(-6), period_to: day(-1) })).length === 0, 'days already on a payroll are not offered again');
  ok((await oe('get_time_card_attendance', { project_id: P, period_from: day(-6), period_to: day(-1), payroll_id: PR })).length === 2, 'the same payroll can reload its own days');
  // a manual payroll day blocks a later time card for that worker and day
  const PR2 = uuid();
  await oe('save_payroll', { id: PR2, project_id: P, period_from: day(-3), period_to: day(-2), attendance: [{ worker_id: W.almaz, work_date: day(-2), day_value: 1 }] });
  await expectError(as(U.site2, () => rpc('save_time_card', { op_id: uuid(), id: uuid(), project_id: P, work_date: day(-2), lines: [{ worker_id: W.almaz, day_value: 1 }] })),
    /already paid for this day on payroll/, 'a day already on a payroll cannot be booked again');

  console.log('\nStatus changes & access');
  await se('save_worker_profile', { worker_id: W.tadesse, status: 'suspended', status_reason: 'No PPE, repeated' });
  const ts = await one(`select status, is_active from labour_workers where id = $1`, [W.tadesse]);
  ok(ts.status === 'suspended' && ts.is_active === false, 'suspended worker is inactive');
  const g3 = await as(U.security, () => rpc('worker_gate_check', { project_id: P, badge_no: 'W-0003' }));
  ok(g3.status === 'inactive' && g3.reasons[0].includes('No PPE'), 'the gate shows why a suspended worker is refused');
  await oe('save_labour_worker', { id: W.tadesse, project_id: P, full_name: 'Tadesse Bekele', trade_id: await trade('Daily labourer'), daily_rate: 300, is_active: true });
  ok((await one(`select status from labour_workers where id = $1`, [W.tadesse])).status === 'active', 'reactivating on the pay screen reactivates the register');
  ok((await as(U.finance, () => all(`select * from time_cards where project_id = $1`, [P]))).length === 3, 'finance reads time cards');
  ok((await as(U.store_keeper, () => all(`select * from time_cards`))).length === 0, 'store keeper cannot read time cards');
  ok((await as(U.security, () => all(`select * from worker_certificates`))).length === 0, 'security cannot read certificates');
  await expectError(as(U.security, () => rpc('save_time_card', { op_id: uuid(), id: uuid(), project_id: P, work_date: today, lines: [{ worker_id: W.kebede, day_value: 1 }] })),
    /not allowed/, 'security cannot record time cards');
  await expectError(as(U.site_engineer, () => db.query(`insert into time_cards (id, project_id, number, work_date) values ($1, $2, 'X', $3)`, [uuid(), P, today])),
    /row-level security|permission/, 'time cards are written only through the RPC');
  const mason = await trade('Mason');
  await expectError(se('set_trade_certs', { trade_id: mason, required_certs: ['scaffolding'] }), /not allowed/, 'site engineer cannot change trade requirements');
  await as(U.manager, () => rpc('set_trade_certs', { op_id: uuid(), trade_id: mason, required_certs: ['scaffolding'] }));
  ok((await st(W.kebede)).status === 'cert_missing', 'manager requires a scaffolding certificate for masons — Kebede now needs it');
  await as(U.manager, () => rpc('set_trade_certs', { op_id: uuid(), trade_id: mason, required_certs: [] }));

  console.log('\nAttachment privacy');
  await db.exec('grant select, insert on storage.objects to authenticated');
  for (const [et, kind] of [['worker_certificate', 'document'], ['time_card', 'photo'], ['labour_worker', 'photo'], ['element', 'photo']]) {
    await db.query(`insert into attachments (id, project_id, entity_type, entity_id, kind, storage_path, created_by) values ($1, $2, $3, $4, $5, $6, $7)`,
      [uuid(), P, et, uuid(), kind, `${P}/${et}/x.jpg`, U.admin]);
    await db.query(`insert into storage.objects (bucket_id, name) values ('attachments', $1)`, [`${P}/${et}/x.jpg`]);
  }
  const seen = async (u) => (await as(u, () => all(`select entity_type from attachments where project_id = $1`, [P]))).map((r) => r.entity_type).sort().join(',');
  const files = async (u) => (await as(u, () => all(`select name from storage.objects where bucket_id = 'attachments'`))).length;
  ok((await seen(U.site_engineer)) === 'element,labour_worker,time_card,worker_certificate', 'site engineer sees worker photos, certificate scans and crew photos');
  ok((await seen(U.security)) === 'element,labour_worker', 'security sees worker photos (gate) but not certificate scans or crew photos');
  ok((await seen(U.store_keeper)) === 'element', 'store keeper sees no worker photos or documents');
  ok((await files(U.store_keeper)) === 1 && (await files(U.security)) === 2, 'storage files follow the same rule');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });

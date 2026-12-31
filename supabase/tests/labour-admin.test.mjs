// Labour administration test (migration 20261230000080_labour_admin.sql, spec M17): leave & absence (blocks the gate,
// time cards and rosters), planned crew roster vs actual attendance, payroll corrections after payment (never edits the
// paid payroll), site administration requests, inbox items and access rules.
//
//   node supabase/tests/labour-admin.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = new PGlite();
const MINE = '20261230000080_labour_admin.sql';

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
      // other 30 Dec features are written in parallel; mine and everything before must apply
      if (f === MINE || f < '20261230') throw new Error(`${f}: ${e.message}`);
      console.log('  SKIPPED (parallel work, failed to apply)', f, '—', e.message);
    }
  }
  await db.exec(readFileSync(join(root, 'migrations', MINE), 'utf8'));   // re-runnable
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);

  const U = {};
  for (const role of ['admin', 'coordinator', 'manager', 'office_engineer', 'site_engineer', 'store_keeper', 'finance', 'security', 'client', 'consultant']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  await db.query(`update profiles set role = 'consultant' where id = $1`, [U.consultant]);
  await db.query(`update profiles set role = 'client' where id = $1`, [U.client]);
  const P = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'APT', 'Apartment')`, [P]);
    for (const r of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members values ($1, $2)`, [P, U[r]]);
  });
  const today = (await one(`select app.local_date(now())::text d`)).d;
  const day = (k) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + k); return d.toISOString().slice(0, 10); };
  const trade = async (name) => (await one(`select id from labour_trades where name = $1`, [name])).id;
  const oe = (name, p) => as(U.office_engineer, () => rpc(name, { op_id: uuid(), ...p }));
  const se = (name, p) => as(U.site_engineer, () => rpc(name, { op_id: uuid(), ...p }));
  const co = (name, p) => as(U.coordinator, () => rpc(name, { op_id: uuid(), ...p }));

  const W = { kebede: uuid(), tadesse: uuid(), hana: uuid() };
  await oe('save_labour_worker', { id: W.kebede, project_id: P, full_name: 'Kebede Ayele', trade_id: await trade('Mason'), daily_rate: 400 });
  await oe('save_labour_worker', { id: W.tadesse, project_id: P, full_name: 'Tadesse Bekele', trade_id: await trade('Daily labourer'), daily_rate: 300 });
  await oe('save_labour_worker', { id: W.hana, project_id: P, full_name: 'Hana Girma', trade_id: await trade('Daily labourer'), daily_rate: 300 });
  for (const w of Object.values(W)) await se('record_induction', { id: uuid(), worker_id: w, inducted_on: day(-20), topics: ['Site rules'] });
  const CREW = uuid();
  await se('save_crew', { id: CREW, project_id: P, name: 'Block crew A', member_ids: [W.kebede, W.tadesse, W.hana] });
  const st = async (w, d = today) => (await one(`select app.worker_site_status($1, $2::date) s`, [w, d])).s;

  // =====================================================================
  console.log('\nLeave & absence');
  const LV = uuid();
  await expectError(se('save_leave', { id: LV, project_id: P, worker_id: W.tadesse, leave_type: 'sick', from_date: day(2), to_date: day(1) }), /before the first day/, 'last day before first day rejected');
  await expectError(se('save_leave', { id: LV, project_id: P, worker_id: W.tadesse, leave_type: 'other', from_date: today }), /what the leave is for/, '"other" leave needs a reason');
  await expectError(se('save_leave', { id: LV, project_id: P, worker_id: W.tadesse, leave_type: 'annual', from_date: day(-40) }), /30 days back/, 'old leave goes through the office');
  const l1 = await se('save_leave', { id: LV, project_id: P, worker_id: W.tadesse, leave_type: 'sick', from_date: day(-1), to_date: day(1), reason: 'Malaria' });
  ok(l1.status === 'requested' && l1.days === 3 && /^APT-LV-/.test(l1.number), `${l1.number}: 3 days of sick leave requested`);
  await expectError(se('save_leave', { id: uuid(), project_id: P, worker_id: W.tadesse, leave_type: 'annual', from_date: day(1), to_date: day(3) }), /already has leave/, 'overlapping leave rejected');
  ok((await st(W.tadesse)).status === 'allowed', 'requested (not approved) leave does not block yet');
  const inboxOE = await as(U.office_engineer, () => all(`select * from v_my_approvals where entity_type = 'worker_leave'`));
  ok(inboxOE.length === 1 && /Decide leave — Tadesse Bekele, sick leave/.test(inboxOE[0].title) && inboxOE[0].is_urgent, 'office engineer inbox: leave to decide (urgent, starts now)');
  ok((await as(U.site_engineer, () => all(`select * from v_my_approvals where entity_type = 'worker_leave'`))).length === 0, 'the requester does not decide their own request');
  await expectError(se('leave_action', { leave_id: LV, action: 'approve' }), /not allowed/, 'site engineer cannot approve leave');
  await expectError(oe('leave_action', { leave_id: LV, action: 'reject' }), /why/, 'rejecting needs a reason');

  // a roster for tomorrow with Tadesse, then the leave is approved → he drops off the roster
  const RO = uuid();
  const r1 = await se('save_roster', { id: RO, project_id: P, crew_id: CREW, work_date: day(1), lines: [{ worker_id: W.kebede, planned_ot_hours: 2 }, { worker_id: W.tadesse }] });
  ok(r1.workers === 2, 'roster for tomorrow: 2 workers planned');
  const la = await oe('leave_action', { leave_id: LV, action: 'approve' });
  ok(la.status === 'approved' && la.roster_days_removed === day(1), 'leave approved; the worker is taken off tomorrow\'s roster');
  ok((await one(`select workers from crew_rosters where id = $1`, [RO])).workers === 1, 'roster count updated to 1');
  const s = await st(W.tadesse);
  ok(s.status === 'inactive' && /On approved sick leave until/.test(s.reasons[0]), `on leave → not allowed on site ("${s.reasons[0]}")`);
  ok((await st(W.tadesse, day(2))).status === 'allowed', 'allowed again after the leave');
  const g = await as(U.security, () => rpc('worker_gate_check', { project_id: P, badge_no: 'W-0002' }));
  ok(g.status === 'inactive' && /sick leave/.test(g.reasons[0]), 'the gate refuses a worker on leave and says why');
  await expectError(se('save_time_card', { id: uuid(), project_id: P, crew_id: CREW, work_date: today, lines: [{ worker_id: W.tadesse, day_value: 1 }] }),
    /Tadesse Bekele \(W-0002\) cannot be on a time card: On approved sick leave/, 'a worker on leave cannot be put on a time card');
  const TCX = uuid();
  await db.query(`insert into time_cards (id, project_id, number, work_date, recorded_by) values ($1, $2, 'APT-TC-X', $3, $4)`, [TCX, P, today, U.site_engineer]);
  await expectError(db.query(`insert into time_card_lines (time_card_id, project_id, worker_id, work_date, day_value) values ($1, $2, $3, $4, 1)`, [TCX, P, W.tadesse, today]),
    /approved sick leave/, 'direct time-card line on a leave day is blocked by the trigger');
  await db.query(`delete from time_cards where id = $1`, [TCX]);
  await expectError(se('save_roster', { id: RO, project_id: P, crew_id: CREW, work_date: day(1), lines: [{ worker_id: W.tadesse }] }), /cannot be planned: On approved sick leave/, 'cannot roster a worker on leave');
  await expectError(se('leave_action', { leave_id: LV, action: 'cancel' }), /cancelled by the office/, 'site engineer cannot cancel approved leave');

  // leave approved after a time card already exists → flagged
  const TC1 = uuid();
  await se('save_time_card', { id: TC1, project_id: P, crew_id: CREW, work_date: day(-3), lines: [{ worker_id: W.hana, day_value: 1 }, { worker_id: W.kebede, day_value: 1 }] });
  const LV2 = uuid();
  const l2 = await se('save_leave', { id: LV2, project_id: P, worker_id: W.hana, leave_type: 'annual', from_date: day(-3), to_date: day(-3) });
  ok(/APT-TC-/.test(l2.time_cards ?? ''), 'requesting leave on a day with a time card names that card');
  const la2 = await co('leave_action', { leave_id: LV2, action: 'approve' });
  ok(/APT-TC-/.test(la2.time_cards ?? ''), 'approval flags the time card already recorded on the leave day');

  // =====================================================================
  console.log('\nRoster vs actual');
  const R0 = uuid();
  await se('save_roster', { id: R0, project_id: P, crew_id: CREW, work_date: today, lines: [{ worker_id: W.kebede }, { worker_id: W.hana }] });
  // second phone plans the same crew/day with a new id → updates the same roster
  const r2 = await as(U.office_engineer, () => rpc('save_roster', { op_id: uuid(), id: uuid(), project_id: P, crew_id: CREW, work_date: today, lines: [{ worker_id: W.kebede }, { worker_id: W.hana }] }));
  ok(r2.id === R0, 'one roster per crew and day (a second save updates it)');
  await expectError(se('save_roster', { id: uuid(), project_id: P, crew_id: CREW, work_date: day(20), lines: [] }), /14 days ahead/, 'rosters only up to 14 days ahead');
  const CREW2 = uuid();
  await se('save_crew', { id: CREW2, project_id: P, name: 'Crew B', member_ids: [W.kebede] });
  await expectError(se('save_roster', { id: uuid(), project_id: P, crew_id: CREW2, work_date: today, lines: [{ worker_id: W.kebede }] }), /already planned with Block crew A/, 'a worker is planned on one crew per day');
  // actual: Kebede works with 3 h OT (none planned), Hana does not come; gate scan only for Hana? (nobody) → Kebede checked at gate
  await as(U.security, () => rpc('worker_gate_check', { project_id: P, badge_no: 'W-0001' }));
  const TC2 = uuid();
  await se('save_time_card', { id: TC2, project_id: P, crew_id: CREW, work_date: today, lines: [{ worker_id: W.kebede, day_value: 1, ot_hours: 3 }] });
  const cmp = await se('get_roster_compare', { project_id: P, work_date: today });
  const row = (w) => cmp.rows.find((r) => r.worker_id === w);
  ok(cmp.counts.planned === 2 && cmp.counts.worked === 1 && cmp.gate_in_use === true, 'today: 2 planned, 1 worked, gate checks in use');
  ok(row(W.hana).exceptions.includes('absent'), 'planned but no time card → absent');
  ok(row(W.kebede).exceptions.join() === 'overtime', 'overtime not on the roster is flagged (gate check present)');
  ok(row(W.tadesse)?.leave?.type === 'sick' && row(W.tadesse).exceptions.length === 0, 'a worker on leave is listed with the leave, not as absent');
  // unplanned & no gate: Hana on another day's card without a roster? use yesterday: roster for Kebede only, card for Kebede + Hana
  const RY = uuid();
  await se('save_roster', { id: RY, project_id: P, crew_id: CREW, work_date: day(-2), lines: [{ worker_id: W.kebede, planned_ot_hours: 2 }] });
  await db.query(`insert into worker_gate_scans (project_id, worker_id, scanned_at, result) values ($1, $2, ($3::date + time '07:30') at time zone 'UTC' - interval '3 hours', 'allowed')`, [P, W.kebede, day(-2)]);
  await se('save_time_card', { id: uuid(), project_id: P, crew_id: CREW, work_date: day(-2), lines: [{ worker_id: W.kebede, day_value: 1, ot_hours: 2 }, { worker_id: W.hana, day_value: 1 }] });
  const cy = await se('get_roster_compare', { project_id: P, work_date: day(-2) });
  const hy = cy.rows.find((r) => r.worker_id === W.hana), ky = cy.rows.find((r) => r.worker_id === W.kebede);
  ok(hy.exceptions.includes('unplanned') && hy.exceptions.includes('no_gate'), 'on a card but not planned and not seen at the gate → unplanned + no gate check');
  ok(ky.exceptions.length === 0, 'planned overtime within the roster is fine');
  await expectError(as(U.store_keeper, () => rpc('get_roster_compare', { project_id: P, work_date: today })), /not allowed/i, 'store keeper cannot see the roster comparison');

  // =====================================================================
  console.log('\nPayroll corrections');
  const PR = uuid();
  const att = await oe('get_time_card_attendance', { project_id: P, period_from: day(-6), period_to: day(-1), payroll_id: PR });
  // approve the cards first
  for (const c of await all(`select id from time_cards where project_id = $1 and status = 'submitted' and work_date < $2::date`, [P, today])) {
    await co('time_card_action', { time_card_id: c.id, action: 'approve' });
  }
  const att2 = await oe('get_time_card_attendance', { project_id: P, period_from: day(-6), period_to: day(-1) });
  ok(att.length === 0 && att2.length >= 2, 'approved card days feed the payroll');
  await oe('save_payroll', { id: PR, project_id: P, period_from: day(-6), period_to: day(-1), tax_pct: 15,
    attendance: att2.map((a) => ({ worker_id: a.worker_id, work_date: a.work_date, day_value: n(a.day_value), ot_hours: n(a.ot_hours), task_id: a.task_id })) });
  const COR = uuid();
  await expectError(oe('save_payroll_correction', { id: COR, project_id: P, payroll_id: PR, worker_id: W.kebede, kind: 'supplementary', days: 1, reason: 'Missed day' }),
    /correct it directly/, 'an unpaid payroll is corrected directly, not by a correction');
  const pa = (who, p) => as(U[who], () => rpc('payment_action', { op_id: uuid(), doc_type: 'payroll', id: PR, ...p }));
  await pa('office_engineer', { action: 'submit' });
  await pa('coordinator', { action: 'check' });
  await pa('manager', { action: 'approve' });
  await pa('finance', { action: 'pay', payment_method: 'cash', payment_date: today });
  const before = await one(`select status, gross, net, updated_at from labour_payrolls where id = $1`, [PR]);
  ok(before.status === 'paid', `payroll paid (gross ${before.gross})`);
  await expectError(se('save_payroll_correction', { id: COR, project_id: P, payroll_id: PR, worker_id: W.kebede, kind: 'supplementary', days: 1, reason: 'x' }), /not allowed/, 'site engineer cannot prepare a correction');
  await expectError(oe('save_payroll_correction', { id: COR, project_id: P, payroll_id: PR, worker_id: W.kebede, kind: 'supplementary', days: 1 }), /why/, 'a correction needs a reason');
  await expectError(oe('save_payroll_correction', { id: COR, project_id: P, payroll_id: PR, worker_id: W.kebede, kind: 'supplementary', work_date: day(-2), days: 1, reason: 'Paid twice?' }),
    /already paid 1/, 'cannot add a second day of pay for a day already paid');
  await expectError(oe('save_payroll_correction', { id: COR, project_id: P, payroll_id: PR, worker_id: W.hana, kind: 'supplementary', work_date: day(-3), days: 1, reason: 'x' }),
    /approved annual leave/, 'no supplementary pay on an approved leave day');
  const c1 = await oe('save_payroll_correction', { id: COR, project_id: P, payroll_id: PR, worker_id: W.kebede, kind: 'supplementary', work_date: day(-4), days: 1, ot_hours: 2, reason: 'Day missed on the time card' });
  ok(n(c1.amount) === 400 + 2 * 50 * 1.25 && n(c1.tax) === 78.75 && n(c1.net) === 446.25 && /^APT-PCR-/.test(c1.number),
    `supplementary ${c1.number}: 1 day + 2 h OT = ${c1.amount}, tax 15 % ${c1.tax}, net ${c1.net}`);
  const COR2 = uuid();
  await expectError(oe('save_payroll_correction', { id: COR2, project_id: P, payroll_id: PR, worker_id: W.kebede, kind: 'recovery', amount: 99999, reason: 'Overpaid' }),
    /more than the/, 'cannot recover more than was paid');
  const c2 = await oe('save_payroll_correction', { id: COR2, project_id: P, payroll_id: PR, worker_id: W.kebede, kind: 'recovery', amount: 200, reason: 'Half day paid as full day' });
  ok(c2.status === 'submitted' && n(c2.net) === 170, 'recovery of 200 (net 170) submitted');
  const inboxCO = await as(U.coordinator, () => all(`select * from v_my_approvals where entity_type = 'payroll_correction'`));
  ok(inboxCO.length === 2 && inboxCO.every((r) => r.actions.includes('approve')), 'coordinator inbox: 2 corrections to approve');
  await expectError(as(U.office_engineer, () => rpc('payroll_correction_action', { op_id: uuid(), correction_id: COR, action: 'approve' })), /not allowed/, 'the preparer (office engineer) cannot approve');
  await expectError(co('payroll_correction_action', { correction_id: COR2, action: 'reject' }), /why/, 'rejecting needs a reason');
  await co('payroll_correction_action', { correction_id: COR, action: 'approve' });
  await co('payroll_correction_action', { correction_id: COR2, action: 'approve' });
  const after = await one(`select status, gross, net, updated_at from labour_payrolls where id = $1`, [PR]);
  ok(after.status === 'paid' && n(after.gross) === n(before.gross) && String(after.updated_at) === String(before.updated_at), 'the paid payroll is not touched');
  const ce = await all(`select amount, category, source from cost_entries where source_ref in ($1, $2) order by amount`, [c1.number, c2.number]);
  ok(ce.length === 2 && n(ce[0].amount) === -200 && n(ce[1].amount) === 525 && ce.every((r) => r.category === 'labour'), 'approval posts labour cost +525 and −200');
  const inboxF = await as(U.finance, () => all(`select * from v_my_approvals where entity_type = 'payroll_correction'`));
  ok(inboxF.length === 2 && inboxF.every((r) => r.actions[0] === 'settle'), 'finance inbox: 2 corrections to settle');
  await expectError(as(U.finance, () => rpc('payroll_correction_action', { op_id: uuid(), correction_id: COR, action: 'settle', settle_method: 'next_payroll', settle_date: today })),
    /Only a recovery/, 'supplementary pay cannot be "taken from the next payroll"');
  await expectError(as(U.finance, () => rpc('payroll_correction_action', { op_id: uuid(), correction_id: COR, action: 'settle', settle_method: 'bank_transfer', settle_date: today })),
    /reference/, 'a bank transfer needs its reference');
  await as(U.finance, () => rpc('payroll_correction_action', { op_id: uuid(), correction_id: COR, action: 'settle', settle_method: 'bank_transfer', settle_ref: 'CBE-778', settle_date: today }));
  await as(U.finance, () => rpc('payroll_correction_action', { op_id: uuid(), correction_id: COR2, action: 'settle', settle_method: 'next_payroll', settle_date: today }));
  ok((await all(`select status from payroll_corrections where payroll_id = $1`, [PR])).every((r) => r.status === 'settled'), 'both corrections settled');
  ok((await as(U.site_engineer, () => all(`select * from payroll_corrections`))).length === 0, 'site engineer cannot read pay corrections');
  ok((await as(U.finance, () => all(`select * from payroll_corrections`))).length === 2, 'finance reads corrections');

  // =====================================================================
  console.log('\nSite administration requests');
  const SR = uuid();
  await expectError(se('save_site_request', { id: SR, project_id: P, category: 'ppe' }), /what is needed/, 'a request says what is needed');
  const s1 = await se('save_site_request', { id: SR, project_id: P, category: 'ppe', title: 'Safety boots size 42', qty: 12, needed_by: day(2), priority: 'urgent' });
  ok(s1.status === 'open' && /^APT-SR-/.test(s1.number), `${s1.number} raised`);
  const SR2 = uuid();
  await as(U.store_keeper, () => rpc('save_site_request', { op_id: uuid(), id: SR2, project_id: P, category: 'transport', title: 'Pick-up for 8 workers from Bole' }));
  await expectError(as(U.client, () => rpc('save_site_request', { op_id: uuid(), id: uuid(), project_id: P, category: 'other', title: 'x' })), /not allowed/i, 'the client cannot raise site requests');
  await expectError(as(U.consultant, () => rpc('save_site_request', { op_id: uuid(), id: uuid(), project_id: P, category: 'other', title: 'x' })), /not allowed|assigned/i, 'external roles cannot raise site requests');
  const ic = await as(U.coordinator, () => all(`select * from v_my_approvals where entity_type = 'site_admin_request'`));
  ok(ic.length === 2 && ic.find((r) => r.entity_id === SR).is_urgent, 'coordinator inbox: 2 requests, the urgent one flagged');
  await expectError(as(U.store_keeper, () => rpc('site_request_action', { op_id: uuid(), request_id: SR, action: 'approve' })), /Only the coordinator/, 'store keeper cannot approve');
  await co('site_request_action', { request_id: SR, action: 'approve', owner_id: U.store_keeper });
  const io = await as(U.store_keeper, () => all(`select * from v_my_approvals where entity_type = 'site_admin_request'`));
  ok(io.length === 1 && /Handle site request/.test(io[0].title), 'the owner gets it to handle');
  await expectError(se('site_request_action', { request_id: SR, action: 'done' }), /Only the person handling/, 'only the owner closes it');
  await as(U.store_keeper, () => rpc('site_request_action', { op_id: uuid(), request_id: SR, action: 'start' }));
  await as(U.store_keeper, () => rpc('site_request_action', { op_id: uuid(), request_id: SR, action: 'done', comment: 'Issued from store' }));
  const done = await one(`select status, done_note from site_admin_requests where id = $1`, [SR]);
  ok(done.status === 'done' && done.done_note === 'Issued from store', 'request done with a note');
  await expectError(co('site_request_action', { request_id: SR2, action: 'reject' }), /why/, 'rejecting needs a reason');
  await as(U.store_keeper, () => rpc('site_request_action', { op_id: uuid(), request_id: SR2, action: 'cancel' }));
  ok((await one(`select status from site_admin_requests where id = $1`, [SR2])).status === 'cancelled', 'requester cancels an open request');
  ok((await as(U.client, () => all(`select * from site_admin_requests`))).length === 0, 'client cannot read site requests');
  ok((await as(U.consultant, () => all(`select * from site_admin_requests`))).length === 0, 'consultant cannot read site requests');
  ok((await as(U.security, () => all(`select * from site_admin_requests`))).length === 2, 'site staff read site requests');

  console.log('\nAccess');
  ok((await as(U.consultant, () => all(`select * from worker_leave`))).length === 0, 'consultant cannot read leave');
  ok((await as(U.store_keeper, () => all(`select * from worker_leave`))).length === 0, 'store keeper cannot read leave');
  ok((await as(U.site_engineer, () => all(`select * from crew_rosters`))).length >= 2, 'site engineer reads rosters');
  await expectError(as(U.site_engineer, () => db.query(`insert into worker_leave (id, project_id, number, worker_id, leave_type, from_date, to_date) values ($1, $2, 'X', $3, 'sick', $4, $4)`, [uuid(), P, W.kebede, today])),
    /row-level security|permission/, 'leave is written only through the RPC');
  const replayOp = uuid();
  const a1 = await as(U.site_engineer, () => rpc('save_leave', { op_id: replayOp, id: uuid(), project_id: P, worker_id: W.kebede, leave_type: 'annual', from_date: day(5), to_date: day(6) }));
  const a2 = await as(U.site_engineer, () => rpc('save_leave', { op_id: replayOp, id: uuid(), project_id: P, worker_id: W.kebede, leave_type: 'annual', from_date: day(5), to_date: day(6) }));
  ok(a1.number === a2.number, 'phone retries are idempotent (same op_id)');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });

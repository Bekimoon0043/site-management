// Advance recovery from payroll test (migration 20261231000092_advance_recovery.sql): an advance with a recovery plan
// (installment or percent) linked to a payroll worker is deducted automatically on the pay line — capped at the balance still
// free, at the plan's share of pay and at the pay left (net never negative); the balance drops only when the payroll is
// approved; cancelling the approved payroll restores it; manual recoveries keep working without counting anything twice.
//
//   node supabase/tests/advance-recovery.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';

const MINE = '20261231000092';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const db = new PGlite();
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
const rpc = async (name, p) => (await db.query(`select public.${name}($1::jsonb) as r`, [JSON.stringify({ op_id: uuid(), ...p })])).rows[0].r;
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
async function expectError(promise, pattern, msg) {
  try { await promise; ok(false, `${msg} (no error raised)`); }
  catch (e) { ok(pattern.test(e.message), `${msg} → "${e.message}"`); }
}
const etNow = () => new Date(Date.now() + 3 * 3600e3);
const day = (d) => new Date(etNow().getTime() + d * 86400e3).toISOString().slice(0, 10);
const range = (from, to) => { const out = []; for (let d = from; d <= to; d++) out.push(day(d)); return out; };
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.02;

async function main() {
  console.log('Applying migrations…');
  await db.exec(STUBS);
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    try { await db.exec(readFileSync(join(root, 'migrations', f), 'utf8')); }
    catch (e) {
      if (f.startsWith(MINE) || f < '20261231000092') throw new Error(`${f}: ${e.message}`);
      console.log('  SKIPPED (other module, failed to apply)', f, '—', e.message);
    }
  }
  const mine = readdirSync(join(root, 'migrations')).find((f) => f.startsWith(MINE));
  await db.exec(readFileSync(join(root, 'migrations', mine), 'utf8'));   // re-runnable
  await db.exec(readFileSync(join(root, 'migrations', readdirSync(join(root, 'migrations')).find((f) => f.startsWith('20261231000040'))), 'utf8'));
  await db.exec(readFileSync(join(root, 'migrations', mine), 'utf8'));   // finance controls then this one again
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);
  ok(true, 'migrations applied, advance recovery migration re-runs cleanly (also after finance controls re-runs)');

  const U = {};
  const people = { admin: 'admin', coordinator: 'coordinator', manager: 'manager', office_engineer: 'office_engineer', site_engineer: 'site_engineer',
    finance: 'finance', consultant: 'consultant' };
  for (const [k, role] of Object.entries(people)) {
    U[k] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[k], `${k}@test.et`, { full_name: k }, { role }]);
  }
  const P = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'ADR', 'Advance recovery test')`, [P]);
    for (const k of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members values ($1, $2)`, [P, U[k]]);
  });
  const oe = (name, p) => as(U.office_engineer, () => rpc(name, p));
  const bal = async (id) => Number((await one(`select balance from v_fin_advances where id = $1`, [id])).balance);
  const line = (pr, w) => one(`select * from labour_payroll_lines where payroll_id = $1 and worker_id = $2`, [pr, w]);
  const pa = (who, id, p) => as(U[who], () => rpc('payment_action', { doc_type: 'payroll', id, ...p }));

  // ---- workers and advances ------------------------------------------------
  const W = { a: uuid(), b: uuid(), c: uuid(), d: uuid() };
  await oe('save_labour_worker', { id: W.a, project_id: P, full_name: 'Kebede Ayele', daily_rate: 400, tin: '0098765432' });
  await oe('save_labour_worker', { id: W.b, project_id: P, full_name: 'Almaz Tesfaye', daily_rate: 300, tin: '0098765433' });
  await oe('save_labour_worker', { id: W.c, project_id: P, full_name: 'Tadesse Bekele', daily_rate: 300, tin: '0098765434' });
  await oe('save_labour_worker', { id: W.d, project_id: P, full_name: 'Getu Alemu', daily_rate: 500, tin: '0098765435' });

  console.log('\nRecovery plan on the advance');
  const A = { a: uuid(), b: uuid(), c: uuid(), d: uuid() };
  await expectError(oe('save_advance', { id: uuid(), project_id: P, holder_kind: 'worker', labour_worker_id: W.a, purpose: 'Rent deposit', amount: 3000,
    due_date: day(60), recovery_method: 'installment' }), /each pay run/, 'an installment plan needs the amount per pay run');
  await expectError(oe('save_advance', { id: uuid(), project_id: P, holder_kind: 'worker', labour_worker_id: W.a, purpose: 'Rent deposit', amount: 3000,
    due_date: day(60), recovery_method: 'percent', recovery_pct: 150 }), /share of pay/, 'a percent plan must be 1–100 %');
  await expectError(as(U.site_engineer, () => rpc('save_advance', { id: uuid(), project_id: P, holder_kind: 'worker', labour_worker_id: W.a, purpose: 'x x x', amount: 10, due_date: day(5) })),
    /Only finance/, 'a site engineer cannot give a worker an advance');
  await oe('save_advance', { id: A.a, project_id: P, holder_kind: 'worker', labour_worker_id: W.a, purpose: 'Rent deposit', amount: 3000, due_date: day(60),
    recovery_method: 'installment', recovery_installment: 1000 });
  await oe('save_advance', { id: A.b, project_id: P, holder_kind: 'worker', labour_worker_id: W.b, purpose: 'Medical bill', amount: 400, due_date: day(60),
    recovery_method: 'installment', recovery_installment: 1000, recovery_cap_pct: 100 });
  await oe('save_advance', { id: A.c, project_id: P, holder_kind: 'worker', labour_worker_id: W.c, purpose: 'School fees', amount: 2000, due_date: day(60),
    recovery_method: 'installment', recovery_installment: 1000, recovery_cap_pct: 100 });
  await oe('save_advance', { id: A.d, project_id: P, holder_kind: 'worker', labour_worker_id: W.d, purpose: 'Tools', amount: 5000, due_date: day(60),
    recovery_method: 'percent', recovery_pct: 10 });
  const adv = await one(`select * from fin_advances where id = $1`, [A.a]);
  ok(adv.holder_kind === 'worker' && adv.holder_name === 'Kebede Ayele' && adv.recovery_method === 'installment' && near(adv.recovery_installment, 1000)
     && near(adv.recovery_cap_pct, 33.33), 'worker advance with an installment plan (default cap one third of pay)');
  for (const id of Object.values(A)) {
    await as(U.manager, () => rpc('advance_action', { advance_id: id, action: 'approve' }));
    await as(U.finance, () => rpc('advance_action', { advance_id: id, action: 'issue', method: 'cash', entry_date: day(0) }));
  }
  ok(near(await bal(A.a), 3000) && near(await bal(A.b), 400), 'advances issued: 3,000 and 400 outstanding');

  // ---- payroll 1 -------------------------------------------------------------
  console.log('\nAutomatic deduction on the pay run');
  const PR1 = uuid();
  const wk1 = range(-20, -15);
  const att1 = [
    ...wk1.map((d) => ({ worker_id: W.a, work_date: d, day_value: 1 })),       // 6 × 400 = 2,400, tax 360 → 2,040
    ...wk1.slice(0, 4).map((d) => ({ worker_id: W.b, work_date: d, day_value: 1 })),   // 4 × 300 = 1,200, tax 180 → 1,020
    { worker_id: W.c, work_date: wk1[0], day_value: 1 },                       // 300, tax 45, other 200 → 55
    ...wk1.slice(0, 2).map((d) => ({ worker_id: W.d, work_date: d, day_value: 1 })),   // 1,000, tax 150 → 850
  ];
  const s1 = await oe('save_payroll', { id: PR1, project_id: P, period_from: wk1[0], period_to: day(-14), tax_pct: 15, attendance: att1,
    deductions: [{ worker_id: W.c, other_deduction: 200, deduction_note: 'Canteen' }] });
  const la = await line(PR1, W.a), lb = await line(PR1, W.b), lc = await line(PR1, W.c), ld = await line(PR1, W.d);
  ok(near(la.advance_recovery, 679.93) && near(la.net, 2040 - 679.93), 'installment 1,000 capped at one third of the pay after tax (679.93)');
  ok(near(lb.advance_recovery, 400) && near(lb.net, 620), 'capped at the outstanding balance (400 of a 1,000 installment)');
  ok(near(lc.advance_recovery, 55) && near(lc.net, 0), 'never more than the pay left — net 0, not negative');
  ok(near(ld.advance_recovery, 85) && near(ld.net, 765), 'percent plan: 10 % of 850 = 85');
  const h1 = await one(`select * from labour_payrolls where id = $1`, [PR1]);
  ok(near(h1.advance_recovery, 679.93 + 400 + 55 + 85) && near(h1.net, Number(h1.gross) - Number(h1.tax) - Number(h1.deductions) - Number(h1.advance_recovery))
     && near(s1.net, h1.net), `payroll header: recovery ${h1.advance_recovery}, net = gross − tax − deductions − recovery`);
  ok((await one(`select count(*)::int n from payroll_advance_recoveries where payroll_id = $1 and status = 'pending'`, [PR1])).n === 4, 'four planned recoveries on the pay run');
  ok(near(await bal(A.a), 3000) && near(await bal(A.b), 400), 'balances unchanged while the payroll is a draft');
  await oe('save_payroll', { id: PR1, project_id: P, period_from: wk1[0], period_to: day(-14), attendance: att1 });
  ok((await one(`select count(*)::int n from payroll_advance_recoveries where payroll_id = $1`, [PR1])).n === 4
     && near((await line(PR1, W.a)).advance_recovery, 679.93), 're-saving the draft re-plans without doubling');

  console.log('\nOther payrolls see what is already planned');
  const PR2 = uuid();
  const wk2 = range(-13, -8);
  await oe('save_payroll', { id: PR2, project_id: P, period_from: wk2[0], period_to: day(-7), tax_pct: 15,
    attendance: wk2.slice(0, 3).map((d) => ({ worker_id: W.b, work_date: d, day_value: 1 })) });
  ok(near((await line(PR2, W.b)).advance_recovery, 0), 'a second payroll takes nothing from an advance the first one already recovers in full');

  console.log('\nBalance drops only on approval');
  await pa('office_engineer', PR1, { action: 'submit' });
  await pa('coordinator', PR1, { action: 'check' });
  ok(near(await bal(A.a), 3000), 'submitted and checked: balance still 3,000');
  await expectError(as(U.finance, () => rpc('advance_action', { advance_id: A.b, action: 'recovery', amount: 100, recovery_doc_type: 'other', recovery_doc: 'Cash receipt 5' })),
    /being recovered on payroll/, 'manual entry cannot take what a checked payroll is about to recover');
  await pa('manager', PR1, { action: 'approve' });
  const pay1 = h1.number;
  ok(near(await bal(A.a), 3000 - 679.93) && near(await bal(A.b), 0) && near(await bal(A.c), 1945) && near(await bal(A.d), 4915), 'approved: every balance reduced by its recovery');
  const e1 = await one(`select * from fin_advance_entries where advance_id = $1 and kind = 'recovery'`, [A.a]);
  ok(e1 && e1.recovery_doc_type === 'payroll' && e1.recovery_doc === pay1 && near(e1.amount, 679.93), `recovery entry posted against ${pay1}`);
  ok((await one(`select count(*)::int n from payroll_advance_recoveries where payroll_id = $1 and status = 'posted' and entry_id is not null`, [PR1])).n === 4, 'plans marked posted');
  const cost1 = Number((await one(`select coalesce(sum(amount), 0) s from cost_entries where source = 'payroll' and source_ref = $1`, [pay1])).s);
  ok(near(cost1, h1.gross), 'labour cost is the gross pay (the recovery is not a cost)');

  console.log('\nManual recovery path — no double counting');
  await expectError(as(U.finance, () => rpc('advance_action', { advance_id: A.a, action: 'recovery', amount: 100, recovery_doc_type: 'payroll', recovery_doc: pay1 })),
    /already recovers this advance automatically/, 'the same payroll cannot be entered again by hand');
  await as(U.finance, () => rpc('advance_action', { advance_id: A.a, action: 'recovery', amount: 320.07, recovery_doc_type: 'other', recovery_doc: 'Salary office slip 12' }));
  ok(near(await bal(A.a), 2000), 'a manual recovery from another document still works: 2,000 left');

  console.log('\nA plan that no longer fits is recalculated');
  const PR3 = uuid();
  await oe('save_payroll', { id: PR3, project_id: P, period_from: wk2[0], period_to: day(-7), tax_pct: 15,
    attendance: wk2.map((d) => ({ worker_id: W.a, work_date: d, day_value: 1 })) });
  ok(near((await line(PR3, W.a)).advance_recovery, 679.93), 'next payroll plans another 679.93 from the 2,000 left');
  await as(U.finance, () => rpc('advance_action', { advance_id: A.a, action: 'refund', amount: 1500, method: 'cash' }));
  ok(near(await bal(A.a), 500), 'the worker refunds 1,500 in cash (a draft does not hold the money)');
  await expectError(pa('office_engineer', PR3, { action: 'submit' }), /save the payroll again/, 'submitting the stale plan is refused');
  await oe('save_payroll', { id: PR3, project_id: P, period_from: wk2[0], period_to: day(-7), attendance: wk2.map((d) => ({ worker_id: W.a, work_date: d, day_value: 1 })) });
  ok(near((await line(PR3, W.a)).advance_recovery, 500), 're-saved: the recovery is capped at the 500 left');
  await pa('office_engineer', PR3, { action: 'submit' });
  await pa('manager', PR3, { action: 'reject', comment: 'Wrong week' });
  ok((await one(`select status from payroll_advance_recoveries where payroll_id = $1`, [PR3])).status === 'cancelled' && near(await bal(A.a), 500),
    'a rejected payroll drops its plan; the balance never moved');

  console.log('\nCancelling the approved payroll restores the balance');
  await expectError(as(U.coordinator, () => rpc('cancel_payroll_approval', { payroll_id: PR1, reason: 'Duplicate week' })), /not allowed|Only|manager/, 'coordinator cannot cancel an approved payroll');
  await expectError(as(U.manager, () => rpc('cancel_payroll_approval', { payroll_id: PR1, reason: 'x' })), /reason/, 'cancelling needs a reason');
  const r = await as(U.manager, () => rpc('cancel_payroll_approval', { payroll_id: PR1, reason: 'Attendance sheet was for the wrong site' }));
  ok(r.status === 'rejected' && Number(r.advances_restored) === 4, 'payroll cancelled, four recoveries reversed');
  ok(near(await bal(A.a), 500 + 679.93) && near(await bal(A.b), 400) && near(await bal(A.c), 2000) && near(await bal(A.d), 5000), 'every balance restored');
  ok(near((await one(`select recovered from v_fin_advances where id = $1`, [A.a])).recovered, 320.07), 'recovered shows only the manual recovery now');
  ok(near(Number((await one(`select coalesce(sum(amount), 0) s from cost_entries where source = 'payroll' and source_ref = $1`, [pay1])).s), 0), 'labour cost of the payroll reversed');
  await expectError(as(U.manager, () => rpc('cancel_payroll_approval', { payroll_id: PR1, reason: 'Again please' })), /only an approved/, 'cannot cancel twice');
  await expectError(db.query(`insert into fin_advance_entries (id, advance_id, project_id, kind, entry_date, amount) values ($1, $2, $3, 'reversal', $4, 5)`, [uuid(), A.a, P, day(0)]),
    /Reversals are recorded/, 'a reversal cannot be typed in by hand');
  await oe('save_payroll', { id: PR2, project_id: P, period_from: wk2[0], period_to: day(-7),
    attendance: wk2.slice(0, 3).map((d) => ({ worker_id: W.b, work_date: d, day_value: 1 })) });
  ok(near((await line(PR2, W.b)).advance_recovery, 400), 'once the first payroll is cancelled, the second payroll recovers the restored 400');

  console.log('\nStaff advance linked to a payroll worker');
  const S = uuid();
  await as(U.site_engineer, () => rpc('save_advance', { id: S, project_id: P, holder_kind: 'staff', purpose: 'Travel to Adama', amount: 600, due_date: day(30) }));
  await as(U.manager, () => rpc('advance_action', { advance_id: S, action: 'approve' }));
  await as(U.finance, () => rpc('advance_action', { advance_id: S, action: 'issue', method: 'cash', entry_date: day(0) }));
  await expectError(as(U.office_engineer, () => rpc('set_advance_recovery', { advance_id: S, recovery_method: 'installment', recovery_installment: 200, payroll_worker_id: W.d })),
    /Only finance/, 'office engineer cannot change a recovery plan');
  await expectError(as(U.finance, () => rpc('set_advance_recovery', { advance_id: S, recovery_method: 'installment', recovery_installment: 200 })),
    /payroll worker/, 'an automatic plan needs the payroll worker');
  await as(U.finance, () => rpc('set_advance_recovery', { advance_id: S, recovery_method: 'installment', recovery_installment: 200, recovery_cap_pct: 50, payroll_worker_id: W.d }));
  const PR4 = uuid();
  await oe('save_payroll', { id: PR4, project_id: P, period_from: wk2[0], period_to: day(-7), tax_pct: 15,
    attendance: wk2.slice(0, 2).map((d) => ({ worker_id: W.d, work_date: d, day_value: 1 })) });
  const l4 = await line(PR4, W.d);
  ok(near(l4.advance_recovery, 85 + 200) && near(l4.net, 850 - 285), 'both advances of the worker are deducted (10 % tools + 200 staff advance)');

  console.log('\nPayroll without advances is unchanged');
  const W5 = uuid(), PR5 = uuid();
  await oe('save_labour_worker', { id: W5, project_id: P, full_name: 'Hirut Mamo', daily_rate: 350, tax_pct: 30 });
  await oe('save_payroll', { id: PR5, project_id: P, period_from: wk2[0], period_to: day(-7), tax_pct: 15,
    attendance: wk2.slice(0, 2).map((d) => ({ worker_id: W5, work_date: d, day_value: 1 })) });
  const l5 = await line(PR5, W5);
  ok(near(l5.advance_recovery, 0) && near(l5.net, 700 - 210), 'no advance: 2 × 350 − 30 % tax, nothing deducted');

  console.log('\nAccess');
  ok((await as(U.finance, () => one(`select count(*)::int n from payroll_advance_recoveries`))).n > 0, 'finance sees the planned recoveries');
  ok((await as(U.site_engineer, () => one(`select count(*)::int n from payroll_advance_recoveries`))).n === 0, 'site engineer does not');
  ok((await as(U.consultant, () => one(`select count(*)::int n from payroll_advance_recoveries`))).n === 0, 'consultant does not');
  try { await as(U.finance, () => db.query(`update payroll_advance_recoveries set amount = 1`)); } catch { /* refused outright is fine too */ }
  ok(Number((await one(`select count(*)::int n from payroll_advance_recoveries where amount = 1`)).n) === 0, 'nobody edits the recoveries directly');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });

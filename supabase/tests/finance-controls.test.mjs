// Finance controls test (migration 20261231000040_finance_controls.sql, spec M22 + hire accrual fix):
// hire accrual and its reversal when the invoice is posted (never double), month close / reopen and what it blocks,
// payee bank-detail changes confirmed by a second person (payments wait), staff advances (ceiling, support, refund, settle,
// overdue), payment batches (prepare → approve by another person → send pays every document), bank statement import
// (duplicates skipped), auto / manual matching, monthly reconciliation, approvals inbox and access.
//
//   node supabase/tests/finance-controls.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';

const MINE = '20261231000040';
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
const monthStart = (back) => { const n = etNow(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - back, 1)).toISOString().slice(0, 10); };
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.02;

async function main() {
  console.log('Applying migrations…');
  await db.exec(STUBS);
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    try { await db.exec(readFileSync(join(root, 'migrations', f), 'utf8')); }
    catch (e) {
      if (f.startsWith(MINE) || f < '20261231') throw new Error(`${f}: ${e.message}`);
      console.log('  SKIPPED (other module, failed to apply)', f, '—', e.message);
    }
  }
  const mine = readdirSync(join(root, 'migrations')).find((f) => f.startsWith(MINE));
  await db.exec(readFileSync(join(root, 'migrations', mine), 'utf8'));   // re-runnable
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);
  ok(true, 'migrations applied, finance controls migration re-runs cleanly');

  const U = {};
  const people = { admin: 'admin', coordinator: 'coordinator', manager: 'manager', office_engineer: 'office_engineer', site_engineer: 'site_engineer',
    finance: 'finance', finance2: 'finance', consultant: 'consultant' };
  for (const [k, role] of Object.entries(people)) {
    U[k] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[k], `${k}@test.et`, { full_name: k }, { role }]);
  }
  const P = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'FIN', 'Finance test')`, [P]);
    for (const k of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members values ($1, $2)`, [P, U[k]]);
  });
  const sumPlant = async () => Number((await one(`select coalesce(sum(amount), 0) s from cost_entries where project_id = $1 and source = 'plant'`, [P])).s);

  // =====================================================================
  console.log('\nHire accrual');
  const EX = uuid(), AG = uuid();
  await as(U.site_engineer, () => rpc('save_plant', { id: EX, project_id: P, code: 'EX-07', name: 'Excavator', category: 'excavator', ownership: 'hired', supplier: 'Abay Rental', last_meter: 100 }));
  await as(U.coordinator, () => rpc('save_hire_agreement', { id: AG, plant_id: EX, rate_basis: 'day', rate: 10000, min_hours_per_day: 0, idle_chargeable: true,
    breakdown_chargeable: false, start_date: day(-14) }));
  let m = 100;
  for (const d of [-12, -11, -10, -9]) {
    await as(U.site_engineer, () => rpc('log_plant', { id: uuid(), plant_id: EX, log_date: day(d), meter_start: m, meter_end: m + 8 })); m += 8;
  }
  const prev = await as(U.coordinator, () => db.query(`select * from plant_cost_preview($1, $2, $3)`, [P, day(-12), day(-10)]));
  const acc = prev.rows.filter((r) => r.kind === 'hire_accrual');
  ok(acc.length === 1 && near(acc[0].amount, 30000), 'preview accrues 3 logged hire days with no invoice (3 × 10,000)');
  const P1 = uuid();
  const r1 = await as(U.coordinator, () => rpc('post_plant_costs', { id: P1, project_id: P, period_from: day(-12), period_to: day(-10) }));
  ok(near(r1.accrued, 30000) && near(await sumPlant(), 30000), 'posting puts the accrual into cost');
  ok((await one(`select count(*)::int n from plant_hire_accruals where posting_id = $1 and status = 'open'`, [P1])).n === 3, 'three open accrual days recorded');

  const INV = uuid();
  const inv = await as(U.coordinator, () => rpc('save_hire_invoice', { id: INV, agreement_id: AG, invoice_no: 'AR-900', period_from: day(-12), period_to: day(-9), billed_amount: 40000 }));
  ok(inv.status === 'matched', 'invoice for the 4 days matches the logs');
  const prev2 = await as(U.coordinator, () => db.query(`select * from plant_cost_preview($1, $2, $3)`, [P, day(-9), day(-8)]));
  ok(prev2.rows.some((r) => r.kind === 'hire' && near(r.amount, 40000)) && prev2.rows.some((r) => r.kind === 'accrual_reversal' && near(r.amount, -30000))
     && !prev2.rows.some((r) => r.kind === 'hire_accrual'), 'next posting: invoice 40,000, earlier accrual −30,000, no new accrual for the invoiced day');
  const P2 = uuid();
  await as(U.coordinator, () => rpc('post_plant_costs', { id: P2, project_id: P, period_from: day(-9), period_to: day(-8) }));
  ok(near(await sumPlant(), 40000), 'hire cost in total equals the invoice — never counted twice');
  ok((await one(`select count(*)::int n from plant_hire_accruals where reversed_in = $1 and status = 'reversed'`, [P2])).n === 3, 'accruals marked reversed by the invoice posting');
  await expectError(as(U.coordinator, () => rpc('reverse_plant_posting', { posting_id: P1, reason: 'wrong period' })), /reverse .* first/, 'earlier posting cannot be reversed while a later one reversed its accruals');
  await as(U.coordinator, () => rpc('reverse_plant_posting', { posting_id: P2, reason: 'invoice entered twice' }));
  ok((await one(`select count(*)::int n from plant_hire_accruals where posting_id = $1 and status = 'open'`, [P1])).n === 3 && near(await sumPlant(), 30000),
    'reversing the invoice posting re-opens the accruals (cost back to the accrual)');
  await as(U.coordinator, () => rpc('reverse_plant_posting', { posting_id: P1, reason: 'start over' }));
  ok(near(await sumPlant(), 0) && (await one(`select count(*)::int n from plant_hire_accruals where status = 'cancelled'`)).n === 3, 'reversing the accrual posting cancels its accruals');

  // =====================================================================
  console.log('\nPayee bank details — a second person confirms');
  const SUB = uuid(), SC = uuid(), CERT = uuid();
  await as(U.office_engineer, () => rpc('save_subcontractor', { id: SUB, name: 'Abebe Formwork', trade: 'formwork', bank_name: 'CBE', bank_account: '1000111' }));
  ok((await one(`select bank_account from subcontractors where id = $1`, [SUB])).bank_account === '1000111', 'a new payee keeps the account it was registered with');
  await as(U.office_engineer, () => rpc('save_subcontractor', { id: SUB, name: 'Abebe Formwork', trade: 'formwork', bank_name: 'CBE', bank_account: '2000222' }));
  ok((await one(`select bank_account from subcontractors where id = $1`, [SUB])).bank_account === '1000111', 'changing the account does not apply straight away');
  const ch = await one(`select * from payee_bank_changes where payee_id = $1 and status = 'pending'`, [SUB]);
  ok(ch && ch.new_bank_account === '2000222' && ch.old_bank_account === '1000111', 'a pending change records old and new account');
  await db.query(`insert into subcontracts (id, project_id, number, subcontractor_id, title) values ($1, $2, 'FIN-SUB-0001', $3, 'Formwork')`, [SC, P, SUB]);
  await db.query(`insert into sc_certificates (id, project_id, subcontract_id, number, cert_no, period_from, period_to, status, net_payable, approved_at)
    values ($1, $2, $3, 'FIN-SUB-0001-IPC01', 1, $4, $5, 'approved', 50000, now())`, [CERT, P, SC, day(-20), day(-5)]);
  const pay1 = await as(U.finance, () => db.query(`select * from payable_documents($1)`, [P]));
  ok(pay1.rows.some((r) => r.doc_id === CERT && /waiting/.test(r.blocked ?? '')), 'payable list shows the certificate as blocked by the bank change');
  await expectError(as(U.finance, () => rpc('payment_action', { doc_type: 'sc_certificate', id: CERT, action: 'pay', payment_method: 'bank_transfer', payment_ref: 'T1', payment_date: day(0) })),
    /second person/, 'paying is refused while the bank change waits');
  await expectError(as(U.office_engineer, () => rpc('payee_change_action', { change_id: ch.id, action: 'confirm' })), /finance, a manager/, 'office engineer cannot confirm');
  await as(U.finance, () => rpc('payee_change_action', { change_id: ch.id, action: 'confirm' }));
  const subNow = await one(`select bank_account, bank_verified_by from subcontractors where id = $1`, [SUB]);
  ok(subNow.bank_account === '2000222' && subNow.bank_verified_by === U.finance, 'confirmed by finance: the new account applies and is marked verified');
  await as(U.finance, () => rpc('request_payee_change', { payee_kind: 'subcontractor', payee_id: SUB, bank_account: '3000333', reason: 'Letter from the subcontractor dated today' }));
  const ch2 = await one(`select * from payee_bank_changes where payee_id = $1 and status = 'pending'`, [SUB]);
  await expectError(as(U.finance, () => rpc('payee_change_action', { change_id: ch2.id, action: 'confirm' })), /second person/, 'the requester cannot confirm their own change');
  await expectError(as(U.finance2, () => rpc('payee_change_action', { change_id: ch2.id, action: 'reject' })), /why/, 'rejecting needs a reason');
  await as(U.finance2, () => rpc('payee_change_action', { change_id: ch2.id, action: 'reject', note: 'Letter not signed' }));
  ok((await one(`select bank_account from subcontractors where id = $1`, [SUB])).bank_account === '2000222', 'a rejected change leaves the account as it was');
  ok((await as(U.consultant, () => one(`select count(*)::int n from payee_bank_changes`))).n === 0, 'consultant sees no bank changes');

  // =====================================================================
  console.log('\nAdvances');
  const ADV = uuid();
  await as(U.site_engineer, () => rpc('save_advance', { id: ADV, project_id: P, holder_kind: 'staff', purpose: 'Site purchases for the week', amount: 5000, ceiling: 8000, due_date: day(7) }));
  ok((await one(`select status, holder_user_id from fin_advances where id = $1`, [ADV])).holder_user_id === U.site_engineer, 'staff member asks for an advance for themselves');
  await expectError(as(U.site_engineer, () => rpc('advance_action', { advance_id: ADV, action: 'approve' })), /manager|Only/, 'holder cannot approve');
  await as(U.manager, () => rpc('advance_action', { advance_id: ADV, action: 'approve' }));
  await as(U.finance, () => rpc('advance_action', { advance_id: ADV, action: 'issue', method: 'cash', entry_date: day(0) }));
  let adv = await one(`select * from v_fin_advances where id = $1`, [ADV]);
  ok(adv.status === 'issued' && near(adv.balance, 5000), 'issued in cash: 5,000 outstanding');
  await expectError(as(U.finance, () => rpc('advance_action', { advance_id: ADV, action: 'issue', amount: 4000, method: 'cash', entry_date: day(0) })), /ceiling/, 'top-up beyond the ceiling refused');
  await as(U.finance, () => rpc('advance_action', { advance_id: ADV, action: 'issue', amount: 3000, method: 'cash', entry_date: day(0) }));
  const ceBefore = Number((await one(`select coalesce(sum(amount),0) s from cost_entries where source = 'advance'`)).s);
  await expectError(as(U.finance, () => rpc('advance_action', { advance_id: ADV, action: 'support', amount: 6000 })), /receipt/, 'support needs the receipt number');
  await as(U.finance, () => rpc('advance_action', { advance_id: ADV, action: 'support', amount: 6000, reference: 'R-77', cost_category: 'material_direct', note: 'Nails and wire' }));
  ok(near(Number((await one(`select coalesce(sum(amount),0) s from cost_entries where source = 'advance'`)).s) - ceBefore, 6000), 'supported spend becomes project cost once');
  await expectError(as(U.finance, () => rpc('advance_action', { advance_id: ADV, action: 'support', amount: 3000, reference: 'R-78' })), /outstanding/, 'cannot support more than is outstanding');
  await expectError(as(U.finance, () => rpc('advance_action', { advance_id: ADV, action: 'settle' })), /still outstanding/, 'cannot settle with a balance');
  await as(U.finance, () => rpc('advance_action', { advance_id: ADV, action: 'refund', amount: 2000, method: 'cash' }));
  await as(U.finance, () => rpc('advance_action', { advance_id: ADV, action: 'settle' }));
  ok((await one(`select status from fin_advances where id = $1`, [ADV])).status === 'settled', 'refund clears the balance and the advance is settled');
  const ADV2 = uuid();
  await as(U.site_engineer, () => rpc('save_advance', { id: ADV2, project_id: P, holder_kind: 'staff', purpose: 'Fuel for generator', amount: 1000, due_date: day(3) }));
  await as(U.manager, () => rpc('advance_action', { advance_id: ADV2, action: 'approve' }));
  await as(U.finance, () => rpc('advance_action', { advance_id: ADV2, action: 'issue', method: 'cash', entry_date: day(0) }));
  await db.query(`update fin_advances set due_date = $2 where id = $1`, [ADV2, day(-2)]);
  ok((await one(`select overdue from v_fin_advances where id = $1`, [ADV2])).overdue === true, 'past the settle-by date with a balance → overdue');
  ok(Number((await one(`select app.advance_reminders() n`)).n) >= 1, 'daily reminder notifies about the overdue advance');
  ok((await one(`select count(*)::int n from app.finance_controls_approvals_for($1) where entity_type = 'fin_advance' and status = 'overdue'`, [U.finance])).n === 1,
    'overdue advance in the finance inbox');
  ok((await as(U.consultant, () => one(`select count(*)::int n from fin_advances`))).n === 0, 'consultant sees no advances');
  ok((await as(U.site_engineer, () => one(`select count(*)::int n from fin_advances`))).n === 2, 'the holder sees their own advances');

  // =====================================================================
  console.log('\nPayment batches');
  const ACC = uuid(), PR = uuid(), ADV3 = uuid(), B = uuid();
  await expectError(as(U.manager, () => rpc('save_bank_account', { id: ACC, name: 'Main account', bank_name: 'CBE', account_no: '1000999' })), /Only finance, admin/, 'only finance or admin registers a company account');
  await as(U.finance, () => rpc('save_bank_account', { id: ACC, name: 'Main account', bank_name: 'CBE', account_no: '1000999' }));
  await db.query(`insert into labour_payrolls (id, project_id, number, period_from, period_to, status, net, approved_at) values ($1, $2, 'FIN-PAY-0001', $3, $4, 'approved', 20000, now())`, [PR, P, day(-14), day(-8)]);
  await as(U.site_engineer, () => rpc('save_advance', { id: ADV3, project_id: P, holder_kind: 'staff', purpose: 'Travel to Adama for tests', amount: 1500, due_date: day(10) }));
  await as(U.manager, () => rpc('advance_action', { advance_id: ADV3, action: 'approve' }));
  const docs = [{ doc_type: 'sc_certificate', doc_id: CERT }, { doc_type: 'payroll', doc_id: PR }, { doc_type: 'advance', doc_id: ADV3 }];
  await expectError(as(U.manager, () => rpc('save_payment_batch', { id: B, project_id: P, bank_account_id: ACC, method: 'bank_transfer', value_date: day(0), docs })), /Only finance, admin/, 'manager does not prepare batches');
  const sb = await as(U.finance, () => rpc('save_payment_batch', { id: B, project_id: P, bank_account_id: ACC, method: 'bank_transfer', value_date: day(0), docs }));
  ok(sb.lines === 3 && near(sb.total, 71500), 'batch holds 3 payments, 71,500');
  ok(!(await as(U.finance, () => db.query(`select * from payable_documents($1)`, [P]))).rows.some((r) => r.doc_id === CERT), 'documents in a batch leave the payable list');
  await expectError(as(U.finance, () => rpc('save_payment_batch', { id: uuid(), project_id: P, bank_account_id: ACC, method: 'bank_transfer', value_date: day(0), docs: [docs[0]] })),
    /already in another batch/, 'a document cannot be in two batches');
  await as(U.finance, () => rpc('payment_batch_action', { batch_id: B, action: 'submit' }));
  ok((await one(`select count(*)::int n from app.finance_controls_approvals_for($1) where entity_type = 'payment_batch'`, [U.manager])).n === 1, 'manager sees the batch to approve');
  await expectError(as(U.finance, () => rpc('payment_batch_action', { batch_id: B, action: 'approve' })), /Only manager, admin/, 'finance cannot approve');
  await expectError(as(U.finance, () => rpc('payment_batch_action', { batch_id: B, action: 'send' })), /approved before/, 'cannot send before approval');
  await as(U.manager, () => rpc('payment_batch_action', { batch_id: B, action: 'approve' }));
  await as(U.finance, () => rpc('payment_batch_action', { batch_id: B, action: 'send', refs: {} }));
  const cert = await one(`select status, payment_ref, payment_method from sc_certificates where id = $1`, [CERT]);
  const bNo = (await one(`select number from payment_batches where id = $1`, [B])).number;
  ok(cert.status === 'paid' && cert.payment_ref === `${bNo}/1` && cert.payment_method === 'bank_transfer', 'sending pays the certificate with the batch reference');
  ok((await one(`select status from labour_payrolls where id = $1`, [PR])).status === 'paid', 'sending pays the payroll');
  ok((await one(`select status, issued from v_fin_advances where id = $1`, [ADV3])).status === 'issued', 'sending issues the advance');
  ok((await one(`select status from payment_batches where id = $1`, [B])).status === 'sent', 'batch is sent');
  ok((await as(U.site_engineer, () => one(`select count(*)::int n from payment_batches`))).n === 0, 'site engineer sees no payment batches');

  // =====================================================================
  console.log('\nBank reconciliation');
  const lines = [
    { txn_date: day(0), description: 'Transfer Abebe Formwork', reference: `${bNo}/1`, amount: -50000 },
    { txn_date: day(0), description: 'Payroll transfer', reference: 'X-778', amount: -20000 },
    { txn_date: day(0), description: 'Service charge', amount: -150 },
  ];
  const im = await as(U.finance, () => rpc('import_bank_statement', { bank_account_id: ACC, lines }));
  const im2 = await as(U.finance, () => rpc('import_bank_statement', { bank_account_id: ACC, lines }));
  ok(im.imported === 3 && im2.imported === 0 && im2.skipped === 3, 'importing the same statement twice skips the duplicates');
  const am = await as(U.finance, () => rpc('bank_auto_match', { bank_account_id: ACC, month: day(0) }));
  ok(am.matched === 2, 'auto-match: by reference and amount, then by amount and date');
  const charge = await one(`select id from bank_statement_lines where amount = -150`);
  await expectError(as(U.finance, () => rpc('bank_match', { line_id: charge.id, action: 'ignore' })), /Say what/, 'explaining a line needs a note');
  await as(U.finance, () => rpc('bank_match', { line_id: charge.id, action: 'ignore', note: 'Bank charges' }));
  const rec = await as(U.finance, () => one(`select bank_reconciliation($1, $2) r`, [ACC, day(0)]));
  ok(rec.r.statement.length === 3 && rec.r.book_open.some((b) => b.kind === 'batch_line'), 'summary lists the statement and the open book items (advance not on the statement)');
  await expectError(as(U.finance, () => rpc('bank_reconciliation_action', { bank_account_id: ACC, month: day(0), action: 'confirm' })), /past month/, 'the current month cannot be confirmed yet');
  const M2 = monthStart(2);
  await as(U.finance, () => rpc('import_bank_statement', { bank_account_id: ACC, lines: [{ txn_date: M2, description: 'Old cheque', amount: -999 }] }));
  await expectError(as(U.finance, () => rpc('bank_reconciliation_action', { bank_account_id: ACC, month: M2, action: 'confirm' })), /not matched/, 'unmatched lines stop the reconciliation');
  const old = await one(`select id from bank_statement_lines where amount = -999`);
  await expectError(as(U.finance, () => rpc('bank_match', { line_id: old.id, action: 'match', match_kind: 'advance_entry', match_id: uuid() })), /not open/, 'cannot match to an unknown payment');
  await as(U.finance, () => rpc('bank_match', { line_id: old.id, action: 'ignore', note: 'Cheque from before the system' }));
  await as(U.finance, () => rpc('bank_reconciliation_action', { bank_account_id: ACC, month: M2, action: 'confirm', closing_balance: 100000 }));
  await expectError(as(U.finance, () => rpc('import_bank_statement', { bank_account_id: ACC, lines: [{ txn_date: M2, amount: -5 }] })), /already reconciled/, 'no new lines in a reconciled month');
  await as(U.finance, () => rpc('bank_reconciliation_action', { bank_account_id: ACC, month: M2, action: 'reopen', reason: 'Late bank charge found' }));
  ok((await one(`select status from bank_reconciliations where month = $1`, [M2])).status === 'reopened', 'reconciliation reopened with a reason');
  ok((await as(U.consultant, () => one(`select count(*)::int n from bank_statement_lines`))).n === 0, 'consultant sees no bank statement');
  ok((await as(U.site_engineer, () => one(`select count(*)::int n from bank_statement_lines`))).n === 0, 'site engineer sees no bank statement');

  // =====================================================================
  console.log('\nMonth close');
  const M1 = monthStart(1);
  const CE = uuid();
  await db.query(`insert into cost_entries (id, project_id, number, entry_date, category, description, amount) values ($1, $2, 'FIN-CE-1', $3, 'other', 'Old cost', 1000)`, [CE, P, M1]);
  const ck = await as(U.finance, () => one(`select finance_period_checks($1, $2) c`, [P, M1]));
  ok(ck.c && 'approved_unpaid' in ck.c && near(ck.c.cost_total, 1000), 'pre-close checks list open items and the month\'s cost');
  await expectError(as(U.site_engineer, () => rpc('finance_period_action', { project_id: P, month: M1, action: 'close' })), /Only finance/, 'site engineer cannot close a month');
  await expectError(as(U.finance, () => rpc('finance_period_action', { project_id: P, month: day(0), action: 'close' })), /past month/, 'the current month cannot be closed');
  await as(U.finance, () => rpc('finance_period_action', { project_id: P, month: M1, action: 'close' }));
  await expectError(db.query(`update cost_entries set amount = 2000 where id = $1`, [CE]), /closed for finance/, 'cost in a closed month cannot be changed');
  await expectError(db.query(`delete from cost_entries where id = $1`, [CE]), /closed for finance/, 'cost in a closed month cannot be deleted');
  await db.query(`select app.pay_cost($1, 'FIN-CE-2', $2, 'other', null, null, 'Late cost', null, null, null, null, 500, 'manual', null)`, [P, M1]);
  const late = await one(`select entry_date::text d, original_entry_date::text o from cost_entries where number = 'FIN-CE-2'`);
  ok(late.o === M1 && late.d >= monthStart(0), 'late cost dated in the closed month moves to the first open day (original date kept)');
  const F = uuid();
  await as(U.manager, () => rpc('save_petty_float', { id: F, project_id: P, name: 'Site cash', custodian_id: U.site_engineer, float_amount: 10000 }));
  await expectError(as(U.site_engineer, () => rpc('record_petty_expense', { id: uuid(), float_id: F, entry_date: M1, category: 'transport', description: 'Taxi', amount: 100 })),
    /closed for finance/, 'petty cash expense dated in a closed month refused');
  await expectError(as(U.finance, () => rpc('finance_period_action', { project_id: P, month: M1, action: 'reopen', reason: 'oops' })), /reopened/, 'reopening needs a real reason');
  await as(U.finance, () => rpc('finance_period_action', { project_id: P, month: M1, action: 'reopen', reason: 'Supplier invoice for last month arrived late' }));
  await db.query(`select app.pay_cost($1, 'FIN-CE-3', $2, 'other', null, null, 'Late invoice', null, null, null, null, 200, 'manual', null)`, [P, M1]);
  ok((await one(`select entry_date::text d from cost_entries where number = 'FIN-CE-3'`)).d === M1, 'after reopening, cost dated in the month stays in it');
  ok((await one(`select count(*)::int n from finance_period_events where project_id = $1`, [P])).n === 2, 'close and reopen are logged');
  await expectError(db.query(`update finance_period_events set reason = 'x'`), /.+/, 'the close / reopen log cannot be edited');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });

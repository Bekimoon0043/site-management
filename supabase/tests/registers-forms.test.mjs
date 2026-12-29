// Bonds / guarantees / insurance register and site forms (migrations 20261223000050_contract_securities.sql,
// 20261223000051_site_forms.sql): amounts behind price access, expiry reminders and inbox, advance guarantee reduction,
// client isolation; form templates (validation, versions), submissions (answer checks, approval, return), starter templates.
//
//   node supabase/tests/registers-forms.test.mjs

import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const MINE = ['20261223000050_contract_securities.sql', '20261223000051_site_forms.sql'];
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
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
async function expectError(promise, pattern, msg) {
  try { await promise; ok(false, `${msg} (no error raised)`); }
  catch (e) { ok(pattern.test(e.message), `${msg} → "${e.message}"`); }
}
const inbox = (u, id) => as(u, () => all(`select * from v_my_approvals where entity_id = $1`, [id]));
const day = (d) => new Date(Date.now() + 3 * 3600e3 + d * 86400e3).toISOString().slice(0, 10);

async function main() {
  console.log('Applying migrations…');
  await db.exec(STUBS);
  for (const f of readdirSync(join(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    try { await db.exec(readFileSync(join(root, 'migrations', f), 'utf8')); }
    catch (e) {
      if (MINE.includes(f) || f < '20261223') throw new Error(`${f}: ${e.message}`);
      console.log('  SKIPPED (other module, failed to apply)', f, '—', e.message);
    }
  }
  for (const f of MINE) await db.exec(readFileSync(join(root, 'migrations', f), 'utf8'));   // re-runnable
  await db.exec(readFileSync(join(root, 'seed.sql'), 'utf8'));
  await db.exec(GRANTS);
  ok(true, 'migrations applied, both re-run cleanly');

  const U = {};
  for (const role of ['admin', 'coordinator', 'manager', 'office_engineer', 'site_engineer', 'store_keeper', 'finance', 'procurement', 'client']) {
    U[role] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[role], `${role}@test.et`, { full_name: role }, { role }]);
  }
  const P = uuid(), P2 = uuid();
  await db.query(`insert into projects (id, code, name) values ($1, 'TWR', 'Tower'), ($2, 'OTH', 'Other')`, [P, P2]);
  for (const r of Object.keys(U).filter((r) => r !== 'admin')) await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P, U[r]]);
  // procurement keeps price access (default price roles); take it away from the office engineer to test hiding amounts
  await db.exec(`update app_settings set price_roles = array_remove(price_roles, 'office_engineer') where id = 1`);

  // =====================================================================
  console.log('\nBonds, guarantees & insurance');
  const PB = uuid(), APG = uuid(), CAR = uuid();
  await expectError(as(U.site_engineer, () => rpc('save_security', { id: PB, project_id: P, kind: 'performance_bond', issuer: 'CBE', valid_to: day(200) })),
    /not allowed/, 'site engineer cannot record a bond');
  const pb = await as(U.coordinator, () => rpc('save_security', { id: PB, project_id: P, kind: 'performance_bond', issuer: 'Commercial Bank of Ethiopia',
    reference_no: 'CBE/PB/2026/118', beneficiary: 'Employer', valid_from: day(-30), valid_to: day(200), amount: 1250000 }));
  ok(pb.number === 'TWR-SEC-0001', `performance bond recorded as ${pb.number}`);
  await expectError(as(U.coordinator, () => rpc('save_security', { id: uuid(), project_id: P, kind: 'bid_bond', issuer: 'X', valid_from: day(10), valid_to: day(5) })),
    /check|valid/i, 'expiry before start is rejected');
  await expectError(as(U.office_engineer, () => rpc('save_security', { id: uuid(), project_id: P, kind: 'retention_bond', issuer: 'Awash Bank', valid_to: day(90), amount: 10 })),
    /need price access/, 'office engineer without price access cannot enter amounts');
  const oeSec = uuid();
  await as(U.office_engineer, () => rpc('save_security', { id: oeSec, project_id: P, kind: 'retention_bond', issuer: 'Awash Bank', valid_to: day(90) }));
  ok(!!(await one(`select 1 x from contract_securities where id = $1`, [oeSec])), 'office engineer records a bond without its amount');

  // advance payment guarantee on the client contract, reduced as the advance is recovered
  await db.query(`insert into client_contracts (project_id, contract_sum, advance_amount, advance_recovery_pct, updated_by) values ($1, 10000000, 1000000, 10, $2)`, [P, U.manager]);
  await as(U.finance, () => rpc('save_security', { id: APG, project_id: P, kind: 'advance_payment_guarantee', issuer: 'Dashen Bank', valid_to: day(25), amount: 1000000 }));
  ok((await one(`select reduces_with_advance r from contract_securities where id = $1`, [APG])).r === true, 'advance guarantee reduces with the advance by default');
  await db.query(`insert into client_ipcs (id, project_id, ipc_no, period_to, status, certified, created_by)
    values ($1, $2, 1, $3, 'certified', '{"advance_recovery_cum": 240000}', $4)`, [uuid(), P, day(-5), U.manager]);
  const vApg = await as(U.finance, () => one(`select advance_outstanding, amount from v_contract_securities where id = $1`, [APG]));
  ok(Number(vApg.advance_outstanding) === 760000, `advance still outstanding 760,000 (${vApg.advance_outstanding})`);
  await expectError(as(U.office_engineer, () => rpc('security_action', { security_id: APG, action: 'reduce' })), /not allowed/, 'office engineer cannot reduce a guarantee');
  await as(U.finance, () => rpc('security_action', { security_id: APG, action: 'reduce' }));
  const val = await one(`select amount, original_amount, jsonb_array_length(history) h from contract_security_values where security_id = $1`, [APG]);
  ok(Number(val.amount) === 760000 && Number(val.original_amount) === 1000000 && val.h === 1, 'guarantee reduced to the outstanding advance, history kept');
  await expectError(as(U.finance, () => rpc('security_action', { security_id: APG, action: 'reduce', amount: 900000 })), /less than/, 'a reduction cannot increase the amount');

  console.log('\nVisibility');
  const oeRow = await as(U.office_engineer, () => one(`select amount, advance_outstanding from v_contract_securities where id = $1`, [APG]));
  ok(oeRow && oeRow.amount === null && oeRow.advance_outstanding === null, 'office engineer sees the guarantee but not its amount');
  ok((await as(U.office_engineer, () => all(`select * from contract_security_values`))).length === 0, 'amounts table hidden without price access');
  ok((await as(U.procurement, () => one(`select amount from v_contract_securities where id = $1`, [PB]))).amount !== null, 'procurement (price role) sees amounts');
  ok((await as(U.site_engineer, () => all(`select * from v_contract_securities`))).length === 0, 'site engineer does not see the register');
  ok((await as(U.store_keeper, () => all(`select * from contract_securities`))).length === 0, 'store keeper does not see the register');
  ok((await as(U.client, () => all(`select * from contract_securities`))).length === 0, 'client does not see the register');
  await db.query(`insert into attachments (id, project_id, entity_type, entity_id, kind, storage_path, created_by) values ($1, $2, 'contract_security', $3, 'document', $4, $5)`,
    [uuid(), P, PB, `${P}/contract_security/bond.pdf`, U.coordinator]).catch((e) => console.log('  (attachment insert skipped:', e.message, ')'));
  const att = await one(`select count(*)::int c from attachments where entity_type = 'contract_security'`);
  if (att.c) {
    ok((await as(U.site_engineer, () => all(`select * from attachments where entity_type = 'contract_security'`))).length === 0, 'bond documents hidden from the site engineer');
    ok((await as(U.coordinator, () => all(`select * from attachments where entity_type = 'contract_security'`))).length === 1, 'coordinator sees the bond document');
  }

  console.log('\nExpiry');
  const inbM = await inbox(U.manager, APG);
  ok(inbM.length === 1 && /Advance Payment Guarantee .*expires on/.test(inbM[0].title) && !/1000000|760/.test(inbM[0].title),
    `manager inbox: "${inbM[0]?.title}" (no amount in the title)`);
  ok((await inbox(U.manager, PB)).length === 0, 'bond expiring in 200 days is not in the inbox');
  ok((await inbox(U.site_engineer, APG)).length === 0, 'site engineer gets no expiry items');
  const n1 = await as(U.coordinator, () => one(`select public.security_reminders_run($1) n`, [P]));
  const n2 = await as(U.coordinator, () => one(`select public.security_reminders_run($1) n`, [P]));
  ok(n1.n >= 1 && n2.n === 0, `30-day reminder sent once (${n1.n}, then ${n2.n})`);
  const notes = await one(`select count(*)::int c from notifications where entity_type = 'contract_security' and entity_id = $1`, [APG]);
  ok(notes.c >= 2, `coordinator / manager / finance notified (${notes.c} notifications)`);
  ok((await as(U.site_engineer, () => one(`select public.security_reminders_run($1) n`, [P]))).n === 0, 'reminders cannot be triggered by roles outside the register');
  await expectError(as(U.coordinator, () => rpc('security_action', { security_id: APG, action: 'extend', valid_to: day(10) })), /after/, 'extension must move the expiry later');
  await as(U.coordinator, () => rpc('security_action', { security_id: APG, action: 'extend', valid_to: day(120), note: 'Bank letter 12/7' }));
  const ext = await one(`select status, reminded_days from contract_securities where id = $1`, [APG]);
  ok(ext.status === 'extended' && ext.reminded_days.length === 0, 'extended: status set, reminders reset');
  ok((await inbox(U.manager, APG)).length === 0, 'extended guarantee leaves the inbox');
  const EXP = uuid();
  await as(U.coordinator, () => rpc('save_security', { id: EXP, project_id: P, kind: 'car_insurance', issuer: 'Nyala Insurance', valid_to: day(-3) }));
  const vExp = await as(U.coordinator, () => one(`select effective_status from v_contract_securities where id = $1`, [EXP]));
  const inbExp = await inbox(U.finance, EXP);
  ok(vExp.effective_status === 'expired' && inbExp[0]?.is_urgent === true && /expired/.test(inbExp[0]?.title), 'expired CAR policy shows as expired, urgent in the inbox');
  await as(U.coordinator, () => rpc('security_action', { security_id: EXP, action: 'release' }));
  ok((await inbox(U.finance, EXP)).length === 0, 'released policy leaves the inbox');
  await expectError(as(U.coordinator, () => rpc('save_security', { id: EXP, project_id: P, kind: 'car_insurance', issuer: 'X', valid_to: day(30) })),
    /released and cannot be edited/, 'released record is locked');
  await expectError(as(U.manager, () => rpc('security_action', { security_id: CAR, action: 'claim' })), /not found/, 'unknown record');
  await expectError(as(U.manager, () => rpc('security_action', { security_id: PB, action: 'claim' })), /why/, 'calling a bond needs a reason');
  const ev = await one(`select count(*)::int c from contract_security_events where security_id = $1`, [APG]);
  ok(ev.c === 3, `event trail: created, reduced, extended (${ev.c})`);

  // subcontract-linked guarantee must point at a subcontract of this project
  await expectError(as(U.coordinator, () => rpc('save_security', { id: uuid(), project_id: P, kind: 'performance_bond', direction: 'received', issuer: 'X',
    valid_to: day(60), contract_kind: 'subcontract', subcontract_id: uuid() })), /subcontract of this project/, 'subcontract link is checked');

  // =====================================================================
  console.log('\nForm templates');
  const starters = await as(U.site_engineer, () => all(`select code, status, current_version from form_templates where project_id is null order by code`));
  ok(starters.length === 3 && starters.every((s) => s.status === 'published' && s.current_version === 1), `starter templates published: ${starters.map((s) => s.code).join(', ')}`);
  ok((await as(U.client, () => all(`select * from form_templates`))).length === 0, 'client does not see form templates');
  const T = uuid();
  const schema = { sections: [{ title: 'Check', fields: [
    { key: 'area', label: 'Area', type: 'text', required: true },
    { key: 'qty', label: 'Workers', type: 'number', min: 0, max: 500, required: true },
    { key: 'kind', label: 'Kind', type: 'choice', options: ['A', 'B'] },
    { key: 'ok_item', label: 'Barriers in place', type: 'checklist', required: true },
    { key: 'pic', label: 'Photo', type: 'photo', required: true },
    { key: 'sig', label: 'Signature', type: 'signature' },
  ] }] };
  await expectError(as(U.site_engineer, () => rpc('save_form_template', { id: T, project_id: P, code: 'TEST', name: 'Test', schema })), /not allowed/, 'site engineer cannot build forms');
  await expectError(as(U.office_engineer, () => rpc('save_form_template', { id: T, code: 'TEST', name: 'Test', schema })), /not allowed/, 'office engineer cannot build company-wide forms');
  await expectError(as(U.coordinator, () => rpc('save_form_template', { id: T, project_id: P, code: 'TEST', name: 'Test',
    schema: { sections: [{ title: 'S', fields: [{ key: 'a', label: 'A', type: 'text' }, { key: 'a', label: 'B', type: 'text' }] }] } })), /Two fields/, 'duplicate field keys rejected');
  await expectError(as(U.coordinator, () => rpc('save_form_template', { id: T, project_id: P, code: 'TEST', name: 'Test',
    schema: { sections: [{ title: 'S', fields: [{ key: 'c', label: 'C', type: 'choice', options: ['only'] }] }] } })), /two options/, 'choice needs two options');
  await expectError(as(U.coordinator, () => rpc('save_form_template', { id: T, project_id: P, code: 'TEST', name: 'Test',
    schema: { sections: [{ title: 'S', fields: [{ key: 'x', label: 'X', type: 'script' }] }] } })), /unknown type/, 'unknown field type rejected');
  const d1 = await as(U.office_engineer, () => rpc('save_form_template', { id: T, project_id: P, code: 'test', name: 'Barrier check', category: 'safety', needs_approval: true, schema }));
  ok(d1.status === 'draft' && d1.version === 0, 'project template saved as a draft by the office engineer');
  const p1 = await as(U.office_engineer, () => rpc('save_form_template', { id: T, project_id: P, publish: true }));
  ok(p1.status === 'published' && p1.version === 1, 'published as version 1');
  ok((await as(U.site_engineer, () => all(`select * from form_templates where id = $1`, [T]))).length === 1, 'project members see the project template');

  console.log('\nSubmissions');
  const S1 = uuid();
  await expectError(as(U.site_engineer, () => rpc('submit_form', { id: S1, project_id: P, template_id: T, version: 1, answers: { qty: 4, ok_item: 'pass' } })),
    /Answer "Area"/, 'required field missing');
  await expectError(as(U.site_engineer, () => rpc('submit_form', { id: S1, project_id: P, template_id: T, version: 1, answers: { area: 'B1', qty: 900, ok_item: 'pass' } })),
    /at most 500/, 'number above maximum');
  await expectError(as(U.site_engineer, () => rpc('submit_form', { id: S1, project_id: P, template_id: T, version: 1, answers: { area: 'B1', qty: 3, kind: 'Z', ok_item: 'pass' } })),
    /pick one/, 'choice outside the options');
  await expectError(as(U.site_engineer, () => rpc('submit_form', { id: S1, project_id: P, template_id: T, version: 1, answers: { area: 'B1', qty: 3, ok_item: 'pass', hack: 1 } })),
    /Unknown field/, 'unknown answer keys rejected');
  await expectError(as(U.site_engineer, () => rpc('submit_form', { id: S1, project_id: P, template_id: T, version: 1, answers: { area: 'B1', qty: 3, ok_item: 'pass', sig: '<script>' } })),
    /invalid signature/, 'signature must be SVG path data');
  await expectError(as(U.client, () => rpc('submit_form', { id: S1, project_id: P, template_id: T, version: 1, answers: { area: 'B1', qty: 3, ok_item: 'pass' } })),
    /Clients cannot/, 'client cannot fill forms');
  const s1 = await as(U.site_engineer, () => rpc('submit_form', { id: S1, project_id: P, template_id: T, version: 1,
    answers: { area: 'Block B, level 3', qty: 12, kind: 'A', ok_item: 'fail', ok_item__note: 'Edge barrier missing at stair', sig: 'M10,10 L50,40 L90,20' } }));
  ok(s1.number === 'TWR-FRM-0001' && s1.status === 'submitted' && s1.has_failures === true, `submitted ${s1.number}, failed item flagged`);
  ok((await one(`select count(*)::int c from notifications where entity_type = 'form_submission' and entity_id = $1`, [S1])).c >= 2, 'coordinator and manager notified of the failure');
  const inbC = await inbox(U.coordinator, S1);
  ok(inbC.length === 1 && /Approve form: Barrier check \(items failed\)/.test(inbC[0].title) && inbC[0].is_urgent, `coordinator inbox: "${inbC[0]?.title}"`);
  ok((await inbox(U.site_engineer, S1)).length === 0, 'not in the filler\'s inbox while submitted');
  await expectError(as(U.site_engineer, () => rpc('form_action', { submission_id: S1, action: 'approve' })), /not allowed/, 'site engineer cannot approve');
  await expectError(as(U.coordinator, () => rpc('form_action', { submission_id: S1, action: 'return' })), /correcting/, 'return needs a comment');
  await as(U.coordinator, () => rpc('form_action', { submission_id: S1, action: 'return', comment: 'Add the photo of the fixed barrier' }));
  ok((await inbox(U.site_engineer, S1))[0]?.actions?.[0] === 'correct', 'returned form is in the filler\'s inbox');
  await expectError(as(U.store_keeper, () => rpc('submit_form', { id: S1, project_id: P, template_id: T, version: 1, answers: { area: 'x', qty: 1, ok_item: 'pass' } })),
    /Only the person/, 'someone else cannot change the entry');
  const s1b = await as(U.site_engineer, () => rpc('submit_form', { id: S1, project_id: P, template_id: T, version: 1,
    answers: { area: 'Block B, level 3', qty: 12, kind: 'A', ok_item: 'pass' } }));
  ok(s1b.status === 'submitted' && s1b.has_failures === false && s1b.number === s1.number, 'corrected and resubmitted with the same number');
  await as(U.manager, () => rpc('form_action', { submission_id: S1, action: 'approve' }));
  ok((await one(`select status from form_submissions where id = $1`, [S1])).status === 'approved', 'approved by the manager');
  await expectError(as(U.site_engineer, () => rpc('submit_form', { id: S1, project_id: P, template_id: T, version: 1, answers: { area: 'x', qty: 1, ok_item: 'pass' } })),
    /approved and cannot be changed/, 'approved entry is locked');

  // self-approval and versioning
  const S2 = uuid();
  await as(U.coordinator, () => rpc('submit_form', { id: S2, project_id: P, template_id: T, version: 1, answers: { area: 'A', qty: 1, ok_item: 'na' } }));
  await expectError(as(U.coordinator, () => rpc('form_action', { submission_id: S2, action: 'approve' })), /another person/, 'cannot approve your own form');
  const schema2 = { sections: [{ title: 'Check', fields: [...schema.sections[0].fields, { key: 'extra', label: 'Extra note', type: 'textarea' }] }] };
  const p2 = await as(U.coordinator, () => rpc('save_form_template', { id: T, project_id: P, schema: schema2, publish: true }));
  ok(p2.version === 2, 'editing and publishing again makes version 2');
  ok((await one(`select version from form_submissions where id = $1`, [S1])).version === 1, 'earlier entries keep version 1');
  await expectError(as(U.site_engineer, () => rpc('submit_form', { id: uuid(), project_id: P, template_id: T, version: 1, answers: { area: 'x', qty: 1, ok_item: 'pass', extra: 'y' } })),
    /Unknown field/, 'answers are checked against the version filled');

  // starter template without approval → recorded
  const SW = '6f0a1c00-0000-4000-8000-000000000001';
  const S3 = uuid();
  const s3 = await as(U.site_engineer, () => rpc('submit_form', { id: S3, project_id: P, template_id: SW, version: 1, answers: {
    area: 'Block A', workers_on_site: 45, weather: 'Dry', ppe: 'pass', edges: 'pass', scaffold_tags: 'pass', housekeeping: 'pass', electrical: 'pass', first_aid: 'pass',
    signature: 'M1,1 L2,2' } }));
  ok(s3.status === 'recorded', 'daily safety walk (no approval step) is recorded directly');
  ok((await inbox(U.coordinator, S3)).length === 0, 'recorded forms do not go to the inbox');

  // archive + access across projects
  await expectError(as(U.site_engineer, () => rpc('submit_form', { id: uuid(), project_id: P2, template_id: SW, version: 1, answers: {} })), /not assigned/, 'cannot submit to a project you are not on');
  await as(U.coordinator, () => rpc('save_form_template', { id: T, project_id: P, archive: true }));
  await expectError(as(U.site_engineer, () => rpc('submit_form', { id: uuid(), project_id: P, template_id: T, version: 2, answers: { area: 'x', qty: 1, ok_item: 'pass' } })),
    /not available/, 'archived template takes no new entries');
  ok((await as(U.client, () => all(`select * from form_submissions`))).length === 0, 'client sees no form entries');
  ok((await as(U.store_keeper, () => all(`select * from form_submissions where project_id = $1`, [P]))).length === 3, 'project members read the form entries');
  await expectError(as(U.coordinator, () => db.query(`insert into form_submissions (id, project_id, template_id, version, number, submitted_by) values ($1, $2, $3, 1, 'X', $4)`,
    [uuid(), P, SW, U.coordinator])), /row-level security|permission/, 'no direct inserts (writes only through the RPCs)');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });

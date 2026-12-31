// Setup data test (migration 20261231000080_setup_data.sql, spec M05): exchange rates (enter → approve by someone else,
// only approved rates used, history never recalculated), foreign-currency POs and quotations (original price kept, base
// price = orig × rate, rate frozen after draft, approval needs a rate, stale-rate warning), invoices carry the PO rate and
// the payment-date exchange difference, and the cost-code tree (levels, cycles, deactivate-when-used, template copy,
// bulk assignment, defaulting from the BoQ item, roll-up with parents summed, access).
//
//   node supabase/tests/setup-data.test.mjs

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
const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };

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
  for (const [k, role] of Object.entries({ admin: 'admin', manager: 'manager', coordinator: 'coordinator', procurement: 'procurement',
    finance: 'finance', office_engineer: 'office_engineer', site_engineer: 'site_engineer', store_keeper: 'store_keeper',
    consultant: 'consultant', client: 'client' })) {
    U[k] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[k], `${k}@test.et`, { full_name: k }, { role }]);
  }
  const P = uuid(), P2 = uuid(), S = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'FXP', 'FX project'), ($2, 'OTH', 'Other project')`, [P, P2]);
    for (const k of Object.keys(U).filter((k) => k !== 'admin')) await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P, U[k]]);
    await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P2, U.manager]);
    await db.query(`insert into stores (id, project_id, name) values ($1, $2, 'Main store')`, [S, P]);
  });
  const CEM = (await one(`select s.id from material_specs s join materials m on m.id = s.material_id where m.name = 'Cement' limit 1`)).id;
  const SUP = uuid();
  await as(U.procurement, () => db.query(`insert into suppliers (id, name, tin) values ($1, 'Import Trading PLC', '0011223344')`, [SUP]));

  // ---------------------------------------------------------------------------
  console.log('\nExchange rates');
  const R1 = uuid();
  await as(U.procurement, () => rpc('save_fx_rate', { op_id: uuid(), id: R1, quote_currency: 'usd', rate: 120, effective_date: day(-20), source: 'nbe', source_ref: 'NBE daily' }));
  ok((await one(`select status, base_currency, quote_currency from fx_rates where id = $1`, [R1])).status === 'pending', 'a new rate waits for approval (ETB per USD)');
  ok(!(await one(`select (app.fx_rate_for('ETB','USD', current_date)).id x`)).x, 'a pending rate is not used');
  await expectError(as(U.procurement, () => rpc('fx_rate_action', { id: R1, action: 'approve' })), /not allowed|other than/, 'the person who entered a rate cannot approve it');
  await expectError(as(U.finance, () => rpc('fx_rate_action', { id: R1, action: 'reject' })), /reason/, 'rejecting needs a reason');
  await as(U.finance, () => rpc('fx_rate_action', { op_id: uuid(), id: R1, action: 'approve' }));
  ok(near((await one(`select (app.fx_rate_for('ETB','USD', current_date)).rate r`)).r, 120), 'approved rate is used');
  await expectError(as(U.procurement, () => rpc('save_fx_rate', { quote_currency: 'ETB', rate: 1 })), /different/, 'same currency twice is refused');
  await expectError(as(U.procurement, () => rpc('save_fx_rate', { quote_currency: 'EUR', rate: 0 })), /greater than zero/, 'zero rate is refused');
  await expectError(as(U.procurement, () => rpc('save_fx_rate', { quote_currency: 'EUR', rate: 130, effective_date: day(5) })), /future/, 'a future-dated rate is refused');
  await expectError(as(U.site_engineer, () => rpc('save_fx_rate', { quote_currency: 'EUR', rate: 130 })), /not allowed/, 'site engineer cannot enter rates');
  await expectError(as(U.procurement, () => rpc('fx_rate_action', { id: R1, action: 'approve' })), /already|not allowed/, 'an approved rate cannot be decided again');

  // ---------------------------------------------------------------------------
  console.log('\nForeign-currency purchase order');
  const PO = uuid(), L1 = uuid(), L2 = uuid();
  await as(U.procurement, () => rpc('save_po', { op_id: uuid(), id: PO, project_id: P, number: 'FXP-PO-D001-0001', supplier_id: SUP,
    delivery_store_id: S, order_date: day(-1),
    lines: [{ id: L1, material_spec_id: CEM, qty: 10, unit_price: 1 }, { id: L2, material_spec_id: CEM, qty: 5, unit_price: 1, vat_applicable: false }] }));
  await expectError(as(U.procurement, () => rpc('set_po_currency', { po_id: PO, currency: 'USD', lines: [{ po_line_id: L1, orig_unit_price: 10 }] })),
    /Line 2: enter the unit price in USD/, 'every line needs a USD price');
  await expectError(as(U.procurement, () => rpc('set_po_currency', { po_id: PO, currency: 'EUR', lines: [] })),
    /No approved EUR to ETB rate/, 'no approved EUR rate → clear message');
  const set = await as(U.procurement, () => rpc('set_po_currency', { op_id: uuid(), po_id: PO, currency: 'usd',
    lines: [{ po_line_id: L1, orig_unit_price: 10 }, { po_line_id: L2, orig_unit_price: 2.5 }] }));
  ok(set.currency === 'USD' && near(set.fx_rate, 120), 'PO in USD at the approved 120 rate');
  const pr = await all(`select po_line_id, unit_price, orig_unit_price from po_line_prices where po_line_id in ($1, $2) order by unit_price desc`, [L1, L2]);
  ok(near(pr[0].unit_price, 1200) && near(pr[0].orig_unit_price, 10) && near(pr[1].unit_price, 300), 'base price = USD price × rate (10 → 1,200; 2.5 → 300)');
  const tot = await one(`select subtotal, vat from po_totals where po_id = $1`, [PO]);
  ok(near(tot.subtotal, 13500) && near(tot.vat, 1800), 'PO totals in ETB: 13,500 subtotal, VAT on the VAT line only');
  const cur = await as(U.manager, () => one(`select currency, orig_subtotal, base_subtotal from v_po_currency where po_id = $1`, [PO]));
  ok(cur.currency === 'USD' && near(cur.orig_subtotal, 112.5) && near(cur.base_subtotal, 13500), 'report shows USD 112.50 and ETB 13,500');
  ok(!(await as(U.store_keeper, () => one(`select 1 x from v_po_currency where po_id = $1`, [PO]))), 'store keeper sees no PO amounts');

  // Saving the PO again with base prices (as save_po sends them) keeps the USD price in step.
  await as(U.procurement, () => rpc('save_po', { op_id: uuid(), id: PO, project_id: P, number: 'FXP-PO-D001-0001', supplier_id: SUP,
    delivery_store_id: S, order_date: day(-1),
    lines: [{ id: L1, material_spec_id: CEM, qty: 10, unit_price: 1200 }, { id: L2, material_spec_id: CEM, qty: 5, unit_price: 360, vat_applicable: false }] }));
  const pr2 = await one(`select unit_price, orig_unit_price from po_line_prices where po_line_id = $1`, [L2]);
  ok(near(pr2.unit_price, 360) && near(pr2.orig_unit_price, 3), 'a base price change (300 → 360) updates the USD price (3.00)');
  await as(U.procurement, () => rpc('set_po_currency', { po_id: PO, currency: 'USD', lines: [{ po_line_id: L2, orig_unit_price: 2.5 }] }));
  ok(near((await one(`select unit_price from po_line_prices where po_line_id = $1`, [L2])).unit_price, 300), 'USD price set again → 300');

  // Contract rate with a note.
  await expectError(as(U.procurement, () => rpc('set_po_currency', { po_id: PO, currency: 'USD', rate: 118 })), /where the rate comes from/, 'a stated rate needs its source');
  await as(U.procurement, () => rpc('set_po_currency', { po_id: PO, currency: 'USD', rate: 118, rate_note: 'Contract clause 4.2' }));
  ok(near((await one(`select unit_price from po_line_prices where po_line_id = $1`, [L1])).unit_price, 1180), 'contract rate 118 → 1,180');
  ok((await one(`select fx_source from purchase_orders where id = $1`, [PO])).fx_source.startsWith('contract'), 'rate source recorded');
  await as(U.procurement, () => rpc('set_po_currency', { po_id: PO, currency: 'USD' }));
  ok(near((await one(`select fx_rate from purchase_orders where id = $1`, [PO])).fx_rate, 120), 'back to the approved rate; USD prices kept');

  const chk = (await as(U.manager, () => one(`select public.po_fx_check($1) r`, [PO]))).r;
  ok(chk.foreign && chk.age_days >= 20 && /days old/.test(chk.warning ?? ''), `rate ${chk.age_days} days old → warning before approval`);

  // Approve: the stale-rate warning is logged, approval goes ahead; then the rate is frozen.
  await as(U.procurement, () => rpc('po_action', { op_id: uuid(), po_id: PO, action: 'submit' }));
  await as(U.manager, () => rpc('po_action', { op_id: uuid(), po_id: PO, action: 'approve' }));
  const st = (await one(`select status from purchase_orders where id = $1`, [PO])).status;
  ok(['approved', 'sent'].includes(st), `PO approved (${st})`);
  ok(!!(await one(`select 1 x from po_events where po_id = $1 and action = 'fx_warning'`, [PO])), 'stale-rate warning written to the PO history');
  await expectError(as(U.procurement, () => rpc('set_po_currency', { po_id: PO, currency: 'USD', rate: 125, rate_note: 'x' })), /no longer be edited/, 'rate cannot change after approval');
  await expectError(db.query(`update purchase_orders set fx_rate = 125 where id = $1`, [PO]), /frozen/, 'rate frozen even against direct writes');

  // A new rate never recalculates the approved PO.
  const R2 = uuid();
  await as(U.procurement, () => rpc('save_fx_rate', { id: R2, quote_currency: 'USD', rate: 130, effective_date: day(0) }));
  await as(U.manager, () => rpc('fx_rate_action', { id: R2, action: 'approve' }));
  ok(near((await one(`select unit_price from po_line_prices where po_line_id = $1`, [L1])).unit_price, 1200), 'a newer rate does not change the approved PO');
  ok((await one(`select count(*)::int n from fx_rates where quote_currency = 'USD' and status = 'approved'`)).n === 2, 'rate history kept');

  // Approval without a rate is refused (direct write guard).
  const PO2 = uuid();
  await as(U.procurement, () => rpc('save_po', { id: PO2, project_id: P, number: 'FXP-PO-D001-0002', supplier_id: SUP, delivery_store_id: S,
    lines: [{ id: uuid(), material_spec_id: CEM, qty: 1, unit_price: 100 }] }));
  await expectError(db.query(`update purchase_orders set currency = 'USD', fx_rate = null where id = $1`, [PO2]), /check constraint|currency/, 'a currency without a rate is refused');

  // Base-currency PO stays as before.
  ok(!(await one(`select currency from purchase_orders where id = $1`, [PO2])).currency, 'a PO without a currency stays in ETB');
  await as(U.procurement, () => rpc('set_po_currency', { po_id: PO2, currency: 'ETB' }));
  ok(near((await one(`select subtotal from po_totals where po_id = $1`, [PO2])).subtotal, 100), 'setting the base currency changes nothing');

  // ---------------------------------------------------------------------------
  console.log('\nSupplier invoice');
  const INV = uuid();
  await db.query(`insert into supplier_invoices (id, project_id, number, supplier_id, po_id, invoice_no, invoice_date, due_date, total, net_payable, status)
                  values ($1, $2, 'FXP-SINV-0001', $3, $4, 'INV-77', $5, $5, 15300, 15300, 'approved')`, [INV, P, SUP, PO, day(0)]);
  let inv = await one(`select currency, fx_rate, orig_total, orig_net_payable from supplier_invoice_fx where invoice_id = $1`, [INV]);
  ok(inv.currency === 'USD' && near(inv.fx_rate, 120) && near(inv.orig_total, 127.5), 'invoice copies the PO currency and rate (USD 127.50)');
  await db.query(`update supplier_invoices set status = 'paid', payment_date = $2 where id = $1`, [INV, day(0)]);
  inv = await one(`select payment_fx_rate, fx_difference from supplier_invoice_fx where invoice_id = $1`, [INV]);
  ok(near(inv.payment_fx_rate, 130) && near(inv.fx_difference, 1275), 'paid at 130 → exchange difference ETB 1,275 recorded');

  // ---------------------------------------------------------------------------
  console.log('\nForeign-currency quotation');
  const RFQ = uuid(), RL = uuid(), Q = uuid(), QL = uuid();
  await as(U.procurement, () => rpc('save_rfq', { op_id: uuid(), id: RFQ, project_id: P, number: 'FXP-RFQ-D001-0001', title: 'Imported cement',
    required_by: day(10), delivery_store_id: S, send: true, lines: [{ id: RL, material_spec_id: CEM, qty: 10 }],
    suppliers: [{ id: uuid(), supplier_id: SUP, sent_via: 'email' }] }));
  await as(U.procurement, () => rpc('record_quotation', { op_id: uuid(), id: Q, rfq_id: RFQ, supplier_id: SUP, number: 'FXP-QT-D001-0001',
    quote_date: day(0), lines: [{ id: QL, rfq_line_id: RL, unit_price: 1, transport_cost: 0 }] }));
  await as(U.procurement, () => rpc('set_quotation_currency', { quotation_id: Q, currency: 'USD', lines: [{ quotation_line_id: QL, orig_unit_price: 9, orig_transport_cost: 1 }] }));
  const qp = await one(`select unit_price, transport_cost, orig_unit_price from quotation_line_prices where quotation_line_id = $1`, [QL]);
  ok(near(qp.unit_price, 1170) && near(qp.transport_cost, 130) && near(qp.orig_unit_price, 9), 'quote in USD compared in ETB at today’s rate (9 → 1,170)');

  // ---------------------------------------------------------------------------
  console.log('\nCost-code tree');
  await expectError(as(U.office_engineer, () => rpc('save_cost_code', { code: '99', name: 'Company' })), /Only managers/, 'office engineer cannot edit company codes');
  const cp = await as(U.manager, () => rpc('copy_cost_code_template', { template: 'ethiopian_building' }));
  ok(cp.added >= 50, `company list filled from the template (${cp.added} codes)`);
  const again = await as(U.manager, () => rpc('copy_cost_code_template', { template: 'ethiopian_building' }));
  ok(again.added === 0 && again.skipped === cp.added, 'copying again adds nothing');
  const c03 = await one(`select id, level from cost_codes where project_id is null and code = '03'`);
  const c0320 = await one(`select id, level, parent_id from cost_codes where project_id is null and code = '03.20'`);
  ok(c0320.parent_id === c03.id && c0320.level === 2, '03.20 Structural concrete sits under 03 Concrete');

  const PC = uuid(), PC1 = uuid(), PC2 = uuid();
  await as(U.office_engineer, () => rpc('save_cost_code', { op_id: uuid(), id: PC, project_id: P, code: 'P1', name: 'Project specials', kind: 'mixed' }));
  await as(U.office_engineer, () => rpc('save_cost_code', { id: PC1, project_id: P, code: 'P1.1', name: 'Lift pit', parent_id: PC }));
  await as(U.office_engineer, () => rpc('save_cost_code', { id: PC2, project_id: P, code: 'P1.1.1', name: 'Lift pit concrete', parent_id: PC1, kind: 'material' }));
  ok((await one(`select level from cost_codes where id = $1`, [PC2])).level === 3, 'project code at level 3');
  await expectError(as(U.office_engineer, () => rpc('save_cost_code', { id: PC, project_id: P, code: 'P1', name: 'Project specials', parent_id: PC2 })),
    /under itself/, 'a code cannot be moved under its own sub-code');
  await expectError(as(U.office_engineer, () => rpc('save_cost_code', { project_id: P, code: 'P1.1', name: 'dup', parent_id: PC })), /already exists/, 'duplicate code refused');
  await expectError(as(U.office_engineer, () => rpc('save_cost_code', { project_id: P, code: 'bad code!', name: 'x' })), /up to 20 letters/, 'invalid code refused');
  await expectError(as(U.office_engineer, () => rpc('save_cost_code', { project_id: P, code: 'X1', name: 'x', parent_id: c03.id })), /same list/, 'a project code cannot sit under a company code');
  let parent = PC2;
  for (const n of [4, 5, 6]) { const id = uuid(); await as(U.office_engineer, () => rpc('save_cost_code', { id, project_id: P, code: `P1.L${n}`, name: `Level ${n}`, parent_id: parent })); parent = id; }
  await expectError(as(U.office_engineer, () => rpc('save_cost_code', { project_id: P, code: 'P1.L7', name: 'Too deep', parent_id: parent })), /6 levels/, 'at most 6 levels');
  await expectError(as(U.site_engineer, () => rpc('save_cost_code', { project_id: P, code: 'S1', name: 'x' })), /cannot change/, 'site engineer cannot edit cost codes');

  // Bulk assignment to BoQ items and defaulting.
  const B1 = uuid(), B2 = uuid(), B3 = uuid();
  await db.query(`insert into boq_items (id, project_id, item_no, description, unit, quantity) values
    ($1, $4, '3.1', 'C-25 slab concrete', 'm3', 100), ($2, $4, '3.2', 'C-25 column concrete', 'm3', 40), ($3, $4, '8.1', 'Plaster', 'm2', 900)`, [B1, B2, B3, P]);
  const asg = await as(U.office_engineer, () => rpc('assign_cost_code', { project_id: P, cost_code_id: c0320.id, item_no_prefix: '3.' }));
  ok(asg.items === 2, 'BoQ section 3.* assigned to 03.20 in one go');
  const plaster = (await one(`select id from cost_codes where project_id is null and code = '08.10'`)).id;
  await as(U.office_engineer, () => rpc('assign_cost_code', { project_id: P, cost_code_id: plaster, boq_item_ids: [B3] }));
  const keep = await as(U.office_engineer, () => rpc('assign_cost_code', { project_id: P, cost_code_id: plaster, item_no_prefix: '3.' }));
  ok(keep.items === 0, 'items that already have a code are kept unless overwrite is chosen');
  await expectError(as(U.office_engineer, () => rpc('assign_cost_code', { project_id: P, cost_code_id: plaster })), /Choose BoQ items/, 'nothing chosen → message');

  await db.query(`insert into budget_lines (id, project_id, boq_item_id, budget_amount) values ($1, $2, $3, 500000), ($4, $2, $5, 90000)`, [uuid(), P, B1, uuid(), B3]);
  ok((await one(`select cost_code_id from budget_lines where boq_item_id = $1`, [B1])).cost_code_id === c0320.id, 'a new budget line takes the BoQ item’s cost code');
  const srcCheck = (await one(`select pg_get_constraintdef(oid) d from pg_constraint where conname = 'cost_entries_source_check'`)).d;
  ok(['manual', 'payroll', 'invoice', 'plant', 'advance'].every((v) => srcCheck.includes(`'${v}'`)), 'cost entry sources keep every module value (manual, payroll, invoice, plant, advance)');
  await db.query(`insert into cost_entries (id, project_id, number, entry_date, category, boq_item_id, description, amount)
                  values ($1, $2, 'FXP-CE-1', $3, 'labour', $4, 'Pour crew', 120000)`, [uuid(), P, day(0), B1]);
  ok((await one(`select cost_code_id from cost_entries where number = 'FXP-CE-1'`)).cost_code_id === c0320.id, 'a new cost entry takes the BoQ item’s cost code');
  const oc = uuid();
  await as(U.manager, () => rpc('save_cost_code', { id: oc, project_id: P2, code: 'Z1', name: 'Other project code' }));
  await expectError(db.query(`insert into cost_entries (id, project_id, number, entry_date, category, description, amount, cost_code_id)
                  values ($1, $2, 'FXP-CE-2', $3, 'labour', 'x', 1, $4)`, [uuid(), P, day(0), oc]), /another project/, 'a code of another project is refused');
  await db.query(`update po_lines set cost_code_id = $1 where id = $2`, [c0320.id, L1]);

  // Roll-up with parents summed.
  const ru = await as(U.manager, () => all(`select code, budget, committed, actual from v_cost_code_rollup where project_id = $1 and code in ('03', '03.20', '08', '08.10')`, [P]));
  const by = Object.fromEntries(ru.map((r) => [r.code, r]));
  ok(near(by['03.20'].budget, 500000) && near(by['03.20'].actual, 120000) && near(by['03.20'].committed, 12000), '03.20: budget 500,000, committed 12,000, actual 120,000');
  ok(near(by['03'].budget, 500000) && near(by['03'].actual, 120000), '03 Concrete includes its sub-codes');
  ok(near(by['08'].budget, 90000), '08 Finishes includes 08.10 plaster');
  const none = await as(U.manager, () => one(`select committed from v_cost_code_rollup where project_id = $1 and cost_code_id is null`, [P]));
  ok(none && near(none.committed, 1500), 'PO line without a code shows under "No cost code"');
  ok((await as(U.site_engineer, () => all(`select 1 from v_cost_code_rollup where project_id = $1`, [P]))).length === 0, 'site engineer (no price access) sees no roll-up');
  ok((await as(U.consultant, () => all(`select 1 from cost_codes`))).length === 0, 'consultant sees no cost codes');
  ok((await as(U.consultant, () => all(`select 1 from fx_rates`))).length === 0, 'consultant sees no exchange rates');
  ok((await as(U.site_engineer, () => all(`select 1 from cost_codes where project_id is null`))).length > 0, 'internal staff can read the code list');

  // Remove: used → deactivated (with children); unused → deleted.
  const rm = await as(U.manager, () => rpc('remove_cost_code', { id: c0320.id }));
  ok(rm.deactivated && (await one(`select is_active from cost_codes where id = $1`, [c0320.id])).is_active === false, 'a code in use is deactivated, not deleted');
  await expectError(as(U.office_engineer, () => rpc('assign_cost_code', { project_id: P, cost_code_id: c0320.id, boq_item_ids: [B2], overwrite: true })), /not active/, 'an inactive code cannot be assigned');
  await as(U.manager, () => rpc('set_cost_code_active', { id: c0320.id, active: true }));
  ok((await one(`select is_active from cost_codes where id = $1`, [c0320.id])).is_active, 'reactivated');
  await as(U.manager, () => rpc('set_cost_code_active', { id: c03.id, active: false }));
  ok((await one(`select is_active from cost_codes where id = $1`, [c0320.id])).is_active === false, 'deactivating a parent deactivates its sub-codes');
  await expectError(as(U.manager, () => rpc('set_cost_code_active', { id: c0320.id, active: true })), /parent code first/, 'a sub-code cannot be reactivated under an inactive parent');
  const unused = uuid();
  await as(U.office_engineer, () => rpc('save_cost_code', { id: unused, project_id: P, code: 'TMP', name: 'Temporary' }));
  ok((await as(U.office_engineer, () => rpc('remove_cost_code', { id: unused }))).deleted, 'an unused code is deleted');

  // Project copy of the company list.
  const pcopy = await as(U.office_engineer, () => rpc('copy_cost_code_template', { project_id: P, template: 'ethiopian_building' }));
  ok(pcopy.added >= 50 && (await one(`select count(*)::int n from cost_codes where project_id = $1 and code = '03.20'`, [P])).n === 1, 'template copied into the project');

  // Anonymous callers.
  await db.exec('set role anon');
  await expectError(db.query(`select public.save_fx_rate('{}'::jsonb)`), /permission denied/, 'anonymous cannot call the new functions');
  await db.exec('reset role');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });

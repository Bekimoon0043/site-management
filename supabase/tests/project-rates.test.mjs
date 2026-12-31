// Project exchange rates test (migration 20261231000090_project_rates.sql): a project may carry its own rate (e.g. fixed
// in its contract) that overrides the company rate for that project. Same second-person approval; members-only read;
// POs / quotations of that project use it, other projects keep the company rate, approved POs keep their rate.
//
//   node supabase/tests/project-rates.test.mjs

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
  for (const [k, role] of Object.entries({ admin: 'admin', manager: 'manager', procurement: 'procurement', finance: 'finance',
    finance2: 'finance', outsider: 'finance', consultant: 'consultant', client: 'client' })) {
    U[k] = uuid();
    await db.query(`insert into auth.users (id, email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3, $4)`,
      [U[k], `${k}@test.et`, { full_name: k }, { role }]);
  }
  const P = uuid(), P2 = uuid(), S = uuid(), S2 = uuid();
  await as(U.admin, async () => {
    await db.query(`insert into projects (id, code, name) values ($1, 'PRA', 'Contract-rate project'), ($2, 'PRB', 'Other project')`, [P, P2]);
    for (const k of ['manager', 'procurement', 'finance', 'consultant', 'client']) {
      await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P, U[k]]);
      await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P2, U[k]]);
    }
    await db.query(`insert into project_members (project_id, user_id) values ($1, $2)`, [P2, U.outsider]);
    await db.query(`insert into stores (id, project_id, name) values ($1, $2, 'Store A'), ($3, $4, 'Store B')`, [S, P, S2, P2]);
  });
  const CEM = (await one(`select s.id from material_specs s join materials m on m.id = s.material_id where m.name = 'Cement' limit 1`)).id;
  const SUP = uuid();
  await as(U.procurement, () => db.query(`insert into suppliers (id, name, tin) values ($1, 'Import Trading PLC', '0011223344')`, [SUP]));

  // ---------------------------------------------------------------------------
  console.log('\nCompany rate');
  const RC = uuid();
  await as(U.procurement, () => rpc('save_fx_rate', { op_id: uuid(), id: RC, quote_currency: 'USD', rate: 120, effective_date: day(-10), source: 'nbe' }));
  await as(U.finance, () => rpc('fx_rate_action', { op_id: uuid(), id: RC, action: 'approve' }));
  ok(near((await one(`select (app.fx_rate_for('ETB','USD', current_date)).rate r`)).r, 120), 'company USD rate 120 approved');
  await expectError(as(U.procurement, () => rpc('save_fx_rate', { quote_currency: 'USD', rate: 121, effective_date: day(-10) })),
    /already exists for the company/, 'a second company USD rate on the same date is refused');

  // ---------------------------------------------------------------------------
  console.log('\nProject rate');
  const RP = uuid();
  await as(U.procurement, () => rpc('save_fx_rate', { op_id: uuid(), id: RP, project_id: P, quote_currency: 'usd', rate: 100,
    effective_date: day(-30), source: 'contract', source_ref: 'Contract clause 14.3' }));
  const rp = await one(`select status, project_id, base_currency from fx_rates where id = $1`, [RP]);
  ok(rp.status === 'pending' && rp.project_id === P && rp.base_currency === 'ETB', 'project rate saved as pending, in the project currency');
  ok(near((await one(`select (app.fx_rate_for('ETB','USD', current_date, $1)).rate r`, [P])).r, 120), 'pending project rate is not used (company rate still applies)');
  await expectError(as(U.procurement, () => rpc('fx_rate_action', { id: RP, action: 'approve' })), /not allowed|other than/, 'procurement (entered it) cannot approve the project rate');
  await expectError(as(U.finance, () => rpc('fx_rate_action', { id: RP, action: 'reject' })), /reason/, 'rejecting a project rate needs a reason');
  await expectError(as(U.outsider, () => rpc('fx_rate_action', { id: RP, action: 'approve' })), /not found/, 'a non-member cannot approve the project rate');
  await expectError(as(U.outsider, () => rpc('save_fx_rate', { project_id: P, quote_currency: 'EUR', rate: 130 })), /not assigned/, 'a non-member cannot enter a project rate');
  await expectError(as(U.procurement, () => rpc('save_fx_rate', { project_id: P, base_currency: 'USD', quote_currency: 'EUR', rate: 1.1 })),
    /project currency/, 'a project rate must be against the project currency');
  await expectError(as(U.procurement, () => rpc('save_fx_rate', { project_id: P, quote_currency: 'USD', rate: 101, effective_date: day(-30) })),
    /already exists for this project/, 'a second live project rate on the same date is refused');
  await as(U.finance, () => rpc('fx_rate_action', { op_id: uuid(), id: RP, action: 'approve' }));
  ok((await one(`select status, approved_by from fx_rates where id = $1`, [RP])).approved_by === U.finance, 'approved by a different person');
  ok(near((await one(`select (app.fx_rate_for('ETB','USD', current_date, $1)).rate r`, [P])).r, 100), 'approved project rate overrides the newer company rate');
  ok(near((await one(`select (app.fx_rate_for('ETB','USD', current_date, $1)).rate r`, [P2])).r, 120), 'other project still uses the company rate');
  ok(near((await one(`select (app.fx_rate_for('ETB','USD', current_date)).rate r`)).r, 120), 'company lookup ignores project rates');
  ok((await one(`select (app.fx_rate_for('ETB','USD', $2::date, $1)).id x`, [P, day(-40)])).x === null, 'before the project rate date (and any company rate) there is no rate');
  const fp = (await as(U.procurement, () => one(`select public.fx_rate_for_project($1, 'USD') r`, [P]))).r;
  ok(fp && near(fp.rate, 100) && fp.project_id === P, 'fx_rate_for_project gives the project rate to the forms');
  await expectError(as(U.outsider, () => one(`select public.fx_rate_for_project($1, 'USD') r`, [P])), /not assigned/, 'non-member cannot look up the project rate');

  // ---------------------------------------------------------------------------
  console.log('\nPurchase orders use the project rate');
  const PO = uuid(), L1 = uuid();
  await as(U.procurement, () => rpc('save_po', { op_id: uuid(), id: PO, project_id: P, number: 'PRA-PO-D001-0001', supplier_id: SUP,
    delivery_store_id: S, order_date: day(-1), lines: [{ id: L1, material_spec_id: CEM, qty: 10, unit_price: 1 }] }));
  const set = await as(U.procurement, () => rpc('set_po_currency', { op_id: uuid(), po_id: PO, currency: 'USD', lines: [{ po_line_id: L1, orig_unit_price: 10 }] }));
  ok(near(set.fx_rate, 100) && set.fx_rate_id === RP, 'PO of the project takes the approved project rate (100)');
  ok(near((await one(`select unit_price from po_line_prices where po_line_id = $1`, [L1])).unit_price, 1000), 'USD 10 → ETB 1,000 at the project rate');
  const chk = (await as(U.manager, () => one(`select public.po_fx_check($1) r`, [PO]))).r;
  ok(near(chk.latest_rate, 100) && chk.latest_rate_project === true, 'rate check before approval shows the project rate');

  const PO2 = uuid(), L2 = uuid();
  await as(U.procurement, () => rpc('save_po', { op_id: uuid(), id: PO2, project_id: P2, number: 'PRB-PO-D001-0001', supplier_id: SUP,
    delivery_store_id: S2, order_date: day(-1), lines: [{ id: L2, material_spec_id: CEM, qty: 10, unit_price: 1 }] }));
  const set2 = await as(U.procurement, () => rpc('set_po_currency', { op_id: uuid(), po_id: PO2, currency: 'USD', lines: [{ po_line_id: L2, orig_unit_price: 10 }] }));
  ok(near(set2.fx_rate, 120) && set2.fx_rate_id === RC, 'PO of the other project uses the company rate (120)');

  // A PO keeps its rate once approved, even when a newer project rate is approved.
  await as(U.procurement, () => rpc('po_action', { op_id: uuid(), po_id: PO, action: 'submit' }));
  await as(U.manager, () => rpc('po_action', { op_id: uuid(), po_id: PO, action: 'approve' }));
  const RP2 = uuid();
  await as(U.finance, () => rpc('save_fx_rate', { id: RP2, project_id: P, quote_currency: 'USD', rate: 105, effective_date: day(0), source: 'contract' }));
  await expectError(as(U.finance, () => rpc('fx_rate_action', { id: RP2, action: 'approve' })), /other than/, 'finance cannot approve their own project rate');
  await as(U.finance2, async () => {
    await expectError(rpc('fx_rate_action', { id: RP2, action: 'approve' }), /not found/, 'finance user not on the project cannot approve it');
  });
  await as(U.manager, () => rpc('fx_rate_action', { id: RP2, action: 'approve' }));
  ok(near((await one(`select (app.fx_rate_for('ETB','USD', current_date, $1)).rate r`, [P])).r, 105), 'newer project rate now in use for the project');
  ok(near((await one(`select fx_rate from purchase_orders where id = $1`, [PO])).fx_rate, 100), 'the approved PO keeps its rate');

  // Quotation of the project.
  const RFQ = uuid(), RL = uuid(), Q = uuid(), QL = uuid();
  await as(U.procurement, () => rpc('save_rfq', { op_id: uuid(), id: RFQ, project_id: P, number: 'PRA-RFQ-D001-0001', title: 'Imported cement',
    required_by: day(10), delivery_store_id: S, send: true, lines: [{ id: RL, material_spec_id: CEM, qty: 10 }],
    suppliers: [{ id: uuid(), supplier_id: SUP, sent_via: 'email' }] }));
  await as(U.procurement, () => rpc('record_quotation', { op_id: uuid(), id: Q, rfq_id: RFQ, supplier_id: SUP, number: 'PRA-QT-D001-0001',
    quote_date: day(0), lines: [{ id: QL, rfq_line_id: RL, unit_price: 1, transport_cost: 0 }] }));
  await as(U.procurement, () => rpc('set_quotation_currency', { quotation_id: Q, currency: 'USD', lines: [{ quotation_line_id: QL, orig_unit_price: 10 }] }));
  ok(near((await one(`select unit_price from quotation_line_prices where quotation_line_id = $1`, [QL])).unit_price, 1050), 'quotation of the project uses the project rate (10 → 1,050)');

  // ---------------------------------------------------------------------------
  console.log('\nWho can read project rates');
  ok((await as(U.procurement, () => all(`select 1 from fx_rates where project_id = $1`, [P]))).length === 2, 'a project member sees the project rates');
  ok((await as(U.outsider, () => all(`select 1 from fx_rates where project_id = $1`, [P]))).length === 0, 'a non-member cannot read the project rates');
  ok((await as(U.outsider, () => all(`select 1 from fx_rates where project_id is null`))).length === 1, 'a non-member still reads company rates');
  ok((await as(U.consultant, () => all(`select 1 from fx_rates`))).length === 0, 'external consultant on the project sees no rates');
  ok((await as(U.client, () => all(`select 1 from fx_rates`))).length === 0, 'client sees no rates');
  await expectError(as(U.procurement, () => db.query(`insert into fx_rates (base_currency, quote_currency, rate, effective_date, project_id) values ('ETB', 'GBP', 150, current_date, $1)`, [P])),
    /permission denied|row-level security/, 'no direct writes to fx_rates');

  await db.exec('set role anon');
  await expectError(db.query(`select public.fx_rate_for_project($1, 'USD')`, [P]), /permission denied/, 'anonymous cannot call fx_rate_for_project');
  await db.exec('reset role');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });

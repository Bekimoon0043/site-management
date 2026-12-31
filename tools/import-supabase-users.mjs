#!/usr/bin/env node
// Imports logins exported from hosted Supabase (supabase/export-for-neon.sql) into the API server's database
// (Neon). Run it AFTER the API has booted once against that database (so the auth schema and all migrations
// exist) and BEFORE loading the public-schema data (docs/DEPLOY-NEON-RAILWAY.md, "Data migration").
//
//   DATABASE_URL=postgres://...  node tools/import-supabase-users.mjs <export.json> [--dry-run] [--no-mfa]
//                                                                   [--mfa-table=auth.mfa_factors]
//
//   --dry-run   Everything runs inside one transaction that is ROLLED BACK at the end: constraints, unique
//               e-mails and triggers are all exercised, nothing is kept. Without DATABASE_URL, --dry-run
//               only validates the file.
//   --no-mfa    Do not import TOTP factors (users re-enrol their authenticator).
//
// * Password hashes are kept exactly as exported (bcrypt $2a$/$2b$); the server verifies bcrypt as well as
//   its own scrypt format, so people keep their passwords. Nothing is re-hashed and no password is printed.
// * Upsert by id: re-running is safe. A login whose e-mail/phone already belongs to a DIFFERENT id in the
//   target (e.g. an admin you created by hand) stops the import; resolve it first (delete one of the two).
// * Only columns that exist in the target table are written, so this keeps working while the server's
//   auth schema grows (e.g. banned vs banned_until, email_confirmed_at).
// * All SQL is parameterised. The export file holds password hashes and TOTP seeds: keep it outside the repo
//   and delete it after the import has been verified.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--') && !a.includes('=')));
const opt = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const file = args.find((a) => !a.startsWith('--'));
const DRY = flags.has('--dry-run');
const NO_MFA = flags.has('--no-mfa');
const MFA_TABLE = opt('mfa-table') ?? 'auth.mfa_factors';
const known = new Set(['--dry-run', '--no-mfa']);
for (const f of flags) if (!known.has(f)) fail(`Unknown option ${f}`);
if (!file) fail('Usage: node tools/import-supabase-users.mjs <export.json> [--dry-run] [--no-mfa] [--mfa-table=schema.table]');
if (!/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/.test(MFA_TABLE)) fail('--mfa-table must look like schema.table');

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 1. Read and validate the export
// ---------------------------------------------------------------------------
let doc;
try {
  const text = readFileSync(file, 'utf8').trim();
  doc = JSON.parse(text);
  // psql -At output is the bare document; the dashboard sometimes wraps it as [{"export": {...}}].
  if (Array.isArray(doc) && doc.length === 1 && doc[0]?.export) doc = doc[0].export;
  if (doc?.export && !doc.users) doc = doc.export;
} catch (e) {
  fail(`Cannot read ${file} as JSON: ${e.message}`);
}
if (doc?.format !== 'sm-supabase-auth-export' || !Array.isArray(doc.users)) {
  fail('This is not an export from supabase/export-for-neon.sql (missing format/users).');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BCRYPT = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
const problems = [];
let noPassword = 0;
const seen = new Map();
for (const [i, u] of doc.users.entries()) {
  if (!UUID.test(u.id ?? '')) problems.push(`users[${i}]: invalid id`);
  if (!u.email && !u.phone) problems.push(`users[${i}] (${u.id}): no e-mail or phone`);
  if (u.encrypted_password == null || u.encrypted_password === '') noPassword++;
  else if (!BCRYPT.test(u.encrypted_password)) problems.push(`users[${i}] (${u.id}): password hash is not bcrypt`);
  for (const k of [u.email?.toLowerCase(), u.phone].filter(Boolean)) {
    if (seen.has(k)) problems.push(`users[${i}] (${u.id}): duplicate e-mail/phone also used by ${seen.get(k)}`);
    seen.set(k, u.id);
  }
}
const userIds = new Set(doc.users.map((u) => u.id));
const factors = NO_MFA ? [] : (doc.mfa_factors ?? []).filter((f) => f.factor_type === 'totp' && f.status === 'verified');
for (const [i, f] of factors.entries()) {
  if (!UUID.test(f.id ?? '') || !userIds.has(f.user_id)) problems.push(`mfa_factors[${i}]: bad id or unknown user`);
  if (!f.secret) problems.push(`mfa_factors[${i}]: no secret`);
}
console.log(`Export from ${doc.exported_at ?? 'unknown time'}: ${doc.users.length} users ` +
  `(${noPassword} without a password), ${factors.length} verified TOTP factors${NO_MFA ? ' (skipped: --no-mfa)' : ''}.`);
if (problems.length) fail(`File problems:\n  - ${problems.join('\n  - ')}`);

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  if (DRY) {
    console.log('Dry run without DATABASE_URL: file is valid; nothing was sent anywhere.');
    process.exit(0);
  }
  fail('DATABASE_URL is not set (use the Neon connection string, sslmode=require).');
}

// ---------------------------------------------------------------------------
// 2. Connect (pg from the repo root or from local-server/node_modules)
// ---------------------------------------------------------------------------
async function loadPg() {
  try {
    return (await import('pg')).default;
  } catch {
    const here = dirname(fileURLToPath(import.meta.url));
    try {
      return createRequire(join(here, '..', 'local-server', 'package.json'))('pg');
    } catch {
      fail('The "pg" package is not installed. Run `npm install` in local-server/ (or `npm i -D pg` at the repo root).');
    }
  }
}
const pg = await loadPg();
const client = new pg.Client({ connectionString: DATABASE_URL });
await client.connect();

const q = (id) => `"${id.replace(/"/g, '""')}"`;
async function columnsOf(schema, table) {
  const r = await client.query(
    'select column_name from information_schema.columns where table_schema = $1 and table_name = $2', [schema, table]);
  return new Set(r.rows.map((x) => x.column_name));
}

// Upsert rows into schema.table writing only the columns that exist there. `row` maps column -> value.
async function upsert(schema, table, cols, row, conflict = 'id') {
  const names = Object.keys(row).filter((c) => cols.has(c) && row[c] !== undefined);
  const values = names.map((c) => row[c]);
  const updates = names.filter((c) => c !== conflict);
  const sql = `insert into ${q(schema)}.${q(table)} (${names.map(q).join(', ')})
    values (${names.map((_, i) => `$${i + 1}`).join(', ')})
    on conflict (${q(conflict)}) do ${updates.length ? `update set ${updates.map((c) => `${q(c)} = excluded.${q(c)}`).join(', ')}` : 'nothing'}
    returning (xmax = 0) as inserted`;
  const r = await client.query(sql, values);
  return r.rows[0]?.inserted ?? false;
}

let exitCode = 0;
try {
  await client.query('begin');

  const userCols = await columnsOf('auth', 'users');
  if (!userCols.size) throw new Error('auth.users does not exist in the target. Start the API once against this database first.');
  for (const c of ['id', 'email', 'encrypted_password']) if (!userCols.has(c)) throw new Error(`auth.users has no "${c}" column`);

  // Logins whose e-mail/phone is already taken by a different id.
  const clash = await client.query(
    `select u.id, coalesce(u.email, u.phone) as login, x.id as export_id
       from auth.users u
       join jsonb_to_recordset($1::jsonb) as x(id uuid, email text, phone text)
         on (lower(u.email) = lower(x.email) or (u.phone is not null and u.phone = x.phone)) and u.id <> x.id`,
    [JSON.stringify(doc.users.map((u) => ({ id: u.id, email: u.email ?? null, phone: u.phone ?? null })))]);
  if (clash.rows.length) {
    throw new Error(`These logins already exist with a different id in the target:\n` +
      clash.rows.map((r) => `  - ${r.login} (target ${r.id}, export ${r.export_id})`).join('\n') +
      `\nDelete the target account (or the export entry) and run again.`);
  }

  const now = Date.now();
  let inserted = 0, updated = 0;
  for (const u of doc.users) {
    const bannedNow = !!u.banned_until && Date.parse(u.banned_until) > now;
    const row = {
      id: u.id,
      email: u.email ?? null,
      phone: u.phone ?? null,
      encrypted_password: u.encrypted_password || null,
      raw_user_meta_data: JSON.stringify(u.raw_user_meta_data ?? {}),
      raw_app_meta_data: JSON.stringify(u.raw_app_meta_data ?? {}),
      email_confirmed_at: u.email_confirmed_at ?? null,
      phone_confirmed_at: u.phone_confirmed_at ?? null,
      banned: bannedNow,
      banned_until: u.banned_until ?? null,
      created_at: u.created_at ?? null,
      updated_at: u.updated_at ?? u.created_at ?? null,
    };
    for (const k of ['created_at', 'updated_at']) if (row[k] == null) row[k] = undefined; // let defaults apply
    (await upsert('auth', 'users', userCols, row)) ? inserted++ : updated++;
  }
  console.log(`auth.users: ${inserted} inserted, ${updated} updated.`);

  if (factors.length) {
    const [schema, table] = MFA_TABLE.split('.');
    const mfaCols = await columnsOf(schema, table);
    if (!mfaCols.size) {
      console.warn(`WARNING: ${MFA_TABLE} does not exist in the target; ${factors.length} TOTP factors NOT imported. ` +
        'Those users must re-enrol MFA (or rerun with --mfa-table=... once the server has the table).');
    } else {
      let n = 0;
      for (const f of factors) {
        await upsert(schema, table, mfaCols, {
          id: f.id, user_id: f.user_id, friendly_name: f.friendly_name ?? null, factor_type: f.factor_type,
          status: f.status, secret: f.secret, created_at: f.created_at ?? undefined, updated_at: f.updated_at ?? undefined,
        });
        n++;
      }
      console.log(`${MFA_TABLE}: ${n} TOTP factors upserted.`);
    }
  }

  // Profiles are created by the on_auth_user_created trigger for NEW ids; report the result.
  const prof = await client.query('select count(*)::int as n from public.profiles where id = any($1::uuid[])', [[...userIds]])
    .catch(() => ({ rows: [{ n: 'n/a' }] }));
  console.log(`public.profiles rows for imported ids: ${prof.rows[0].n} (the pg_dump step replaces them with the real profiles).`);

  if (DRY) {
    await client.query('rollback');
    console.log('DRY RUN: rolled back, nothing was changed.');
  } else {
    await client.query('commit');
    console.log('Committed. Users sign in with their existing passwords; existing sessions are not carried over.');
  }
} catch (e) {
  await client.query('rollback').catch(() => {});
  console.error(`Import failed, nothing was changed: ${e.message}`);
  exitCode = 1;
} finally {
  await client.end();
}
process.exit(exitCode);

#!/usr/bin/env node
// Create (or reset) the first administrator on a fresh Neon database, using the API server's own
// password hashing. Everything comes from the environment, never argv (so it stays out of shell history):
//
//   DATABASE_URL     Neon connection string (pooled is fine)
//   ADMIN_EMAIL      the administrator's e-mail
//   ADMIN_PASSWORD   at least 14 characters
//   ADMIN_NAME       optional full name
//
// npm script:  npm run create-admin   (loads .env.local / .env.api.local)
// Run it after the API has started once (the schema must exist).
import { initDb, db } from '../local-server/lib/db.mjs';
import { createAuthUser } from '../local-server/lib/auth.mjs';
import { hashPassword } from '../local-server/lib/passwords.mjs';

const fail = (m) => { console.error(m); process.exit(1); };
if (process.argv.length > 2) fail('Pass nothing on the command line; use the environment variables described in this file.');
const url = (process.env.DATABASE_URL ?? '').trim();
const email = (process.env.ADMIN_EMAIL ?? '').trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD ?? '';
const name = (process.env.ADMIN_NAME ?? '').trim() || 'System Administrator';
if (!url) fail('DATABASE_URL is not set.');
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail('ADMIN_EMAIL is missing or not an e-mail address.');
if (password.length < 14) fail('ADMIN_PASSWORD must be at least 14 characters.');

await initDb({ databaseUrl: url });
const ready = (await db.query(`select to_regclass('public.profiles') is not null as ok`)).rows[0]?.ok;
if (!ready) fail('The schema is not there yet: start the API once against this database first.');

const existing = (await db.query('select id from auth.users where lower(email) = $1', [email])).rows[0];
let id = existing?.id;
if (id) {
  await db.query(`update auth.users set encrypted_password = $2, raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"admin"}'::jsonb where id = $1`,
    [id, hashPassword(password)]);
  console.log('Existing account found: password reset and made administrator.');
} else {
  id = await createAuthUser({ email, password, full_name: name, role: 'admin' });
  console.log('Administrator created.');
}
await db.query(`update public.profiles set role = 'admin', is_active = true, full_name = coalesce(nullif(full_name, ''), $2) where id = $1`, [id, name]);
const p = (await db.query('select email, role, is_active from public.profiles where id = $1', [id])).rows[0];
console.log(`  ${p?.email} · role ${p?.role} · active ${p?.is_active}`);
process.exit(0);

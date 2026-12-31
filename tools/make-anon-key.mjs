#!/usr/bin/env node
// Prints the public "anon" API key (an HS256 JWT) for the API server, signed with SM_JWT_SECRET.
//
//   SM_JWT_SECRET=... node tools/make-anon-key.mjs          (bash)
//   $env:SM_JWT_SECRET='...'; node tools/make-anon-key.mjs  (PowerShell)
//
// The secret is read from the environment ONLY (never from argv, which leaks into shell history and the
// process list). The output is the anon key alone, so it can be piped/copied into VITE_SUPABASE_ANON_KEY and
// EXPO_PUBLIC_SUPABASE_ANON_KEY. The anon key is public by design (it ships in the web bundle and the app);
// SM_JWT_SECRET is not — anyone holding it can mint admin/service tokens.
//
// Claims match ANON_KEY in local-server/server.mjs: { iss: 'supabase-local', role: 'anon', iat, exp } with the
// same fixed iat/exp, so the key is stable for a given secret. Rotating SM_JWT_SECRET invalidates it.
import { createHmac } from 'node:crypto';

const secret = (process.env.SM_JWT_SECRET ?? '').trim();
if (!secret) {
  console.error('SM_JWT_SECRET is not set. Set it in the environment (not as an argument) and run again.');
  process.exit(1);
}
if (secret.length < 32) {
  console.error('SM_JWT_SECRET must be at least 32 characters. Generate one with:');
  console.error("  node -e \"console.log(require('crypto').randomBytes(48).toString('base64url'))\"");
  process.exit(1);
}
if (process.argv.length > 2) {
  console.error('This tool takes no arguments; the secret is read from SM_JWT_SECRET only.');
  process.exit(1);
}

const b64url = (s) => Buffer.from(s).toString('base64url');
const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
const body = b64url(JSON.stringify({ iss: 'supabase-local', role: 'anon', iat: 1761696000, exp: 2077056000 }));
const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
process.stdout.write(`${head}.${body}.${sig}\n`);

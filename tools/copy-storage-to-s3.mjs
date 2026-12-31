#!/usr/bin/env node
// ONE-OFF MIGRATION TOOL — THE OWNER RUNS THIS, on their own machine, at cut-over time.
//
// Copies every file in hosted Supabase Storage to the S3-compatible bucket the API uses (Neon object storage),
// keeping the same object keys:  <supabase bucket>/<path inside the bucket>   e.g. attachments/<project>/<file>.pdf
//
// All credentials come from the ENVIRONMENT of the shell you run it in (never argv, never a file in the repo):
//   SUPABASE_URL          https://<ref>.supabase.co
//   SUPABASE_SERVICE_KEY  the service_role / secret key (Supabase → Project Settings → API). Full access to your
//                         Supabase project: paste it only into your own terminal, never commit it, and rotate it
//                         (or delete the Supabase project) after the move.
//   S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_REGION   same values as the Railway api service
//   DATABASE_URL          only with --register-objects
//
//   node tools/copy-storage-to-s3.mjs --dry-run                 list what would be copied
//   node tools/copy-storage-to-s3.mjs                           copy (skips keys that already exist in S3)
//   node tools/copy-storage-to-s3.mjs --overwrite               copy everything again
//   node tools/copy-storage-to-s3.mjs --buckets=attachments     only these Supabase buckets (comma separated)
//   node tools/copy-storage-to-s3.mjs --register-objects        also add (bucket_id, name) rows to storage.objects
//                                                               in DATABASE_URL, for servers that check them
//
// Read-only on the Supabase side. Uses only Node built-ins (fetch + crypto, AWS Signature V4, path-style URLs).
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createS3Client } from '../local-server/lib/s3.mjs';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const opt = (n) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const DRY = has('--dry-run');
const OVERWRITE = has('--overwrite');
const REGISTER = has('--register-objects');
const ONLY = opt('buckets')?.split(',').map((s) => s.trim()).filter(Boolean);
for (const a of args) {
  if (!['--dry-run', '--overwrite', '--register-objects'].includes(a) && !a.startsWith('--buckets=')) fail(`Unknown argument ${a}`);
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}
const env = (k, required = true) => {
  const v = process.env[k]?.trim();
  if (!v && required) fail(`${k} is not set (set it in this shell's environment; see the header of this script).`);
  return v;
};

const SB = env('SUPABASE_URL').replace(/\/+$/, '');
const SB_KEY = env('SUPABASE_SERVICE_KEY');
const S3 = {
  endpoint: env('S3_ENDPOINT', !DRY)?.replace(/\/+$/, ''),
  bucket: env('S3_BUCKET', !DRY),
  key: env('S3_ACCESS_KEY_ID', !DRY),
  secret: env('S3_SECRET_ACCESS_KEY', !DRY),
  region: env('S3_REGION', false) || 'us-east-1',
};

// ---------------------------------------------------------------------------
// Supabase Storage (REST)
// ---------------------------------------------------------------------------
const sbHeaders = { Authorization: `Bearer ${SB_KEY}`, apikey: SB_KEY };
const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

async function sb(path, init = {}) {
  const r = await fetch(`${SB}/storage/v1${path}`, { ...init, headers: { ...sbHeaders, ...(init.headers ?? {}) } });
  if (!r.ok) throw new Error(`Supabase ${init.method ?? 'GET'} ${path}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r;
}

// Recursively list every object in a bucket. Folders come back with id === null.
async function* listObjects(bucket, prefix = '') {
  const limit = 1000;
  for (let offset = 0; ; offset += limit) {
    const r = await sb(`/object/list/${encodeURIComponent(bucket)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix, limit, offset, sortBy: { column: 'name', order: 'asc' } }),
    });
    const items = await r.json();
    for (const it of items) {
      const full = prefix ? `${prefix}/${it.name}` : it.name;
      if (it.id === null) yield* listObjects(bucket, full);
      else yield { path: full, size: it.metadata?.size ?? null, type: it.metadata?.mimetype ?? 'application/octet-stream' };
    }
    if (items.length < limit) return;
  }
}

// ---------------------------------------------------------------------------
// S3 (Signature V4, path-style) — the same client the API uses (local-server/lib/s3.mjs)
// ---------------------------------------------------------------------------
const s3client = DRY ? null : createS3Client({ endpoint: S3.endpoint, bucket: S3.bucket, accessKeyId: S3.key, secretAccessKey: S3.secret, region: S3.region });
const s3 = (method, key, body = Buffer.alloc(0), contentType) => s3client.request(method, key, { body, contentType });

// ---------------------------------------------------------------------------
// Optional: register objects in storage.objects
// ---------------------------------------------------------------------------
let pgClient = null;
if (REGISTER && !DRY) {
  const DATABASE_URL = env('DATABASE_URL');
  let pg;
  try { pg = (await import('pg')).default; } catch {
    try { pg = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', 'local-server', 'package.json'))('pg'); } catch {
      fail('--register-objects needs the "pg" package (npm install in local-server/).');
    }
  }
  pgClient = new pg.Client({ connectionString: DATABASE_URL });
  await pgClient.connect();
}

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------
const buckets = (await (await sb('/bucket')).json()).map((b) => b.id).filter((id) => !ONLY || ONLY.includes(id));
console.log(`Supabase buckets: ${buckets.join(', ') || '(none)'}${DRY ? '  [dry run]' : ''}`);
let copied = 0, skipped = 0, failed = 0, bytes = 0;

for (const bucket of buckets) {
  for await (const obj of listObjects(bucket)) {
    const key = `${bucket}/${obj.path}`;
    if (DRY) {
      console.log(`would copy ${key} (${obj.size ?? '?'} bytes)`);
      copied++;
      bytes += obj.size ?? 0;
      continue;
    }
    try {
      if (!OVERWRITE) {
        const head = await s3('HEAD', key);
        if (head.ok) { skipped++; continue; }
        if (head.status !== 404) throw new Error(`S3 HEAD ${key}: HTTP ${head.status} (if the store does not support HEAD, rerun with --overwrite)`);
      }
      const data = Buffer.from(await (await sb(`/object/${encodeURIComponent(bucket)}/${encPath(obj.path)}`)).arrayBuffer());
      const put = await s3('PUT', key, data, obj.type);
      if (!put.ok) throw new Error(`S3 PUT ${key}: HTTP ${put.status} ${(await put.text()).slice(0, 200)}`);
      if (pgClient) {
        await pgClient.query(
          `insert into storage.objects (bucket_id, name) select $1, $2
           where not exists (select 1 from storage.objects where bucket_id = $1 and name = $2)`, [bucket, obj.path]);
      }
      copied++;
      bytes += data.length;
      if (copied % 50 === 0) console.log(`... ${copied} copied`);
    } catch (e) {
      failed++;
      console.error(`FAILED ${key}: ${e.message}`);
    }
  }
}
await pgClient?.end();
console.log(`${DRY ? 'Would copy' : 'Copied'} ${copied} objects (${(bytes / 1048576).toFixed(1)} MiB), skipped ${skipped} already present, ${failed} failed.`);
if (failed) {
  console.error('Some objects failed: fix the cause and run again (already-copied keys are skipped).');
  process.exit(1);
}

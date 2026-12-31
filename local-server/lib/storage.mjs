// /storage/v1 — private buckets, HMAC-signed download URLs (the supabase-js storage subset the apps use:
// upload, createSignedUrl, createSignedUrls; downloads go through the signed URL).
//
// Backends (chosen in configureStorage):
//   S3 — when S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY are set (production: Railway's
//        disk is ephemeral). Objects live in S3_BUCKET under the key "<bucket>/<path>", the same keys
//        tools/copy-storage-to-s3.mjs writes. lib/s3.mjs signs the requests (SigV4, path-style).
//   filesystem — SM_STORAGE_DIR/<bucket>/<path> (development).
//
// Downloads: the signed URL points at THIS server (GET /object/sign/<bucket>/<path>?token=…), which checks the
// token and streams the object from the backend. We do not redirect to an S3 presigned URL because
//   * authorization, expiry and the response headers (Content-Type from our allow-list, Content-Disposition,
//     nosniff, CSP) stay in one place — an S3 presigned URL would serve whatever Content-Type was stored;
//   * the browser never talks to the object store, so the bucket needs no CORS rules and the web CSP no extra
//     connect-src (downloadFile()/copyFileToDrawing() fetch() the URL);
//   * the branch-wide Neon storage keys never sign anything a client holds.
// Cost: each download passes Neon → Railway → client, so Railway egress is paid as well as Neon's (Neon counts
// the object-store read either way). Photos are compressed client-side; drawings are the big ones.
//
// Hardening: only known buckets; object paths with empty, "." or ".." segments, backslashes, NUL/control
// characters are refused before authorization; authorization runs on the exact path that is stored; the
// filesystem backend also checks the resolved path stays under the bucket folder; expiresIn is an integer
// clamped to 1..86400 s; token signatures are compared in constant time; uploads are capped (SM_UPLOAD_MAX_MB,
// default 50 → 413) and limited to an extension allow-list (415); only images and PDF are served inline,
// everything else as an attachment, always with X-Content-Type-Options: nosniff. HTML/SVG are never accepted.
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync } from 'node:fs';
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { asUser, db } from './db.mjs';
import { HttpError, bearerClaims, readBody, readJson, send } from './http.mjs';
import { hmac } from './jwt.mjs';
import { createS3Client, s3ConfigFromEnv } from './s3.mjs';

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

/** Buckets created by the migrations (insert into storage.buckets … 'attachments'). */
export const BUCKETS = Object.freeze(['attachments']);

// Extension → [served Content-Type, inline?]. What the apps upload: photos (jpg/png/webp/heic), PDFs,
// design files (contract-design DESIGN_FILE_EXTENSIONS: dwg dxf ifc rvt nwd skp xlsx xls docx doc zip),
// schedule sources (xml xer mpp csv), short site videos (mp4). Never html/htm/svg/js.
export const FILE_TYPES = Object.freeze({
  jpg: ['image/jpeg', true], jpeg: ['image/jpeg', true], png: ['image/png', true], webp: ['image/webp', true],
  heic: ['image/heic', true], heif: ['image/heif', true], pdf: ['application/pdf', true],
  dwg: ['application/acad', false], dxf: ['application/dxf', false], ifc: ['application/x-step', false],
  rvt: ['application/octet-stream', false], nwd: ['application/octet-stream', false], skp: ['application/octet-stream', false],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', false], xls: ['application/vnd.ms-excel', false],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', false], doc: ['application/msword', false],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation', false],
  zip: ['application/zip', false], csv: ['text/csv', false], xml: ['application/xml', false],
  xer: ['application/octet-stream', false], mpp: ['application/vnd.ms-project', false], mp4: ['video/mp4', false],
});

const MAX_PATH = 1024;
const MAX_EXPIRES = 86400;
const MULTIPART_SLACK = 64 * 1024;   // multipart framing + small form fields on top of the file itself

const settings = {
  root: null,
  backend: null,
  maxUploadBytes: 50 * 1024 * 1024,
  authorize: null,       // (claims, path) => Promise<boolean>; default: app.storage_path_visible as the user
};

const uploadLimitFromEnv = (env = process.env) => {
  const raw = (env.SM_UPLOAD_MAX_MB ?? '').trim();
  if (!raw) return 50 * 1024 * 1024;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 1024) throw new Error('SM_UPLOAD_MAX_MB must be a number between 0 and 1024');
  return Math.floor(n * 1024 * 1024);
};

/**
 * opts: { root, s3 (client from lib/s3.mjs createS3Client, or null), maxUploadBytes, authorize, env }.
 * Without opts.s3, S3 is used when the S3_* environment variables are set; otherwise the filesystem under root.
 */
export const configureStorage = (opts = {}) => {
  const env = opts.env ?? process.env;
  if (opts.root !== undefined) settings.root = opts.root ? resolve(opts.root) : null;
  settings.maxUploadBytes = opts.maxUploadBytes ?? uploadLimitFromEnv(env);
  if (opts.authorize !== undefined) settings.authorize = opts.authorize;
  let s3 = opts.s3;
  if (s3 === undefined) {
    const cfg = s3ConfigFromEnv(env);
    s3 = cfg ? createS3Client(cfg) : null;
  }
  settings.backend = s3 ? s3Backend(s3) : fsBackend();
  if (!s3 && settings.root) mkdirSync(settings.root, { recursive: true });
  return { backend: settings.backend.kind, maxUploadBytes: settings.maxUploadBytes };
};
export const storageBackendKind = () => settings.backend?.kind ?? null;

/** 400 unless `p` is a clean relative object path: no empty/./.. segments, no backslash, NUL or control chars. */
export function validObjectPath(p) {
  if (typeof p !== 'string' || !p || p.length > MAX_PATH) throw new HttpError(400, 'Invalid object path');
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(p)) throw new HttpError(400, 'Invalid object path');
  for (const seg of p.split('/')) if (seg === '' || seg === '.' || seg === '..') throw new HttpError(400, 'Invalid object path');
  return p;
}
const validBucket = (b) => {
  if (!BUCKETS.includes(b)) throw new HttpError(400, 'Bucket not found', { error: 'Bucket not found', statusCode: '404' });
  return b;
};
const decode = (s) => {
  try { return decodeURIComponent(s); } catch { throw new HttpError(400, 'Invalid object path'); }
};
const extOf = (p) => (/\.([a-z0-9]{1,10})$/i.exec(p)?.[1] ?? '').toLowerCase();
export function fileTypeOf(p) {
  const t = FILE_TYPES[extOf(p)];
  if (!t) throw new HttpError(415, `File type not allowed (.${extOf(p) || '?'}); allowed: ${Object.keys(FILE_TYPES).join(', ')}`, { code: 'unsupported_file_type' });
  return { contentType: t[0], inline: t[1] };
}

/** Integer seconds in 1..86400 (default 3600); 400 for a non-number. */
export function clampExpires(v) {
  if (v === undefined || v === null || v === '') return 3600;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new HttpError(400, 'expiresIn must be a number of seconds');
  return Math.min(MAX_EXPIRES, Math.max(1, Math.floor(n)));
}

const signPath = (key, exp) => hmac(`${key}:${exp}`);
const sameSig = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

// ---------------------------------------------------------------------------
// Backends: exists(bucket, p) · put(bucket, p, buf, contentType) · open(bucket, p) → { stream, size } | null
// ---------------------------------------------------------------------------

function fsBackend() {
  const file = (bucket, p) => {
    if (!settings.root) throw new Error('storage root not configured');
    const bucketRoot = resolve(settings.root, bucket);
    const full = resolve(bucketRoot, ...p.split('/'));
    if (!full.startsWith(bucketRoot + sep)) throw new HttpError(400, 'Invalid object path');
    return full;
  };
  return {
    kind: 'filesystem',
    async exists(bucket, p) { return existsSync(file(bucket, p)); },
    async put(bucket, p, buf) {
      const f = file(bucket, p);
      await mkdir(dirname(f), { recursive: true });
      await writeFile(f, buf);
    },
    async open(bucket, p) {
      const f = file(bucket, p);
      const st = await stat(f).catch(() => null);
      if (!st?.isFile()) return null;
      return { stream: createReadStream(f), size: st.size };
    },
    async remove(bucket, p) { await unlink(file(bucket, p)).catch((e) => { if (e.code !== 'ENOENT') throw e; }); },
  };
}

function s3Backend(client) {
  const key = (bucket, p) => `${bucket}/${p}`;
  return {
    kind: 's3',
    async exists(bucket, p) { return !!(await client.head(key(bucket, p))); },
    async put(bucket, p, buf, contentType) { await client.put(key(bucket, p), buf, contentType); },
    async open(bucket, p) {
      const r = await client.get(key(bucket, p));
      if (!r) return null;
      const size = Number(r.headers.get('content-length'));
      return { stream: r.body ? Readable.fromWeb(r.body) : Readable.from([]), size: Number.isFinite(size) ? size : null };
    },
    async remove(bucket, p) { await client.delete(key(bucket, p)); },
  };
}

const backend = () => settings.backend ?? (settings.backend = fsBackend());

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// send() (http.mjs) writes the CORS headers and ends the response; for a streamed body we let it write the
// head and suppress its end(), then pipe the stream.
async function sendStream(res, status, headers, stream) {
  const end = res.end;
  res.end = () => res;
  try { send(res, status, undefined, headers); } finally { res.end = end; }
  await pipeline(stream, res);
}

function downloadHeaders(p, size) {
  // Unknown extensions (older uploads) download as opaque binary attachments.
  const [contentType, inline] = FILE_TYPES[extOf(p)] ?? ['application/octet-stream', false];
  const name = p.split('/').pop();
  const ascii = name.replace(/[^\w.-]/g, '_');
  const h = {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Cache-Control': 'private, max-age=300',
    'Referrer-Policy': 'no-referrer',
  };
  // Nothing served from here may run script. (PDF gets no CSP: a sandboxed document breaks built-in PDF viewers.)
  if (contentType !== 'application/pdf') h['Content-Security-Policy'] = "default-src 'none'; sandbox";
  if (Number.isFinite(size)) h['Content-Length'] = String(size);
  return h;
}

/** The file bytes of a supabase-js upload: raw body, or the file part of a multipart/form-data body. */
export function extractUpload(data, contentType = '') {
  if (!/^multipart\/form-data/i.test(contentType)) return data;
  const m = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
  if (!m) throw new HttpError(400, 'multipart body without boundary');
  const delim = Buffer.from(`--${m[1] ?? m[2]}`);
  const parts = [];
  let i = data.indexOf(delim);
  while (i >= 0) {
    const start = i + delim.length;
    if (data.subarray(start, start + 2).toString() === '--') break;   // closing delimiter
    const next = data.indexOf(delim, start);
    if (next < 0) break;
    const part = data.subarray(start + 2, next - 2);                   // skip CRLF after delimiter / before next
    const headEnd = part.indexOf('\r\n\r\n');
    if (headEnd >= 0) parts.push({ head: part.subarray(0, headEnd).toString('latin1'), body: part.subarray(headEnd + 4) });
    i = next;
  }
  // supabase-js: fields cacheControl / metadata, then the file under the empty name ("") with a filename.
  const file = parts.find((x) => /filename=|name=""/i.test(x.head)) ?? parts[parts.length - 1];
  if (!file) throw new HttpError(400, 'multipart body without a file part');
  return file.body;
}

async function defaultAuthorize(claims, p) {
  const project = p.split('/')[0];
  // Same rule as the storage.objects policies: member of the project + allowed to see that record type.
  try {
    return (await asUser(claims.sub, () => db.query(`select case when to_regproc('app.storage_path_visible') is null
      then app.is_member($1::text::uuid) else app.storage_path_visible($2::text) end as ok`, [project, p]))).rows[0].ok === true;
  } catch (e) {
    if (e?.code === '22P02') return false;   // first segment is not a project id
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Routes (path: the part after /storage/v1)
// ---------------------------------------------------------------------------

export async function handleStorage(req, res, path, url) {
  // signed download (no auth header — the token is the credential)
  let m = path.match(/^\/object\/sign\/([^/]+)\/(.+)$/);
  if (m && (req.method === 'GET' || req.method === 'HEAD')) {
    const bucket = validBucket(decode(m[1]));
    const p = validObjectPath(decode(m[2]));
    const [exp, sig, extra] = (url.searchParams.get('token') ?? '').split('.');
    if (extra !== undefined || !/^\d{1,12}$/.test(exp ?? '') || !sig || Number(exp) < Date.now() / 1000
      || !sameSig(sig, signPath(`${bucket}/${p}`, exp))) throw new HttpError(400, 'Invalid or expired signature');
    const obj = await backend().open(bucket, p);
    if (!obj) throw new HttpError(404, 'Object not found');
    const headers = downloadHeaders(p, obj.size);
    if (req.method === 'HEAD') { obj.stream.destroy(); return send(res, 200, undefined, headers); }
    return sendStream(res, 200, headers, obj.stream);
  }

  const claims = bearerClaims(req);
  if (claims?.role !== 'authenticated') throw new HttpError(401, 'Not signed in');
  const authorize = async (p) => {
    const ok = await (settings.authorize ?? defaultAuthorize)(claims, p);
    if (!ok) throw new HttpError(403, 'new row violates row-level security policy');
  };
  const signed = (bucket, p, expiresIn) => {
    const exp = Math.floor(Date.now() / 1000) + expiresIn;
    return `/object/sign/${bucket}/${p.split('/').map(encodeURIComponent).join('/')}?token=${exp}.${signPath(`${bucket}/${p}`, exp)}`;
  };

  m = path.match(/^\/object\/sign\/([^/]+)$/);   // createSignedUrls
  if (m && req.method === 'POST') {
    const bucket = validBucket(decode(m[1]));
    const body = await readJson(req);
    const expiresIn = clampExpires(body.expiresIn);
    if (!Array.isArray(body.paths ?? [])) throw new HttpError(400, 'paths must be an array');
    if ((body.paths ?? []).length > 1000) throw new HttpError(400, 'at most 1000 paths per request');
    const out = [];
    for (const p of body.paths ?? []) {
      try {
        validObjectPath(p);
        await authorize(p);
        out.push({ path: p, signedURL: signed(bucket, p, expiresIn), error: null });
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        out.push({ path: p, signedURL: null, error: 'Object not found' });
      }
    }
    return send(res, 200, out);
  }
  m = path.match(/^\/object\/sign\/([^/]+)\/(.+)$/);  // createSignedUrl
  if (m && req.method === 'POST') {
    const bucket = validBucket(decode(m[1]));
    const p = validObjectPath(decode(m[2]));
    const body = await readJson(req);
    const expiresIn = clampExpires(body.expiresIn);
    await authorize(p);
    return send(res, 200, { signedURL: signed(bucket, p, expiresIn) });
  }
  m = path.match(/^\/object\/([^/]+)\/(.+)$/);   // upload (POST = create, PUT = update)
  if (m && (req.method === 'POST' || req.method === 'PUT')) {
    const bucket = validBucket(decode(m[1]));
    const p = validObjectPath(decode(m[2]));
    const { contentType } = fileTypeOf(p);
    await authorize(p);
    const limit = settings.maxUploadBytes;
    const ct = String(req.headers['content-type'] ?? '');
    const multipart = /^multipart\/form-data/i.test(ct);
    const tooLarge = () => new HttpError(413, `File too large (limit ${Math.round(limit / 1048576)} MB)`, { error: 'Payload too large', statusCode: '413' });
    let data;
    try {
      data = await readBody(req, { limit: limit + (multipart ? MULTIPART_SLACK : 0) });
    } catch (e) {
      if (e instanceof HttpError && e.status === 413) throw tooLarge();
      throw e;
    }
    const file = extractUpload(data, ct);
    if (file.length > limit) throw tooLarge();
    if (req.method === 'POST' && req.headers['x-upsert'] !== 'true' && await backend().exists(bucket, p)) {
      throw new HttpError(409, 'The resource already exists', { error: 'Duplicate', statusCode: '409' });
    }
    await backend().put(bucket, p, file, contentType);
    return send(res, 200, { Key: `${bucket}/${p}`, Id: randomUUID() });
  }
  throw new HttpError(404, 'Not found');
}

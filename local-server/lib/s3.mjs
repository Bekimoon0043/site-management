// Minimal S3 client (AWS Signature Version 4, path-style URLs) using only Node built-ins.
// Shared by the API's storage backend (lib/storage.mjs) and tools/copy-storage-to-s3.mjs.
//
// Object keys are "<app bucket>/<path inside the bucket>" (e.g. attachments/<project>/<file>.jpg)
// inside ONE S3 bucket (S3_BUCKET). Path-style: <endpoint>/<S3_BUCKET>/<key>.
//
// Tested against AWS's published SigV4 test vectors in supabase/tests/server-storage.test.mjs.
import { createHash, createHmac } from 'node:crypto';

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
export const sha256Hex = (b) => createHash('sha256').update(b).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();

/** RFC 3986 encoding as SigV4 wants it (unreserved A-Z a-z 0-9 - _ . ~ kept, everything else %XX upper-case). */
export const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Canonical query string: each name/value RFC 3986-encoded, sorted by name then value. */
export function canonicalQuery(searchParams) {
  return [...searchParams].map(([k, v]) => [rfc3986(k), rfc3986(v)])
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join('&');
}

/** YYYYMMDD'T'HHMMSS'Z' */
export const amzDate = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

export function signingKey(secretAccessKey, day, region, service) {
  return hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
}

/**
 * Sign a request. `headers` must already contain host and x-amz-date (any case); every header given is
 * signed. `path` is the canonical URI exactly as sent (already percent-encoded, S3 style: not
 * normalised, not double-encoded). Returns { authorization, signature, canonicalRequest, stringToSign }.
 */
export function signV4({ method, path, query = new URLSearchParams(), headers, payloadHash, accessKeyId, secretAccessKey, region, service = 's3' }) {
  const h = {};
  for (const [k, v] of Object.entries(headers)) {
    const name = k.toLowerCase();
    const value = String(v).trim().replace(/\s+/g, ' ');
    h[name] = name in h ? `${h[name]},${value}` : value;
  }
  const date = h['x-amz-date'];
  if (!h.host || !/^\d{8}T\d{6}Z$/.test(date ?? '')) throw new Error('signV4: host and x-amz-date headers are required');
  const names = Object.keys(h).sort();
  const signedHeaders = names.join(';');
  const canonicalRequest = [method, path, canonicalQuery(query), names.map((n) => `${n}:${h[n]}\n`).join(''), signedHeaders, payloadHash].join('\n');
  const scope = `${date.slice(0, 8)}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', date, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = createHmac('sha256', signingKey(secretAccessKey, date.slice(0, 8), region, service)).update(stringToSign).digest('hex');
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    signature, canonicalRequest, stringToSign,
  };
}

export class S3Error extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

/**
 * opts: { endpoint, bucket, accessKeyId, secretAccessKey, region = 'us-east-1', fetch = globalThis.fetch }
 * Methods resolve on 2xx and throw S3Error otherwise, except: head() → null on 404, get() → null on 404.
 */
export function createS3Client({ endpoint, bucket, accessKeyId, secretAccessKey, region = 'us-east-1', fetch: doFetch = globalThis.fetch }) {
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) throw new Error('S3 client: endpoint, bucket and credentials are required');
  const base = new URL(endpoint);
  const basePath = base.pathname.replace(/\/+$/, '');

  async function request(method, key, { body, contentType, headers: extra = {} } = {}) {
    const path = `${basePath}/${rfc3986(bucket)}/${key.split('/').map(rfc3986).join('/')}`;
    const payloadHash = body?.length ? sha256Hex(body) : EMPTY_SHA256;
    const headers = { host: base.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate(), ...extra };
    if (contentType) headers['content-type'] = contentType;
    const { authorization } = signV4({ method, path, headers, payloadHash, accessKeyId, secretAccessKey, region });
    const { host, ...send } = headers;   // fetch sets Host itself
    void host;
    return doFetch(`${base.origin}${path}`, { method, body: body?.length ? body : undefined, headers: { ...send, authorization } });
  }
  const fail = async (r, what) => {
    const text = await r.text().catch(() => '');
    // S3 error bodies are XML (<Code>…</Code>); never include request headers or credentials.
    const code = /<Code>([^<]{1,64})<\/Code>/.exec(text)?.[1];
    throw new S3Error(`S3 ${what}: HTTP ${r.status}${code ? ` ${code}` : ''}`, r.status);
  };

  return {
    request,
    async put(key, body, contentType) {
      const r = await request('PUT', key, { body, contentType });
      if (!r.ok) await fail(r, `PUT ${key}`);
      await r.arrayBuffer().catch(() => {});
    },
    /** → { size, contentType } or null when missing. */
    async head(key) {
      const r = await request('HEAD', key);
      if (r.status === 404) return null;
      if (!r.ok) await fail(r, `HEAD ${key}`);
      return { size: Number(r.headers.get('content-length') ?? NaN), contentType: r.headers.get('content-type') };
    },
    /** → the fetch Response (body not yet read) or null when missing. */
    async get(key) {
      const r = await request('GET', key);
      if (r.status === 404) { await r.arrayBuffer().catch(() => {}); return null; }
      if (!r.ok) await fail(r, `GET ${key}`);
      return r;
    },
    async delete(key) {
      const r = await request('DELETE', key);
      if (!r.ok && r.status !== 404) await fail(r, `DELETE ${key}`);
      await r.arrayBuffer().catch(() => {});
    },
  };
}

/** S3 settings from the environment, or null when S3 is not configured (all four of endpoint/bucket/key/secret needed). */
export function s3ConfigFromEnv(env = process.env) {
  const v = (k) => (env[k] ?? '').trim();
  const cfg = {
    endpoint: v('S3_ENDPOINT').replace(/\/+$/, ''), bucket: v('S3_BUCKET'),
    accessKeyId: v('S3_ACCESS_KEY_ID'), secretAccessKey: v('S3_SECRET_ACCESS_KEY'), region: v('S3_REGION') || 'us-east-1',
  };
  const set = ['endpoint', 'bucket', 'accessKeyId', 'secretAccessKey'].filter((k) => cfg[k]);
  if (set.length === 0) return null;
  if (set.length < 4) throw new Error('S3 storage needs all of S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY (only some are set)');
  if (!/^https?:\/\//i.test(cfg.endpoint)) throw new Error('S3_ENDPOINT must be a URL like https://…');
  return cfg;
}

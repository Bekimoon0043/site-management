// API server storage: SigV4 (AWS published test vectors), the S3 client against an in-process fake S3
// (put/head/get/delete), and /storage/v1 hardening (path traversal, bucket allow-list, expiry clamp,
// constant-time token check, upload size cap, file-type allow-list, download headers) on both the
// filesystem and the S3 backend. No database: authorization is injected.
//
//   node supabase/tests/server-storage.test.mjs

import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpServer } from '../../local-server/lib/app.mjs';
import { hmac, initJwt, signJwt } from '../../local-server/lib/jwt.mjs';
import { EMPTY_SHA256, createS3Client, rfc3986, s3ConfigFromEnv, sha256Hex, signV4 } from '../../local-server/lib/s3.mjs';
import { clampExpires, configureStorage, extractUpload, validObjectPath } from '../../local-server/lib/storage.mjs';

let passed = 0;
let failed = 0;
const ok = (cond, msg) => {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); }
};
const throwsStatus = (fn, status) => { try { fn(); return false; } catch (e) { return e.status === status; } };

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((r) => server.close(r));

// ---------------------------------------------------------------------------
// Fake S3: path-style /<bucket>/<key>, verifies every SigV4 signature, keeps objects in a Map.
// ---------------------------------------------------------------------------
function fakeS3({ accessKeyId, secretAccessKey, region, bucket }) {
  const objects = new Map();
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    const auth = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(req.headers.authorization ?? '');
    const reply = (status, data = '', headers = {}) => { res.writeHead(status, headers); res.end(data); };
    if (!auth) return reply(403, '<Error><Code>AccessDenied</Code></Error>');
    const [, key, , reg, signedHeaders, sig] = auth;
    const headers = Object.fromEntries(signedHeaders.split(';').map((h) => [h, req.headers[h]]));
    const payloadHash = req.headers['x-amz-content-sha256'];
    const expect = signV4({ method: req.method, path: url.pathname, query: url.searchParams, headers, payloadHash, accessKeyId, secretAccessKey, region }).signature;
    seen.push({ method: req.method, path: url.pathname, signedHeaders });
    if (key !== accessKeyId || reg !== region || sig !== expect) return reply(403, '<Error><Code>SignatureDoesNotMatch</Code></Error>');
    if (payloadHash !== sha256Hex(body)) return reply(400, '<Error><Code>XAmzContentSHA256Mismatch</Code></Error>');
    const prefix = `/${bucket}/`;
    if (!url.pathname.startsWith(prefix)) return reply(404, '<Error><Code>NoSuchBucket</Code></Error>');
    const k = url.pathname.slice(prefix.length).split('/').map(decodeURIComponent).join('/');
    const o = objects.get(k);
    if (req.method === 'PUT') { objects.set(k, { body, type: req.headers['content-type'] ?? 'binary/octet-stream' }); return reply(200); }
    if (req.method === 'DELETE') { objects.delete(k); return reply(204); }
    if (!o) return reply(404, req.method === 'HEAD' ? '' : '<Error><Code>NoSuchKey</Code></Error>');
    const h = { 'Content-Type': o.type, 'Content-Length': String(o.body.length) };
    if (req.method === 'HEAD') { res.writeHead(200, h); return res.end(); }
    if (req.method === 'GET') return reply(200, o.body, h);
    return reply(405);
  });
  return { server, objects, seen };
}

const tmp = mkdtempSync(join(tmpdir(), 'sm-storage-'));
const S3CFG = { accessKeyId: 'AKIATESTKEY', secretAccessKey: 'test/secret+key', region: 'us-east-1', bucket: 'site-files' };
const fake = fakeS3(S3CFG);
const api = createHttpServer({ state: { ready: true } });

try {
  // ---- SigV4 test vectors -------------------------------------------------------
  console.log('SigV4 (AWS published test vectors)');
  const suite = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', region: 'us-east-1', service: 'service' };
  const h = { Host: 'example.amazonaws.com', 'X-Amz-Date': '20150830T123600Z' };
  const v = (o) => signV4({ ...suite, headers: h, payloadHash: EMPTY_SHA256, path: '/', ...o });
  const vanilla = v({ method: 'GET' });
  ok(vanilla.canonicalRequest === `GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\n${EMPTY_SHA256}`, 'get-vanilla canonical request');
  ok(vanilla.signature === '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31', 'get-vanilla signature');
  ok(vanilla.authorization === 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31', 'get-vanilla Authorization header');
  ok(v({ method: 'GET', query: new URLSearchParams('Param1=value1') }).signature === 'a67d582fa61cc504c4bae71f336f98b97f1ea3c7a6bfe1b6e45aec72011b9aeb', 'get-vanilla-empty-query-key');
  ok(v({ method: 'GET', query: new URLSearchParams('Param2=value2&Param1=value1') }).signature === 'b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500', 'get-vanilla-query-order-key-case');
  ok(v({ method: 'POST' }).signature === '5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b', 'post-vanilla');
  // S3 documentation examples (examplebucket, 20130524)
  const s3doc = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1' };
  const sh = { host: 'examplebucket.s3.amazonaws.com', 'x-amz-date': '20130524T000000Z' };
  ok(signV4({ ...s3doc, method: 'GET', path: '/test.txt', headers: { ...sh, range: 'bytes=0-9', 'x-amz-content-sha256': EMPTY_SHA256 }, payloadHash: EMPTY_SHA256 }).signature
    === 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41', 'S3 GET Object example');
  const putHash = sha256Hex('Welcome to Amazon S3.');
  ok(putHash === '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072', 'S3 PUT example payload hash');
  ok(signV4({ ...s3doc, method: 'PUT', path: `/${rfc3986('test$file.text')}`, payloadHash: putHash,
    headers: { ...sh, date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY', 'x-amz-content-sha256': putHash } }).signature
    === '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd', 'S3 PUT Object example (encoded $ in key)');
  ok(signV4({ ...s3doc, method: 'GET', path: '/', query: new URLSearchParams('lifecycle='), payloadHash: EMPTY_SHA256, headers: { ...sh, 'x-amz-content-sha256': EMPTY_SHA256 } }).signature
    === 'fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543', 'S3 GET Bucket Lifecycle example (empty query value)');
  ok(rfc3986("a b!'()*~") === 'a%20b%21%27%28%29%2A~', 'RFC 3986 encoding');

  // ---- S3 config -----------------------------------------------------------------
  console.log('\nS3 configuration');
  ok(s3ConfigFromEnv({}) === null, 'no S3_* variables → no S3');
  ok((() => { try { s3ConfigFromEnv({ S3_ENDPOINT: 'https://x' }); return false; } catch { return true; } })(), 'a partial S3_* set is a startup error');
  ok(s3ConfigFromEnv({ S3_ENDPOINT: 'https://s3.example/', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' }).region === 'us-east-1', 'S3_REGION defaults to us-east-1');

  // ---- S3 client round trip ---------------------------------------------------------
  console.log('\nS3 client against a fake S3');
  const endpoint = await listen(fake.server);
  const s3 = createS3Client({ ...S3CFG, endpoint });
  await s3.put('attachments/p1/a b+c.png', Buffer.from('hello'), 'image/png');
  ok(fake.objects.get('attachments/p1/a b+c.png')?.body.toString() === 'hello', 'PUT stores the object under <bucket>/<path> (key with space and +)');
  ok(fake.seen.at(-1).signedHeaders === 'content-type;host;x-amz-content-sha256;x-amz-date', 'PUT signs content-type, host, payload hash and date');
  const head = await s3.head('attachments/p1/a b+c.png');
  ok(head?.size === 5 && head.contentType === 'image/png', 'HEAD returns size and type');
  ok(await s3.head('attachments/p1/missing.png') === null, 'HEAD of a missing key → null');
  const got = await s3.get('attachments/p1/a b+c.png');
  ok((await got.text()) === 'hello', 'GET returns the bytes');
  ok(await s3.get('attachments/p1/missing.png') === null, 'GET of a missing key → null');
  await s3.delete('attachments/p1/a b+c.png');
  ok(!fake.objects.has('attachments/p1/a b+c.png'), 'DELETE removes it');
  const wrong = createS3Client({ ...S3CFG, secretAccessKey: 'wrong', endpoint });
  let err = null;
  try { await wrong.put('attachments/x.png', Buffer.from('x')); } catch (e) { err = e; }
  ok(err?.status === 403 && /SignatureDoesNotMatch/.test(err.message) && !err.message.includes('wrong'), 'a bad secret fails with 403 (message without credentials)');

  // ---- unit helpers --------------------------------------------------------------------
  console.log('\nPath / expiry helpers');
  for (const bad of ['', '/a.png', 'a//b.png', 'a/./b.png', 'a/../b.png', '..', 'a/b.png/', 'a\\b.png', 'a\0b.png', 'a\nb.png', 'a\u007fb.png', 'x'.repeat(1025)]) {
    ok(throwsStatus(() => validObjectPath(bad), 400), `invalid path ${JSON.stringify(bad.slice(0, 20))} → 400`);
  }
  ok(validObjectPath('p1/design_revision/..x.png') === 'p1/design_revision/..x.png', 'a dot-prefixed name (not a .. segment) is allowed');
  ok(clampExpires(undefined) === 3600 && clampExpires(60.9) === 60 && clampExpires(0) === 1 && clampExpires(-5) === 1 && clampExpires(10 ** 9) === 86400 && clampExpires('120') === 120,
    'expiresIn: default 3600, integer, clamped to 1..86400');
  ok(throwsStatus(() => clampExpires('abc'), 400) && throwsStatus(() => clampExpires(NaN), 400) && throwsStatus(() => clampExpires(Infinity), 400) && throwsStatus(() => clampExpires({}), 400), 'expiresIn NaN / non-number → 400');
  const mp = Buffer.from('--XyZ\r\nContent-Disposition: form-data; name="cacheControl"\r\n\r\n3600\r\n--XyZ\r\nContent-Disposition: form-data; name=""; filename="blob"\r\nContent-Type: image/png\r\n\r\n\x00\x01bin\r\n\r\n--XyZ--\r\n', 'latin1');
  ok(extractUpload(mp, 'multipart/form-data; boundary=XyZ').equals(Buffer.from('\x00\x01bin\r\n', 'latin1')), 'multipart: the file part bytes exactly (binary, trailing CRLF kept)');

  // ---- /storage/v1 -------------------------------------------------------------------
  initJwt('storage-test-secret-0123456789abcdefghijkl');
  const token = signJwt({ role: 'authenticated', sub: '00000000-0000-0000-0000-000000000001', exp: Math.floor(Date.now() / 1000) + 3600 });
  const base = await listen(api);
  const authorized = [];
  const authorize = async (_claims, p) => { authorized.push(p); return !p.startsWith('forbidden/'); };
  const call = (method, path, { body, headers = {}, auth = true } = {}) => fetch(`${base}/storage/v1${path}`, {
    method, body, headers: { ...(auth ? { authorization: `Bearer ${token}` } : {}), ...headers },
  });
  const json = async (r) => ({ status: r.status, body: await r.json().catch(() => null) });
  const multipart = (bytes, type = 'image/png') => {
    const fd = new FormData();
    fd.append('cacheControl', '3600');
    fd.append('', new Blob([bytes], { type }));
    return fd;
  };

  for (const backend of ['filesystem', 's3']) {
    console.log(`\n/storage/v1 (${backend} backend)`);
    fake.objects.clear();
    const root = join(tmp, backend);
    configureStorage({ root, s3: backend === 's3' ? s3 : null, maxUploadBytes: 1000, authorize, env: {} });
    const stored = (k) => backend === 's3' ? fake.objects.get(k)?.body : (existsSync(join(root, ...k.split('/'))) ? readFileSync(join(root, ...k.split('/'))) : undefined);

    // traversal and malformed paths: 400 BEFORE authorization
    authorized.length = 0;
    for (const p of ['p1%2F..%2Fp2%2Fa.png', 'p1%2F.%2Fa.png', 'p1%2F%2Fa.png', 'p1%5Ca.png', 'p1%00a.png', 'p1%2Fa%0D.png', '%2Fetc%2Fa.png', 'p1%E0%A4%A.png']) {
      const r = await call('POST', `/object/attachments/${p}`, { body: 'x' });
      ok(r.status === 400, `upload ${p} → 400 (${r.status})`);
    }
    ok(authorized.length === 0, 'malformed paths never reach authorization');
    ok((await call('POST', '/object/sign/attachments/p1%2F..%2Fx.png', { body: '{}', headers: { 'content-type': 'application/json' } })).status === 400, 'createSignedUrl with .. → 400');
    ok(authorized.length === 0, '… still no authorization call');

    // buckets and types
    ok((await call('POST', '/object/private/p1/a.png', { body: 'x' })).status === 400, 'unknown bucket → 400');
    for (const p of ['p1/a.html', 'p1/a.svg', 'p1/a.js', 'p1/noext', 'p1/a.png.exe']) {
      ok((await call('POST', `/object/attachments/${p}`, { body: '<script>' })).status === 415, `upload ${p} → 415`);
    }
    ok(authorized.length === 0, 'refused types never reach authorization');

    // authentication / authorization
    ok((await call('POST', '/object/attachments/p1/a.png', { body: 'x', auth: false })).status === 401, 'no token → 401');
    ok((await call('POST', '/object/attachments/forbidden/a.png', { body: 'x' })).status === 403, 'not visible to the user → 403');
    ok(stored('attachments/forbidden/a.png') === undefined, '… and nothing stored');

    // upload: raw and multipart, size cap, duplicate
    const r1 = await json(await call('POST', '/object/attachments/p1/photo/a.png', { body: Buffer.alloc(1000, 7), headers: { 'content-type': 'text/html' } }));
    ok(r1.status === 200 && r1.body.Key === 'attachments/p1/photo/a.png', 'raw upload at the limit → 200');
    ok(authorized.at(-1) === 'p1/photo/a.png', 'authorized on the exact stored path');
    ok(stored('attachments/p1/photo/a.png')?.length === 1000, 'stored under <bucket>/<path>');
    if (backend === 's3') ok(fake.objects.get('attachments/p1/photo/a.png').type === 'image/png', 'S3 Content-Type from the extension, not the client header');
    ok((await call('POST', '/object/attachments/p1/photo/big.png', { body: Buffer.alloc(1001) })).status === 413, 'raw upload over the limit → 413');
    ok((await call('POST', '/object/attachments/p1/photo/big2.png', { body: multipart(Buffer.alloc(1001)) })).status === 413, 'multipart upload over the limit → 413');
    ok(stored('attachments/p1/photo/big.png') === undefined && stored('attachments/p1/photo/big2.png') === undefined, 'nothing stored for refused uploads');
    const mpBytes = Buffer.from([0, 1, 2, 13, 10, 255, 13, 10]);
    ok((await call('POST', '/object/attachments/p1/photo/m.png', { body: multipart(mpBytes) })).status === 200, 'multipart upload (supabase-js Blob) → 200');
    ok(stored('attachments/p1/photo/m.png')?.equals(mpBytes), 'multipart: exact bytes stored');
    ok((await call('POST', '/object/attachments/p1/photo/m.png', { body: 'again' })).status === 409, 'duplicate POST → 409');
    ok((await call('POST', '/object/attachments/p1/photo/m.png', { body: 'again', headers: { 'x-upsert': 'true' } })).status === 200, 'x-upsert: true overwrites');
    ok((await call('PUT', '/object/attachments/p1/photo/m.png', { body: 'third' })).status === 200 && stored('attachments/p1/photo/m.png')?.toString() === 'third', 'PUT updates');
    ok((await call('POST', '/object/attachments/p1/spec.docx', { body: 'PK..docx' })).status === 200, 'office document upload → 200');

    // signed URLs
    const sign = async (p, expiresIn) => json(await call('POST', `/object/sign/attachments/${p}`, { body: JSON.stringify({ expiresIn }), headers: { 'content-type': 'application/json' } }));
    ok((await sign('p1/photo/a.png', 'abc')).status === 400, 'createSignedUrl expiresIn "abc" → 400');
    ok((await sign('forbidden/a.png', 60)).status === 403, 'createSignedUrl for an invisible path → 403');
    const big = await sign('p1/photo/a.png', 10 ** 9);
    const exp = Number(/token=(\d+)\./.exec(big.body.signedURL)[1]);
    ok(big.status === 200 && exp - Date.now() / 1000 <= 86400 + 1, 'expiresIn is clamped to 24 h');
    const dl = await fetch(`${base}/storage/v1${big.body.signedURL}`);
    const dlBody = Buffer.from(await dl.arrayBuffer());
    ok(dl.status === 200 && dlBody.length === 1000 && dlBody[0] === 7, 'signed download streams the object');
    ok(dl.headers.get('content-type') === 'image/png' && dl.headers.get('x-content-type-options') === 'nosniff'
      && dl.headers.get('content-disposition').startsWith('inline') && dl.headers.get('access-control-allow-origin') === '*', 'image: own Content-Type, nosniff, inline, CORS');
    const doc = await sign('p1/spec.docx', 60);
    const dd = await fetch(`${base}/storage/v1${doc.body.signedURL}`);
    await dd.arrayBuffer();
    ok(dd.headers.get('content-disposition').startsWith('attachment;') && dd.headers.get('x-content-type-options') === 'nosniff'
      && /sandbox/.test(dd.headers.get('content-security-policy') ?? ''), 'office file: attachment + nosniff + sandbox CSP');
    const tampered = big.body.signedURL.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
    ok((await fetch(`${base}/storage/v1${tampered}`)).status === 400, 'tampered signature → 400');
    ok((await fetch(`${base}/storage/v1${big.body.signedURL.replace('a.png', 'm.png')}`)).status === 400, 'token for another path → 400');
    const past = Math.floor(Date.now() / 1000) - 10;
    ok((await fetch(`${base}/storage/v1/object/sign/attachments/p1/photo/a.png?token=${past}.${hmac(`attachments/p1/photo/a.png:${past}`)}`)).status === 400, 'expired (validly signed) token → 400');
    ok((await fetch(`${base}/storage/v1/object/sign/attachments/p1/photo/a.png?token=1e99.${hmac('attachments/p1/photo/a.png:1e99')}`)).status === 400, 'non-integer expiry → 400');
    ok((await fetch(`${base}/storage/v1/object/sign/attachments/p1%2F..%2Fphoto%2Fa.png?token=1.x`)).status === 400, 'signed GET with .. → 400');
    const missing = await sign('p1/photo/none.png', 60);
    ok((await fetch(`${base}/storage/v1${missing.body.signedURL}`)).status === 404, 'signed URL for a missing object → 404');

    const many = await json(await call('POST', '/object/sign/attachments', { body: JSON.stringify({ paths: ['p1/photo/a.png', 'forbidden/a.png', 'p1/../x.png', 7], expiresIn: 60 }), headers: { 'content-type': 'application/json' } }));
    ok(many.status === 200 && many.body.length === 4 && many.body[0].signedURL && many.body.slice(1).every((x) => x.signedURL === null && x.error), 'createSignedUrls: per-path results, bad/forbidden paths get an error');
    ok((await call('POST', '/object/sign/attachments', { body: JSON.stringify({ paths: ['p1/photo/a.png'], expiresIn: 'x' }), headers: { 'content-type': 'application/json' } })).status === 400, 'createSignedUrls with bad expiresIn → 400');
  }

  // the filesystem backend never writes outside its bucket folder
  ok(!existsSync(join(tmp, 'filesystem', 'p2')) && !existsSync(join(tmp, 'p2')), 'filesystem: nothing written outside <root>/<bucket>');
} catch (e) {
  failed++;
  console.error('  ✗ unexpected error:', e);
} finally {
  await close(api).catch(() => {});
  await close(fake.server).catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

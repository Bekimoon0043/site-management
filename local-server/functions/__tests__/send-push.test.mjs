import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import sendPush from '../send-push.mjs';
import { EXPO_PUSH_URL } from '../_lib/delivery.mjs';
import { fakeCtx, fakeReq, stubFetch, NID, UID } from './helpers.mjs';

let fetchStub;
afterEach(() => fetchStub?.restore());

const SECRET = 'push-secret-123';
const payload = { type: 'INSERT', table: 'notifications', record: { id: NID } };
const notif = { id: NID, user_id: UID, title: 'MR approved', body: null, entity_type: 'material_request', entity_id: NID, is_critical: true };

function responder(tokens) {
  return (sql) => {
    if (sql.includes('from public.notifications')) return [notif];
    if (sql.includes('from public.push_tokens')) return tokens.map((token) => ({ token }));
    return [];
  };
}

test('send-push: wrong / missing secret → 403, no DB or HTTP', async () => {
  fetchStub = stubFetch(() => ({ json: {} }));
  for (const [env, headers] of [
    [{}, {}],
    [{}, { 'x-webhook-secret': '' }],
    [{ PUSH_WEBHOOK_SECRET: SECRET }, { 'x-webhook-secret': 'nope' }],
    [{ PUSH_WEBHOOK_SECRET: SECRET }, {}],
  ]) {
    const ctx = fakeCtx({ env, body: payload });
    const res = await sendPush.handler(fakeReq({ headers }), ctx);
    assert.equal(res.status, 403);
    assert.equal(ctx.queries.length, 0);
  }
  assert.equal(fetchStub.calls.length, 0);
});

test('send-push: accepted secret, ignores foreign payloads', async () => {
  fetchStub = stubFetch(() => ({ json: {} }));
  const ctx = fakeCtx({ env: { PUSH_WEBHOOK_SECRET: SECRET }, body: { type: 'UPDATE', table: 'notifications', record: { id: NID } } });
  const res = await sendPush.handler(fakeReq({ headers: { 'x-webhook-secret': SECRET } }), ctx);
  assert.equal(res.status, 200);
  assert.equal(res.body, 'ignored');
  assert.equal(ctx.queries.length, 0);

  const ctx2 = fakeCtx({ env: { PUSH_WEBHOOK_SECRET: SECRET }, body: { ...payload, record: { id: "x' or 1=1 --" } } });
  const res2 = await sendPush.handler(fakeReq({ headers: { 'x-webhook-secret': SECRET } }), ctx2);
  assert.equal(res2.body, 'ignored');
  assert.equal(ctx2.queries.length, 0);
});

test('send-push: batches 250 tokens into 100/100/50 and drops DeviceNotRegistered', async () => {
  const tokens = Array.from({ length: 250 }, (_, i) => `ExponentPushToken[t${i}]`);
  fetchStub = stubFetch(({ body }) => ({
    json: { data: body.map((m) => (m.to === 'ExponentPushToken[t5]' || m.to === 'ExponentPushToken[t205]'
      ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok', id: 'x' })) },
  }));
  const ctx = fakeCtx({ env: { PUSH_WEBHOOK_SECRET: SECRET }, body: payload, responder: responder(tokens) });
  const res = await sendPush.handler(fakeReq({ headers: { 'x-webhook-secret': SECRET } }), ctx);

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { sent: 250, removed: 2, failed: 0 });
  assert.deepEqual(fetchStub.calls.map((c) => c.body.length), [100, 100, 50]);
  for (const c of fetchStub.calls) {
    assert.equal(c.url, EXPO_PUSH_URL);
    assert.ok(c.init.signal, 'fetch has a timeout signal');
  }
  const m = fetchStub.calls[0].body[0];
  // (body: undefined is dropped by JSON serialisation, as in the Deno version)
  assert.deepEqual(m, {
    to: 'ExponentPushToken[t0]', title: 'MR approved', sound: 'default', priority: 'high',
    channelId: 'critical', data: { notification_id: NID, entity_type: 'material_request', entity_id: NID },
  });

  const del = ctx.queries.find((q) => q.sql.startsWith('delete'));
  assert.equal(del.sql, 'delete from public.push_tokens where token = any($1::text[])');
  assert.deepEqual(del.params, [['ExponentPushToken[t5]', 'ExponentPushToken[t205]']]);
});

test('send-push: Expo HTTP failure counts as failed, keeps tokens', async () => {
  fetchStub = stubFetch(() => ({ status: 500, json: null }));
  const ctx = fakeCtx({ env: { PUSH_WEBHOOK_SECRET: SECRET }, body: payload, responder: responder(['a', 'b']) });
  const res = await sendPush.handler(fakeReq({ headers: { 'x-webhook-secret': SECRET } }), ctx);
  assert.deepEqual(res.body, { sent: 0, removed: 0, failed: 2 });
  assert.equal(ctx.queries.some((q) => q.sql.startsWith('delete')), false);
});

test('send-push: no tokens', async () => {
  fetchStub = stubFetch(() => ({ json: {} }));
  const ctx = fakeCtx({ env: { PUSH_WEBHOOK_SECRET: SECRET }, body: payload, responder: responder([]) });
  const res = await sendPush.handler(fakeReq({ headers: { 'x-webhook-secret': SECRET } }), ctx);
  assert.equal(res.body, 'no tokens');
  assert.equal(fetchStub.calls.length, 0);
});

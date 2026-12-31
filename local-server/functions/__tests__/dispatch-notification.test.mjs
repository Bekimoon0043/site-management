import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import dispatch, { dispatchPending } from '../dispatch-notification.mjs';
import { fakeCtx, fakeReq, stubFetch, NID, UID } from './helpers.mjs';

let fetchStub;
afterEach(() => fetchStub?.restore());

const SECRET = 'dispatch-secret';
const BOT = '123456:TEST-BOT-TOKEN';
const payload = { type: 'INSERT', table: 'notifications', record: { id: NID } };
const notif = { id: NID, user_id: UID, title: 'Approve MR-7', body: 'x', entity_type: 'material_request', entity_id: NID, is_critical: false };
const tgPlan = { chat_id: 42, text: '<b>Approve MR-7</b>', parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: 'Approve', callback_data: 'abcdefghij:ap' }]] } };

function responder({ claimed = [notif], plan = { ok: true, quiet: false, push: true, sms: false, telegram: tgPlan }, tokens = ['tok1'] } = {}) {
  return (sql) => {
    if (sql.includes('insert into app.notification_dispatch')) return claimed;
    if (sql.includes('notification_dispatch_plan')) return [{ plan }];
    if (sql.includes('from public.push_tokens')) return tokens.map((token) => ({ token }));
    return [];
  };
}

const okFetch = () => stubFetch(({ url }) => (url.includes('api.telegram.org') ? { json: { ok: true } } : { json: { data: [{ status: 'ok' }] } }));

test('dispatch: refuses without any configured secret (fail closed)', async () => {
  fetchStub = okFetch();
  const ctx = fakeCtx({ env: {}, body: payload });
  const res = await dispatch.handler(fakeReq({ headers: { 'x-webhook-secret': 'anything' } }), ctx);
  assert.equal(res.status, 403);
  assert.equal(ctx.queries.length, 0);
});

test('dispatch: wrong secret 403; PUSH_WEBHOOK_SECRET fallback accepted', async () => {
  fetchStub = okFetch();
  const bad = fakeCtx({ env: { DISPATCH_WEBHOOK_SECRET: SECRET }, body: payload });
  assert.equal((await dispatch.handler(fakeReq({ headers: { 'x-webhook-secret': 'wrong' } }), bad)).status, 403);

  const ctx = fakeCtx({ env: { PUSH_WEBHOOK_SECRET: 'fallback', TELEGRAM_BOT_TOKEN: BOT }, body: payload, responder: responder() });
  const res = await dispatch.handler(fakeReq({ headers: { 'x-webhook-secret': 'fallback' } }), ctx);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, quiet: false, push: { sent: 1, removed: 0, failed: 0 }, telegram: true });
});

test('dispatch: sends Telegram plan with buttons, records result, parameterised SQL', async () => {
  fetchStub = okFetch();
  const ctx = fakeCtx({ env: { DISPATCH_WEBHOOK_SECRET: SECRET, TELEGRAM_BOT_TOKEN: BOT }, body: payload, responder: responder() });
  await dispatch.handler(fakeReq({ headers: { 'x-webhook-secret': SECRET } }), ctx);

  const tg = fetchStub.calls.find((c) => c.url.includes('api.telegram.org'));
  assert.equal(tg.url, `https://api.telegram.org/bot${BOT}/sendMessage`);
  assert.deepEqual(tg.body, { ...tgPlan, disable_web_page_preview: true });
  assert.ok(tg.init.signal);

  const claim = ctx.queries[0];
  assert.match(claim.sql, /where n\.id = \$1/);
  assert.deepEqual(claim.params, [NID]);
  const planQ = ctx.queries.find((q) => q.sql.includes('notification_dispatch_plan'));
  assert.equal(planQ.sql, 'select public.notification_dispatch_plan($1::jsonb) as plan');
  assert.deepEqual(JSON.parse(planQ.params[0]), { notification_id: NID });
  const rec = ctx.queries.at(-1);
  assert.match(rec.sql, /^update app\.notification_dispatch set done_at = now\(\), result = \$2::jsonb where notification_id = \$1$/);
  for (const q of ctx.queries) assert.equal(q.sql.includes(NID), false, 'id never interpolated');
});

test('dispatch: already claimed → no delivery', async () => {
  fetchStub = okFetch();
  const ctx = fakeCtx({ env: { DISPATCH_WEBHOOK_SECRET: SECRET, TELEGRAM_BOT_TOKEN: BOT }, body: payload, responder: responder({ claimed: [] }) });
  const res = await dispatch.handler(fakeReq({ headers: { 'x-webhook-secret': SECRET } }), ctx);
  assert.equal(res.body.ok, false);
  assert.equal(fetchStub.calls.length, 0);
});

test('dispatch: quiet hours plan → no push, no telegram', async () => {
  fetchStub = okFetch();
  const ctx = fakeCtx({ env: { DISPATCH_WEBHOOK_SECRET: SECRET, TELEGRAM_BOT_TOKEN: BOT }, body: payload,
    responder: responder({ plan: { ok: true, quiet: true, push: false, sms: false, telegram: null } }) });
  const res = await dispatch.handler(fakeReq({ headers: { 'x-webhook-secret': SECRET } }), ctx);
  assert.deepEqual(res.body, { ok: true, quiet: true });
  assert.equal(fetchStub.calls.length, 0);
});

test('dispatch: no bot token → telegram not_configured, push still sent', async () => {
  fetchStub = okFetch();
  const ctx = fakeCtx({ env: { DISPATCH_WEBHOOK_SECRET: SECRET }, body: payload, responder: responder() });
  const res = await dispatch.handler(fakeReq({ headers: { 'x-webhook-secret': SECRET } }), ctx);
  assert.equal(res.body.telegram, 'not_configured');
  assert.equal(fetchStub.calls.filter((c) => c.url.includes('telegram')).length, 0);
});

test('dispatchPending: claims a batch with limit/age params and delivers each', async () => {
  fetchStub = okFetch();
  const second = { ...notif, id: '22222222-2222-4333-8444-555555555555' };
  const ctx = fakeCtx({ env: { TELEGRAM_BOT_TOKEN: BOT, DISPATCH_BATCH_SIZE: '10', DISPATCH_MAX_AGE_MINUTES: '30' },
    responder: responder({ claimed: [notif, second] }) });
  const r = await dispatchPending(ctx);
  assert.equal(r.claimed, 2);
  assert.equal(r.results.every((x) => x.ok), true);
  assert.deepEqual(ctx.queries[0].params, [10, 30]);
  assert.match(ctx.queries[0].sql, /limit \$1::int/);
  assert.match(ctx.queries[0].sql, /make_interval\(mins => \$2::int\)/);
  assert.equal(ctx.queries.filter((q) => q.sql.startsWith('update app.notification_dispatch')).length, 2);
});

test('dispatchPending: one failure does not stop the batch', async () => {
  fetchStub = okFetch();
  const second = { ...notif, id: '22222222-2222-4333-8444-555555555555' };
  let n = 0;
  const base = responder({ claimed: [notif, second] });
  const ctx = fakeCtx({ env: { TELEGRAM_BOT_TOKEN: BOT }, responder: (sql, p) => {
    if (sql.includes('notification_dispatch_plan') && n++ === 0) throw new Error('db down');
    return base(sql, p);
  } });
  const r = await dispatchPending(ctx);
  assert.deepEqual(r.results.map((x) => x.ok), [false, true]);
});

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import tgw from '../telegram-webhook.mjs';
import { fakeCtx, fakeReq, stubFetch } from './helpers.mjs';

let fetchStub;
afterEach(() => fetchStub?.restore());

const SECRET = 'tg-webhook-secret';
const BOT = '777:BOT';
const env = { TELEGRAM_WEBHOOK_SECRET: SECRET, TELEGRAM_BOT_TOKEN: BOT };
const H = { 'x-telegram-bot-api-secret-token': SECRET };
const EVIL = "x'); drop table public.profiles; --";

const sent = () => fetchStub.calls.map((c) => ({ method: c.url.split('/').at(-1), body: c.body }));

test('telegram: bad / missing secret → 401, nothing processed', async () => {
  fetchStub = stubFetch(() => ({ json: { ok: true } }));
  for (const [e, h] of [[env, {}], [env, { 'x-telegram-bot-api-secret-token': 'wrong' }], [{ TELEGRAM_BOT_TOKEN: BOT }, H]]) {
    const ctx = fakeCtx({ env: e, body: { message: { message_id: 1, chat: { id: 5 }, text: '/stop' } } });
    const res = await tgw.handler(fakeReq({ headers: h }), ctx);
    assert.equal(res.status, 401);
    assert.equal(ctx.queries.length, 0);
  }
  assert.equal(fetchStub.calls.length, 0);
});

test('telegram: missing bot token → 503 without running anything', async () => {
  const ctx = fakeCtx({ env: { TELEGRAM_WEBHOOK_SECRET: SECRET }, body: { callback_query: { id: 'q', from: { id: 5 }, data: 'abcdefghij:ap' } } });
  const res = await tgw.handler(fakeReq({ headers: H }), ctx);
  assert.equal(res.status, 503);
  assert.equal(ctx.queries.length, 0);
});

test('telegram: /start <code> links via parameterised RPC, username never interpolated', async () => {
  fetchStub = stubFetch(() => ({ json: { ok: true } }));
  const ctx = fakeCtx({ env, body: { message: { message_id: 1, chat: { id: 5 }, from: { id: 5, username: EVIL }, text: '/start ABCDEF123' } },
    responder: () => [{ r: { ok: true, full_name: 'A <b>' } }] });
  const res = await tgw.handler(fakeReq({ headers: H }), ctx);
  assert.equal(res.status, 200);
  assert.equal(ctx.queries[0].sql, 'select public.tg_link_chat($1::jsonb) as r');
  assert.deepEqual(JSON.parse(ctx.queries[0].params[0]), { code: 'ABCDEF123', chat_id: 5, username: EVIL });
  assert.equal(ctx.queries[0].sql.includes('drop'), false);
  assert.equal(sent()[0].body.text.includes('A &lt;b&gt;'), true, 'name is HTML-escaped');
  assert.equal(fetchStub.calls[0].url, `https://api.telegram.org/bot${BOT}/sendMessage`);
});

test('telegram: approve button runs tg_run_action once and clears buttons', async () => {
  fetchStub = stubFetch(() => ({ json: { ok: true } }));
  const ctx = fakeCtx({ env, body: { callback_query: { id: 'q1', from: { id: 5 }, data: 'tok_ABCDEFGH:ap', message: { message_id: 9, chat: { id: 5 } } } },
    responder: () => [{ r: { ok: true } }] });
  await tgw.handler(fakeReq({ headers: H }), ctx);
  assert.equal(ctx.queries.length, 1);
  assert.equal(ctx.queries[0].sql, 'select public.tg_run_action($1::jsonb) as r');
  assert.deepEqual(JSON.parse(ctx.queries[0].params[0]), { token: 'tok_ABCDEFGH', action: 'ap', chat_id: 5 });
  assert.deepEqual(sent().map((s) => s.method), ['answerCallbackQuery', 'editMessageReplyMarkup', 'sendMessage']);
  assert.equal(sent()[0].body.text, 'Approved');
});

test('telegram: used token → DB error message shown as alert, buttons kept', async () => {
  fetchStub = stubFetch(() => ({ json: { ok: true } }));
  const ctx = fakeCtx({ env, body: { callback_query: { id: 'q1', from: { id: 5 }, data: 'tok_ABCDEFGH:ap', message: { message_id: 9, chat: { id: 5 } } } },
    responder: () => { throw new Error('This button was already used'); } });
  const res = await tgw.handler(fakeReq({ headers: H }), ctx);
  assert.equal(res.status, 200);
  assert.deepEqual(sent().map((s) => s.method), ['answerCallbackQuery']);
  assert.equal(sent()[0].body.text, 'This button was already used');
  assert.equal(sent()[0].body.show_alert, true);
});

test('telegram: reject asks for a reason; reply runs rj with comment as param', async () => {
  fetchStub = stubFetch(() => ({ json: { ok: true } }));
  const ask = fakeCtx({ env, body: { callback_query: { id: 'q1', from: { id: 5 }, data: 'tok_ABCDEFGH:rj', message: { message_id: 9, chat: { id: 5 } } } } });
  await tgw.handler(fakeReq({ headers: H }), ask);
  assert.equal(ask.queries.length, 0, 'reject without reason runs nothing');
  assert.match(sent()[1].body.text, /ref:tok_ABCDEFGH/);

  const reply = fakeCtx({ env, responder: () => [{ r: { ok: true } }], body: { message: { message_id: 10, chat: { id: 5 }, text: EVIL,
    reply_to_message: { message_id: 11, chat: { id: 5 }, text: 'Reply ... ref:tok_ABCDEFGH' } } } });
  await tgw.handler(fakeReq({ headers: H }), reply);
  assert.equal(reply.queries[0].sql, 'select public.tg_run_action($1::jsonb) as r');
  assert.deepEqual(JSON.parse(reply.queries[0].params[0]), { token: 'tok_ABCDEFGH', action: 'rj', chat_id: 5, comment: EVIL });
});

test('telegram: malformed callback data → "Unknown button", no SQL', async () => {
  fetchStub = stubFetch(() => ({ json: { ok: true } }));
  const ctx = fakeCtx({ env, body: { callback_query: { id: 'q1', from: { id: 5 }, data: `${EVIL}:ap` } } });
  await tgw.handler(fakeReq({ headers: H }), ctx);
  assert.equal(ctx.queries.length, 0);
  assert.equal(sent()[0].body.text, 'Unknown button');
});

test('telegram: invalid JSON body still 200', async () => {
  const ctx = fakeCtx({ env, body: new SyntaxError('bad json') });
  const res = await tgw.handler(fakeReq({ headers: H }), ctx);
  assert.equal(res.status, 200);
});

test('telegram: /stop unlinks', async () => {
  fetchStub = stubFetch(() => ({ json: { ok: true } }));
  const ctx = fakeCtx({ env, body: { message: { message_id: 1, chat: { id: 77 }, text: '/stop' } }, responder: () => [{ r: { ok: true } }] });
  await tgw.handler(fakeReq({ headers: H }), ctx);
  assert.equal(ctx.queries[0].sql, 'select public.tg_unlink_chat($1::jsonb) as r');
  assert.deepEqual(JSON.parse(ctx.queries[0].params[0]), { chat_id: 77 });
});

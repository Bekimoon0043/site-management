import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import daily, { runDailySummary, eatToday } from '../daily-summary.mjs';
import { fakeCtx, fakeReq, stubFetch } from './helpers.mjs';

let fetchStub;
afterEach(() => fetchStub?.restore());

const SECRET = 'cron-secret';
const BOT = '1:BOT';
const PID = '33333333-2222-4333-8444-555555555555';
const plan = { ok: true, date: '2026-12-30', messages: [
  { project_id: PID, chat_id: -100, text: '<b>P1</b>', counts: {} },
  { project_id: 'p2', chat_id: -200, text: '<b>P2</b>', counts: {} },
] };
const responder = () => [{ plan }];

test('daily-summary: CRON_SECRET missing → 403 even with a header', async () => {
  const ctx = fakeCtx({ env: { TELEGRAM_BOT_TOKEN: BOT } });
  const res = await daily.handler(fakeReq({ headers: { 'x-cron-secret': '' } }), ctx);
  assert.equal(res.status, 403);
  assert.equal(ctx.queries.length, 0);
});

test('daily-summary: wrong secret 403, right secret sends one message per channel', async () => {
  fetchStub = stubFetch(() => ({ json: { ok: true } }));
  const env = { CRON_SECRET: SECRET, TELEGRAM_BOT_TOKEN: BOT };
  assert.equal((await daily.handler(fakeReq({ headers: { 'x-cron-secret': 'x' } }), fakeCtx({ env }))).status, 403);

  const ctx = fakeCtx({ env, body: { today: true }, responder });
  const res = await daily.handler(fakeReq({ headers: { 'x-cron-secret': SECRET } }), ctx);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, date: '2026-12-30', sent: [{ project_id: PID, ok: true }, { project_id: 'p2', ok: true }] });
  assert.equal(fetchStub.calls.length, 2);
  assert.deepEqual(fetchStub.calls[0].body, { chat_id: -100, text: '<b>P1</b>', parse_mode: 'HTML', disable_notification: true });
  assert.equal(ctx.queries[0].sql, 'select public.daily_summary_plan($1::jsonb) as plan');
  assert.deepEqual(JSON.parse(ctx.queries[0].params[0]), { date: eatToday() });
});

test('daily-summary: rejects malformed date / project_id without querying', async () => {
  const env = { TELEGRAM_BOT_TOKEN: BOT };
  for (const body of [{ date: "2026-01-01'; drop table x;--" }, { project_id: 'not-a-uuid' }, { date: 5 }]) {
    const ctx = fakeCtx({ env });
    const res = await runDailySummary(ctx, body);
    assert.equal(res.status, 400);
    assert.equal(ctx.queries.length, 0);
  }
});

test('daily-summary: date + project_id passed as a JSON param', async () => {
  fetchStub = stubFetch(() => ({ json: { ok: true } }));
  const ctx = fakeCtx({ env: { TELEGRAM_BOT_TOKEN: BOT }, responder });
  await runDailySummary(ctx, { date: '2026-12-01', project_id: PID });
  assert.equal(ctx.queries[0].sql.includes(PID), false);
  assert.deepEqual(JSON.parse(ctx.queries[0].params[0]), { date: '2026-12-01', project_id: PID });
});

test('daily-summary: missing bot token fails closed (500, no query)', async () => {
  const ctx = fakeCtx({ env: {} });
  const res = await runDailySummary(ctx, {});
  assert.equal(res.status, 500);
  assert.equal(ctx.queries.length, 0);
});

test('daily-summary: plan error → 500', async () => {
  const ctx = fakeCtx({ env: { TELEGRAM_BOT_TOKEN: BOT }, responder: () => { throw new Error('boom'); } });
  const res = await runDailySummary(ctx, {});
  assert.equal(res.status, 500);
});

test('eatToday is UTC+3', () => {
  assert.equal(eatToday(Date.UTC(2026, 11, 31, 21, 30)), '2027-01-01');
  assert.equal(eatToday(Date.UTC(2026, 11, 31, 20, 59)), '2026-12-31');
});

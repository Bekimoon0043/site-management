// API server scheduler, Neon-Free behaviour (no database: app_sched.jobs is faked in memory):
//   * the per-minute timer does nothing — not even a query — unless a request touched the DB within
//     SM_SCHED_IDLE_MINUTES; dispatch-notifications is never run by the timer (on demand only);
//   * the cron tick (trigger 'http') runs every due job, dispatch last;
//   * writes trigger a debounced dispatchPending (debounce, minimum interval, max wait);
//   * which requests count as DB activity / writes (lib/app.mjs).
//
//   node supabase/tests/server-scheduler.test.mjs

import { isWrite, touchesDb } from '../../local-server/lib/app.mjs';
import { BUILTIN_JOBS, ON_DEMAND_JOBS, createScheduler } from '../../local-server/lib/scheduler.mjs';

let passed = 0;
let failed = 0;
const ok = (cond, msg) => {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeDb() {
  const minute = new Date(Math.floor(Date.now() / 60000) * 60000 - 10 * 60000);
  const jobs = [
    { name: 'dispatch-notifications', spec: '* * * * *', command: 'js:dispatch-notification#dispatchPending', active: true, last_minute: minute },
    { name: 'run-alert-rules', spec: '* * * * *', command: 'select app.run_alert_rules()', active: true, last_minute: minute },
  ];
  const state = { queries: 0, execs: [], order: [] };
  const db = {
    async query(sql, params = []) {
      state.queries++;
      if (/^select name, spec, command, active, last_minute from app_sched\.jobs/.test(sql)) return { rows: jobs.map((j) => ({ ...j })) };
      if (/^update app_sched\.jobs set last_minute/.test(sql)) {
        const j = jobs.find((x) => x.name === params[0]);
        if (!j || (j.last_minute && j.last_minute >= params[1])) return { rows: [] };
        j.last_minute = params[1];
        state.order.push(j.name);
        return { rows: [{ command: j.command }] };
      }
      return { rows: [] };
    },
    async exec(sql) { state.execs.push(sql); },
  };
  return { db, jobs, state };
}

try {
  console.log('Built-in jobs');
  ok(BUILTIN_JOBS.some((j) => j.name === 'dispatch-notifications') && ON_DEMAND_JOBS.has('dispatch-notifications'), 'dispatch-notifications stays registered, marked on-demand');

  console.log('\nIdle gating');
  {
    const { db, state } = fakeDb();
    let now = 1_000_000;
    let dispatched = 0;
    const s = createScheduler({
      db, asService: (fn) => fn(), loadFunctionModule: async () => ({ dispatchPending: async () => { dispatched++; } }),
      makeJobCtx: () => ({}), catchupMinutes: 60, idleMinutes: 4, clock: () => now, log: { warn: () => {} },
    });
    ok(await s.timerTick() === null && state.queries === 0, 'never active: the timer does nothing and sends no query');
    s.noteRequest();
    ok(s.isActive(), 'a request makes it active');
    const r = await s.timerTick();
    ok(Array.isArray(r) && r.some((x) => x.name === 'run-alert-rules' && x.status === 'ok'), 'active: the timer runs due jobs');
    ok(!r.some((x) => x.name === 'dispatch-notifications') && dispatched === 0, 'the timer never runs dispatch-notifications');
    now += 3 * 60_000;
    ok(s.isActive(), 'still active 3 minutes after the last request');
    now += 60_000 + 1;
    const q = state.queries;
    ok(await s.timerTick() === null && state.queries === q, 'idle after SM_SCHED_IDLE_MINUTES (4): no evaluation, no query');
    const t = await s.tick({ trigger: 'http', now: new Date(Date.now() + 60_000) });
    ok(t.some((x) => x.name === 'dispatch-notifications' && x.status === 'ok') && dispatched === 1, 'the cron tick runs dispatch-notifications');
    ok(state.order.at(-1) === 'dispatch-notifications', 'the cron tick runs dispatch after the other due jobs');
    ok(t.some((x) => x.name === 'run-alert-rules'), 'the cron tick catches up the other due jobs');
  }
  {
    const { db } = fakeDb();
    const s = createScheduler({ db, asService: (fn) => fn(), loadFunctionModule: async () => ({}), makeJobCtx: () => ({}), idleMinutes: 0, log: { warn: () => {} } });
    s.noteRequest();
    ok(await s.timerTick() === null, 'SM_SCHED_IDLE_MINUTES=0 turns the timer off entirely');
  }
  {
    const prev = process.env.SM_SCHED_IDLE_MINUTES;
    process.env.SM_SCHED_IDLE_MINUTES = 'abc';
    let threw = false;
    try { createScheduler({ db: fakeDb().db, asService: (fn) => fn() }); } catch { threw = true; }
    ok(threw, 'invalid SM_SCHED_IDLE_MINUTES is refused');
    if (prev === undefined) delete process.env.SM_SCHED_IDLE_MINUTES; else process.env.SM_SCHED_IDLE_MINUTES = prev;
  }

  console.log('\nActivity-driven dispatch (debounce 60 ms, min interval 300 ms)');
  {
    const { db } = fakeDb();
    const runs = [];
    const s = createScheduler({
      db, asService: (fn) => fn(), makeJobCtx: () => ({}), log: { warn: () => {} },
      loadFunctionModule: async () => ({ dispatchPending: async () => { runs.push(Date.now()); } }),
      dispatchDebounceMs: 60, dispatchMinIntervalMs: 300,
    });
    s.noteRequest({ write: true });
    await sleep(150);
    ok(runs.length === 0, 'not started (SM_SCHEDULER off): writes do not dispatch');
    s.start();
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) { s.noteRequest({ write: true }); await sleep(10); }
    await sleep(150);
    ok(runs.length === 1, `a burst of 5 writes → one dispatch (${runs.length})`);
    ok(runs[0] - t0 >= 60, 'it waits for the debounce');
    s.noteRequest({ write: true });
    await sleep(120);
    ok(runs.length === 1, 'a write right after a dispatch waits for the minimum interval');
    await sleep(350);
    ok(runs.length === 2 && runs[1] - runs[0] >= 295, `… then dispatches once (${runs.length}, ${runs[1] - runs[0]} ms apart)`);
    s.noteRequest({ write: false });
    await sleep(400);
    ok(runs.length === 2, 'reads never dispatch');
    // continuous writes (every 20 ms, debounce never quiet) are still dispatched within max wait
    const before = runs.length;
    const end = Date.now() + 900;
    while (Date.now() < end) { s.noteRequest({ write: true }); await sleep(20); }
    ok(runs.length - before >= 2, `continuous writes still dispatch at most every interval (${runs.length - before} in 0.9 s)`);
    s.stop();
    const n = runs.length;
    s.noteRequest({ write: true });
    await sleep(400);
    ok(runs.length === n, 'stop() cancels pending dispatch');
  }
  {
    const { db, jobs } = fakeDb();
    jobs[0].active = false;
    let n = 0;
    const s = createScheduler({ db, asService: (fn) => fn(), makeJobCtx: () => ({}), log: { warn: () => {} },
      loadFunctionModule: async () => ({ dispatchPending: async () => { n++; } }) });
    const r = await s.dispatchNow();
    ok(r.status === 'skipped' && n === 0, 'an inactive dispatch-notifications job is respected');
    jobs[0].active = true;
    await s.reload();
    const failing = createScheduler({ db, asService: (fn) => fn(), makeJobCtx: () => ({}), log: { warn: () => {} },
      loadFunctionModule: async () => ({ dispatchPending: async () => { throw new Error('boom'); } }) });
    ok((await failing.dispatchNow()).status === 'error', 'a failing dispatch is reported, not thrown');
  }

  console.log('\nWhich requests count (lib/app.mjs)');
  ok(touchesDb('GET', '/rest/v1/projects') && touchesDb('POST', '/auth/v1/token') && touchesDb('POST', '/storage/v1/object/attachments/a.png') && touchesDb('POST', '/functions/v1/admin-users'), 'auth, rest, storage, functions touch the DB');
  ok(!touchesDb('GET', '/health') && !touchesDb('GET', '/storage/v1/object/sign/attachments/p/a.png'), 'health and signed downloads do not');
  ok(isWrite('POST', '/rest/v1/rpc/approve', 200) && isWrite('PATCH', '/rest/v1/x', 204) && isWrite('POST', '/functions/v1/admin-users', 200), 'successful REST writes and function calls are writes');
  ok(!isWrite('GET', '/rest/v1/x', 200) && !isWrite('POST', '/rest/v1/x', 403) && !isWrite('POST', '/functions/v1/_cron/tick', 200) && !isWrite('POST', '/auth/v1/token', 200), 'reads, failures, the cron tick and sign-ins are not');
} catch (e) {
  failed++;
  console.error('  ✗ unexpected error:', e);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

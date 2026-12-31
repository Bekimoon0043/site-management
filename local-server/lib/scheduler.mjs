// In-process job scheduler (replaces pg_cron, which Neon's free plan cannot run usefully).
//
// Jobs live in app_sched.jobs (name, 5-field UTC cron spec, command). They come from:
//   * the migrations: every cron.schedule('name', 'spec', 'sql') / cron.unschedule('name') call in
//     supabase/migrations/*.sql is read from the SOURCE TEXT at migration time — the migrations
//     only call pg_cron when the extension is installed (and three look-ahead jobs and
//     run-alert-rules are documented in comments only), so executing them would register nothing;
//   * the cron.schedule() stand-in (bootstrap.mjs), for SQL that schedules at run time;
//   * BUILTIN_JOBS below: JavaScript exports of local-server/functions/*.mjs.
//
// Running — built for Neon Free, whose compute suspends after 5 idle minutes and is billed while awake:
//   * POST /functions/v1/_cron/tick (CRON_SECRET; Railway cron, e.g. every 30 min) runs every due job
//     (catch-up) and dispatches pending notifications. This is the only clock that wakes the database.
//   * The in-process timer (SM_SCHEDULER=1, default on with DATABASE_URL) fires every minute but only
//     evaluates due jobs while requests have touched the database within the last SM_SCHED_IDLE_MINUTES
//     (default 4) — i.e. while Neon is awake anyway. Idle, it does nothing (no query).
//   * Notifications are dispatched on activity: after a successful write (non-GET /rest/v1 or a function
//     call) the server calls noteRequest(), which runs dispatchPending debounced (3 s, at most every 10 s).
//     ON_DEMAND jobs (dispatch-notifications) are therefore skipped by the timer.
// In each tick, every active job whose spec matched a minute within
// the last SM_SCHED_CATCHUP_MINUTES and later than its last_minute is CLAIMED with
//   update app_sched.jobs set last_minute = <that minute> where name = $1 and last_minute < <that minute>
// — an atomic row update, so with several instances exactly one runs it. SQL jobs run in one
// transaction as the privileged owner (claims role service_role); the outcome is recorded in
// app_sched.jobs (last_status/last_error/…) and app_sched.runs (kept 30 days).
// Whether anything is due is decided from an in-memory copy of the job list, so idle minutes do
// not query the database (Neon can scale to zero between jobs).

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Cron expressions: minute hour day-of-month month day-of-week (UTC)
// ---------------------------------------------------------------------------

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'] },
  { name: 'day of week', min: 0, max: 7, names: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] },
];
const MACROS = { '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *' };

function parseField(text, f) {
  const set = new Set();
  const val = (s) => {
    const i = f.names ? f.names.indexOf(s.toLowerCase()) : -1;
    const n = i >= 0 ? i + (f.min === 1 ? 1 : 0) : Number(s);
    if (!/^\w+$/.test(s) || !Number.isInteger(n) || n < f.min || n > f.max) throw new Error(`bad ${f.name} "${s}"`);
    return n;
  };
  for (const part of text.split(',')) {
    const [range, stepText] = part.split('/');
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad step in ${f.name} "${part}"`);
    let lo, hi;
    if (range === '*') { lo = f.min; hi = f.max; }
    else if (range.includes('-')) { const [a, b] = range.split('-'); lo = val(a); hi = val(b); }
    else { lo = val(range); hi = stepText === undefined ? lo : f.max; }
    if (lo > hi) throw new Error(`bad range in ${f.name} "${part}"`);
    for (let n = lo; n <= hi; n += step) set.add(n);
  }
  return set;
}

/** Parse a 5-field cron spec (or @daily etc.). Throws on invalid input. */
export function parseCron(spec) {
  const text = MACROS[String(spec).trim().toLowerCase()] ?? String(spec).trim();
  const parts = text.split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron spec needs 5 fields: "${spec}"`);
  const [minute, hour, dom, month, dow] = parts.map((p, i) => parseField(p, FIELDS[i]));
  if (dow.has(7)) dow.add(0);
  return { minute, hour, dom, month, dow, domAny: parts[2] === '*', dowAny: parts[4] === '*' };
}

/** Does the (UTC) minute of `d` match? Day-of-month and day-of-week are OR-ed when both are restricted (as in cron). */
export function cronMatches(c, d) {
  if (!c.minute.has(d.getUTCMinutes()) || !c.hour.has(d.getUTCHours()) || !c.month.has(d.getUTCMonth() + 1)) return false;
  const domOk = c.dom.has(d.getUTCDate());
  const dowOk = c.dow.has(d.getUTCDay());
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dowOk;
  if (c.dowAny) return domOk;
  return domOk || dowOk;
}

const floorMinute = (d) => new Date(Math.floor(d.getTime() / 60000) * 60000);

/** The latest matching minute in (now - windowMinutes, now], or null. */
export function latestMatch(c, now, windowMinutes) {
  let t = floorMinute(now);
  for (let i = 0; i < windowMinutes; i++, t = new Date(t.getTime() - 60000)) if (cronMatches(c, t)) return t;
  return null;
}

// ---------------------------------------------------------------------------
// Jobs declared in migration source text
// ---------------------------------------------------------------------------

// Reads SQL string literals ('…' with '' escapes, or $tag$…$tag$) starting at i.
function readLiteral(s, i) {
  while (/\s/.test(s[i])) i++;
  if (s[i] === "'") {
    let out = ''; i++;
    for (;;) {
      if (i >= s.length) return null;
      if (s[i] === "'") { if (s[i + 1] === "'") { out += "'"; i += 2; continue; } return { value: out, end: i + 1 }; }
      out += s[i++];
    }
  }
  const m = /^\$([a-z_]*)\$/i.exec(s.slice(i));
  if (m) {
    const close = s.indexOf(m[0], i + m[0].length);
    if (close < 0) return null;
    return { value: s.slice(i + m[0].length, close), end: close + m[0].length };
  }
  return null;
}

/** All cron.schedule(name, spec, command) / cron.unschedule(name) calls in a SQL text, in order. */
export function scanCronCalls(sql) {
  const out = [];
  const re = /cron\.(schedule|unschedule)\s*\(/g;
  let m;
  while ((m = re.exec(sql))) {
    const args = [];
    let i = m.index + m[0].length;
    for (;;) {
      const lit = readLiteral(sql, i);
      if (!lit) break;
      args.push(lit.value);
      i = lit.end;
      while (/\s/.test(sql[i])) i++;
      if (sql[i] === ',') { i++; continue; }
      break;
    }
    if (sql[i] !== ')') continue;
    if (m[1] === 'schedule' && args.length === 3) out.push({ op: 'schedule', name: args[0], spec: args[1], command: args[2] });
    else if (m[1] === 'unschedule' && args.length === 1) out.push({ op: 'unschedule', name: args[0] });
  }
  return out;
}

/** Final job set declared by the migration files (applied in file order). */
export function migrationJobs(migrationsDir) {
  const jobs = new Map();
  for (const f of readdirSync(migrationsDir).filter((x) => x.endsWith('.sql')).sort()) {
    for (const c of scanCronCalls(readFileSync(join(migrationsDir, f), 'utf8'))) {
      if (c.op === 'schedule') jobs.set(c.name, { name: c.name, spec: c.spec, command: c.command, file: f });
      else jobs.delete(c.name);
    }
  }
  return jobs;
}

// JavaScript jobs: js:<module in local-server/functions>#<export> [JSON argument]
// onDemand: not run by the per-minute timer — triggered by activity (noteRequest) and by the cron tick,
// where its every-minute spec makes it due on each tick.
export const BUILTIN_JOBS = [
  { name: 'dispatch-notifications', spec: '* * * * *', command: 'js:dispatch-notification#dispatchPending', onDemand: true },
  { name: 'daily-summary', spec: '0 15 * * *', command: 'js:daily-summary#runDailySummary {"today":true}' },
];

export const ON_DEMAND_JOBS = new Set(BUILTIN_JOBS.filter((j) => j.onDemand).map((j) => j.name));
const DISPATCH_JOB = 'dispatch-notifications';

const envInt = (name, def, min, max, env = process.env) => {
  const raw = (env[name] ?? '').trim();
  if (!raw) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return n;
};

const parseJsCommand = (command) => {
  const m = /^js:([a-z0-9][a-z0-9_-]*)#([A-Za-z_$][\w$]*)(?:\s+(.+))?$/s.exec(command.trim());
  if (!m) return null;
  return { module: m[1], exportName: m[2], arg: m[3] ? JSON.parse(m[3]) : undefined };
};

/**
 * Upsert the migration-declared and built-in jobs (runs inside the migration step's transaction on
 * client c). Spec/command follow the source; `active` (an operator switch) is kept. New jobs start
 * at the current minute, so nothing fires retroactively.
 */
export async function registerMigrationJobs(c, migrationsDir, { functionsDir } = {}) {
  const rows = [...migrationJobs(migrationsDir).values()].map((j) => ({ ...j, source: 'migrations' }));
  for (const j of BUILTIN_JOBS) {
    const js = parseJsCommand(j.command);
    if (functionsDir && !existsSync(join(functionsDir, `${js.module}.mjs`))) continue;
    rows.push({ ...j, source: 'builtin' });
  }
  for (const j of rows) {
    parseCron(j.spec);   // a bad spec in a migration should fail loudly at deploy time
    await c.query(
      `insert into app_sched.jobs (name, spec, command, source, last_minute) values ($1, $2, $3, $4, date_trunc('minute', now()))
       on conflict (name) do update set spec = excluded.spec, command = excluded.command, source = excluded.source, updated_at = now()
       where (app_sched.jobs.spec, app_sched.jobs.command, app_sched.jobs.source) is distinct from (excluded.spec, excluded.command, excluded.source)`,
      [j.name, j.spec, j.command, j.source]);
  }
  await c.query(`delete from app_sched.jobs where source in ('migrations', 'builtin') and not (name = any ($1::text[]))`,
    [rows.map((j) => j.name)]);
  return rows.map((j) => j.name);
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/**
 * deps: { db, asService, loadFunctionModule(name), makeJobCtx(jobName), catchupMinutes,
 *         statementTimeoutMs, log,
 *         idleMinutes (default SM_SCHED_IDLE_MINUTES or 4), dispatchDebounceMs (3000),
 *         dispatchMinIntervalMs (10000), clock (() => ms, default Date.now) }
 */
export function createScheduler(deps) {
  const { db, asService, log = console } = deps;
  const catchup = deps.catchupMinutes ?? 60;
  const idleMs = (deps.idleMinutes ?? envInt('SM_SCHED_IDLE_MINUTES', 4, 0, 1440)) * 60_000;
  const debounceMs = deps.dispatchDebounceMs ?? 3000;
  const minIntervalMs = deps.dispatchMinIntervalMs ?? 10_000;
  const maxWaitMs = Math.max(debounceMs, minIntervalMs);   // continuous writes cannot postpone dispatch forever
  const clock = deps.clock ?? Date.now;
  let lastActivity = -Infinity;    // last request that touched the database (clock ms)
  let enabled = false;             // start() — activity dispatch and the timer run only when started
  let jobs = null;           // [{ name, spec, command, active, last_minute: Date|null, parsed|error }]
  let loadedAt = 0;
  let timer = null;
  const running = new Set();

  async function reload() {
    const rows = (await db.query('select name, spec, command, active, last_minute from app_sched.jobs order by name')).rows;
    jobs = rows.map((r) => {
      let parsed = null, error = null;
      try { parsed = parseCron(r.spec); } catch (e) { error = e.message; }
      return { ...r, last_minute: r.last_minute ? new Date(r.last_minute) : null, parsed, error };
    });
    loadedAt = Date.now();
  }

  async function runCommand(job) {
    const js = job.command.trim().startsWith('js:') ? parseJsCommand(job.command) : null;
    if (job.command.trim().startsWith('js:')) {
      if (!js) throw new Error(`invalid js job command "${job.command}"`);
      const mod = await deps.loadFunctionModule(js.module);
      const fn = mod?.[js.exportName];
      if (typeof fn !== 'function') throw new Error(`${js.module}.mjs has no export ${js.exportName}()`);
      return js.arg === undefined ? fn(deps.makeJobCtx(job.name)) : fn(deps.makeJobCtx(job.name), js.arg);
    }
    return asService(() => db.exec(job.command), { statementTimeoutMs: deps.statementTimeoutMs });
  }

  /** Run every due job once. Returns [{ name, minute, status: 'ok'|'error'|'skipped', error?, ms? }]. */
  async function tick({ now = new Date(), trigger = 'timer', only = null } = {}) {
    if (!jobs || Date.now() - loadedAt > 3600_000) await reload();
    const results = [];
    // On-demand jobs (notification dispatch) last, so they deliver what the other jobs just created.
    const order = [...jobs].sort((a, b) => ON_DEMAND_JOBS.has(a.name) - ON_DEMAND_JOBS.has(b.name));
    for (const j of order) {
      if (only && j.name !== only) continue;
      if (!j.active || !j.parsed || running.has(j.name)) continue;
      if (trigger === 'timer' && ON_DEMAND_JOBS.has(j.name) && !only) continue;
      const due = latestMatch(j.parsed, now, catchup);
      if (!due || (j.last_minute && j.last_minute >= due)) continue;
      const claimed = (await db.query(
        `update app_sched.jobs set last_minute = $2, last_started_at = now(), last_status = 'running', updated_at = now()
          where name = $1 and active and (last_minute is null or last_minute < $2) returning command`, [j.name, due])).rows[0];
      j.last_minute = due;
      if (!claimed) { results.push({ name: j.name, minute: due.toISOString(), status: 'skipped' }); continue; }
      running.add(j.name);
      const t0 = Date.now();
      let error = null;
      try { await runCommand({ ...j, command: claimed.command }); } catch (e) { error = e?.message ?? String(e); }
      finally { running.delete(j.name); }
      const ms = Date.now() - t0;
      if (error) log.warn?.(`scheduler: ${j.name} failed: ${error}`);
      try {
        await db.query(
          `update app_sched.jobs set last_finished_at = now(), last_status = $2, last_error = $3, last_duration_ms = $4,
                  run_count = run_count + 1, updated_at = now() where name = $1`, [j.name, error ? 'error' : 'ok', error, ms]);
        await db.query(
          `insert into app_sched.runs (name, scheduled_minute, started_at, finished_at, ok, error, trigger)
           values ($1, $2, now() - make_interval(secs => $3::float8 / 1000), now(), $4, $5, $6)`,
          [j.name, due, ms, !error, error, trigger]);
        await db.query(`delete from app_sched.runs where name = $1 and started_at < now() - interval '30 days'`, [j.name]);
      } catch (e) {
        log.warn?.(`scheduler: could not record ${j.name}: ${e.message}`);
      }
      results.push({ name: j.name, minute: due.toISOString(), status: error ? 'error' : 'ok', ...(error ? { error } : {}), ms });
    }
    if (results.length) await reload().catch(() => {});
    // Jobs (escalations, reminders, alert rules) create notifications: deliver them while the DB is awake.
    if (enabled && results.some((r) => r.status === 'ok' && r.name !== DISPATCH_JOB)
      && !results.some((r) => r.name === DISPATCH_JOB && r.status === 'ok')) requestDispatch();
    return results;
  }

  // ---- activity ---------------------------------------------------------------

  /** Is the database (probably) awake — a request touched it within SM_SCHED_IDLE_MINUTES? */
  const isActive = () => clock() - lastActivity < idleMs;

  /** Per-minute timer body: evaluates due jobs only while the database is awake anyway. */
  async function timerTick(opts = {}) {
    if (!isActive()) return null;
    return tick({ ...opts, trigger: 'timer' });
  }

  // Debounced dispatch: runs debounceMs after the last write, but at most every minIntervalMs and no later
  // than maxWaitMs after the first write of a burst.
  let dTimer = null, dPending = false, dFirst = null, dLastRun = -Infinity, dRunning = null;
  function armDispatch() {
    if (!dPending || dRunning) return;
    const now = clock();
    const due = Math.max(Math.min(now + debounceMs, dFirst + maxWaitMs), dLastRun + minIntervalMs);
    clearTimeout(dTimer);
    dTimer = setTimeout(() => { dTimer = null; void dispatchNow(); }, Math.max(0, due - now));
    dTimer.unref?.();
  }
  function requestDispatch() {
    if (!enabled) return;
    if (!dPending) { dPending = true; dFirst = clock(); }
    armDispatch();
  }
  /** Run the dispatch job now (no minute claim: dispatchPending claims each notification itself). */
  async function dispatchNow() {
    if (dRunning) return dRunning;
    dPending = false; dFirst = null; dLastRun = clock();
    dRunning = (async () => {
      try {
        if (!jobs || Date.now() - loadedAt > 3600_000) await reload();
        const j = jobs.find((x) => x.name === DISPATCH_JOB);
        if (!j?.active) return { status: 'skipped' };
        await runCommand(j);
        return { status: 'ok' };
      } catch (e) {
        log.warn?.(`scheduler: ${DISPATCH_JOB} failed: ${e?.message ?? e}`);
        return { status: 'error', error: e?.message ?? String(e) };
      } finally {
        dRunning = null;
        if (dPending) armDispatch();
      }
    })();
    return dRunning;
  }

  /**
   * Called by the HTTP server after each request that touched the database. write: a successful
   * non-GET /rest/v1 request or function call — it may have created notifications.
   */
  function noteRequest({ write = false } = {}) {
    lastActivity = clock();
    if (write) requestDispatch();
  }

  function start() {
    if (timer) return;
    enabled = true;
    const arm = () => {
      const delay = 60_000 - (Date.now() % 60_000) + 500;
      timer = setTimeout(async () => {
        try { await timerTick(); } catch (e) { log.warn?.(`scheduler: tick failed: ${e.message}`); }
        if (timer) arm();
      }, delay);
    };
    arm();
  }
  const stop = () => { clearTimeout(timer); timer = null; clearTimeout(dTimer); dTimer = null; dPending = false; enabled = false; };
  const list = () => (jobs ?? []).map(({ parsed, ...j }) => j);
  const status = () => ({ enabled, active: isActive(), lastActivity, dispatchPending: dPending, idleMinutes: idleMs / 60_000 });

  return { tick, timerTick, start, stop, reload, list, noteRequest, requestDispatch, dispatchNow, isActive, status };
}

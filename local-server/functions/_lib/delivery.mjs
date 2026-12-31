// Outbound delivery shared by send-push, dispatch-notification and daily-summary:
// Expo push (→ FCM on Android), Telegram Bot API, and the notification fan-out.
//
// All SQL is parameterised ($1, $2 …); identifiers are fixed strings. Values coming from requests
// or the database are only ever passed as params.

export const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
export const EXPO_BATCH = 100; // Expo accepts at most 100 messages per request.
export const HTTP_TIMEOUT_MS = 10_000;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NOTIFICATION_COLS = 'n.id, n.user_id, n.title, n.body, n.entity_type, n.entity_id, n.is_critical';

/** Never let the bot token end up in logs: report only the error kind. */
const errKind = (e) => (e && typeof e === 'object' ? e.name || 'Error' : 'Error');

// ---------------------------------------------------------------------------
// Telegram
// ---------------------------------------------------------------------------

/** Calls a Telegram Bot API method. Returns the parsed JSON, or null on any failure. */
export async function telegram(ctx, bot, method, body) {
  if (!bot) return null;
  try {
    const res = await fetch(`https://api.telegram.org/bot${bot}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    return await res.json();
  } catch (e) {
    ctx.log?.('telegram', method, 'failed:', errKind(e));
    return null;
  }
}

// ---------------------------------------------------------------------------
// Expo push
// ---------------------------------------------------------------------------

export function pushMessages(n, tokens) {
  return tokens.map((token) => ({
    to: token,
    title: n.title,
    body: n.body ?? undefined,
    sound: 'default',
    priority: n.is_critical ? 'high' : 'default',
    channelId: n.is_critical ? 'critical' : 'default',
    data: { notification_id: n.id, entity_type: n.entity_type, entity_id: n.entity_id },
  }));
}

/**
 * Sends a notification to all of the user's Expo push tokens, in batches of EXPO_BATCH, and
 * deletes tokens Expo reports as DeviceNotRegistered. Returns { sent, removed, failed } or null
 * when the user has no tokens.
 */
export async function sendPush(ctx, n) {
  const { rows } = await ctx.adminQuery('select token from public.push_tokens where user_id = $1', [n.user_id]);
  const tokens = rows.map((r) => r.token).filter((t) => typeof t === 'string' && t.length > 0);
  if (!tokens.length) return null;

  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  const access = ctx.env?.EXPO_ACCESS_TOKEN;
  if (access) headers.Authorization = `Bearer ${access}`;

  const dead = [];
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < tokens.length; i += EXPO_BATCH) {
    const batch = tokens.slice(i, i + EXPO_BATCH);
    const messages = pushMessages(n, batch);
    try {
      const res = await fetch(EXPO_PUSH_URL, {
        method: 'POST', headers, body: JSON.stringify(messages), signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      const result = await res.json().catch(() => null);
      if (!res.ok) {
        failed += batch.length;
        ctx.log?.('expo push http', res.status);
        continue;
      }
      sent += batch.length;
      const tickets = Array.isArray(result?.data) ? result.data : [];
      tickets.forEach((t, k) => {
        if (t?.status === 'error' && t?.details?.error === 'DeviceNotRegistered' && batch[k]) dead.push(batch[k]);
      });
    } catch (e) {
      failed += batch.length;
      ctx.log?.('expo push failed:', errKind(e));
    }
  }
  if (dead.length) await ctx.adminQuery('delete from public.push_tokens where token = any($1::text[])', [dead]);
  return { sent, removed: dead.length, failed };
}

// ---------------------------------------------------------------------------
// Notification fan-out (dispatch-notification)
// ---------------------------------------------------------------------------

export async function loadNotification(ctx, id) {
  const { rows } = await ctx.adminQuery(
    `select ${NOTIFICATION_COLS} from public.notifications n where n.id = $1`, [id]);
  return rows[0] ?? null;
}

/**
 * Atomically claims one notification for delivery. Returns the row, or null when it does not
 * exist or was already claimed (by the scheduler or an earlier webhook call).
 */
export async function claimNotification(ctx, id) {
  const { rows } = await ctx.adminQuery(
    `with c as (
       insert into app.notification_dispatch (notification_id)
       select n.id from public.notifications n where n.id = $1
       on conflict (notification_id) do nothing
       returning notification_id)
     select ${NOTIFICATION_COLS} from public.notifications n join c on c.notification_id = n.id`, [id]);
  return rows[0] ?? null;
}

/** Atomically claims up to `limit` undelivered notifications not older than `maxAgeMinutes`. */
export async function claimPending(ctx, limit, maxAgeMinutes) {
  const { rows } = await ctx.adminQuery(
    `with c as (
       insert into app.notification_dispatch (notification_id)
       select n.id from public.notifications n
        where n.created_at > now() - make_interval(mins => $2::int)
          and not exists (select 1 from app.notification_dispatch d where d.notification_id = n.id)
        order by n.created_at
        limit $1::int
       on conflict (notification_id) do nothing
       returning notification_id)
     select ${NOTIFICATION_COLS} from public.notifications n join c on c.notification_id = n.id
      order by n.created_at`, [limit, maxAgeMinutes]);
  return rows;
}

async function recordResult(ctx, id, result) {
  try {
    await ctx.adminQuery(
      'update app.notification_dispatch set done_at = now(), result = $2::jsonb where notification_id = $1',
      [id, JSON.stringify(result)]);
  } catch (e) {
    ctx.log?.('dispatch: could not record result', errKind(e));
  }
}

/**
 * Delivers one notification row per public.notification_dispatch_plan (quiet hours, critical
 * bypass, Telegram link and single-use action buttons are decided in SQL; this only delivers).
 */
export async function deliverNotification(ctx, n) {
  const { rows } = await ctx.adminQuery(
    'select public.notification_dispatch_plan($1::jsonb) as plan', [JSON.stringify({ notification_id: n.id })]);
  const plan = rows[0]?.plan;
  if (!plan?.ok) return { ok: false, error: plan?.error ?? 'no dispatch plan' };
  const out = { quiet: plan.quiet };

  // Push (Expo → FCM).
  if (plan.push) {
    const push = await sendPush(ctx, n);
    if (push) out.push = push;
  }

  // Telegram (with single-use action buttons when the user can act).
  if (plan.telegram) {
    const bot = ctx.env?.TELEGRAM_BOT_TOKEN;
    if (bot) {
      const r = await telegram(ctx, bot, 'sendMessage', { ...plan.telegram, disable_web_page_preview: true });
      out.telegram = r?.ok ?? false;
    } else {
      out.telegram = 'not_configured';
    }
  }

  // SMS for critical alerts (FR-NT-03) — gateway not contracted yet; plan.sms says when to send.
  if (plan.sms) out.sms = 'not_configured';

  return { ok: true, ...out };
}

/**
 * Scheduler entry point: claim and deliver every pending notification. Call it every minute (and,
 * optionally, right after the API inserts notifications). Delivery is at-most-once: a notification
 * is claimed before sending, so a crash mid-send loses that delivery rather than duplicating it.
 *
 * Env: DISPATCH_BATCH_SIZE (default 50), DISPATCH_MAX_AGE_MINUTES (default 60).
 */
export async function dispatchPending(ctx, opts = {}) {
  const limit = clampInt(opts.limit ?? ctx.env?.DISPATCH_BATCH_SIZE, 50, 1, 500);
  const maxAge = clampInt(opts.maxAgeMinutes ?? ctx.env?.DISPATCH_MAX_AGE_MINUTES, 60, 1, 7 * 24 * 60);
  const claimed = await claimPending(ctx, limit, maxAge);
  const results = [];
  for (const n of claimed) {
    let r;
    try {
      r = await deliverNotification(ctx, n);
    } catch (e) {
      ctx.log?.('dispatch failed for', n.id, errKind(e));
      r = { ok: false, error: 'delivery failed' };
    }
    await recordResult(ctx, n.id, r);
    results.push({ id: n.id, ...r });
  }
  return { claimed: claimed.length, results };
}

export { recordResult };

function clampInt(v, dflt, min, max) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

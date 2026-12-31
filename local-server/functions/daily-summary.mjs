// daily-summary — Node port of supabase/functions/daily-summary. Daily project summary to linked
// Telegram groups (project_channels with kind 'daily_summary'). Text is built in SQL
// (public.daily_summary_plan).
//
// Trigger (old): pg_cron + pg_net at 18:00 EAT (15:00 UTC) POSTing {"today": true} with x-cron-secret
//   (documented in the Deno source; not created by any migration).
// Trigger (new): Neon has no pg_net (and pg_cron is not used), so the server's scheduler calls
//   `runDailySummary(ctx, { today: true })` (exported below) at 15:00 UTC daily — in-process, no
//   secret needed. The HTTP endpoint stays for manual runs / an external cron (e.g. Railway cron):
//     POST /functions/v1/daily-summary   x-cron-secret: $CRON_SECRET
//   Body: {} → yesterday (EAT); {"today": true} → today; {"date": "YYYY-MM-DD"}; optional "project_id".
//   Mount WITHOUT requiring a user JWT; the shared secret is the authentication.
//
// Env: CRON_SECRET (required for HTTP — refused when unset), TELEGRAM_BOT_TOKEN (required to send;
//      500 "telegram not configured" when unset).

import { headerSecretOk, forbidden, text, json } from './_lib/security.mjs';
import { telegram, UUID_RE } from './_lib/delivery.mjs';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Ethiopia is UTC+3 all year. */
export const eatToday = (now = Date.now()) => new Date(now + 3 * 3600e3).toISOString().slice(0, 10);

/**
 * Builds and sends the summaries. opts: { date?: 'YYYY-MM-DD', today?: boolean, project_id?: uuid }.
 * Returns { status, body } like a handler response.
 */
export async function runDailySummary(ctx, opts = {}) {
  const body = opts && typeof opts === 'object' ? opts : {};
  if (body.date !== undefined && (typeof body.date !== 'string' || !DATE_RE.test(body.date))) {
    return json({ ok: false, error: 'date must be YYYY-MM-DD' }, 400);
  }
  if (body.project_id !== undefined && (typeof body.project_id !== 'string' || !UUID_RE.test(body.project_id))) {
    return json({ ok: false, error: 'project_id must be a uuid' }, 400);
  }
  const bot = ctx.env?.TELEGRAM_BOT_TOKEN;
  if (!bot) return json({ ok: false, error: 'telegram not configured' }, 500);

  const date = body.date ?? (body.today === true ? eatToday() : undefined);
  let data;
  try {
    const { rows } = await ctx.adminQuery('select public.daily_summary_plan($1::jsonb) as plan',
      [JSON.stringify({ date, project_id: body.project_id })]);
    data = rows[0]?.plan;
  } catch (e) {
    ctx.log?.('daily-summary plan failed', e?.message ?? e);
    return json({ ok: false, error: 'could not build summary' }, 500);
  }

  const messages = Array.isArray(data?.messages) ? data.messages : [];
  const sent = await Promise.all(messages.map(async (m) => {
    const r = await telegram(ctx, bot, 'sendMessage',
      { chat_id: m.chat_id, text: m.text, parse_mode: 'HTML', disable_notification: true });
    return { project_id: m.project_id, ok: r?.ok ?? false };
  }));
  return json({ ok: true, date: data?.date, sent });
}

export default {
  name: 'daily-summary',
  async handler(req, ctx) {
    if (!headerSecretOk(req, 'x-cron-secret', ctx.env?.CRON_SECRET)) return forbidden();
    if (req.method !== 'POST') return text('method not allowed', 405);
    const body = await ctx.readJson().catch(() => ({}));
    return runDailySummary(ctx, body ?? {});
  },
};

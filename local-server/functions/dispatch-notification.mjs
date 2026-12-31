// dispatch-notification — Node port of supabase/functions/dispatch-notification (backlog F1,
// FR-NT-02). Fans a notification out to push and Telegram per the user's notification_prefs.
// Channel decisions (quiet hours in EAT, critical bypass, Telegram link, single-use Approve/Reject
// buttons) are made in SQL by public.notification_dispatch_plan — this only delivers.
//
// Trigger (old): Supabase Database Webhook on public.notifications INSERT → this function, header
//   x-webhook-secret. Neon has no Database Webhooks / pg_net, so in the new setup:
//   1. PRIMARY: the server's scheduler calls `dispatchPending(ctx)` (re-exported below) a few
//      seconds after writes (debounced) and on each cron tick — not every minute, so an idle Neon
//      compute can suspend (lib/scheduler.mjs). It claims undelivered notifications in app.notification_dispatch (see
//      supabase/migrations/20261231000100_notification_dispatch.sql) and delivers them. No webhook needed. The API may also call
//      it right after an RPC that creates notifications, for lower latency.
//   2. OPTIONAL: this HTTP endpoint, same payload as the old webhook, for external callers:
//        POST /functions/v1/dispatch-notification   x-webhook-secret: $DISPATCH_WEBHOOK_SECRET
//        {"type":"INSERT","table":"notifications","record":{"id":"<uuid>"}}
//      It claims the id in the same ledger, so it never double-sends with the scheduler.
//      Mount WITHOUT requiring a user JWT; the shared secret is the authentication.
//
// Env: DISPATCH_WEBHOOK_SECRET (falls back to PUSH_WEBHOOK_SECRET; HTTP refused when neither set),
//      TELEGRAM_BOT_TOKEN (Telegram skipped, reported "not_configured", when unset),
//      EXPO_ACCESS_TOKEN (optional), DISPATCH_BATCH_SIZE (default 50, scheduler),
//      DISPATCH_MAX_AGE_MINUTES (default 60 — older undelivered notifications are not sent).
//
// Security: secret compared in constant time; only the notification id is taken from the payload.

import { headerSecretOk, envFirst, forbidden, text, json } from './_lib/security.mjs';
import { claimNotification, deliverNotification, recordResult, UUID_RE } from './_lib/delivery.mjs';

export { dispatchPending, deliverNotification } from './_lib/delivery.mjs';

export default {
  name: 'dispatch-notification',
  async handler(req, ctx) {
    const secret = envFirst(ctx.env, 'DISPATCH_WEBHOOK_SECRET', 'PUSH_WEBHOOK_SECRET');
    if (!headerSecretOk(req, 'x-webhook-secret', secret)) return forbidden();
    if (req.method !== 'POST') return text('method not allowed', 405);

    const payload = await ctx.readJson().catch(() => null);
    const id = payload?.record?.id;
    if (payload?.type !== 'INSERT' || payload?.table !== 'notifications' || typeof id !== 'string') return text('ignored');
    if (!UUID_RE.test(id)) return text('ignored');

    const n = await claimNotification(ctx, id);
    if (!n) return json({ ok: false, error: 'notification not found or already dispatched' });
    let r;
    try {
      r = await deliverNotification(ctx, n);
    } catch (e) {
      ctx.log?.('dispatch-notification failed', e?.name ?? 'Error');
      r = { ok: false, error: 'delivery failed' };
    }
    await recordResult(ctx, n.id, r);
    return json(r);
  },
};

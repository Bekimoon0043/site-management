// send-push — Node port of supabase/functions/send-push (FR-NT-01). LEGACY: push only.
// dispatch-notification (and its dispatchPending() scheduler helper) supersedes it and also sends
// Telegram per the user's prefs. Do not run both for the same notifications: send-push does not
// use the dispatch ledger, so a notification would be pushed twice.
//
// Trigger (old): Supabase Database Webhook on public.notifications INSERT, header x-webhook-secret.
// Trigger (new): nothing by default — the scheduler calls dispatchPending() instead. Kept so an
//   external caller that still POSTs the webhook payload keeps working:
//     POST /functions/v1/send-push   x-webhook-secret: $PUSH_WEBHOOK_SECRET
//     {"type":"INSERT","table":"notifications","record":{"id":"<uuid>"}}
//   Mount WITHOUT requiring a user JWT; the shared secret is the authentication.
//
// Env: PUSH_WEBHOOK_SECRET (required — every request is refused when unset),
//      EXPO_ACCESS_TOKEN (optional, for Expo "enhanced push security").
//
// Security: secret compared in constant time; only the notification id is taken from the payload —
// recipient and text are read from the database.

import { headerSecretOk, forbidden, text, json } from './_lib/security.mjs';
import { loadNotification, sendPush, UUID_RE } from './_lib/delivery.mjs';

export default {
  name: 'send-push',
  async handler(req, ctx) {
    if (!headerSecretOk(req, 'x-webhook-secret', ctx.env?.PUSH_WEBHOOK_SECRET)) return forbidden();
    if (req.method !== 'POST') return text('method not allowed', 405);

    const payload = await ctx.readJson().catch(() => null);
    const id = payload?.record?.id;
    if (payload?.type !== 'INSERT' || payload?.table !== 'notifications' || typeof id !== 'string') return text('ignored');
    if (!UUID_RE.test(id)) return text('ignored');

    const n = await loadNotification(ctx, id);
    if (!n) return text('not found');
    const r = await sendPush(ctx, n);
    if (!r) return text('no tokens');
    return json({ sent: r.sent, removed: r.removed, failed: r.failed });
  },
};

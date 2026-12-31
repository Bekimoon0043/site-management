// telegram-webhook — Node port of supabase/functions/telegram-webhook (backlog F1).
//
// Trigger: Telegram calls it (push model). Register once, pointing at the new API host:
//   curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
//     -d url=https://<api-host>/functions/v1/telegram-webhook \
//     -d secret_token=$TELEGRAM_WEBHOOK_SECRET -d 'allowed_updates=["message","callback_query"]'
//   Mount WITHOUT requiring a user JWT; the X-Telegram-Bot-Api-Secret-Token header authenticates.
//
// Handles:
//   /start <code>   link this chat to the user who created the code in the app (tg_link_chat)
//   /stop           unlink (tg_unlink_chat)
//   inline buttons  callback_data "<token>:<ap|rj|rv|rt|ak>" → tg_run_action, which runs the normal
//                   RPC as the token's user (app.run_action_as: RLS, limits, audit apply). Tokens are
//                   single-use and consumed in SQL inside the same statement/transaction.
//   Reject          asks for a reason with ForceReply; the reply (carrying "ref:<token>") runs it.
//
// Env: TELEGRAM_WEBHOOK_SECRET (required — every request refused with 401 when unset or wrong),
//      TELEGRAM_BOT_TOKEN (required — 503 without processing when unset, so no action runs that
//      cannot be confirmed to the user; Telegram retries later).

import { headerSecretOk, text } from './_lib/security.mjs';
import { telegram } from './_lib/delivery.mjs';

const CALLBACK = /^([A-Za-z0-9_-]{8,40}):([a-z]{2})$/;
const REF = /ref:([A-Za-z0-9_-]{8,40})/;
const START = /^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{6,64})$/;
const DONE = { ap: 'Approved', rj: 'Rejected', rv: 'Reviewed', rt: 'Returned', ak: 'Acknowledged' };

export const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Calls a jsonb→jsonb service RPC. The function name is a fixed identifier chosen here. */
const RPCS = new Set(['tg_link_chat', 'tg_unlink_chat', 'tg_run_action']);
async function rpc(ctx, fn, p) {
  if (!RPCS.has(fn)) throw new Error('unknown rpc');
  const { rows } = await ctx.adminQuery(`select public.${fn}($1::jsonb) as r`, [JSON.stringify(p)]);
  return rows[0]?.r ?? null;
}

function bot(ctx) {
  const token = ctx.env.TELEGRAM_BOT_TOKEN;
  const tg = (method, body) => telegram(ctx, token, method, body);
  const say = (chat_id, msg, extra = {}) => tg('sendMessage', { chat_id, text: msg, parse_mode: 'HTML', ...extra });
  return { tg, say };
}

/** Database errors raised by run_action_as carry user-facing messages ("This button was already used"). */
async function runAction(ctx, token, action, chatId, comment) {
  try {
    const data = await rpc(ctx, 'tg_run_action', { token, action, chat_id: chatId, comment });
    return { ok: true, data };
  } catch (e) {
    return { ok: false, message: typeof e?.message === 'string' && e.message ? e.message : 'Action failed' };
  }
}

async function onMessage(ctx, m) {
  const { say } = bot(ctx);
  const chatId = m?.chat?.id;
  if (typeof chatId !== 'number') return;
  const msg = (typeof m.text === 'string' ? m.text : '').trim();

  const start = START.exec(msg);
  if (start) {
    let data = null;
    let err = null;
    try {
      data = await rpc(ctx, 'tg_link_chat', { code: start[1], chat_id: chatId, username: m.from?.username });
    } catch (e) {
      err = e?.message;
    }
    if (err || !data?.ok) return say(chatId, esc(data?.error ?? err ?? 'Could not link this chat.'));
    return say(chatId, `Linked to <b>${esc(data.full_name || 'your account')}</b>. You will receive approvals and alerts here. Send /stop to unlink.`);
  }
  if (/^\/start\b/.test(msg)) return say(chatId, 'Open the app → Profile → Connect Telegram to get a link.');
  if (/^\/stop\b/.test(msg)) {
    await rpc(ctx, 'tg_unlink_chat', { chat_id: chatId });
    return say(chatId, 'This chat is no longer linked. You will not receive notifications here.');
  }

  // Reason for a rejection (reply to our ForceReply prompt).
  const replied = m.reply_to_message?.text;
  const ref = typeof replied === 'string' ? REF.exec(replied) : null;
  if (ref) {
    if (!msg) return say(chatId, 'Please type the reason.');
    const res = await runAction(ctx, ref[1], 'rj', chatId, msg);
    return say(chatId, res.ok ? `Rejected: ${esc(msg)}` : esc(res.message));
  }
}

async function onCallback(ctx, q) {
  const { tg, say } = bot(ctx);
  const chatId = q.message?.chat?.id ?? q.from?.id;
  const parsed = CALLBACK.exec(typeof q.data === 'string' ? q.data : '');
  if (!parsed || typeof chatId !== 'number') {
    return tg('answerCallbackQuery', { callback_query_id: q.id, text: 'Unknown button' });
  }
  const [, token, code] = parsed;

  if (code === 'rj') {
    await tg('answerCallbackQuery', { callback_query_id: q.id });
    return say(chatId, `Reply to this message with the reason for rejecting.\n<code>ref:${token}</code>`,
      { reply_markup: { force_reply: true, input_field_placeholder: 'Reason' } });
  }

  const res = await runAction(ctx, token, code, chatId);
  await tg('answerCallbackQuery', {
    callback_query_id: q.id, text: res.ok ? DONE[code] ?? 'Done' : res.message.slice(0, 190), show_alert: !res.ok,
  });
  if (res.ok && q.message) {
    await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } });
    await say(chatId, `${DONE[code] ?? 'Done'} ✓`, { reply_to_message_id: q.message.message_id });
  }
}

export default {
  name: 'telegram-webhook',
  async handler(req, ctx) {
    if (!headerSecretOk(req, 'x-telegram-bot-api-secret-token', ctx.env?.TELEGRAM_WEBHOOK_SECRET)) {
      return text('unauthorized', 401);
    }
    if (req.method !== 'POST') return text('method not allowed', 405);
    if (!ctx.env?.TELEGRAM_BOT_TOKEN) return text('not configured', 503);
    try {
      const update = await ctx.readJson();
      if (update?.callback_query) await onCallback(ctx, update.callback_query);
      else if (update?.message) await onMessage(ctx, update.message);
    } catch (e) {
      ctx.log?.('telegram-webhook error', e?.name ?? 'Error');
    }
    // Always 200 so Telegram does not retry (tokens are single-use anyway).
    return text('ok');
  },
};

// Push delivery for notifications (FR-NT-01). Wire it up with a Database
// Webhook: table public.notifications, event INSERT, type "Supabase Edge
// Function" -> send-push, header x-webhook-secret: $PUSH_WEBHOOK_SECRET. Sends through the Expo push
// service, which forwards to Firebase Cloud Messaging on Android.
//
// Security: refuses every request when PUSH_WEBHOOK_SECRET is not set, compares it in constant time, and
// takes only the notification id from the payload — recipient and text are read from the database.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { headerSecretOk } from '../_shared/security.ts';

interface WebhookPayload {
  type: 'INSERT';
  table: string;
  record: { id: string };
}

Deno.serve(async (req) => {
  if (!headerSecretOk(req, 'x-webhook-secret', Deno.env.get('PUSH_WEBHOOK_SECRET'))) {
    return new Response('forbidden', { status: 403 });
  }

  const payload = (await req.json()) as WebhookPayload;
  if (payload.type !== 'INSERT' || payload.table !== 'notifications' || typeof payload.record?.id !== 'string') return new Response('ignored');

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false },
  });
  const { data: n } = await admin.from('notifications')
    .select('id, user_id, title, body, entity_type, entity_id, is_critical').eq('id', payload.record.id).maybeSingle();
  if (!n) return new Response('not found');
  const { data: tokens } = await admin.from('push_tokens').select('token').eq('user_id', n.user_id);
  if (!tokens?.length) return new Response('no tokens');

  const messages = tokens.map(({ token }) => ({
    to: token,
    title: n.title,
    body: n.body ?? undefined,
    sound: 'default',
    priority: n.is_critical ? 'high' : 'default',
    channelId: n.is_critical ? 'critical' : 'default',
    data: { notification_id: n.id, entity_type: n.entity_type, entity_id: n.entity_id },
  }));

  const res = await fetch('https://exp.host/--/api/v2/push/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(messages),
  });
  const result = await res.json();

  // Drop tokens Expo reports as no longer registered.
  const tickets: { status: string; details?: { error?: string } }[] = result?.data ?? [];
  const dead = tickets
    .map((t, i) => (t.status === 'error' && t.details?.error === 'DeviceNotRegistered' ? tokens[i].token : null))
    .filter((t): t is string => !!t);
  if (dead.length) await admin.from('push_tokens').delete().in('token', dead);

  return new Response(JSON.stringify({ sent: messages.length, removed: dead.length }), {
    headers: { 'Content-Type': 'application/json' },
  });
});

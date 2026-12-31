-- Dispatch ledger for local-server/functions (replaces the Supabase Database Webhook on
-- public.notifications INSERT). The scheduler calls dispatchPending() every minute; it claims
-- undelivered notifications by inserting their id here (ON CONFLICT DO NOTHING makes the claim
-- atomic, so two schedulers / the HTTP path can never deliver the same notification twice).
-- A separate table is used instead of a column on public.notifications so that claiming does not
-- touch notifications.updated_at (which clients sync on).
--
-- Idempotent: safe to run more than once. Run AFTER the main schema (needs schema app and
-- public.notifications).

create table if not exists app.notification_dispatch (
  notification_id uuid primary key references public.notifications (id) on delete cascade,
  claimed_at      timestamptz not null default now(),
  done_at         timestamptz,
  result          jsonb
);

create index if not exists notifications_created_idx on public.notifications (created_at);

-- Mark everything that already exists as handled, so the first scheduler run after the move does
-- not re-send old notifications (Supabase already delivered them via the webhook).
insert into app.notification_dispatch (notification_id, claimed_at, done_at, result)
select id, now(), now(), '{"backfill": true}'::jsonb from public.notifications
on conflict (notification_id) do nothing;

-- Only the server (privileged connection) uses this table.
revoke all on table app.notification_dispatch from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on table app.notification_dispatch from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table app.notification_dispatch from authenticated';
  end if;
end $$;

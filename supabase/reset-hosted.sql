-- =============================================================================
-- Site Materials Management — RESET a hosted Supabase project (step 0 of a clean reinstall)
--
-- !!! THIS PERMANENTLY DELETES ALL APP DATA !!!
-- Projects, BOQ, schedules, requests, POs, stock, payments, certificates, diaries … everything in the
-- `public` and `app` schemas. There is no undo. Take a backup first if you might need anything
-- (Dashboard → Database → Backups, or Table Editor → export CSV).
--
-- Kept:
--   * User accounts (Authentication → Users) and their passwords.
--     Name, phone, role and active flag are saved to schema sm_backup here, and
--     restore-users.sql puts them back after setup.
--   * Uploaded files in the `attachments` storage bucket. Their database records are gone, so they become
--     orphans. Empty the bucket in Dashboard → Storage if you want them removed.
--
-- Clean reinstall, in the SQL Editor, each script once, in this order:
--   1. reset-hosted.sql      (this file)
--   2. setup-1.sql
--   3. setup-2.sql
--   4. setup-3.sql
--   5. setup-4.sql
--   6. restore-users.sql
-- =============================================================================

-- 1. Save the user profiles (only if the app was installed).
create schema if not exists sm_backup;
do $$
begin
  if to_regclass('public.profiles') is not null then
    drop table if exists sm_backup.profiles;
    execute 'create table sm_backup.profiles as
             select id, full_name, email, phone, role::text as role, is_active from public.profiles';
  end if;
end $$;
revoke all on schema sm_backup from anon, authenticated;

-- 2. Stop the app's scheduled jobs (pg_cron), so they do not call functions that no longer exist.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $c$
      select cron.unschedule(jobname) from cron.job
      where jobname in ('generate-lookahead', 'lookahead-reminders', 'refresh-lookahead', 'run-alert-rules',
                        'sm-holiday-reminders', 'sm-security-reminders', 'sm-message-retention', 'sm-hse-reminders', 'sm-access-expiry', 'sm-notice-reminders', 'sm-warranty-reminders', 'sm-advance-reminders')
    $c$;
  end if;
end $$;

-- 3. Remove the app's trigger on new sign-ups, then the app's schemas.
drop trigger if exists on_auth_user_created on auth.users;
drop schema if exists app cascade;
drop schema if exists public cascade;

-- 4. Recreate an empty public schema with Supabase's standard privileges
--    (the setup scripts then tighten them again).
create schema public;
grant usage on schema public to postgres, anon, authenticated, service_role;
alter default privileges in schema public grant all on tables    to postgres, anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to postgres, anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to postgres, anon, authenticated, service_role;

notify pgrst, 'reload schema';

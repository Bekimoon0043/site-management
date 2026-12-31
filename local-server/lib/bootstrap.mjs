// Bootstrap SQL: the Supabase pieces the migrations expect (roles, auth + storage shims) plus the
// server's own bookkeeping (migration ledger, scheduler tables, a pg_cron stand-in).
//
// Must run as a NON-superuser database owner (Neon's neondb_owner: CREATEROLE, CREATEDB, not
// superuser, usually no BYPASSRLS), so:
//   * roles are created only when missing; BYPASSRLS on service_role is attempted and dropped if
//     not permitted (nothing here relies on it: privileged work runs as the owner, which owns
//     every table and therefore is not subject to RLS — no table uses FORCE ROW LEVEL SECURITY);
//   * the owner is granted membership of anon/authenticated/service_role so `SET LOCAL ROLE` works
//     (PG16+ gives a role's creator ADMIN but not SET membership);
//   * pg_cron is not required: when it is absent a `cron` schema with schedule()/unschedule()/job
//     is created that records jobs in app_sched.jobs for the in-process scheduler.
// Everything is idempotent; it runs on every start, inside one transaction.

export const BOOTSTRAP_SQL = `
do $$
declare r text; v_has boolean;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = r) then
      execute format('create role %I nologin', r);
    end if;
  end loop;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    begin
      create role service_role nologin bypassrls;
    exception when insufficient_privilege then
      create role service_role nologin;
      raise notice 'service_role created without BYPASSRLS (not permitted for %); privileged work runs as the owner', current_user;
    end;
  end if;
  -- SET ROLE needs membership; a superuser has it implicitly.
  if not (select rolsuper from pg_roles where rolname = current_user) then
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      begin
        v_has := pg_has_role(current_user, r, 'SET');           -- PG16+
      exception when others then
        v_has := pg_has_role(current_user, r, 'MEMBER');
      end;
      if not v_has then
        begin
          execute format('grant %I to %I', r, current_user);
        exception when others then
          raise warning 'could not grant % to % (%): SET ROLE % will fail', r, current_user, sqlerrm, r;
        end;
      end if;
    end loop;
  end if;
end $$;

create schema if not exists auth;
create table if not exists auth.users (
  id uuid primary key, email text unique, phone text unique, encrypted_password text,
  raw_user_meta_data jsonb not null default '{}', raw_app_meta_data jsonb not null default '{}',
  banned boolean not null default false, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create table if not exists auth.refresh_tokens (token text primary key, user_id uuid not null, revoked boolean not null default false,
  created_at timestamptz not null default now());
-- Sessions (lib/auth.mjs): every refresh token belongs to a session; the session's assurance level
-- (aal1 password, aal2 after a TOTP code) and methods carry over to the tokens a refresh issues.
alter table auth.refresh_tokens add column if not exists session_id uuid;
alter table auth.refresh_tokens add column if not exists aal text not null default 'aal1';
alter table auth.refresh_tokens add column if not exists amr jsonb not null default '[]';
create index if not exists refresh_tokens_user_id_idx on auth.refresh_tokens (user_id) where not revoked;
create index if not exists refresh_tokens_session_id_idx on auth.refresh_tokens (session_id);
revoke all on auth.refresh_tokens from public;
create or replace function auth.uid() returns uuid language sql stable as
  $f$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $f$;
create or replace function auth.role() returns text language sql stable as
  $f$ select nullif(current_setting('request.jwt.claim.role', true), '') $f$;
create or replace function auth.jwt() returns jsonb language sql stable as
  $f$ select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb,
                      jsonb_strip_nulls(jsonb_build_object('sub', nullif(current_setting('request.jwt.claim.sub', true), ''),
                                                           'role', nullif(current_setting('request.jwt.claim.role', true), '')))) $f$;
create schema if not exists storage;
create table if not exists storage.buckets (id text primary key, name text, public boolean);
create table if not exists storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
alter table storage.objects enable row level security;
create or replace function storage.foldername(name text) returns text[] language sql immutable as
  $f$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $f$;
grant usage on schema public, auth, storage to anon, authenticated;
create table if not exists public._local_migrations (name text primary key, applied_at timestamptz default now());

-- In-process scheduler (replaces pg_cron; see local-server/lib/scheduler.mjs).
create schema if not exists app_sched;
revoke all on schema app_sched from public;
create table if not exists app_sched.jobs (
  name text primary key,
  spec text not null,                 -- 5-field cron, UTC
  command text not null,              -- SQL, or js:<function module>#<export>
  active boolean not null default true,
  source text not null default 'cron.schedule',
  last_minute timestamptz,            -- the scheduled minute last claimed (one run per minute, all instances)
  last_started_at timestamptz,
  last_finished_at timestamptz,
  last_status text,                   -- running | ok | error
  last_error text,
  last_duration_ms int,
  run_count int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now());
create table if not exists app_sched.runs (
  id bigserial primary key, name text not null, scheduled_minute timestamptz not null,
  started_at timestamptz not null default now(), finished_at timestamptz, ok boolean, error text, trigger text);
create index if not exists runs_name_started on app_sched.runs (name, started_at desc);

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then return; end if;
  if to_regnamespace('cron') is null then
    create schema cron;
    revoke all on schema cron from public;
  end if;
  -- Signatures match pg_cron's, so cron.schedule()/unschedule() in SQL keep working.
  create or replace function cron.schedule(job_name text, schedule text, command text) returns bigint
  language sql as $f$
    insert into app_sched.jobs as j (name, spec, command, source, last_minute)
    values (job_name, schedule, command, 'cron.schedule', date_trunc('minute', now()))
    on conflict (name) do update set spec = excluded.spec, command = excluded.command, active = true,
      source = 'cron.schedule', updated_at = now()
    returning 0::bigint
  $f$;
  create or replace function cron.schedule(schedule text, command text) returns bigint
  language sql as $f$ select cron.schedule('job-' || left(md5(command), 12), schedule, command) $f$;
  create or replace function cron.unschedule(job_name text) returns boolean
  language sql as $f$
    with d as (delete from app_sched.jobs where name = job_name returning 1) select exists (select 1 from d)
  $f$;
  create or replace view cron.job as
    select (row_number() over (order by name))::bigint as jobid, spec as schedule, command, 'localhost'::text as nodename,
           5432 as nodeport, current_database()::text as database, current_user::text as username, active, name as jobname
    from app_sched.jobs;
  revoke all on all functions in schema cron from public;
  revoke all on all tables in schema cron from public;
end $$;
`;

export const GRANTS_SQL = `
grant select, insert, update, delete on all tables in schema public to authenticated;
grant select on all tables in schema public to anon;
revoke all on public._local_migrations from anon, authenticated;
`;

// After the migrations (NOT before: 20261223000060_security_hardening turns mfa_enforced on for a fresh
// database when auth.mfa_factors already exists, which would lock out every approval before the
// server has an MFA flow). Same columns as Supabase Auth's table, so tools/import-supabase-users.mjs
// can copy verified TOTP factors. No grants: secrets are readable by the owner role only.
export const POST_MIGRATION_SQL = `
create table if not exists auth.mfa_factors (
  id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  friendly_name text,
  factor_type text not null default 'totp',
  status text not null default 'unverified',
  secret text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now());
create index if not exists mfa_factors_user_id_idx on auth.mfa_factors (user_id);
-- Server bookkeeping (not in Supabase's table; the importer only writes the columns above):
--   last_used_step   time step of the last accepted code — a code is never accepted twice (replay)
--   failed_attempts / last_failed_at   wrong-code throttle per factor (lib/auth.mjs)
alter table auth.mfa_factors add column if not exists last_used_step bigint;
alter table auth.mfa_factors add column if not exists failed_attempts int not null default 0;
alter table auth.mfa_factors add column if not exists last_failed_at timestamptz;
create table if not exists auth.mfa_challenges (
  id uuid primary key,
  factor_id uuid not null references auth.mfa_factors (id) on delete cascade,
  created_at timestamptz not null default now(),
  verified_at timestamptz,
  ip_address text);
create index if not exists mfa_challenges_factor_id_idx on auth.mfa_challenges (factor_id);
do $$
declare t text;
begin
  foreach t in array array['auth.mfa_factors', 'auth.mfa_challenges'] loop
    execute format('revoke all on %s from public', t);
    if exists (select 1 from pg_roles where rolname = 'anon') then execute format('revoke all on %s from anon', t); end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute format('revoke all on %s from authenticated', t); end if;
  end loop;
end $$;
`;

/**
 * Switches app_settings.mfa_enforced on ONCE (config SM_MFA_ENFORCE; default: production databases only).
 *
 * Why not in the migration: 20261223000060_security_hardening turns it on when auth.mfa_factors exists
 * at the moment the column is added. POST_MIGRATION_SQL creates that table after the migrations on
 * purpose, so a fresh development / test database keeps the switch off (demo accounts, PGlite tests).
 * Now that the server has a TOTP flow, a production database gets the same default as hosted Supabase
 * had — once, recorded in public._local_migrations as 'auth:mfa_enforced_default', so an administrator
 * who later switches it off (which needs an aal2 session) is not overridden on the next start.
 * Users who must enrol (app_settings.mfa_roles) are taken through it by the web console at sign-in.
 */
export const mfaDefaultSql = (enable) => (enable ? `
do $$ begin
  if not exists (select 1 from public._local_migrations where name = 'auth:mfa_enforced_default')
     and to_regclass('public.app_settings') is not null then
    update public.app_settings set mfa_enforced = true where not mfa_enforced;
    insert into public._local_migrations (name) values ('auth:mfa_enforced_default');
  end if;
end $$;` : '');

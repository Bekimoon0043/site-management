-- =============================================================================
-- Site Materials Management — LOAD the public-schema data dumped from Supabase into Neon (psql script)
--
-- Neon does not give you a superuser, so `pg_dump --disable-triggers` / `session_replication_role = replica`
-- are NOT available (both need superuser). This script gets the same effect with what a table OWNER may do:
--   * ALTER TABLE ... DISABLE TRIGGER USER   (our own triggers: audit rows, immutability guards, numbering,
--                                             the on-insert notifications ... must not fire for copied rows)
--   * FOREIGN KEYS STAY ENFORCED, but are made DEFERRABLE for the load so table order and circular
--     references do not matter; they are all checked at the end (SET CONSTRAINTS ALL IMMEDIATE) and turned
--     back into exactly what they were.
-- Everything runs in ONE transaction (BEGIN ... COMMIT below): any error leaves Neon as it was.
-- Schemas copied: public and app (app holds processed_ops — the offline-sync idempotency log — plus
-- approval_sources, notification_dispatch and warranty_repair_log).
--
-- Prerequisites (docs/DEPLOY-NEON-RAILWAY.md, "Data migration"):
--   1. The API has booted once against this Neon database (all migrations applied).
--   2. tools/import-supabase-users.mjs has imported auth.users (profiles reference auth.users).
--   3. The api service is STOPPED (nothing else writes during the load).
--   4. public-data.sql made with:  pg_dump "<supabase>" --data-only --schema=public --schema=app \
--                                  --no-owner --no-privileges -f public-data.sql
--   5. psql connects as the role that OWNS the tables (the one the API ran migrations with, e.g. neondb_owner),
--      using the DIRECT (non -pooler) Neon host.
--
-- Run:
--   psql "<neon direct url>" -v ON_ERROR_STOP=1 -v dump=public-data.sql -f supabase/neon-load-public-data.sql
--   (do NOT add --single-transaction: the script has its own BEGIN/COMMIT.)
--
-- WARNING: step 3 below EMPTIES every table in schemas public and app (except the migration bookkeeping) before the
-- load — that is what makes the result an exact copy of Supabase. Never run it against a database that
-- already holds live data you want to keep.
-- =============================================================================

\set ON_ERROR_STOP on
\if :{?dump}
\else
  \echo 'Pass the dump file: -v dump=public-data.sql'
  \quit
\endif

begin;

-- 1. Foreign keys in public that are not deferrable: remember them and make them deferrable for the load.
create temporary table _sm_tables on commit drop as
  select schemaname, tablename from pg_tables
  where schemaname in ('public', 'app') and not (schemaname = 'public' and tablename = '_local_migrations');
create temporary table _sm_fk_restore on commit drop as
  select c.conrelid::regclass as tbl, c.conname
  from pg_constraint c
  join pg_namespace n on n.oid = c.connamespace
  where n.nspname in ('public', 'app') and c.contype = 'f' and not c.condeferrable;

do $$
declare r record;
begin
  for r in select tbl, conname from _sm_fk_restore loop
    execute format('alter table %s alter constraint %I deferrable initially deferred', r.tbl, r.conname);
  end loop;
end $$;
set constraints all deferred;

-- 2. Disable our own (user) triggers on every copied table. System/FK triggers stay on.
do $$
declare r record;
begin
  for r in select schemaname, tablename from _sm_tables loop
    execute format('alter table %I.%I disable trigger user', r.schemaname, r.tablename);
  end loop;
end $$;

-- 3. Empty the copied tables (rows from seed.sql and the profiles the user import created).
do $$
declare t text;
begin
  select string_agg(format('%I.%I', schemaname, tablename), ', ') into t from _sm_tables;
  if t is not null then execute 'truncate table ' || t; end if;
end $$;

-- 4. The data.
\echo 'Loading' :dump
\i :dump

-- pg_dump set search_path to '' — everything below is schema-qualified.

-- 5. Check every foreign key now (fails, and rolls everything back, on any orphan row).
set constraints all immediate;

-- 6. Put the triggers and the foreign keys back exactly as they were.
do $$
declare r record;
begin
  for r in select schemaname, tablename from pg_temp._sm_tables loop
    execute pg_catalog.format('alter table %I.%I enable trigger user', r.schemaname, r.tablename);
  end loop;
  for r in select tbl, conname from pg_temp._sm_fk_restore loop
    execute pg_catalog.format('alter table %s alter constraint %I not deferrable', r.tbl, r.conname);
  end loop;
end $$;

-- 7. Summary (compare with the same query on Supabase).
select (select pg_catalog.count(*) from public.profiles) as profiles,
       (select pg_catalog.count(*) from auth.users) as auth_users,
       (select pg_catalog.count(*) from auth.users u where not exists (select 1 from public.profiles p where p.id = u.id))
         as logins_without_profile;

commit;
\echo 'Done. Start the api service again.'

-- =============================================================================
-- M02 User access and appointments: project-scoped appointments, time-limited access, read-only project access,
-- project role limits, offboarding, access reviews, effective-rights preview, and a second administrator for
-- admin grants.
--
-- The rule throughout: nothing here can give anyone MORE than they have today. Everything only narrows.
--
--   project_members.starts_on / ends_on / revoked_at   the appointment window. Outside it the person is not a
--                                                      member: app.is_member / is_participant / shares_project
--                                                      return false, so every existing policy and RPC closes.
--   project_members.access_level 'read_only'           the person reads the project but cannot change it:
--                                                      app.require_member refuses writes (all write RPCs call it)
--                                                      and a restrictive policy blocks direct table writes.
--   project_members.project_role                       "limit to role" on this project. Checks that take a project
--                                                      need BOTH the account role and the project role to qualify
--                                                      (intersection), so a project role can only take away:
--                                                      site/workforce/billing/finance/contract guards, the
--                                                      can_see_* visibility helpers, notifications by role, the
--                                                      project-members write policy and design folder levels.
--                                                      Never 'admin' (administrators are global) and never across the
--                                                      internal/external fence.
--   profiles.access_expires_on                         account end date (temporary staff, consultants). After it
--                                                      app.my_role() is null, which closes everything.
--   design_folder_grants.expires_on                    a folder grant stops applying after this date.
--
-- Still on the account (global) role: table policies written as has_role(...) without a project, the approvals
-- inbox and approval RPCs (acting roles), price visibility (app.can_see_prices) — a project role does not change
-- those. Read-only access and the appointment window do apply to them (through is_member / require_member).
--
-- Re-runnable.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Columns
-- ---------------------------------------------------------------------------
alter table public.project_members add column if not exists project_role public.app_role;
alter table public.project_members add column if not exists access_level text not null default 'full';
alter table public.project_members add column if not exists starts_on date;
alter table public.project_members add column if not exists ends_on date;
alter table public.project_members add column if not exists revoked_at timestamptz;
alter table public.project_members add column if not exists revoked_by uuid references public.profiles (id);
alter table public.project_members add column if not exists revoke_reason text;
alter table public.project_members add column if not exists assigned_by uuid references public.profiles (id);
alter table public.project_members add column if not exists note text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'project_members_access_level_chk') then
    alter table public.project_members add constraint project_members_access_level_chk check (access_level in ('full', 'read_only'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'project_members_window_chk') then
    alter table public.project_members add constraint project_members_window_chk check (ends_on is null or starts_on is null or ends_on >= starts_on);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'project_members_note_len') then
    alter table public.project_members add constraint project_members_note_len check (
      (note is null or length(note) <= 500) and (revoke_reason is null or length(revoke_reason) <= 500));
  end if;
end $$;

alter table public.profiles add column if not exists access_expires_on date;
alter table public.design_folder_grants add column if not exists expires_on date;

-- ---------------------------------------------------------------------------
-- Building blocks
-- ---------------------------------------------------------------------------
create or replace function app.window_open(p_starts date, p_ends date, p_revoked timestamptz) returns boolean
language sql stable as $$
  select p_revoked is null and (p_starts is null or p_starts <= current_date) and (p_ends is null or p_ends >= current_date)
$$;

-- Account usable today: active and not past its end date.
create or replace function app.profile_live(p_user uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = p_user and is_active
                 and (access_expires_on is null or access_expires_on >= current_date))
$$;
revoke execute on function app.profile_live(uuid) from public;
grant execute on function app.profile_live(uuid) to authenticated;

create or replace function app.my_role() returns public.app_role
language sql stable security definer set search_path = public as $$
  select role from public.profiles where id = auth.uid() and is_active
    and (access_expires_on is null or access_expires_on >= current_date)
$$;

create or replace function app.is_active_user() returns boolean
language sql stable security definer set search_path = public as $$
  select app.profile_live(auth.uid())
$$;

-- External accounts stay fenced even when inactive or expired (stricter than before: no is_active condition).
create or replace function app.is_external() returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_external_role((select role::text from public.profiles where id = auth.uid()))
$$;

create or replace function app.is_member(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles pr
    where pr.id = auth.uid() and pr.is_active
      and (pr.access_expires_on is null or pr.access_expires_on >= current_date)
      and not app.is_external_role(pr.role::text)
      and (pr.role = 'admin'
           or exists (select 1 from public.project_members m
                      where m.project_id = p_project and m.user_id = pr.id
                        and app.window_open(m.starts_on, m.ends_on, m.revoked_at)))
  )
$$;

create or replace function app.is_participant(p_project uuid, p_user uuid default null) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles pr
    where pr.id = coalesce(p_user, auth.uid()) and pr.is_active
      and (pr.access_expires_on is null or pr.access_expires_on >= current_date)
      and (pr.role = 'admin'
           or exists (select 1 from public.project_members m
                      where m.project_id = p_project and m.user_id = pr.id
                        and app.window_open(m.starts_on, m.ends_on, m.revoked_at)))
  )
$$;

create or replace function app.shares_project(p_other uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select p_other = auth.uid()
      or exists (select 1 from public.profiles o where o.id = p_other and o.role = 'admin')
      or exists (select 1 from public.project_members a join public.project_members b on b.project_id = a.project_id
                 where a.user_id = auth.uid() and b.user_id = p_other
                   and app.window_open(a.starts_on, a.ends_on, a.revoked_at)
                   and app.window_open(b.starts_on, b.ends_on, b.revoked_at))
$$;

-- The caller's (or p_user's) open appointment on a project, if any.
create or replace function app.my_appointment(p_project uuid, p_user uuid default null)
returns table (project_role text, access_level text)
language sql stable security definer set search_path = public as $$
  select m.project_role::text, m.access_level from public.project_members m
  where m.project_id = p_project and m.user_id = coalesce(p_user, auth.uid())
    and app.window_open(m.starts_on, m.ends_on, m.revoked_at)
$$;
revoke execute on function app.my_appointment(uuid, uuid) from public;
grant execute on function app.my_appointment(uuid, uuid) to authenticated;

-- Project role limit: true when there is no limit on this project, or the limit is one of p_roles.
-- Administrators are never limited (they have no project roles).
create or replace function app.project_role_ok(p_project uuid, p_roles text[]) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select a.project_role is null or a.project_role = any (p_roles) from app.my_appointment(p_project) a), true)
$$;
revoke execute on function app.project_role_ok(uuid, text[]) from public;
grant execute on function app.project_role_ok(uuid, text[]) to authenticated;

create or replace function app.require_project_role(p_project uuid, variadic p_roles text[]) returns void
language plpgsql stable as $$
begin
  if not app.project_role_ok(p_project, p_roles) then
    raise exception 'On this project you are limited to the % role, which cannot do this',
      (select replace(a.project_role, '_', ' ') from app.my_appointment(p_project) a) using errcode = '42501';
  end if;
end $$;

-- Role used for display: the project role limit when set, else the account role (admin stays admin).
create or replace function app.role_on(p_project uuid, p_user uuid default null) returns text
language sql stable security definer set search_path = public as $$
  select case
    when pr.role = 'admin' then 'admin'
    when not app.is_participant(p_project, pr.id) then null
    else coalesce((select a.project_role from app.my_appointment(p_project, pr.id) a), pr.role::text)
  end
  from public.profiles pr where pr.id = coalesce(p_user, auth.uid()) and pr.is_active
$$;
revoke execute on function app.role_on(uuid, uuid) from public;
grant execute on function app.role_on(uuid, uuid) to authenticated;

create or replace function app.is_read_only_on(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select a.access_level = 'read_only' from app.my_appointment(p_project) a), false)
     and coalesce(app.my_role()::text, '') <> 'admin'
$$;
revoke execute on function app.is_read_only_on(uuid) from public;
grant execute on function app.is_read_only_on(uuid) to authenticated;

create or replace function app.project_write_ok(p_project uuid) returns boolean
language sql stable as $$ select p_project is null or not app.is_read_only_on(p_project) $$;

-- Every write RPC calls require_member. Read-only members pass only in read-only transactions (GET requests).
create or replace function app.require_member(p_project uuid) returns void
language plpgsql stable as $$
begin
  if p_project is null or not app.is_member(p_project) then
    raise exception 'You are not assigned to this project' using errcode = '42501';
  end if;
  if app.is_read_only_on(p_project) and coalesce(current_setting('transaction_read_only', true), 'off') <> 'on' then
    raise exception 'You have read-only access to this project' using errcode = '42501';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Project-scoped guards and visibility: also need the project role (intersection, never wider)
-- ---------------------------------------------------------------------------
create or replace function app.site_guard(p_project uuid, variadic p_roles text[]) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  perform app.require_member(p_project);
  perform app.require_role_txt(variadic p_roles);
  perform app.require_project_role(p_project, variadic p_roles);
end $$;

create or replace function app.workforce_guard(p_project uuid, variadic p_roles text[]) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  perform app.require_member(p_project);
  perform app.require_role_txt(variadic p_roles);
  perform app.require_project_role(p_project, variadic p_roles);
end $$;

create or replace function app.ca_guard(p_project uuid, variadic p_roles text[]) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  perform app.require_member(p_project);
  perform app.require_role_txt(variadic p_roles);
  perform app.require_project_role(p_project, variadic p_roles);
end $$;

create or replace function app.billing_guard(p_project uuid, variadic p_roles text[]) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  perform app.require_member(p_project);
  perform app.require_role_txt(variadic p_roles);
  perform app.require_project_role(p_project, variadic p_roles);
  if not app.can_see_prices() then
    raise exception 'Client billing needs access to prices — ask the admin to add your role to the price roles' using errcode = '42501';
  end if;
end $$;

create or replace function app.finance_guard(p_project uuid) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  perform app.require_member(p_project);
  perform app.require_role_txt('finance', 'manager', 'coordinator', 'admin');
  perform app.require_project_role(p_project, 'finance', 'manager', 'coordinator', 'admin');
  if not app.can_see_prices() then raise exception 'This report needs access to prices' using errcode = '42501'; end if;
end $$;

create or replace function app.can_see_payments(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_payment_role() and app.is_member(p_project)
     and app.project_role_ok(p_project, array['office_engineer', 'coordinator', 'manager', 'finance', 'admin'])
$$;

create or replace function app.can_see_petty(p_project uuid, p_float uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_member(p_project) and (
       (app.is_payment_role() and app.project_role_ok(p_project, array['office_engineer', 'coordinator', 'manager', 'finance', 'admin']))
    or exists (select 1 from public.petty_cash_floats f where f.id = p_float and f.custodian_id = auth.uid()))
$$;

create or replace function app.can_see_commercial(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_member(p_project)
     and (app.can_see_prices() or app.has_role_txt('office_engineer', 'coordinator', 'manager', 'finance', 'admin'))
     and app.project_role_ok(p_project, array['office_engineer', 'coordinator', 'manager', 'finance', 'admin']
           || coalesce((select price_roles::text[] from public.app_settings where id = 1), array[]::text[]))
$$;

create or replace function app.can_see_securities(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_member(p_project) and app.has_role_txt('office_engineer', 'coordinator', 'manager', 'finance', 'procurement', 'admin')
     and app.project_role_ok(p_project, array['office_engineer', 'coordinator', 'manager', 'finance', 'procurement', 'admin'])
$$;

create or replace function app.can_see_workforce(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_member(p_project) and app.has_role_txt('site_engineer', 'office_engineer', 'coordinator', 'manager', 'finance', 'admin')
     and app.project_role_ok(p_project, array['site_engineer', 'office_engineer', 'coordinator', 'manager', 'finance', 'admin'])
$$;

-- Notifications by role go to people whose appointment is open and whose account role and project role both match.
create or replace function app.notify_roles_txt(p_project uuid, p_roles text[], p_title text, p_body text,
  p_entity_type text, p_entity uuid, p_critical boolean default false) returns void
language sql security definer set search_path = public as $$
  insert into public.notifications (user_id, project_id, title, body, entity_type, entity_id, is_critical)
  select pr.id, p_project, p_title, p_body, p_entity_type, p_entity, p_critical
  from public.profiles pr
  join public.project_members m on m.user_id = pr.id and m.project_id = p_project
  where pr.is_active and (pr.access_expires_on is null or pr.access_expires_on >= current_date)
    and pr.role::text = any (p_roles) and pr.id is distinct from auth.uid()
    and app.window_open(m.starts_on, m.ends_on, m.revoked_at)
    and (m.project_role is null or m.project_role::text = any (p_roles))
$$;

-- Project members: managers/coordinators limited to another role on this project cannot change its team.
drop policy if exists mgmt_write on public.project_members;
create policy mgmt_write on public.project_members for all to authenticated
  using (app.is_member(project_id) and app.has_role('coordinator','manager','admin')
         and app.project_role_ok(project_id, array['coordinator','manager','admin']))
  with check (app.is_member(project_id) and app.has_role('coordinator','manager','admin')
              and app.project_role_ok(project_id, array['coordinator','manager','admin']));

-- ---------------------------------------------------------------------------
-- Design folder levels: expired grants no longer apply; with a project role limit the lower of the two levels.
-- ---------------------------------------------------------------------------
create or replace function app.design_level_as(p_folder uuid, p_user uuid, p_role text) returns text
language plpgsql stable security definer set search_path = public as $$
declare f uuid := p_folder; v_level text; v_depth int := 0;
begin
  while f is not null and v_depth < 20 loop
    select g.level into v_level from public.design_folder_grants g
     where g.folder_id = f and g.user_id = p_user and (g.expires_on is null or g.expires_on >= current_date);
    if found then return v_level; end if;
    select g.level into v_level from public.design_folder_grants g
     where g.folder_id = f and g.role::text = p_role and (g.expires_on is null or g.expires_on >= current_date);
    if found then return v_level; end if;
    select parent_id into f from public.design_folders where id = f;
    v_depth := v_depth + 1;
  end loop;
  return case when p_role in ('manager','coordinator','office_engineer') then 'manage'
              when p_role = 'site_engineer' then 'view' else 'none' end;
end $$;
revoke execute on function app.design_level_as(uuid, uuid, text) from public;

create or replace function app.design_folder_level(p_folder uuid, p_user uuid default null) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  v_user uuid := coalesce(p_user, auth.uid());
  v_role text; v_project uuid; v_limit text; a text; b text;
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = v_user and pr.is_active
    and (pr.access_expires_on is null or pr.access_expires_on >= current_date);
  if v_role is null then return 'none'; end if;
  select project_id into v_project from public.design_folders where id = p_folder;
  if v_project is null then return 'none'; end if;
  if v_role = 'admin' then return 'manage'; end if;
  if not app.is_participant(v_project, v_user) then return 'none'; end if;
  a := app.design_level_as(p_folder, v_user, v_role);
  select ap.project_role into v_limit from app.my_appointment(v_project, v_user) ap;
  if v_limit is null or v_limit = v_role then return a; end if;
  b := app.design_level_as(p_folder, v_user, v_limit);
  return case when app.design_rank(b) < app.design_rank(a) then b else a end;
end $$;

create or replace function app.design_project_rank(p_project uuid, p_user uuid default null) returns int
language sql stable security definer set search_path = public as $$
  select coalesce(max(app.design_rank(app.design_folder_level(f.id, p_user))), case
           when (select role::text from public.profiles where id = coalesce(p_user, auth.uid()) and is_active) = 'admin' then 6
           when app.is_participant(p_project, p_user)
             and (select role::text from public.profiles where id = coalesce(p_user, auth.uid())) in ('manager','coordinator','office_engineer')
             and coalesce((select a.project_role in ('manager','coordinator','office_engineer') or a.project_role is null
                           from app.my_appointment(p_project, p_user) a), true) then 6
           else 0 end)
  from public.design_folders f where f.project_id = p_project and f.archived_at is null
$$;

-- ---------------------------------------------------------------------------
-- Read-only members: no direct writes on any project table (restrictive, so it only narrows).
-- Messages, notifications, devices and the Design section (its own folder levels) are left to their own rules.
-- ---------------------------------------------------------------------------
do $$
declare r record;
begin
  for r in
    select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
      and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'project_id' and not a.attisdropped)
      and c.relname not in ('notifications', 'notification_prefs', 'push_tokens', 'devices', 'audit_log', 'user_module_access')
      and c.relname not like 'design\_%' and c.relname not like 'msg\_%' and c.relname not like 'message%'
      and c.relname not like 'access\_review%'
  loop
    execute format('drop policy if exists read_only_guard_insert on public.%I', r.relname);
    execute format('drop policy if exists read_only_guard_update on public.%I', r.relname);
    execute format('drop policy if exists read_only_guard_delete on public.%I', r.relname);
    execute format('create policy read_only_guard_insert on public.%I as restrictive for insert to authenticated with check (app.project_write_ok(project_id))', r.relname);
    execute format('create policy read_only_guard_update on public.%I as restrictive for update to authenticated using (app.project_write_ok(project_id))', r.relname);
    execute format('create policy read_only_guard_delete on public.%I as restrictive for delete to authenticated using (app.project_write_ok(project_id))', r.relname);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Who may set appointment details
-- ---------------------------------------------------------------------------
-- Which account roles a manager may manage (same table as supabase/functions/_shared/user-admin-policy.js MANAGEABLE).
create or replace function app.can_manage_role(p_caller text, p_target text) returns boolean
language sql immutable as $$
  select case p_caller
    when 'admin' then true
    when 'manager' then p_target in ('store_keeper', 'site_engineer', 'office_engineer', 'security', 'client', 'procurement')
    when 'coordinator' then p_target in ('store_keeper', 'site_engineer', 'office_engineer', 'security', 'client')
    else false end
$$;

-- A project role is a limit inside the account role's world: never admin, never client, never across the fence.
create or replace function app.project_role_valid(p_account text, p_project_role text) returns boolean
language sql immutable as $$
  select p_project_role is null or p_project_role = p_account
      or (p_account not in ('admin', 'client') and p_project_role not in ('admin', 'client')
          and app.is_external_role(p_account) = app.is_external_role(p_project_role))
$$;

create or replace function app.guard_appointment() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_target text; v_caller text := app.my_role()::text; v_changed boolean;
begin
  select role::text into v_target from public.profiles where id = new.user_id;
  if not app.project_role_valid(v_target, new.project_role::text) then
    raise exception 'A % account cannot be limited to the % role', replace(coalesce(v_target, '?'), '_', ' '),
      replace(new.project_role::text, '_', ' ') using errcode = '22023';
  end if;
  if auth.uid() is null or coalesce(auth.role(), '') = 'service_role' then return new; end if;
  v_changed := case when tg_op = 'INSERT' then
      new.project_role is not null or new.access_level <> 'full' or new.starts_on is not null or new.ends_on is not null
      or new.revoked_at is not null
    else
      new.project_role is distinct from old.project_role or new.access_level is distinct from old.access_level
      or new.starts_on is distinct from old.starts_on or new.ends_on is distinct from old.ends_on
      or new.revoked_at is distinct from old.revoked_at
    end;
  if v_changed then
    if new.user_id = auth.uid() and v_caller <> 'admin' then
      raise exception 'You cannot change your own access on a project' using errcode = '42501';
    end if;
    if not app.can_manage_role(v_caller, v_target) then
      raise exception 'Only an administrator can change the access of % accounts', replace(coalesce(v_target, '?'), '_', ' ')
        using errcode = '42501';
    end if;
    if tg_op = 'UPDATE' and new.revoked_at is not null and old.revoked_at is null then
      new.revoked_by := auth.uid();
    elsif new.revoked_at is null then
      new.revoked_by := null; new.revoke_reason := null;
    end if;
    if tg_op = 'INSERT' then new.assigned_by := auth.uid(); end if;
  end if;
  return new;
end $$;
drop trigger if exists guard_appointment on public.project_members;
create trigger guard_appointment before insert or update on public.project_members
  for each row execute function app.guard_appointment();
drop trigger if exists audit on public.project_members;
create trigger audit after insert or update or delete on public.project_members for each row execute function app.audit();

-- Profiles: account end date is admin-only like role / active; nobody changes their own role or end date, and
-- making someone an administrator needs a second person (approve_role_change below).
create or replace function app.guard_profile() returns trigger
language plpgsql as $$
begin
  if new.role = 'admin' and new.access_expires_on is not null then
    raise exception 'Administrator accounts cannot have an end date' using errcode = '22023';
  end if;
  -- Set only inside public.decide_role_change, after the second person's checks.
  if coalesce(current_setting('app.second_person_ok', true), '') = 'on' then return new; end if;
  if (new.role is distinct from old.role or new.is_active is distinct from old.is_active
      or new.access_expires_on is distinct from old.access_expires_on)
     and auth.uid() is not null
     and coalesce(auth.role(), '') <> 'service_role' then
    if not app.has_role('admin') then
      raise exception 'Only an administrator can change roles or deactivate users' using errcode = '42501';
    end if;
    if new.id = auth.uid() and (new.role is distinct from old.role or new.access_expires_on is distinct from old.access_expires_on
                                or (new.is_active is distinct from old.is_active)) then
      raise exception 'You cannot change your own role, end date or active status' using errcode = '42501';
    end if;
    if new.role = 'admin' and old.role <> 'admin' and coalesce(current_setting('app.second_person_ok', true), '') <> 'on' then
      raise exception 'Making someone an administrator needs a second person: send a role-change request' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------------------
-- Role-change requests (two-person rule for administrator grants)
-- ---------------------------------------------------------------------------
create table if not exists public.role_change_requests (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.profiles (id) on delete cascade,
  from_role     public.app_role not null,
  to_role       public.app_role not null,
  reason        text not null check (length(trim(reason)) between 3 and 500),
  status        text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'cancelled')),
  requested_by  uuid not null references public.profiles (id) default auth.uid(),
  requested_at  timestamptz not null default now(),
  decided_by    uuid references public.profiles (id),
  decided_at    timestamptz,
  decision_note text check (decision_note is null or length(decision_note) <= 500)
);
create unique index if not exists role_change_one_pending on public.role_change_requests (user_id) where status = 'pending';
alter table public.role_change_requests enable row level security;
drop policy if exists admin_read on public.role_change_requests;
create policy admin_read on public.role_change_requests for select to authenticated
  using (app.has_role('admin', 'manager') or user_id = auth.uid());
drop trigger if exists audit on public.role_change_requests;
create trigger audit after insert or update or delete on public.role_change_requests for each row execute function app.audit();

-- {user_id, to_role, reason}
create or replace function public.request_role_change(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_user uuid := (p ->> 'user_id')::uuid; v_to text := p ->> 'to_role'; v_from text; v_id uuid;
begin
  if not app.has_role('admin') then raise exception 'Only an administrator can request a role change' using errcode = '42501'; end if;
  if v_user = auth.uid() then raise exception 'You cannot request a role change for yourself' using errcode = '42501'; end if;
  select role::text into v_from from public.profiles where id = v_user;
  if v_from is null then raise exception 'User not found'; end if;
  if v_to is null or not exists (select 1 from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = 'app_role' and e.enumlabel = v_to) then
    raise exception 'Invalid role';
  end if;
  if v_to = v_from then raise exception 'The user already has this role'; end if;
  if nullif(trim(p ->> 'reason'), '') is null then raise exception 'Give the reason for the change'; end if;
  insert into public.role_change_requests (user_id, from_role, to_role, reason, requested_by)
  values (v_user, v_from::public.app_role, v_to::public.app_role, trim(p ->> 'reason'), auth.uid())
  returning id into v_id;
  perform app.notify_user(pr.id, null, 'Role change to approve',
    (select full_name from public.profiles where id = v_user) || ': ' || replace(v_from, '_', ' ') || ' → ' || replace(v_to, '_', ' '),
    'role_change_request', v_id, false)
  from public.profiles pr where pr.role = 'admin' and pr.is_active and pr.id <> auth.uid();
  return jsonb_build_object('ok', true, 'id', v_id, 'status', 'pending');
end $$;

-- Who may approve: another active administrator; when there is no other one, an active manager.
create or replace function app.can_approve_role_change(r public.role_change_requests) returns boolean
language sql stable security definer set search_path = public as $$
  select auth.uid() <> r.requested_by and auth.uid() <> r.user_id and (
    app.has_role('admin')
    or (app.has_role('manager') and not exists (select 1 from public.profiles pr where pr.role = 'admin' and pr.is_active
                                                and pr.id not in (r.requested_by, r.user_id))))
$$;

-- {id, approve: bool, note?}
create or replace function public.decide_role_change(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r public.role_change_requests; v_approve boolean := coalesce((p ->> 'approve')::boolean, false);
begin
  select * into r from public.role_change_requests where id = (p ->> 'id')::uuid for update;
  if not found then raise exception 'Request not found'; end if;
  if r.status <> 'pending' then raise exception 'This request is already %', r.status; end if;
  if r.requested_by = auth.uid() and not v_approve and app.has_role('admin') then
    update public.role_change_requests set status = 'cancelled', decided_by = auth.uid(), decided_at = now(),
      decision_note = nullif(trim(p ->> 'note'), '') where id = r.id;
    return jsonb_build_object('ok', true, 'status', 'cancelled');
  end if;
  if not app.can_approve_role_change(r) then
    raise exception 'A second administrator must decide this request (not the person who asked for it or the person it is for)'
      using errcode = '42501';
  end if;
  if v_approve then
    if (select role from public.profiles where id = r.user_id) <> r.from_role then
      raise exception 'The user''s role has changed since the request; ask again';
    end if;
    perform set_config('app.second_person_ok', 'on', true);
    update public.profiles set role = r.to_role, access_expires_on = case when r.to_role = 'admin' then null else access_expires_on end
     where id = r.user_id;
    perform set_config('app.second_person_ok', '', true);
    update auth.users set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || jsonb_build_object('role', r.to_role::text)
     where id = r.user_id;
  end if;
  update public.role_change_requests set status = case when v_approve then 'approved' else 'rejected' end,
    decided_by = auth.uid(), decided_at = now(), decision_note = nullif(trim(p ->> 'note'), '') where id = r.id;
  perform app.notify_user(r.requested_by, null, 'Role change ' || case when v_approve then 'approved' else 'rejected' end,
    replace(r.from_role::text, '_', ' ') || ' → ' || replace(r.to_role::text, '_', ' '), 'role_change_request', r.id, false);
  return jsonb_build_object('ok', true, 'status', case when v_approve then 'approved' else 'rejected' end);
end $$;

-- ---------------------------------------------------------------------------
-- Appointments: set and end (keeps the row so earlier decisions keep their author)
-- ---------------------------------------------------------------------------
create or replace function app.require_people_manager() returns void
language plpgsql stable as $$
begin
  if not app.has_role('admin', 'manager', 'coordinator') then
    raise exception 'Only management can manage project access' using errcode = '42501';
  end if;
end $$;

-- {project_id, user_id, project_role?, access_level?, starts_on?, ends_on?, note?}
create or replace function public.set_appointment(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; v_user uuid := (p ->> 'user_id')::uuid; v_role text := nullif(p ->> 'project_role', '');
begin
  perform app.require_people_manager();
  if not app.has_role('admin') then
    perform app.require_member(v_project);
    perform app.require_project_role(v_project, 'coordinator', 'manager', 'admin');
  end if;
  if not exists (select 1 from public.profiles where id = v_user) then raise exception 'User not found'; end if;
  if coalesce(p ->> 'access_level', 'full') not in ('full', 'read_only') then raise exception 'Unknown access level'; end if;
  insert into public.project_members (project_id, user_id, project_role, access_level, starts_on, ends_on, note)
  values (v_project, v_user, v_role::public.app_role, coalesce(nullif(p ->> 'access_level', ''), 'full'),
          nullif(p ->> 'starts_on', '')::date, nullif(p ->> 'ends_on', '')::date, nullif(trim(p ->> 'note'), ''))
  on conflict (project_id, user_id) do update set project_role = excluded.project_role, access_level = excluded.access_level,
    starts_on = excluded.starts_on, ends_on = excluded.ends_on, note = excluded.note, revoked_at = null, updated_at = now();
  return jsonb_build_object('ok', true);
end $$;

-- {project_id, user_id, reason}
create or replace function public.end_appointment(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; v_user uuid := (p ->> 'user_id')::uuid;
begin
  perform app.require_people_manager();
  if not app.has_role('admin') then
    perform app.require_member(v_project);
    perform app.require_project_role(v_project, 'coordinator', 'manager', 'admin');
  end if;
  if nullif(trim(p ->> 'reason'), '') is null then raise exception 'Give the reason access is ending'; end if;
  update public.project_members set revoked_at = now(), revoke_reason = trim(p ->> 'reason')
   where project_id = v_project and user_id = v_user and revoked_at is null;
  if not found then raise exception 'This person has no open appointment on the project'; end if;
  return jsonb_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------------------
-- Offboarding checklist and handover of pending work
-- ---------------------------------------------------------------------------
create or replace function public.offboarding_checklist(p_user uuid, p_project uuid default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v jsonb := '{}'::jsonb; v_role text;
begin
  perform app.require_people_manager();
  if p_project is not null and not app.is_member(p_project) then raise exception 'You are not assigned to this project' using errcode = '42501'; end if;
  select role::text into v_role from public.profiles where id = p_user;
  if v_role is null then raise exception 'User not found'; end if;
  -- Coordinators/managers only see people on projects they share (admins everyone).
  if not app.has_role('admin') and not app.shares_project(p_user) then raise exception 'You can only check people on your projects' using errcode = '42501'; end if;

  v := v || jsonb_build_object('tools', coalesce((
    select jsonb_agg(jsonb_build_object('id', t.id, 'project_id', t.project_id, 'tag', t.tag, 'name', t.name, 'due_on', t.due_on, 'issued_at', t.issued_at) order by t.tag)
    from public.tool_items t where t.holder_id = p_user and t.status = 'issued' and t.deleted_at is null
      and (p_project is null or t.project_id = p_project) and app.is_member(t.project_id)), '[]'::jsonb));

  v := v || jsonb_build_object('petty_cash', coalesce((
    select jsonb_agg(jsonb_build_object('id', f.id, 'project_id', f.project_id, 'name', f.name, 'float_amount',
             case when app.can_see_petty(f.project_id, f.id) then f.float_amount end))
    from public.petty_cash_floats f where f.custodian_id = p_user and f.is_active
      and (p_project is null or f.project_id = p_project) and app.is_member(f.project_id)), '[]'::jsonb));

  v := v || jsonb_build_object('open_requests', coalesce((
    select jsonb_agg(jsonb_build_object('id', m.id, 'project_id', m.project_id, 'number', m.number, 'status', m.status) order by m.number)
    from public.material_requests m where m.requested_by = p_user
      and m.status::text in ('draft', 'submitted', 'reviewed', 'returned')
      and (p_project is null or m.project_id = p_project) and app.is_member(m.project_id)), '[]'::jsonb));

  v := v || jsonb_build_object('design_reviews', coalesce((
    select jsonb_agg(jsonb_build_object('id', s.id, 'review_id', s.review_id, 'project_id', s.project_id, 'number', r.number,
             'status', s.status, 'due_date', s.due_date) order by r.number)
    from public.design_review_steps s join public.design_reviews r on r.id = s.review_id
    where s.reviewer_id = p_user and s.status in ('waiting', 'pending') and r.status = 'open'
      and (p_project is null or s.project_id = p_project) and app.is_participant(s.project_id)), '[]'::jsonb));

  v := v || jsonb_build_object('delegations', coalesce((
    select jsonb_agg(jsonb_build_object('id', d.id, 'project_id', d.project_id, 'doc_type', d.doc_type, 'valid_to', d.valid_to,
             'direction', case when d.from_user = p_user then 'from' else 'to' end))
    from public.approval_delegations d where (d.from_user = p_user or d.to_user = p_user)
      and d.revoked_at is null and d.valid_to >= current_date
      and (p_project is null or d.project_id is null or d.project_id = p_project)), '[]'::jsonb));

  -- Approvals only this person can give: projects where nobody else active holds the same role.
  v := v || jsonb_build_object('sole_approver', coalesce((
    select jsonb_agg(jsonb_build_object('project_id', m.project_id, 'role', v_role))
    from public.project_members m
    where m.user_id = p_user and app.window_open(m.starts_on, m.ends_on, m.revoked_at)
      and v_role in ('coordinator', 'manager', 'office_engineer', 'finance', 'procurement')
      and (p_project is null or m.project_id = p_project) and app.is_member(m.project_id)
      and not exists (select 1 from public.project_members o join public.profiles op on op.id = o.user_id
                      where o.project_id = m.project_id and o.user_id <> p_user and op.is_active
                        and op.role::text = v_role and app.window_open(o.starts_on, o.ends_on, o.revoked_at)
                        and (o.project_role is null or o.project_role::text = v_role))), '[]'::jsonb));

  v := v || jsonb_build_object('appointments', coalesce((
    select jsonb_agg(jsonb_build_object('project_id', m.project_id, 'code', pj.code, 'name', pj.name,
             'project_role', m.project_role, 'access_level', m.access_level, 'ends_on', m.ends_on))
    from public.project_members m join public.projects pj on pj.id = m.project_id
    where m.user_id = p_user and app.window_open(m.starts_on, m.ends_on, m.revoked_at)
      and (p_project is null or m.project_id = p_project) and app.is_member(m.project_id)), '[]'::jsonb));

  return v || jsonb_build_object('user_id', p_user, 'role', v_role,
    'clear', jsonb_array_length(v -> 'tools') = 0 and jsonb_array_length(v -> 'petty_cash') = 0
             and jsonb_array_length(v -> 'design_reviews') = 0 and jsonb_array_length(v -> 'open_requests') = 0);
end $$;

-- Hand pending design review steps to someone else and close delegations.
-- {from_user, to_user, project_id?, reason}
create or replace function public.handover_pending_work(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_from uuid := (p ->> 'from_user')::uuid; v_to uuid := (p ->> 'to_user')::uuid; v_project uuid := nullif(p ->> 'project_id', '')::uuid;
  s record; v_moved int := 0; v_skipped int := 0; v_closed int := 0; v_folder uuid;
begin
  perform app.require_people_manager();
  if nullif(trim(p ->> 'reason'), '') is null then raise exception 'Give the reason for the handover'; end if;
  if v_from = v_to then raise exception 'Choose a different person'; end if;
  if not app.profile_live(v_to) then raise exception 'The new person''s account is not active'; end if;
  if not app.has_role('admin') and not app.shares_project(v_from) then raise exception 'You can only hand over work on your projects' using errcode = '42501'; end if;
  for s in select st.*, r.document_id from public.design_review_steps st join public.design_reviews r on r.id = st.review_id
           where st.reviewer_id = v_from and st.status in ('waiting', 'pending') and r.status = 'open'
             and (v_project is null or st.project_id = v_project) and app.is_member(st.project_id) for update of st loop
    select folder_id into v_folder from public.design_documents where id = s.document_id;
    if exists (select 1 from public.design_review_steps x where x.review_id = s.review_id and x.reviewer_id = v_to)
       or app.design_rank(app.design_folder_level(v_folder, v_to)) < app.design_rank('review') then
      v_skipped := v_skipped + 1;
    else
      update public.design_review_steps set reviewer_id = v_to where id = s.id;
      perform app.notify_user(v_to, s.project_id, 'Design review handed to you',
        'Review ' || (select number from public.design_reviews where id = s.review_id) || ': ' || trim(p ->> 'reason'), 'design_review', s.review_id, false);
      v_moved := v_moved + 1;
    end if;
  end loop;
  update public.approval_delegations set revoked_at = now()
   where (from_user = v_from or to_user = v_from) and revoked_at is null and valid_to >= current_date
     and (v_project is null or project_id is null or project_id = v_project)
     and (app.has_role('admin') or project_id is null or app.is_member(project_id));
  get diagnostics v_closed = row_count;
  insert into public.audit_log (user_id, table_name, record_id, action, new_data)
  values (auth.uid(), 'profiles', v_from, 'handover_pending_work',
          jsonb_build_object('to_user', v_to, 'project_id', v_project, 'reason', trim(p ->> 'reason'),
                             'review_steps_moved', v_moved, 'review_steps_skipped', v_skipped, 'delegations_closed', v_closed));
  return jsonb_build_object('ok', true, 'review_steps_moved', v_moved, 'review_steps_skipped', v_skipped, 'delegations_closed', v_closed);
end $$;

-- ---------------------------------------------------------------------------
-- Effective rights preview and person-by-project matrix
-- ---------------------------------------------------------------------------
create or replace function app.appointment_status(m public.project_members) returns text
language sql stable as $$
  select case when m.revoked_at is not null then 'ended'
              when m.starts_on is not null and m.starts_on > current_date then 'not_started'
              when m.ends_on is not null and m.ends_on < current_date then 'expired'
              else 'active' end
$$;

-- What p_user can do on p_project and why. Evaluates the real access helpers as that user, then switches back.
create or replace function public.effective_access(p_user uuid, p_project uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_me text := current_setting('request.jwt.claim.sub', true);
  pr public.profiles; m public.project_members; v jsonb; v_caps jsonb; v_folders jsonb;
begin
  if not app.has_role('admin', 'manager') then raise exception 'Only administrators and managers can preview access' using errcode = '42501'; end if;
  if not app.has_role('admin') and not app.is_member(p_project) then raise exception 'You are not assigned to this project' using errcode = '42501'; end if;
  select * into pr from public.profiles where id = p_user;
  if not found then raise exception 'User not found'; end if;
  select * into m from public.project_members where project_id = p_project and user_id = p_user;

  perform set_config('request.jwt.claim.sub', p_user::text, true);
  begin
    v_caps := jsonb_build_object(
      'internal_records', app.is_member(p_project),
      'project_participant', app.is_participant(p_project),
      'write', app.is_member(p_project) and not app.is_read_only_on(p_project),
      'prices', app.is_member(p_project) and app.can_see_prices() and app.project_role_ok(p_project,
                  coalesce((select price_roles::text[] from public.app_settings where id = 1), array[]::text[]) || array['admin']),
      'commercial', app.can_see_commercial(p_project),
      'payments', app.can_see_payments(p_project),
      'workforce', app.can_see_workforce(p_project),
      'contract_securities', app.can_see_securities(p_project),
      'drawings_module', app.has_module(p_project, 'drawings'));
    select coalesce(jsonb_agg(jsonb_build_object('folder_id', f.id, 'name', f.name, 'level', app.design_folder_level(f.id, p_user)) order by f.name), '[]'::jsonb)
      into v_folders from public.design_folders f where f.project_id = p_project and f.archived_at is null;
  exception when others then
    perform set_config('request.jwt.claim.sub', coalesce(v_me, ''), true);
    raise;
  end;
  perform set_config('request.jwt.claim.sub', coalesce(v_me, ''), true);

  v := jsonb_build_object(
    'user_id', pr.id, 'full_name', pr.full_name, 'account_role', pr.role, 'is_active', pr.is_active,
    'account_expires_on', pr.access_expires_on,
    'account_live', pr.is_active and (pr.access_expires_on is null or pr.access_expires_on >= current_date),
    'external', app.is_external_role(pr.role::text),
    'appointment', case when m.user_id is null then null else jsonb_build_object(
        'project_role', m.project_role, 'access_level', m.access_level, 'starts_on', m.starts_on, 'ends_on', m.ends_on,
        'revoked_at', m.revoked_at, 'revoke_reason', m.revoke_reason, 'status', app.appointment_status(m)) end,
    'effective_role', case when pr.role = 'admin' then 'admin' when m.user_id is null or app.appointment_status(m) <> 'active' then null
                           else coalesce(m.project_role::text, pr.role::text) end,
    'capabilities', v_caps,
    'design_folders', v_folders);
  return v;
end $$;

create or replace function public.access_matrix(p_project uuid default null)
returns table (user_id uuid, full_name text, email text, account_role text, is_active boolean, account_expires_on date,
               project_id uuid, project_code text, project_name text, project_role text, access_level text,
               starts_on date, ends_on date, status text, design_grants int, modules text[])
language plpgsql stable security definer set search_path = public as $$
begin
  if not app.has_role('admin', 'manager', 'coordinator') then raise exception 'Only management can list project access' using errcode = '42501'; end if;
  return query
    select pr.id, pr.full_name, pr.email, pr.role::text, pr.is_active, pr.access_expires_on,
           pj.id, pj.code, pj.name, m.project_role::text, m.access_level, m.starts_on, m.ends_on, app.appointment_status(m),
           (select count(*)::int from public.design_folder_grants g where g.user_id = pr.id and g.project_id = pj.id
              and (g.expires_on is null or g.expires_on >= current_date)),
           array(select u.module from public.user_module_access u where u.user_id = pr.id and u.project_id = pj.id order by u.module)
    from public.project_members m
    join public.profiles pr on pr.id = m.user_id
    join public.projects pj on pj.id = m.project_id
    where (p_project is null or m.project_id = p_project)
      and (app.has_role('admin') or (app.is_member(m.project_id) and app.project_role_ok(m.project_id, array['coordinator', 'manager', 'admin'])))
    order by pj.code, pr.full_name;
end $$;

-- ---------------------------------------------------------------------------
-- Access reviews: a snapshot of every live grant; the reviewer confirms or revokes each one.
-- ---------------------------------------------------------------------------
create table if not exists public.access_reviews (
  id          uuid primary key default gen_random_uuid(),
  title       text not null check (length(trim(title)) between 3 and 120),
  started_by  uuid not null references public.profiles (id) default auth.uid(),
  started_at  timestamptz not null default now(),
  closed_by   uuid references public.profiles (id),
  closed_at   timestamptz,
  note        text check (note is null or length(note) <= 1000)
);
create table if not exists public.access_review_items (
  id           uuid primary key default gen_random_uuid(),
  review_id    uuid not null references public.access_reviews (id) on delete cascade,
  user_id      uuid not null references public.profiles (id) on delete cascade,
  project_id   uuid references public.projects (id) on delete cascade,
  kind         text not null check (kind in ('account', 'appointment', 'design_folder', 'module')),
  ref_id       text,
  description  text not null,
  outcome      text check (outcome in ('confirmed', 'revoked')),
  note         text check (note is null or length(note) <= 500),
  decided_by   uuid references public.profiles (id),
  decided_at   timestamptz
);
create index if not exists access_review_items_review_idx on public.access_review_items (review_id);
alter table public.access_reviews enable row level security;
alter table public.access_review_items enable row level security;
drop policy if exists admin_read on public.access_reviews;
create policy admin_read on public.access_reviews for select to authenticated using (app.has_role('admin'));
drop policy if exists admin_read on public.access_review_items;
create policy admin_read on public.access_review_items for select to authenticated using (app.has_role('admin'));
drop trigger if exists audit on public.access_reviews;
create trigger audit after insert or update or delete on public.access_reviews for each row execute function app.audit();
drop trigger if exists audit on public.access_review_items;
create trigger audit after insert or update or delete on public.access_review_items for each row execute function app.audit();

-- {title}
create or replace function public.start_access_review(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_n int;
begin
  if not app.has_role('admin') then raise exception 'Only an administrator can run an access review' using errcode = '42501'; end if;
  if exists (select 1 from public.access_reviews where closed_at is null) then raise exception 'Close the open review first'; end if;
  insert into public.access_reviews (title) values (coalesce(nullif(trim(p ->> 'title'), ''), 'Access review ' || to_char(current_date, 'YYYY-MM-DD')))
  returning id into v_id;
  insert into public.access_review_items (review_id, user_id, project_id, kind, ref_id, description)
  select v_id, pr.id, null, 'account', pr.id::text,
         replace(pr.role::text, '_', ' ') || ' account' || coalesce(', ends ' || pr.access_expires_on::text, '')
  from public.profiles pr where pr.is_active and (pr.access_expires_on is null or pr.access_expires_on >= current_date)
  union all
  select v_id, m.user_id, m.project_id, 'appointment', m.project_id::text,
         pj.code || ': ' || coalesce('limited to ' || replace(m.project_role::text, '_', ' '), 'member')
           || case when m.access_level = 'read_only' then ', read only' else '' end || coalesce(', until ' || m.ends_on::text, '')
  from public.project_members m join public.projects pj on pj.id = m.project_id join public.profiles pr on pr.id = m.user_id
  where pr.is_active and app.window_open(m.starts_on, m.ends_on, m.revoked_at)
  union all
  select v_id, g.user_id, g.project_id, 'design_folder', g.id::text, 'Design folder "' || f.name || '": ' || g.level
  from public.design_folder_grants g join public.design_folders f on f.id = g.folder_id
  where g.user_id is not null and (g.expires_on is null or g.expires_on >= current_date)
  union all
  select v_id, u.user_id, u.project_id, 'module', u.module, 'Module: ' || u.module
  from public.user_module_access u;
  get diagnostics v_n = row_count;
  return jsonb_build_object('ok', true, 'id', v_id, 'items', v_n);
end $$;

-- {item_id, outcome: confirmed|revoked, note?}
create or replace function public.decide_access_review_item(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare i public.access_review_items; v_outcome text := p ->> 'outcome';
begin
  if not app.has_role('admin') then raise exception 'Only an administrator can review access' using errcode = '42501'; end if;
  select * into i from public.access_review_items where id = (p ->> 'item_id')::uuid for update;
  if not found then raise exception 'Item not found'; end if;
  if (select closed_at from public.access_reviews where id = i.review_id) is not null then raise exception 'This review is closed'; end if;
  if v_outcome not in ('confirmed', 'revoked') then raise exception 'Choose confirm or revoke'; end if;
  if v_outcome = 'revoked' then
    if nullif(trim(p ->> 'note'), '') is null then raise exception 'Give the reason for revoking'; end if;
    if i.user_id = auth.uid() then raise exception 'You cannot revoke your own access' using errcode = '42501'; end if;
    if i.kind = 'account' then
      update public.profiles set is_active = false where id = i.user_id;
    elsif i.kind = 'appointment' then
      update public.project_members set revoked_at = now(), revoke_reason = 'Access review: ' || trim(p ->> 'note')
       where project_id = i.project_id and user_id = i.user_id and revoked_at is null;
    elsif i.kind = 'design_folder' then
      delete from public.design_folder_grants where id = i.ref_id::uuid;
    elsif i.kind = 'module' then
      delete from public.user_module_access where project_id = i.project_id and user_id = i.user_id and module = i.ref_id;
    end if;
  end if;
  update public.access_review_items set outcome = v_outcome, note = nullif(trim(p ->> 'note'), ''), decided_by = auth.uid(), decided_at = now()
   where id = i.id;
  return jsonb_build_object('ok', true, 'outcome', v_outcome, 'kind', i.kind, 'user_id', i.user_id);
end $$;

-- {id, note?}
create or replace function public.close_access_review(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_open int;
begin
  if not app.has_role('admin') then raise exception 'Only an administrator can close an access review' using errcode = '42501'; end if;
  select count(*) into v_open from public.access_review_items where review_id = (p ->> 'id')::uuid and outcome is null;
  if v_open > 0 then raise exception '% items still need a decision', v_open; end if;
  update public.access_reviews set closed_at = now(), closed_by = auth.uid(), note = nullif(trim(p ->> 'note'), '')
   where id = (p ->> 'id')::uuid and closed_at is null;
  if not found then raise exception 'Review not found or already closed'; end if;
  return jsonb_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------------------
-- Expiring access: list and daily reminders (7 days ahead and on the day)
-- ---------------------------------------------------------------------------
create or replace function public.expiring_access(p_days int default 30)
returns table (kind text, user_id uuid, full_name text, account_role text, project_id uuid, project_code text,
               description text, ends_on date, days_left int)
language plpgsql stable security definer set search_path = public as $$
begin
  if not app.has_role('admin', 'manager', 'coordinator') then raise exception 'Only management can see expiring access' using errcode = '42501'; end if;
  return query
    select 'account'::text, pr.id, pr.full_name, pr.role::text, null::uuid, null::text, 'Account'::text, pr.access_expires_on,
           (pr.access_expires_on - current_date)::int
    from public.profiles pr where pr.is_active and pr.access_expires_on is not null
      and pr.access_expires_on between current_date - 1 and current_date + greatest(p_days, 0)
      and (app.has_role('admin') or app.shares_project(pr.id))
    union all
    select 'appointment', pr.id, pr.full_name, pr.role::text, m.project_id, pj.code, 'Project ' || pj.code, m.ends_on,
           (m.ends_on - current_date)::int
    from public.project_members m join public.profiles pr on pr.id = m.user_id join public.projects pj on pj.id = m.project_id
    where pr.is_active and m.revoked_at is null and m.ends_on is not null
      and m.ends_on between current_date - 1 and current_date + greatest(p_days, 0)
      and (app.has_role('admin') or app.is_member(m.project_id))
    union all
    select 'design_folder', pr.id, pr.full_name, pr.role::text, g.project_id, pj.code, 'Design folder "' || f.name || '"', g.expires_on,
           (g.expires_on - current_date)::int
    from public.design_folder_grants g join public.profiles pr on pr.id = g.user_id
    join public.design_folders f on f.id = g.folder_id join public.projects pj on pj.id = g.project_id
    where pr.is_active and g.expires_on is not null and g.expires_on between current_date - 1 and current_date + greatest(p_days, 0)
      and (app.has_role('admin') or app.is_member(g.project_id))
    order by 8, 3;
end $$;

-- Daily: tell the person and the administrators 7 days before and on the last day. Returns notifications sent.
create or replace function app.access_expiry_reminders() returns int
language plpgsql security definer set search_path = public as $$
declare r record; n int := 0; v_title text;
begin
  for r in
    select 'account' as kind, pr.id as user_id, null::uuid as project_id, 'Your account' as what, pr.access_expires_on as ends_on, pr.full_name
    from public.profiles pr where pr.is_active and pr.access_expires_on in (current_date, current_date + 7)
    union all
    select 'appointment', m.user_id, m.project_id, 'Your access to ' || pj.code, m.ends_on, pr.full_name
    from public.project_members m join public.projects pj on pj.id = m.project_id join public.profiles pr on pr.id = m.user_id
    where pr.is_active and m.revoked_at is null and m.ends_on in (current_date, current_date + 7)
  loop
    v_title := r.what || case when r.ends_on = current_date then ' ends today' else ' ends on ' || r.ends_on::text end;
    if not exists (select 1 from public.notifications x where x.user_id = r.user_id and x.title = v_title
                   and x.created_at >= current_date::timestamptz) then
      insert into public.notifications (user_id, project_id, title, body, entity_type, entity_id, is_critical)
      values (r.user_id, r.project_id, v_title, 'Ask your administrator if you still need access.', 'access_expiry', r.user_id, false);
      n := n + 1;
      insert into public.notifications (user_id, project_id, title, body, entity_type, entity_id, is_critical)
      select a.id, r.project_id, 'Access ending: ' || r.full_name, v_title, 'access_expiry', r.user_id, false
      from public.profiles a where a.role = 'admin' and a.is_active and a.id <> r.user_id;
    end if;
  end loop;
  return n;
end $$;
revoke execute on function app.access_expiry_reminders() from public;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $c$select cron.schedule('sm-access-expiry', '30 4 * * *', 'select app.access_expiry_reminders()')$c$;
  end if;
exception when others then
  raise notice 'Access expiry reminders not scheduled (%): the Expiring tab still lists them', sqlerrm;
end $$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array[
    'public.request_role_change(jsonb)', 'public.decide_role_change(jsonb)', 'public.set_appointment(jsonb)',
    'public.end_appointment(jsonb)', 'public.offboarding_checklist(uuid, uuid)', 'public.handover_pending_work(jsonb)',
    'public.effective_access(uuid, uuid)', 'public.access_matrix(uuid)', 'public.start_access_review(jsonb)',
    'public.decide_access_review_item(jsonb)', 'public.close_access_review(jsonb)', 'public.expiring_access(int)'] loop
    execute format('revoke execute on function %s from public', f);
    execute format('revoke execute on function %s from anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

notify pgrst, 'reload schema';

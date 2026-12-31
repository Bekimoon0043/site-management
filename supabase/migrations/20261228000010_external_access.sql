-- =============================================================================
-- External design-team accounts: architect, consultant, supervisor (enum values in 20261228000001).
--
-- "Everybody shouldn't see everything": these accounts are project *participants* (project_members row, so the
-- normal project picker works) but NOT project *members* in the internal sense. app.is_member() — used by almost
-- every existing RLS policy, view (security_invoker) and RPC (require_member / ca_guard) — returns false for them,
-- so the whole internal system (stock, procurement, prices, payments, payroll, personnel, diaries …) is closed to
-- them by default without touching each table. They get in only where a later migration opens a door on purpose:
--   * the Design section (20261228000011_design.sql), per folder, as granted by the administrator;
--   * text messages (20261228000030_*), which use app.is_participant();
--   * read-only modules the administrator grants per user (user_module_access): 'drawings' for now.
-- Profiles: they read their own profile and the people on their projects (names for reviews / messages).
-- Every access change is written to design_access_log by the RPCs in 20261228000011.
-- Re-runnable.
-- =============================================================================

create or replace function app.is_external_role(p_role text) returns boolean
language sql immutable as $$ select coalesce(p_role, '') in ('architect', 'consultant', 'supervisor') $$;

create or replace function app.is_external() returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_external_role((select role::text from public.profiles where id = auth.uid() and is_active))
$$;
revoke execute on function app.is_external() from public;
grant execute on function app.is_external() to authenticated;

-- Internal membership (unchanged rule, minus the external roles).
create or replace function app.is_member(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles pr
    where pr.id = auth.uid() and pr.is_active
      and not app.is_external_role(pr.role::text)
      and (pr.role = 'admin'
           or exists (select 1 from public.project_members m
                      where m.project_id = p_project and m.user_id = pr.id))
  )
$$;

-- Anyone assigned to the project, internal or external (the administrator always).
create or replace function app.is_participant(p_project uuid, p_user uuid default null) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles pr
    where pr.id = coalesce(p_user, auth.uid()) and pr.is_active
      and (pr.role = 'admin'
           or exists (select 1 from public.project_members m where m.project_id = p_project and m.user_id = pr.id))
  )
$$;
revoke execute on function app.is_participant(uuid, uuid) from public;
grant execute on function app.is_participant(uuid, uuid) to authenticated;

-- Do the caller and p_other share a project (or is p_other an administrator)?
create or replace function app.shares_project(p_other uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select p_other = auth.uid()
      or exists (select 1 from public.profiles o where o.id = p_other and o.role = 'admin')
      or exists (select 1 from public.project_members a join public.project_members b on b.project_id = a.project_id
                 where a.user_id = auth.uid() and b.user_id = p_other)
$$;
revoke execute on function app.shares_project(uuid) from public;
grant execute on function app.shares_project(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Read-only modules the administrator opens to an external account, per project.
-- ---------------------------------------------------------------------------
create table if not exists public.user_module_access (
  project_id  uuid not null references public.projects (id) on delete cascade,
  user_id     uuid not null references public.profiles (id) on delete cascade,
  module      text not null check (module in ('drawings')),
  granted_by  uuid not null references public.profiles (id),
  created_at  timestamptz not null default now(),
  primary key (project_id, user_id, module)
);
alter table public.user_module_access enable row level security;
drop policy if exists read_own_or_admin on public.user_module_access;
create policy read_own_or_admin on public.user_module_access for select to authenticated
  using (user_id = auth.uid() or app.has_role_txt('admin'));
drop trigger if exists audit on public.user_module_access;
create trigger audit after insert or update or delete on public.user_module_access for each row execute function app.audit();

create or replace function app.has_module(p_project uuid, p_module text) returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_participant(p_project)
     and exists (select 1 from public.user_module_access u
                 where u.project_id = p_project and u.user_id = auth.uid() and u.module = p_module)
$$;
revoke execute on function app.has_module(uuid, text) from public;
grant execute on function app.has_module(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Doors for external accounts on existing tables
-- ---------------------------------------------------------------------------
drop policy if exists participant_read on public.projects;
create policy participant_read on public.projects for select to authenticated
  using (app.is_external() and app.is_participant(id));

drop policy if exists participant_read on public.project_members;
create policy participant_read on public.project_members for select to authenticated
  using (app.is_external() and app.is_participant(project_id));

-- Profiles: everyone active reads all profiles today (read_all); external accounts only their own and the
-- people they share a project with.
drop policy if exists external_profile_guard on public.profiles;
create policy external_profile_guard on public.profiles as restrictive for select to authenticated
  using (not app.is_external() or app.shares_project(id));

-- Drawings module (read-only current sheets and pins) for granted external accounts.
drop policy if exists external_module_read on public.project_documents;
create policy external_module_read on public.project_documents for select to authenticated
  using (app.is_external() and app.has_module(project_id, 'drawings') and doc_type = 'drawing');
drop policy if exists external_module_read on public.document_revisions;
create policy external_module_read on public.document_revisions for select to authenticated
  using (app.is_external() and app.has_module(project_id, 'drawings'));
drop policy if exists external_module_read on public.drawing_pins;
create policy external_module_read on public.drawing_pins for select to authenticated
  using (app.is_external() and app.has_module(project_id, 'drawings'));

-- ---------------------------------------------------------------------------
-- Attachments: design files are checked per document (app.design_entity_visible, 20261228000011);
-- external accounts see no other attachment except granted drawing sheets.
-- ---------------------------------------------------------------------------
create or replace function app.is_design_entity(p_entity_type text) returns boolean
language sql immutable as $$ select coalesce(p_entity_type, '') in ('design_revision', 'design_comment') $$;

create or replace function app.attachment_visible(p_entity_type text, p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when app.is_design_entity(p_entity_type) then app.is_participant(p_project)
    when app.is_external() then p_entity_type in ('document_revision', 'drawing_pin') and app.has_module(p_project, 'drawings')
    else app.is_member(p_project) and case
      when p_entity_type in ('sc_certificate','subcontract','subcontractor','payment') then app.can_see_payments(p_project)
      when p_entity_type in ('payroll','labour_payroll') then app.can_see_payments(p_project) or app.has_role_txt('site_engineer')
      when p_entity_type in ('client_ipc','variation','quotation','purchase_order','rfq','supplier_invoice') then app.can_see_prices()
      when p_entity_type in ('stock_count','adjustment') then coalesce(app.my_role()::text, '') <> 'security'
      when p_entity_type = 'contract_security' then app.can_see_securities(p_project)
      else true
    end
  end
$$;

drop policy if exists external_attach_read on public.attachments;
create policy external_attach_read on public.attachments for select to authenticated
  using (app.is_external() and app.attachment_visible(entity_type, project_id));
drop policy if exists design_attach_insert on public.attachments;
create policy design_attach_insert on public.attachments for insert to authenticated
  with check (app.is_design_entity(entity_type) and app.is_participant(project_id));

-- ---------------------------------------------------------------------------
-- Belt and braces: company reference tables that any active user may read (materials, specs, approval limits, tax
-- settings, alert rules, templates …) are closed to external accounts too. A restrictive guard on every table that
-- exists at this point; tables of later migrations (design, messages) decide for themselves.
-- Allowed: their projects / memberships / people, company identity, their own notifications, devices and settings.
-- ---------------------------------------------------------------------------
do $$
declare r record;
begin
  for r in
    select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
      and c.relname not in ('projects', 'project_members', 'profiles', 'app_settings', 'notifications', 'notification_prefs',
                            'push_tokens', 'devices', 'user_module_access', 'public_holidays')
      and c.relname not like 'design\_%' and c.relname not like 'msg\_%' and c.relname not like 'message%'
  loop
    execute format('drop policy if exists external_guard_read on public.%I', r.relname);
    execute format('drop policy if exists external_guard_write on public.%I', r.relname);
    execute format('drop policy if exists external_guard_update on public.%I', r.relname);
    execute format('drop policy if exists external_guard_delete on public.%I', r.relname);
    execute format('create policy external_guard_read on public.%I as restrictive for select to authenticated using (not app.is_external())', r.relname);
    execute format('create policy external_guard_write on public.%I as restrictive for insert to authenticated with check (not app.is_external())', r.relname);
    execute format('create policy external_guard_update on public.%I as restrictive for update to authenticated using (not app.is_external())', r.relname);
    execute format('create policy external_guard_delete on public.%I as restrictive for delete to authenticated using (not app.is_external())', r.relname);
  end loop;
end $$;
-- Attachments are guarded above per entity type (design files, granted drawing sheets), not by this loop.
drop policy if exists external_guard_read on public.attachments;
drop policy if exists external_guard_write on public.attachments;
drop policy if exists external_guard_update on public.attachments;
drop policy if exists external_guard_delete on public.attachments;
-- Granted Drawings module tables keep their external read door.
drop policy if exists external_guard_read on public.project_documents;
drop policy if exists external_guard_read on public.document_revisions;
drop policy if exists external_guard_read on public.drawing_pins;

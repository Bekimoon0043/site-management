-- M30 Commissioning, handover and warranty (31 Dec). Safe to run again.
--
--   commissioning_systems   lifts, generators, pumps, fire, electrical … per block / level / zone, with warranty dates.
--                           status installed → testing → tested → commissioned → handed_over (set by the functions below)
--   commissioning_tests     procedure, required witnesses, result (passed / passed with remarks / failed), evidence;
--                           a failed test is re-done as a retest linked to it; "commissioned" needs every test passed
--   handover_packs          one per block / area: a checklist (accepted work, open defects, keys, meter readings,
--   handover_pack_items     as-built drawings, O&M manuals, training, warranties, systems). Live checks count open snags
--                           and NCRs and uncommissioned systems. Handing over needs everything done — or a manager's
--                           override with a reason. Handover starts the defects-liability period and system warranties.
--   warranty_claims         defect reported after handover → acknowledged → in repair → repaired → verified → closed
--                           (or rejected), responsible subcontractor / supplier, response and repair due dates, cost
--                           recovery. Daily reminder: overdue claims, warranties and DLP ending within 30 days.
-- Internal staff only (external accounts read none of it). Claim cost columns are only for price roles (v_warranty_claims).

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table if not exists public.commissioning_systems (
  id                   uuid primary key,
  project_id           uuid not null references public.projects (id),
  number               text not null,
  name                 text not null,
  category             text not null default 'other' check (category in
                         ('lift','generator','pump','fire','electrical','plumbing','hvac','water_treatment','security','solar','other')),
  block_id             uuid references public.blocks (id),
  level_id             uuid references public.levels (id),
  zone_id              uuid references public.zones (id),
  location_text        text,
  manufacturer         text,
  model                text,
  serial_no            text,
  supplier_id          uuid references public.suppliers (id),
  subcontractor_id     uuid references public.subcontractors (id),
  responsible_name     text,
  status               text not null default 'installed' check (status in ('installed','testing','tested','commissioned','handed_over')),
  installed_on         date,
  commissioned_on      date,
  commissioned_by      uuid references public.profiles (id),
  handed_over_on       date,
  warranty_months      int check (warranty_months between 0 and 240),
  warranty_starts_on   date,
  warranty_expires_on  date,
  notes                text,
  created_by           uuid not null references public.profiles (id) default auth.uid(),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create unique index if not exists commissioning_systems_number_uq on public.commissioning_systems (project_id, number);
create index if not exists commissioning_systems_block_idx on public.commissioning_systems (project_id, block_id);

create table if not exists public.commissioning_tests (
  id                  uuid primary key,
  project_id          uuid not null references public.projects (id),
  system_id           uuid not null references public.commissioning_systems (id) on delete cascade,
  number              text not null,
  title               text not null,
  procedure           text,
  required_witnesses  text,
  planned_on          date,
  performed_on        date,
  result              text not null default 'pending' check (result in ('pending','passed','passed_with_remarks','failed')),
  readings            text,
  remarks             text,
  witnessed_by        text,
  evidence_path       text,
  retest_of           uuid references public.commissioning_tests (id),
  recorded_by         uuid references public.profiles (id),
  created_by          uuid not null references public.profiles (id) default auth.uid(),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create unique index if not exists commissioning_tests_number_uq on public.commissioning_tests (project_id, number);
create index if not exists commissioning_tests_system_idx on public.commissioning_tests (system_id);

create table if not exists public.handover_packs (
  id                uuid primary key,
  project_id        uuid not null references public.projects (id),
  number            text not null,
  title             text not null,
  block_id          uuid references public.blocks (id),
  level_id          uuid references public.levels (id),
  zone_id           uuid references public.zones (id),
  area_text         text,
  handover_to       text,
  planned_on        date,
  status            text not null default 'open' check (status in ('open','handed_over','cancelled')),
  handed_over_on    date,
  handed_over_by    uuid references public.profiles (id),
  received_by_name  text,
  override_reason   text,
  dlp_months        int not null default 12 check (dlp_months between 0 and 60),
  dlp_ends_on       date,
  notes             text,
  created_by        uuid not null references public.profiles (id) default auth.uid(),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create unique index if not exists handover_packs_number_uq on public.handover_packs (project_id, number);

create table if not exists public.handover_pack_items (
  id             uuid primary key default gen_random_uuid(),
  pack_id        uuid not null references public.handover_packs (id) on delete cascade,
  project_id     uuid not null references public.projects (id),
  kind           text not null check (kind in ('accepted_work','open_defects','keys','meter_readings','as_built','om_manuals',
                                               'training','warranties','systems','other')),
  label          text not null,
  sort_order     int not null default 0,
  status         text not null default 'pending' check (status in ('pending','done','not_applicable')),
  detail         text,
  evidence_path  text,
  done_by        uuid references public.profiles (id),
  done_at        timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index if not exists handover_pack_items_pack_idx on public.handover_pack_items (pack_id, sort_order);

create table if not exists public.warranty_claims (
  id                  uuid primary key,
  project_id          uuid not null references public.projects (id),
  number              text not null,
  system_id           uuid references public.commissioning_systems (id),
  pack_id             uuid references public.handover_packs (id),
  block_id            uuid references public.blocks (id),
  level_id            uuid references public.levels (id),
  location_text       text,
  defect              text not null,
  reported_by_name    text,
  reported_on         date not null,
  priority            text not null default 'normal' check (priority in ('normal','urgent')),
  responsible_type    text not null default 'own' check (responsible_type in ('own','subcontractor','supplier')),
  subcontractor_id    uuid references public.subcontractors (id),
  supplier_id         uuid references public.suppliers (id),
  responsible_name    text,
  owner_id            uuid references public.profiles (id),
  response_due        date not null,
  repair_due          date not null,
  status              text not null default 'reported' check (status in ('reported','acknowledged','in_repair','repaired','verified','rejected','closed')),
  acknowledged_on     date,
  repaired_on         date,
  repair_note         text,
  verified_by         uuid references public.profiles (id),
  verified_on         date,
  verification_note   text,
  rejected_reason     text,
  repair_cost         numeric(18,2) check (repair_cost >= 0),
  recovery_status     text not null default 'none' check (recovery_status in ('none','to_recover','recovered','waived')),
  recovered_amount    numeric(18,2) check (recovered_amount >= 0),
  evidence_path       text,
  created_by          uuid not null references public.profiles (id) default auth.uid(),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create unique index if not exists warranty_claims_number_uq on public.warranty_claims (project_id, number);
create index if not exists warranty_claims_open_idx on public.warranty_claims (project_id, status);

-- ---------------------------------------------------------------------------
-- Access: internal staff of the project read; all writes go through the functions below.
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['commissioning_systems','commissioning_tests','handover_packs','handover_pack_items','warranty_claims'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke insert, update, delete on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('drop policy if exists %I on public.%I', t || '_read', t);
    execute format('create policy %I on public.%I for select to authenticated using (app.is_member(project_id) and not app.is_external() and not app.has_role_txt(''client''))', t || '_read', t);
  end loop;
end $$;

-- Claim money is for price roles only: others read the claims through this view with the amounts blanked.
create or replace view public.v_warranty_claims with (security_invoker = true) as
  select c.id, c.project_id, c.number, c.system_id, c.pack_id, c.block_id, c.level_id, c.location_text, c.defect, c.reported_by_name,
         c.reported_on, c.priority, c.responsible_type, c.subcontractor_id, c.supplier_id, c.responsible_name, c.owner_id,
         c.response_due, c.repair_due, c.status, c.acknowledged_on, c.repaired_on, c.repair_note, c.verified_by, c.verified_on,
         c.verification_note, c.rejected_reason,
         case when app.can_see_prices() then c.repair_cost end as repair_cost,
         c.recovery_status,
         case when app.can_see_prices() then c.recovered_amount end as recovered_amount,
         c.evidence_path, c.created_by, c.created_at, c.updated_at,
         (c.status in ('reported','acknowledged','in_repair') and c.repair_due < app.local_date(now()))
           or (c.status = 'reported' and c.response_due < app.local_date(now())) as is_overdue
  from public.warranty_claims c;
grant select on public.v_warranty_claims to authenticated;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create or replace function app.handover_editor() returns boolean
language sql stable as $$ select app.has_role_txt('site_engineer','office_engineer','coordinator','manager','admin') $$;
revoke execute on function app.handover_editor() from public;
grant execute on function app.handover_editor() to authenticated;

create or replace function app.require_handover_editor() returns void
language plpgsql stable as $$
begin
  if not app.handover_editor() then
    raise exception 'Your role (%) cannot change commissioning or handover records', coalesce(app.my_role()::text, 'inactive') using errcode = '42501';
  end if;
end $$;
revoke execute on function app.require_handover_editor() from public;
grant execute on function app.require_handover_editor() to authenticated;

-- Latest test of each title decides; "tested" once every one passed.
create or replace function app.system_tests_state(p_system uuid) returns text
language sql stable security definer set search_path = public as $$
  with latest as (
    select distinct on (lower(t.title)) t.result from public.commissioning_tests t
    where t.system_id = p_system order by lower(t.title), t.created_at desc)
  select case when not exists (select 1 from latest) then 'none'
              when exists (select 1 from latest where result = 'failed') then 'failed'
              when exists (select 1 from latest where result = 'pending') then 'pending'
              else 'passed' end
$$;
revoke execute on function app.system_tests_state(uuid) from public;
grant execute on function app.system_tests_state(uuid) to authenticated;

create or replace function app.refresh_system_status(p_system uuid) returns void
language plpgsql security definer set search_path = public as $$
declare s public.commissioning_systems; v_state text;
begin
  select * into s from public.commissioning_systems where id = p_system for update;
  if not found or s.status in ('commissioned','handed_over') then return; end if;
  v_state := app.system_tests_state(p_system);
  update public.commissioning_systems set status = case v_state when 'none' then 'installed' when 'passed' then 'tested' else 'testing' end,
    updated_at = now() where id = p_system;
end $$;
revoke execute on function app.refresh_system_status(uuid) from public;

-- Does a record sit inside the pack's area? (block → level → zone; a pack without a block covers the whole project)
create or replace function app.in_pack_scope(h public.handover_packs, p_block uuid, p_level uuid, p_zone uuid) returns boolean
language sql stable as $$
  select (h.block_id is null or p_block = h.block_id)
     and (h.level_id is null or p_level = h.level_id)
     and (h.zone_id is null or p_zone = h.zone_id)
$$;
revoke execute on function app.in_pack_scope(public.handover_packs, uuid, uuid, uuid) from public;
grant execute on function app.in_pack_scope(public.handover_packs, uuid, uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Systems and commissioning tests
-- ---------------------------------------------------------------------------
create or replace function public.save_commissioning_system(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := coalesce(nullif(p ->> 'id', '')::uuid, gen_random_uuid());
  v_project uuid := (p ->> 'project_id')::uuid;
  s public.commissioning_systems; v_no text;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_member(v_project);
  perform app.require_handover_editor();
  if coalesce(trim(p ->> 'name'), '') = '' then raise exception 'Name the system (e.g. Lift L1, Standby generator)'; end if;
  if nullif(p ->> 'block_id', '') is not null and not exists (select 1 from public.blocks where id = (p ->> 'block_id')::uuid and project_id = v_project) then
    raise exception 'Choose a block of this project';
  end if;
  select * into s from public.commissioning_systems where id = v_id for update;
  if found then
    if s.project_id <> v_project then raise exception 'System belongs to another project'; end if;
    if s.status = 'handed_over' then raise exception '% has been handed over — record problems as warranty claims', s.number; end if;
  end if;
  v_no := coalesce(s.number, app.site_doc_no(v_project, 'SYS', 'commissioning_systems', p ->> 'number'));
  insert into public.commissioning_systems (id, project_id, number, name, category, block_id, level_id, zone_id, location_text, manufacturer, model,
    serial_no, supplier_id, subcontractor_id, responsible_name, installed_on, warranty_months, notes)
  values (v_id, v_project, v_no, trim(p ->> 'name'), coalesce(nullif(p ->> 'category', ''), 'other'), nullif(p ->> 'block_id', '')::uuid,
    nullif(p ->> 'level_id', '')::uuid, nullif(p ->> 'zone_id', '')::uuid, nullif(trim(p ->> 'location_text'), ''), nullif(trim(p ->> 'manufacturer'), ''),
    nullif(trim(p ->> 'model'), ''), nullif(trim(p ->> 'serial_no'), ''), nullif(p ->> 'supplier_id', '')::uuid, nullif(p ->> 'subcontractor_id', '')::uuid,
    nullif(trim(p ->> 'responsible_name'), ''), nullif(p ->> 'installed_on', '')::date, nullif(p ->> 'warranty_months', '')::int, nullif(trim(p ->> 'notes'), ''))
  on conflict (id) do update set name = excluded.name, category = excluded.category, block_id = excluded.block_id, level_id = excluded.level_id,
    zone_id = excluded.zone_id, location_text = excluded.location_text, manufacturer = excluded.manufacturer, model = excluded.model,
    serial_no = excluded.serial_no, supplier_id = excluded.supplier_id, subcontractor_id = excluded.subcontractor_id,
    responsible_name = excluded.responsible_name, installed_on = excluded.installed_on, warranty_months = excluded.warranty_months,
    notes = excluded.notes, updated_at = now();
  return app.op_done(p, 'save_commissioning_system', jsonb_build_object('ok', true, 'id', v_id, 'number', v_no));
end $$;

-- Plan a test, record its result, or plan a retest of a failed one.
create or replace function public.save_commissioning_test(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := coalesce(nullif(p ->> 'id', '')::uuid, gen_random_uuid());
  s public.commissioning_systems; t public.commissioning_tests; prev public.commissioning_tests;
  v_result text := coalesce(nullif(p ->> 'result', ''), 'pending');
  v_retest uuid := nullif(p ->> 'retest_of', '')::uuid;
  v_title text := nullif(trim(p ->> 'title'), '');
  v_no text; v_done date := nullif(p ->> 'performed_on', '')::date;
begin
  if v_seen is not null then return v_seen; end if;
  select * into s from public.commissioning_systems where id = (p ->> 'system_id')::uuid;
  if not found then raise exception 'System not found'; end if;
  perform app.require_member(s.project_id);
  perform app.require_handover_editor();
  if s.status in ('commissioned','handed_over') then raise exception '% is already commissioned — tests are closed', s.number; end if;
  if v_result not in ('pending','passed','passed_with_remarks','failed') then raise exception 'Unknown result %', v_result; end if;
  if v_retest is not null then
    select * into prev from public.commissioning_tests where id = v_retest and system_id = s.id;
    if not found then raise exception 'The test being repeated is not on this system'; end if;
    if prev.result <> 'failed' then raise exception 'Only a failed test is repeated as a retest'; end if;
    v_title := coalesce(v_title, prev.title);
  end if;
  if v_title is null then raise exception 'Name the test (e.g. Load test, Fire alarm cause-and-effect)'; end if;
  select * into t from public.commissioning_tests where id = v_id for update;
  if found and t.result <> 'pending' then raise exception 'Test % already has a result — plan a retest instead', t.number; end if;
  if v_result <> 'pending' then
    v_done := coalesce(v_done, app.local_date(now()));
    if v_done > app.local_date(now()) then raise exception 'The test date is in the future'; end if;
    if coalesce(trim(p ->> 'witnessed_by'), '') = '' then raise exception 'Write who witnessed the test'; end if;
    if v_result in ('failed','passed_with_remarks') and coalesce(trim(p ->> 'remarks'), '') = '' then
      raise exception 'Write what was wrong or the remarks';
    end if;
  end if;
  v_no := coalesce(t.number, app.site_doc_no(s.project_id, 'CT', 'commissioning_tests', p ->> 'number'));
  insert into public.commissioning_tests (id, project_id, system_id, number, title, procedure, required_witnesses, planned_on, performed_on, result,
    readings, remarks, witnessed_by, evidence_path, retest_of, recorded_by)
  values (v_id, s.project_id, s.id, v_no, v_title, nullif(trim(p ->> 'procedure'), ''), nullif(trim(p ->> 'required_witnesses'), ''),
    nullif(p ->> 'planned_on', '')::date, case when v_result <> 'pending' then v_done end, v_result, nullif(trim(p ->> 'readings'), ''),
    nullif(trim(p ->> 'remarks'), ''), nullif(trim(p ->> 'witnessed_by'), ''), nullif(p ->> 'evidence_path', ''), v_retest,
    case when v_result <> 'pending' then auth.uid() end)
  on conflict (id) do update set title = excluded.title, procedure = excluded.procedure, required_witnesses = excluded.required_witnesses,
    planned_on = excluded.planned_on, performed_on = excluded.performed_on, result = excluded.result, readings = excluded.readings,
    remarks = excluded.remarks, witnessed_by = excluded.witnessed_by, evidence_path = coalesce(excluded.evidence_path, public.commissioning_tests.evidence_path),
    recorded_by = excluded.recorded_by, updated_at = now();
  perform app.refresh_system_status(s.id);
  if v_result = 'failed' then
    perform app.notify_roles_txt(s.project_id, array['coordinator','site_engineer'], 'Commissioning test failed: ' || s.name,
      v_title || ' — ' || coalesce(trim(p ->> 'remarks'), ''), 'commissioning_system', s.id);
  end if;
  return app.op_done(p, 'save_commissioning_test', jsonb_build_object('ok', true, 'id', v_id, 'number', v_no,
    'system_status', (select status from public.commissioning_systems where id = s.id)));
end $$;

-- Coordinator / manager declares a system commissioned once every test passed.
create or replace function public.commission_system(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); s public.commissioning_systems; v_on date := coalesce(nullif(p ->> 'commissioned_on', '')::date, app.local_date(now()));
begin
  if v_seen is not null then return v_seen; end if;
  select * into s from public.commissioning_systems where id = (p ->> 'system_id')::uuid for update;
  if not found then raise exception 'System not found'; end if;
  perform app.require_member(s.project_id);
  perform app.require_role_txt('coordinator','manager','admin');
  if s.status in ('commissioned','handed_over') then raise exception '% is already commissioned', s.number; end if;
  case app.system_tests_state(s.id)
    when 'none' then raise exception 'Record at least one commissioning test for % first', s.name;
    when 'failed' then raise exception '% has a failed test — retest it before commissioning', s.name;
    when 'pending' then raise exception '% still has tests without a result', s.name;
    else null;
  end case;
  if v_on > app.local_date(now()) then raise exception 'The commissioning date is in the future'; end if;
  update public.commissioning_systems set status = 'commissioned', commissioned_on = v_on, commissioned_by = auth.uid(), updated_at = now()
   where id = s.id;
  return app.op_done(p, 'commission_system', jsonb_build_object('ok', true, 'id', s.id, 'status', 'commissioned'));
end $$;

-- ---------------------------------------------------------------------------
-- Handover packs
-- ---------------------------------------------------------------------------
create or replace function public.save_handover_pack(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := coalesce(nullif(p ->> 'id', '')::uuid, gen_random_uuid());
  v_project uuid := (p ->> 'project_id')::uuid;
  h public.handover_packs; v_no text; v_new boolean := false;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_member(v_project);
  perform app.require_role_txt('office_engineer','coordinator','manager','admin');
  if coalesce(trim(p ->> 'title'), '') = '' then raise exception 'Name the handover (e.g. Block A — apartments)'; end if;
  if nullif(p ->> 'block_id', '') is not null and not exists (select 1 from public.blocks where id = (p ->> 'block_id')::uuid and project_id = v_project) then
    raise exception 'Choose a block of this project';
  end if;
  select * into h from public.handover_packs where id = v_id for update;
  if found then
    if h.project_id <> v_project then raise exception 'Handover belongs to another project'; end if;
    if h.status <> 'open' then raise exception '% is already %', h.number, replace(h.status, '_', ' '); end if;
  else v_new := true;
  end if;
  v_no := coalesce(h.number, app.site_doc_no(v_project, 'HO', 'handover_packs', p ->> 'number'));
  insert into public.handover_packs (id, project_id, number, title, block_id, level_id, zone_id, area_text, handover_to, planned_on, dlp_months, notes)
  values (v_id, v_project, v_no, trim(p ->> 'title'), nullif(p ->> 'block_id', '')::uuid, nullif(p ->> 'level_id', '')::uuid,
    nullif(p ->> 'zone_id', '')::uuid, nullif(trim(p ->> 'area_text'), ''), nullif(trim(p ->> 'handover_to'), ''),
    nullif(p ->> 'planned_on', '')::date, coalesce(nullif(p ->> 'dlp_months', '')::int, 12), nullif(trim(p ->> 'notes'), ''))
  on conflict (id) do update set title = excluded.title, block_id = excluded.block_id, level_id = excluded.level_id, zone_id = excluded.zone_id,
    area_text = excluded.area_text, handover_to = excluded.handover_to, planned_on = excluded.planned_on, dlp_months = excluded.dlp_months,
    notes = excluded.notes, updated_at = now();
  if v_new then
    insert into public.handover_pack_items (pack_id, project_id, kind, label, sort_order)
    select v_id, v_project, k, l, o from (values
      ('accepted_work', 'Work in the area inspected and accepted', 1),
      ('open_defects', 'Snags and NCRs in the area closed', 2),
      ('systems', 'Systems in the area commissioned', 3),
      ('keys', 'Keys and access cards counted and handed over', 4),
      ('meter_readings', 'Electricity and water meter readings recorded', 5),
      ('as_built', 'As-built drawings issued', 6),
      ('om_manuals', 'Operation & maintenance manuals handed over', 7),
      ('training', 'Client staff trained on the systems', 8),
      ('warranties', 'Warranty certificates collected', 9)) d(k, l, o);
  end if;
  return app.op_done(p, 'save_handover_pack', jsonb_build_object('ok', true, 'id', v_id, 'number', v_no));
end $$;

-- Tick, untick or mark an item not applicable (with the detail: key count, meter readings, document refs …).
create or replace function public.handover_item_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  i public.handover_pack_items; h public.handover_packs;
  v_status text := coalesce(p ->> 'status', 'done');
  v_detail text := nullif(trim(p ->> 'detail'), '');
begin
  if v_seen is not null then return v_seen; end if;
  if nullif(p ->> 'item_id', '') is null then
    -- a new custom item
    select * into h from public.handover_packs where id = (p ->> 'pack_id')::uuid for update;
    if not found then raise exception 'Handover not found'; end if;
    perform app.require_member(h.project_id);
    perform app.require_handover_editor();
    if h.status <> 'open' then raise exception '% is closed', h.number; end if;
    if coalesce(trim(p ->> 'label'), '') = '' then raise exception 'Describe the item'; end if;
    insert into public.handover_pack_items (pack_id, project_id, kind, label, sort_order)
    values (h.id, h.project_id, 'other', trim(p ->> 'label'), 100 + (select count(*) from public.handover_pack_items where pack_id = h.id))
    returning * into i;
    return app.op_done(p, 'handover_item_action', jsonb_build_object('ok', true, 'id', i.id));
  end if;
  select * into i from public.handover_pack_items where id = (p ->> 'item_id')::uuid for update;
  if not found then raise exception 'Checklist item not found'; end if;
  select * into h from public.handover_packs where id = i.pack_id;
  perform app.require_member(h.project_id);
  perform app.require_handover_editor();
  if h.status <> 'open' then raise exception '% is closed', h.number; end if;
  if v_status not in ('pending','done','not_applicable') then raise exception 'Unknown status %', v_status; end if;
  if v_status = 'not_applicable' and v_detail is null then raise exception 'Write why this item does not apply'; end if;
  if v_status = 'done' and i.kind in ('keys','meter_readings') and v_detail is null then
    raise exception 'Write the % first', case i.kind when 'keys' then 'number of keys / cards handed over' else 'meter readings' end;
  end if;
  update public.handover_pack_items set status = v_status, detail = coalesce(v_detail, detail),
    evidence_path = coalesce(nullif(p ->> 'evidence_path', ''), evidence_path),
    done_by = case when v_status = 'pending' then null else auth.uid() end,
    done_at = case when v_status = 'pending' then null else now() end, updated_at = now()
   where id = i.id;
  return app.op_done(p, 'handover_item_action', jsonb_build_object('ok', true, 'id', i.id, 'status', v_status));
end $$;

-- The checklist with live checks: open snags / NCRs, systems not commissioned, elements not accepted in the area.
create or replace function public.handover_pack_status(p_pack uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare h public.handover_packs; v_snags int; v_ncrs int := 0; v_sys int; v_sys_total int; v_items jsonb; v_pending int;
begin
  select * into h from public.handover_packs where id = p_pack;
  if not found then raise exception 'Handover not found'; end if;
  perform app.require_member(h.project_id);
  if app.is_external() or app.has_role_txt('client') then raise exception 'Not allowed' using errcode = '42501'; end if;
  select count(*) into v_snags from public.snags s
   where s.project_id = h.project_id and s.status in ('open','in_progress','ready_for_review','reopened')
     and app.in_pack_scope(h, s.block_id, s.level_id, null);
  if to_regclass('public.quality_ncrs') is not null then
    execute 'select count(*) from public.quality_ncrs n where n.project_id = $1 and n.status not in (''closed'',''cancelled'')
               and ($2::uuid is null or n.block_id = $2) and ($3::uuid is null or n.level_id = $3)'
      into v_ncrs using h.project_id, h.block_id, h.level_id;
  end if;
  select count(*) filter (where cs.status not in ('commissioned','handed_over')), count(*) into v_sys, v_sys_total
    from public.commissioning_systems cs
   where cs.project_id = h.project_id and app.in_pack_scope(h, cs.block_id, cs.level_id, cs.zone_id);
  select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'kind', i.kind, 'label', i.label, 'status', i.status, 'detail', i.detail,
           'evidence_path', i.evidence_path, 'done_by', i.done_by, 'done_at', i.done_at,
           'blocked', case i.kind when 'open_defects' then v_snags + v_ncrs > 0 when 'systems' then v_sys > 0 else false end)
           order by i.sort_order, i.created_at), '[]'::jsonb),
         count(*) filter (where i.status = 'pending'
                          or (i.status = 'done' and i.kind = 'open_defects' and v_snags + v_ncrs > 0)
                          or (i.status = 'done' and i.kind = 'systems' and v_sys > 0))
    into v_items, v_pending
    from public.handover_pack_items i where i.pack_id = h.id;
  return jsonb_build_object('pack_id', h.id, 'status', h.status, 'items', v_items, 'open_snags', v_snags, 'open_ncrs', v_ncrs,
    'systems_total', v_sys_total, 'systems_not_commissioned', v_sys, 'items_outstanding', v_pending,
    'ready', v_pending = 0 and v_snags + v_ncrs = 0 and v_sys = 0);
end $$;

-- Hand over (checklist complete) or, for a manager, hand over with the outstanding items accepted in writing.
create or replace function public.hand_over_pack(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  h public.handover_packs; st jsonb;
  v_on date := coalesce(nullif(p ->> 'handed_over_on', '')::date, app.local_date(now()));
  v_override text := nullif(trim(p ->> 'override_reason'), '');
begin
  if v_seen is not null then return v_seen; end if;
  select * into h from public.handover_packs where id = (p ->> 'pack_id')::uuid for update;
  if not found then raise exception 'Handover not found'; end if;
  perform app.require_member(h.project_id);
  perform app.require_role_txt('coordinator','manager','admin');
  if h.status <> 'open' then raise exception '% is already %', h.number, replace(h.status, '_', ' '); end if;
  if coalesce(trim(p ->> 'received_by_name'), '') = '' then raise exception 'Write who received the handover for the client'; end if;
  if v_on > app.local_date(now()) then raise exception 'The handover date is in the future'; end if;
  st := public.handover_pack_status(h.id);
  if not (st ->> 'ready')::boolean then
    if v_override is null then
      raise exception 'The checklist is not complete (% open item(s), % open snag(s)/NCR(s), % system(s) not commissioned). Finish it, or a manager hands over with a written reason.',
        st ->> 'items_outstanding', (st ->> 'open_snags')::int + (st ->> 'open_ncrs')::int, st ->> 'systems_not_commissioned';
    end if;
    if not app.has_role_txt('manager','admin') then raise exception 'Only a manager can hand over with items outstanding'; end if;
    if length(v_override) < 10 then raise exception 'Explain in a sentence why it is handed over with items outstanding'; end if;
  end if;
  update public.handover_packs set status = 'handed_over', handed_over_on = v_on, handed_over_by = auth.uid(),
    received_by_name = trim(p ->> 'received_by_name'), override_reason = case when (st ->> 'ready')::boolean then null else v_override end,
    dlp_ends_on = (v_on + make_interval(months => h.dlp_months))::date, updated_at = now()
   where id = h.id;
  -- systems in the area are handed over and their warranty starts now (unless it already started)
  update public.commissioning_systems cs set status = 'handed_over', handed_over_on = v_on,
    warranty_starts_on = coalesce(cs.warranty_starts_on, v_on),
    warranty_expires_on = coalesce(cs.warranty_expires_on, case when cs.warranty_months is not null
                                     then (coalesce(cs.warranty_starts_on, v_on) + make_interval(months => cs.warranty_months))::date end),
    updated_at = now()
   where cs.project_id = h.project_id and cs.status = 'commissioned' and app.in_pack_scope(h, cs.block_id, cs.level_id, cs.zone_id);
  perform app.notify_roles_txt(h.project_id, array['manager','coordinator'], 'Handed over: ' || h.title,
    'Received by ' || trim(p ->> 'received_by_name') || '. Defects liability until ' || to_char((v_on + make_interval(months => h.dlp_months))::date, 'DD Mon YYYY')
      || case when (st ->> 'ready')::boolean then '' else '. Handed over with items outstanding: ' || v_override end,
    'handover_pack', h.id);
  return app.op_done(p, 'hand_over_pack', jsonb_build_object('ok', true, 'id', h.id, 'status', 'handed_over',
    'dlp_ends_on', (v_on + make_interval(months => h.dlp_months))::date, 'override', not (st ->> 'ready')::boolean));
end $$;

-- ---------------------------------------------------------------------------
-- Warranty / defects-liability claims
-- ---------------------------------------------------------------------------
create or replace function public.save_warranty_claim(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := coalesce(nullif(p ->> 'id', '')::uuid, gen_random_uuid());
  v_project uuid := (p ->> 'project_id')::uuid;
  c public.warranty_claims; s public.commissioning_systems;
  v_prio text := coalesce(nullif(p ->> 'priority', ''), 'normal');
  v_rep date := coalesce(nullif(p ->> 'reported_on', '')::date, app.local_date(now()));
  v_type text := coalesce(nullif(p ->> 'responsible_type', ''), 'own');
  v_no text; v_owner uuid := nullif(p ->> 'owner_id', '')::uuid;
  v_block uuid := nullif(p ->> 'block_id', '')::uuid; v_level uuid := nullif(p ->> 'level_id', '')::uuid;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_member(v_project);
  perform app.require_handover_editor();
  if coalesce(trim(p ->> 'defect'), '') = '' then raise exception 'Describe the defect'; end if;
  if v_prio not in ('normal','urgent') then raise exception 'Unknown priority %', v_prio; end if;
  if v_type not in ('own','subcontractor','supplier') then raise exception 'Unknown responsible party %', v_type; end if;
  if v_type = 'subcontractor' and nullif(p ->> 'subcontractor_id', '') is null and coalesce(trim(p ->> 'responsible_name'), '') = '' then
    raise exception 'Choose the subcontractor responsible';
  end if;
  if v_type = 'supplier' and nullif(p ->> 'supplier_id', '') is null and coalesce(trim(p ->> 'responsible_name'), '') = '' then
    raise exception 'Choose the supplier responsible';
  end if;
  if v_rep > app.local_date(now()) then raise exception 'The report date is in the future'; end if;
  if v_owner is not null and not exists (select 1 from public.project_members m where m.project_id = v_project and m.user_id = v_owner) then
    raise exception 'The follow-up owner must be on this project';
  end if;
  if nullif(p ->> 'system_id', '') is not null then
    select * into s from public.commissioning_systems where id = (p ->> 'system_id')::uuid and project_id = v_project;
    if not found then raise exception 'Choose a system of this project'; end if;
    v_block := coalesce(v_block, s.block_id); v_level := coalesce(v_level, s.level_id);
  end if;
  select * into c from public.warranty_claims where id = v_id for update;
  if found then
    if c.project_id <> v_project then raise exception 'Claim belongs to another project'; end if;
    if c.status in ('verified','closed','rejected') then raise exception '% is closed', c.number; end if;
  end if;
  v_no := coalesce(c.number, app.site_doc_no(v_project, 'WC', 'warranty_claims', p ->> 'number'));
  insert into public.warranty_claims (id, project_id, number, system_id, pack_id, block_id, level_id, location_text, defect, reported_by_name,
    reported_on, priority, responsible_type, subcontractor_id, supplier_id, responsible_name, owner_id, response_due, repair_due, evidence_path)
  values (v_id, v_project, v_no, s.id, nullif(p ->> 'pack_id', '')::uuid, v_block, v_level, nullif(trim(p ->> 'location_text'), ''),
    trim(p ->> 'defect'), nullif(trim(p ->> 'reported_by_name'), ''), v_rep, v_prio, v_type, nullif(p ->> 'subcontractor_id', '')::uuid,
    nullif(p ->> 'supplier_id', '')::uuid, nullif(trim(p ->> 'responsible_name'), ''), coalesce(v_owner, auth.uid()),
    coalesce(nullif(p ->> 'response_due', '')::date, v_rep + case v_prio when 'urgent' then 1 else 2 end),
    coalesce(nullif(p ->> 'repair_due', '')::date, v_rep + case v_prio when 'urgent' then 3 else 14 end),
    nullif(p ->> 'evidence_path', ''))
  on conflict (id) do update set system_id = excluded.system_id, pack_id = excluded.pack_id, block_id = excluded.block_id, level_id = excluded.level_id,
    location_text = excluded.location_text, defect = excluded.defect, reported_by_name = excluded.reported_by_name, priority = excluded.priority,
    responsible_type = excluded.responsible_type, subcontractor_id = excluded.subcontractor_id, supplier_id = excluded.supplier_id,
    responsible_name = excluded.responsible_name, owner_id = excluded.owner_id, response_due = excluded.response_due,
    repair_due = excluded.repair_due, evidence_path = coalesce(excluded.evidence_path, public.warranty_claims.evidence_path), updated_at = now();
  if c.id is null then
    perform app.notify_user(coalesce(v_owner, auth.uid()), v_project, 'Warranty claim ' || v_no || ' to follow up',
      left(trim(p ->> 'defect'), 120), 'warranty_claim', v_id, v_prio = 'urgent');
  end if;
  return app.op_done(p, 'save_warranty_claim', jsonb_build_object('ok', true, 'id', v_id, 'number', v_no));
end $$;

-- acknowledge → start_repair → repaired → verify (someone other than who recorded the repair) | reopen | reject | close; cost / recovery.
create or replace function public.warranty_claim_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  c public.warranty_claims;
  v_action text := p ->> 'action';
  v_note text := nullif(trim(p ->> 'note'), '');
  v_to text; v_today date := app.local_date(now());
  v_repaired_by uuid;
begin
  if v_seen is not null then return v_seen; end if;
  select * into c from public.warranty_claims where id = (p ->> 'claim_id')::uuid for update;
  if not found then raise exception 'Claim not found'; end if;
  perform app.require_member(c.project_id);
  perform app.require_handover_editor();
  case v_action
  when 'acknowledge' then
    if c.status <> 'reported' then raise exception '% has already been acknowledged', c.number; end if;
    v_to := 'acknowledged';
    update public.warranty_claims set status = v_to, acknowledged_on = v_today, updated_at = now() where id = c.id;
  when 'start_repair' then
    if c.status not in ('reported','acknowledged') then raise exception '% is not waiting for repair', c.number; end if;
    v_to := 'in_repair';
    update public.warranty_claims set status = v_to, acknowledged_on = coalesce(acknowledged_on, v_today), updated_at = now() where id = c.id;
  when 'repaired' then
    if c.status not in ('reported','acknowledged','in_repair') then raise exception '% is not open for repair', c.number; end if;
    if v_note is null then raise exception 'Write what was repaired'; end if;
    v_to := 'repaired';
    update public.warranty_claims set status = v_to, repaired_on = coalesce(nullif(p ->> 'repaired_on', '')::date, v_today), repair_note = v_note,
      acknowledged_on = coalesce(acknowledged_on, v_today), updated_at = now() where id = c.id;
    perform app.warranty_log_repair(c.id, auth.uid());
  when 'verify' then
    if c.status <> 'repaired' then raise exception 'Only a repaired claim can be verified'; end if;
    select changed_by into v_repaired_by from app.warranty_repair_log where claim_id = c.id order by at desc limit 1;
    if v_repaired_by = auth.uid() then raise exception 'Someone other than the person who recorded the repair verifies it'; end if;
    v_to := 'verified';
    update public.warranty_claims set status = v_to, verified_by = auth.uid(), verified_on = v_today, verification_note = v_note, updated_at = now() where id = c.id;
  when 'reopen' then
    if c.status <> 'repaired' then raise exception 'Only a repaired claim can be reopened'; end if;
    if v_note is null then raise exception 'Write why the repair is not accepted'; end if;
    v_to := 'in_repair';
    update public.warranty_claims set status = v_to, verification_note = v_note, updated_at = now() where id = c.id;
  when 'reject' then
    perform app.require_role_txt('coordinator','manager','admin');
    if c.status not in ('reported','acknowledged') then raise exception 'Only a claim not yet in repair can be rejected'; end if;
    if v_note is null then raise exception 'Write why the claim is rejected (e.g. damage by the user, outside warranty)'; end if;
    v_to := 'rejected';
    update public.warranty_claims set status = v_to, rejected_reason = v_note, updated_at = now() where id = c.id;
  when 'close' then
    if c.status <> 'verified' then raise exception 'Verify the repair before closing'; end if;
    v_to := 'closed';
    update public.warranty_claims set status = v_to, updated_at = now() where id = c.id;
  when 'cost' then
    if not app.can_see_prices() then raise exception 'Only roles that see prices record repair cost' using errcode = '42501'; end if;
    if coalesce(p ->> 'recovery_status', c.recovery_status) not in ('none','to_recover','recovered','waived') then raise exception 'Unknown recovery status'; end if;
    v_to := c.status;
    update public.warranty_claims set repair_cost = coalesce(nullif(p ->> 'repair_cost', '')::numeric, repair_cost),
      recovery_status = coalesce(nullif(p ->> 'recovery_status', ''), recovery_status),
      recovered_amount = coalesce(nullif(p ->> 'recovered_amount', '')::numeric, recovered_amount), updated_at = now() where id = c.id;
  else
    raise exception 'Unknown action %', v_action;
  end case;
  return app.op_done(p, 'warranty_claim_action', jsonb_build_object('ok', true, 'id', c.id, 'status', v_to));
end $$;

-- Who recorded each repair (for the "someone else verifies" rule).
create table if not exists app.warranty_repair_log (
  claim_id    uuid not null,
  changed_by  uuid,
  at          timestamptz not null default now()
);
revoke all on app.warranty_repair_log from public, anon, authenticated;
create or replace function app.warranty_log_repair(p_claim uuid, p_user uuid) returns void
language sql security definer set search_path = public as $$
  insert into app.warranty_repair_log (claim_id, changed_by) values (p_claim, p_user)
$$;
revoke execute on function app.warranty_log_repair(uuid, uuid) from public;

-- ---------------------------------------------------------------------------
-- Inbox (kind site_ops) and daily reminders
-- ---------------------------------------------------------------------------
create or replace function app.handover_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
declare v_role text; v_today date := app.local_date(now());
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null or v_role not in ('site_engineer','office_engineer','coordinator','manager','admin') then return; end if;
  return query
  with mem as (
    select pm.project_id as pid from public.project_members pm where pm.user_id = p_user
    union select pj.id from public.projects pj where v_role = 'admin')
  select 'site_ops'::text, 'warranty_claim'::text, c.id, c.project_id, c.number,
         case when c.status = 'repaired' then 'Verify warranty repair — '
              when c.repair_due < v_today or (c.status = 'reported' and c.response_due < v_today) then 'Overdue warranty claim — '
              else 'Warranty claim — ' end || left(c.defect, 90),
         c.status, c.created_by, c.created_at,
         c.priority = 'urgent' or c.repair_due < v_today or (c.status = 'reported' and c.response_due < v_today),
         case when c.status = 'repaired' then array['verify'] else array['update'] end,
         round((extract(epoch from now() - c.created_at) / 3600)::numeric, 1)
  from public.warranty_claims c
  where c.project_id in (select pid from mem)
    and ((c.status in ('reported','acknowledged','in_repair') and c.owner_id = p_user)
         or (c.status = 'repaired' and v_role in ('coordinator','manager','admin','site_engineer')
             and not exists (select 1 from app.warranty_repair_log l where l.claim_id = c.id and l.changed_by = p_user
                             and l.at = (select max(l2.at) from app.warranty_repair_log l2 where l2.claim_id = c.id))));
end $$;
revoke execute on function app.handover_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.handover_approvals_for') on conflict do nothing;

create or replace function app.warranty_reminders() returns int
language plpgsql security definer set search_path = public as $$
declare r record; v_n int := 0; v_today date := app.local_date(now());
begin
  -- overdue claims: the owner, once a day
  for r in select c.* from public.warranty_claims c
           where c.status in ('reported','acknowledged','in_repair') and (c.repair_due < v_today or (c.status = 'reported' and c.response_due < v_today))
             and c.owner_id is not null
             and not exists (select 1 from public.notifications n where n.entity_id = c.id and n.user_id = c.owner_id
                             and n.title like 'Overdue warranty claim%' and n.created_at > now() - interval '20 hours') loop
    perform app.notify_user(r.owner_id, r.project_id, 'Overdue warranty claim ' || r.number, left(r.defect, 120), 'warranty_claim', r.id, r.priority = 'urgent');
    v_n := v_n + 1;
  end loop;
  -- warranties and defects-liability periods ending within 30 days: coordinators and managers, once
  for r in select cs.id, cs.project_id, cs.name, cs.warranty_expires_on from public.commissioning_systems cs
           where cs.warranty_expires_on between v_today and v_today + 30
             and not exists (select 1 from public.notifications n where n.entity_id = cs.id and n.title like 'Warranty ends soon%') loop
    perform app.notify_roles_txt(r.project_id, array['coordinator','manager'], 'Warranty ends soon: ' || r.name,
      'The warranty ends on ' || to_char(r.warranty_expires_on, 'DD Mon YYYY') || '. Report any defect before then.', 'commissioning_system', r.id);
    v_n := v_n + 1;
  end loop;
  for r in select h.id, h.project_id, h.title, h.dlp_ends_on from public.handover_packs h
           where h.status = 'handed_over' and h.dlp_ends_on between v_today and v_today + 30
             and not exists (select 1 from public.notifications n where n.entity_id = h.id and n.title like 'Defects period ends soon%') loop
    perform app.notify_roles_txt(r.project_id, array['coordinator','manager'], 'Defects period ends soon: ' || r.title,
      'The defects-liability period ends on ' || to_char(r.dlp_ends_on, 'DD Mon YYYY') || '. Close open claims and plan the final inspection.', 'handover_pack', r.id);
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;
revoke execute on function app.warranty_reminders() from public;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $c$select cron.schedule('sm-warranty-reminders', '45 4 * * *', 'select app.warranty_reminders()')$c$;
  end if;
exception when others then
  raise notice 'Warranty reminders not scheduled (%)', sqlerrm;
end $$;

-- ---------------------------------------------------------------------------
-- Grants: signed-in users only
-- ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array['save_commissioning_system(jsonb)','save_commissioning_test(jsonb)','commission_system(jsonb)','save_handover_pack(jsonb)',
                           'handover_item_action(jsonb)','handover_pack_status(uuid)','hand_over_pack(jsonb)','save_warranty_claim(jsonb)',
                           'warranty_claim_action(jsonb)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

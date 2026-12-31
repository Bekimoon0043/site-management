-- =============================================================================
-- M19 Quality assurance & inspection (Luxurycon spec, Document 08 module M19). Extends field_quality
-- (20261029000006: checklists, inspections, hold points, snags) with:
--   * Measured quantities and partial acceptance by quantity (M19-S02/S04, DEC09): a measurement of installed work
--     (e.g. 100 m² of slab) is accepted in increments after inspection. 85 accepted / 15 rejected → 85 eligible.
--     Retesting the remaining 15 can only award those 15 (never the first 85 again). The proposer cannot approve.
--     Accepted quantity governs earned progress: an activity with measurements is capped at accepted / measured
--     (trigger on element_activities.verified_pct), so rejected work never counts in EVM, progress or billing.
--     v_accepted_quantities exposes reported / accepted / rejected / pending per measurement for schedule, cost and
--     certification modules.
--   * Nonconformance reports (NCR, M19-S03 / DEC10), separate from snags: affected quantity & location,
--     classification, root cause, disposition (rework / repair / accept as is / reject), corrective & preventive
--     action, retest evidence, independent verification and closure; reopen on failed verification. A blocking NCR
--     stops further acceptance of the measurement until it is closed. Accept-as-is / reject dispositions need an
--     independent approval.
--   * Rework cost (quality_ncr_costs) linked to material issues (valued from the stock ledger), time cards, plant or
--     manual entries — visible only to members who may see prices, never to external accounts.
--   * Inspection & Test Plans (ITP, M19-S01): per activity type, operations with hold / witness / review points,
--     acceptance criteria, required documents and consultant witness. An approved ITP hold item adds its checklist to
--     the hold point; with consultant witness required, only a witnessed passing inspection clears it.
--   * External roles (consultant / supervisor / architect) see and verify quality records of their projects only
--     when the administrator opens the 'quality' module to them (user_module_access); never any cost.
--   * Approvals inbox (kind 'quality') via app.approval_sources.
-- Text + check constraints only (no enum values). Writes only through the RPCs (security definer, op_id
-- idempotent). Re-runnable.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- External module registry (replaces the hard-coded 'drawings' check of user_module_access)
-- ---------------------------------------------------------------------------
create table if not exists public.external_modules (
  module  text primary key,
  label   text not null
);
insert into public.external_modules (module, label) values ('drawings', 'Drawings register'), ('quality', 'Quality records')
on conflict (module) do nothing;
alter table public.external_modules enable row level security;
drop policy if exists admin_read on public.external_modules;
create policy admin_read on public.external_modules for select to authenticated using (app.has_role_txt('admin'));

do $$
begin
  if exists (select 1 from pg_constraint where conname = 'user_module_access_module_check' and conrelid = 'public.user_module_access'::regclass) then
    alter table public.user_module_access drop constraint user_module_access_module_check;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'user_module_access_module_fk' and conrelid = 'public.user_module_access'::regclass) then
    alter table public.user_module_access add constraint user_module_access_module_fk foreign key (module) references public.external_modules (module);
  end if;
end $$;

-- Same rules as 20261228000011, module list from the registry.
create or replace function public.set_module_access(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; v_user uuid := (p ->> 'user_id')::uuid; v_module text := p ->> 'module';
        v_on boolean := coalesce((p ->> 'granted')::boolean, false); v_had boolean;
begin
  if not app.has_role_txt('admin') then raise exception 'Only the administrator grants module access' using errcode = '42501'; end if;
  if not exists (select 1 from public.external_modules where module = v_module) then raise exception 'Unknown module %', v_module; end if;
  if not app.is_external_role((select role::text from public.profiles where id = v_user)) then
    raise exception 'Internal roles already see this module by their role';
  end if;
  if not app.is_participant(v_project, v_user) then raise exception 'Add the user to the project first'; end if;
  v_had := exists (select 1 from public.user_module_access where project_id = v_project and user_id = v_user and module = v_module);
  if v_on and not v_had then
    insert into public.user_module_access (project_id, user_id, module, granted_by) values (v_project, v_user, v_module, auth.uid());
  elsif not v_on and v_had then
    delete from public.user_module_access where project_id = v_project and user_id = v_user and module = v_module;
  end if;
  if v_on <> v_had then
    insert into public.design_access_log (project_id, actor, action, target_user, module, old_value, new_value)
    values (v_project, auth.uid(), 'module', v_user, v_module, case when v_had then 'granted' else 'none' end, case when v_on then 'granted' else 'none' end);
  end if;
  return jsonb_build_object('ok', true, 'granted', v_on);
end $$;

-- Who reads quality records of a project: internal members, or external accounts with the 'quality' module.
create or replace function app.quality_reader(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select p_project is not null and (app.is_member(p_project) or (app.is_external() and app.has_module(p_project, 'quality')))
$$;
-- Company-wide records (ITP templates with no project): internal users, or externals with quality on any project.
create or replace function app.quality_reader_any() returns boolean
language sql stable security definer set search_path = public as $$
  select case when app.is_external()
              then exists (select 1 from public.user_module_access u where u.user_id = auth.uid() and u.module = 'quality'
                             and app.is_participant(u.project_id))
              else exists (select 1 from public.profiles pr where pr.id = auth.uid() and pr.is_active) end
$$;
-- External verifier on this project (consultant / supervisor / architect with the quality module).
create or replace function app.quality_external_verifier(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_external() and app.has_module(p_project, 'quality')
$$;
-- Internal QA role or external verifier.
create or replace function app.quality_qa(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select (app.is_member(p_project) and app.has_role_txt('office_engineer','coordinator','manager','admin'))
      or app.quality_external_verifier(p_project)
$$;
create or replace function app.quality_require_reader(p_project uuid) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if not app.quality_reader(p_project) then raise exception 'You are not assigned to this project' using errcode = '42501'; end if;
end $$;
create or replace function app.quality_number(p_project uuid, p_type text, p_table text) returns text
language plpgsql security definer set search_path = public as $$
declare v_code text; v_n int;
begin
  select code into v_code from public.projects where id = p_project;
  execute format('select count(*) + 1 from public.%I where project_id = $1', p_table) into v_n using p_project;
  loop
    exit when not app.quality_number_taken(p_table, v_code || '-' || p_type || '-' || lpad(v_n::text, 4, '0'));
    v_n := v_n + 1;
  end loop;
  return v_code || '-' || p_type || '-' || lpad(v_n::text, 4, '0');
end $$;
create or replace function app.quality_number_taken(p_table text, p_number text) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare v boolean;
begin
  execute format('select exists (select 1 from public.%I where number = $1)', p_table) into v using p_number;
  return v;
end $$;

-- ---------------------------------------------------------------------------
-- Inspection & Test Plans
-- ---------------------------------------------------------------------------
create table if not exists public.quality_itps (
  id              uuid primary key default gen_random_uuid(),
  project_id      uuid references public.projects (id),          -- null = company-wide
  code            text not null,
  name            text not null,
  description     text,
  element_types   text[] not null default '{}',                  -- lower-case; empty = any element type
  activity_names  text[] not null default '{}',                  -- element activity names it governs
  status          text not null default 'draft' check (status in ('draft','approved','retired')),
  version         int not null default 1,
  created_by      uuid references public.profiles (id),
  approved_by     uuid references public.profiles (id),
  approved_at     timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  deleted_at      timestamptz,
  unique nulls not distinct (project_id, code)
);

create table if not exists public.quality_itp_items (
  id                     uuid primary key default gen_random_uuid(),
  itp_id                 uuid not null references public.quality_itps (id) on delete cascade,
  project_id             uuid references public.projects (id),
  seq                    int not null,
  operation              text not null,
  check_kind             text not null default 'review' check (check_kind in ('hold','witness','review','surveillance')),
  checklist_template_id  uuid references public.checklist_templates (id),
  acceptance_criteria    text,
  reference_doc          text,
  required_documents     text[] not null default '{}',
  responsible_role       text,
  witness_parties        text[] not null default '{}',          -- contractor / consultant / client
  consultant_witness     boolean not null default false,
  updated_at             timestamptz not null default now(),
  deleted_at             timestamptz
);
create index if not exists quality_itp_items_itp_idx on public.quality_itp_items (itp_id);

-- ---------------------------------------------------------------------------
-- Measurements & acceptance increments
-- ---------------------------------------------------------------------------
create table if not exists public.quality_measurements (
  id                   uuid primary key,
  project_id           uuid not null references public.projects (id),
  number               text not null unique,
  element_id           uuid not null references public.elements (id),
  element_activity_id  uuid references public.element_activities (id),
  boq_item_id          uuid references public.boq_items (id),
  location_text        text,
  description          text,
  unit                 text not null,
  reported_qty         numeric(16,3) not null check (reported_qty > 0),
  planned_qty          numeric(16,3) check (planned_qty is null or planned_qty > 0),
  diary_id             uuid references public.site_diaries (id),
  status               text not null default 'open' check (status in ('open','partly_accepted','accepted','rejected','void')),
  reported_by          uuid references public.profiles (id),
  reported_at          timestamptz not null default now(),
  void_reason          text,
  device_id            uuid,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists quality_measurements_activity_idx on public.quality_measurements (element_activity_id);
create index if not exists quality_measurements_element_idx on public.quality_measurements (element_id);
create index if not exists quality_measurements_boq_idx on public.quality_measurements (boq_item_id);

create table if not exists public.quality_acceptances (
  id                uuid primary key,
  project_id        uuid not null references public.projects (id),
  number            text not null unique,
  measurement_id    uuid not null references public.quality_measurements (id),
  inspection_id     uuid references public.inspections (id),
  seq               int not null,
  effect_key        text not null unique,                         -- measurement:seq — one effect per increment
  inspected_qty     numeric(16,3) not null check (inspected_qty > 0),
  accepted_qty      numeric(16,3) not null check (accepted_qty >= 0),
  rejected_qty      numeric(16,3) not null check (rejected_qty >= 0),
  status            text not null default 'proposed' check (status in ('proposed','approved','declined','reversed')),
  witness_name      text,
  remarks           text,
  proposed_by       uuid references public.profiles (id),
  proposed_at       timestamptz not null default now(),
  decided_by        uuid references public.profiles (id),
  decided_at        timestamptz,
  decision_comment  text,
  reversed_by       uuid references public.profiles (id),
  reversed_at       timestamptz,
  reversal_reason   text,
  device_id         uuid,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  check (accepted_qty + rejected_qty = inspected_qty)
);
create index if not exists quality_acceptances_meas_idx on public.quality_acceptances (measurement_id);

-- ---------------------------------------------------------------------------
-- Nonconformance reports
-- ---------------------------------------------------------------------------
create table if not exists public.quality_ncrs (
  id                       uuid primary key,
  project_id               uuid not null references public.projects (id),
  number                   text not null unique,
  element_id               uuid references public.elements (id),
  block_id                 uuid references public.blocks (id),
  level_id                 uuid references public.levels (id),
  location_text            text,
  measurement_id           uuid references public.quality_measurements (id),
  acceptance_id            uuid references public.quality_acceptances (id),
  inspection_id            uuid references public.inspections (id),
  affected_qty             numeric(16,3) check (affected_qty is null or affected_qty >= 0),
  unit                     text,
  classification           text not null default 'major' check (classification in ('minor','major','critical')),
  category                 text not null default 'workmanship' check (category in ('workmanship','material','design','method','documentation','other')),
  title                    text not null,
  description              text,
  root_cause               text,
  disposition              text check (disposition in ('rework','repair','accept_as_is','reject')),
  disposition_note         text,
  disposition_status       text not null default 'none' check (disposition_status in ('none','proposed','approved','declined')),
  disposition_by           uuid references public.profiles (id),
  disposition_decided_by   uuid references public.profiles (id),
  disposition_decided_at   timestamptz,
  corrective_action        text,
  preventive_action        text,
  owner_user_id            uuid references public.profiles (id),
  responsible_party        text,
  due_date                 date,
  blocking                 boolean not null default true,
  status                   text not null default 'open' check (status in ('open','in_progress','verification','closed','cancelled')),
  retest_inspection_id     uuid references public.inspections (id),
  ready_note               text,
  ready_by                 uuid references public.profiles (id),
  ready_at                 timestamptz,
  verification_note        text,
  verified_by              uuid references public.profiles (id),
  verified_at              timestamptz,
  closed_by                uuid references public.profiles (id),
  closed_at                timestamptz,
  raised_by                uuid references public.profiles (id),
  device_id                uuid,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);
create index if not exists quality_ncrs_meas_idx on public.quality_ncrs (measurement_id);
create index if not exists quality_ncrs_element_idx on public.quality_ncrs (element_id);

create table if not exists public.quality_ncr_events (
  id           uuid primary key default gen_random_uuid(),
  ncr_id       uuid not null references public.quality_ncrs (id),
  project_id   uuid not null references public.projects (id),
  action       text not null,
  from_status  text,
  to_status    text,
  comment      text,
  actor        uuid references public.profiles (id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists quality_ncr_events_ncr_idx on public.quality_ncr_events (ncr_id);

create table if not exists public.quality_ncr_costs (
  id           uuid primary key default gen_random_uuid(),
  ncr_id       uuid not null references public.quality_ncrs (id),
  project_id   uuid not null references public.projects (id),
  cost_type    text not null check (cost_type in ('material','labour','plant','subcontract','other')),
  source_type  text not null default 'manual' check (source_type in ('miv','time_card','equipment','manual')),
  source_id    uuid,
  description  text,
  qty          numeric(16,3),
  unit         text,
  amount       numeric(18,2) not null check (amount >= 0),
  recorded_by  uuid references public.profiles (id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  deleted_at   timestamptz
);
create index if not exists quality_ncr_costs_ncr_idx on public.quality_ncr_costs (ncr_id);

-- Witness record on an inspection (consultant / client representative attends a witness or hold point).
create table if not exists public.quality_inspection_witnesses (
  id             uuid primary key default gen_random_uuid(),
  inspection_id  uuid not null references public.inspections (id),
  project_id     uuid not null references public.projects (id),
  user_id        uuid references public.profiles (id),
  witness_name   text not null,
  organisation   text,
  outcome        text not null check (outcome in ('agree','disagree','noted')),
  comment        text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (inspection_id, user_id)
);
create index if not exists quality_witness_insp_idx on public.quality_inspection_witnesses (inspection_id);

-- ---------------------------------------------------------------------------
-- RLS: read by quality readers; costs only for members with price access; writes via RPCs only
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['quality_itps','quality_itp_items','quality_measurements','quality_acceptances','quality_ncrs',
                           'quality_ncr_events','quality_ncr_costs','quality_inspection_witnesses','external_modules'] loop
    -- a re-run of 20261228000010 puts its blanket external guard on every existing table: this module decides itself
    execute format('drop policy if exists external_guard_read on public.%I', t);
    execute format('drop policy if exists external_guard_write on public.%I', t);
    execute format('drop policy if exists external_guard_update on public.%I', t);
    execute format('drop policy if exists external_guard_delete on public.%I', t);
    continue when t = 'external_modules';
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists quality_read on public.%I', t);
    execute format('drop trigger if exists audit on public.%I', t);
    execute format('create trigger audit after insert or update or delete on public.%I for each row execute function app.audit()', t);
  end loop;
end $$;
create policy quality_read on public.quality_itps for select to authenticated
  using (case when project_id is null then app.quality_reader_any() else app.quality_reader(project_id) end);
create policy quality_read on public.quality_itp_items for select to authenticated
  using (exists (select 1 from public.quality_itps i where i.id = itp_id
                 and case when i.project_id is null then app.quality_reader_any() else app.quality_reader(i.project_id) end));
create policy quality_read on public.quality_measurements for select to authenticated using (app.quality_reader(project_id));
create policy quality_read on public.quality_acceptances for select to authenticated using (app.quality_reader(project_id));
create policy quality_read on public.quality_ncrs for select to authenticated using (app.quality_reader(project_id));
create policy quality_read on public.quality_ncr_events for select to authenticated using (app.quality_reader(project_id));
create policy quality_read on public.quality_ncr_costs for select to authenticated
  using (deleted_at is null and app.is_member(project_id) and app.can_see_prices());
create policy quality_read on public.quality_inspection_witnesses for select to authenticated using (app.quality_reader(project_id));

-- Events are append-only.
drop trigger if exists immutable on public.quality_ncr_events;
create trigger immutable before update or delete on public.quality_ncr_events for each row execute function app.block_mutation();

-- ---------------------------------------------------------------------------
-- Accepted quantity → earned progress
-- ---------------------------------------------------------------------------
-- % of an activity's measured scope accepted (null when the activity has no live measurement).
create or replace function app.quality_activity_cap(p_activity uuid) returns numeric
language sql stable security definer set search_path = public as $$
  select case when count(m.id) = 0 then null
              else least(100, round(100 * coalesce(sum(acc.q), 0)
                                  / nullif(greatest(sum(m.reported_qty), coalesce(max(m.planned_qty), 0)), 0), 2)) end
  from public.quality_measurements m
  left join lateral (select sum(a.accepted_qty) q from public.quality_acceptances a
                     where a.measurement_id = m.id and a.status = 'approved') acc on true
  where m.element_activity_id = p_activity and m.status <> 'void'
$$;

create or replace function app.quality_cap_verified() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_cap numeric;
begin
  if new.verified_pct is distinct from old.verified_pct then
    v_cap := app.quality_activity_cap(new.id);
    if v_cap is not null and new.verified_pct > v_cap then new.verified_pct := v_cap; end if;
  end if;
  return new;
end $$;
drop trigger if exists quality_cap_verified on public.element_activities;
create trigger quality_cap_verified before update of verified_pct on public.element_activities
  for each row execute function app.quality_cap_verified();

-- Apply the accepted share to the activity (OE effect of DEC09), with a verified progress record.
create or replace function app.quality_apply_activity(p_activity uuid, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare a public.element_activities; v_cap numeric;
begin
  if p_activity is null then return; end if;
  v_cap := app.quality_activity_cap(p_activity);
  if v_cap is null then return; end if;
  select * into a from public.element_activities where id = p_activity for update;
  if a.verified_pct = v_cap then return; end if;
  update public.element_activities set verified_pct = v_cap, reported_pct = greatest(reported_pct, v_cap) where id = a.id;
  insert into public.progress_updates (id, project_id, element_id, element_activity_id, report_date, pct_complete,
    remarks, status, reported_by, verified_by, verified_at, verified_pct, verify_comment)
  values (gen_random_uuid(), a.project_id, a.element_id, a.id, app.local_date(now()), v_cap,
    p_note, 'verified', auth.uid(), auth.uid(), now(), v_cap, p_note);
  perform app.refresh_element_progress(a.element_id);
end $$;

create or replace function app.quality_measurement_totals(p_measurement uuid,
  out accepted numeric, out pending_accepted numeric, out pending_inspected numeric, out last_rejected numeric)
language sql stable security definer set search_path = public as $$
  select coalesce(sum(a.accepted_qty) filter (where a.status = 'approved'), 0),
         coalesce(sum(a.accepted_qty) filter (where a.status = 'proposed'), 0),
         coalesce(sum(a.inspected_qty) filter (where a.status = 'proposed'), 0),
         coalesce((select a2.rejected_qty from public.quality_acceptances a2 where a2.measurement_id = p_measurement
                     and a2.status = 'approved' order by a2.seq desc limit 1), 0)
  from public.quality_acceptances a where a.measurement_id = p_measurement
$$;

create or replace function app.quality_refresh_measurement(p_measurement uuid) returns void
language plpgsql security definer set search_path = public as $$
declare m public.quality_measurements; t record; v_status text;
begin
  select * into m from public.quality_measurements where id = p_measurement for update;
  if not found or m.status = 'void' then return; end if;
  select * into t from app.quality_measurement_totals(p_measurement);
  v_status := case when t.accepted >= m.reported_qty then 'accepted'
                   when t.accepted > 0 then 'partly_accepted'
                   when t.last_rejected > 0 then 'rejected'
                   else 'open' end;
  if v_status is distinct from m.status then update public.quality_measurements set status = v_status, updated_at = now() where id = m.id; end if;
end $$;

-- Per measurement: reported, accepted (approved increments), proposed, open rejected portion, not yet inspected,
-- eligible % — for progress, EVM, certification and cost modules. Security definer view filtered by reader.
create or replace view public.v_accepted_quantities as
  select m.id as measurement_id, m.project_id, m.number, m.element_id, e.code as element_code, e.block_id, e.level_id,
         m.element_activity_id, ea.name as activity_name, m.boq_item_id, m.location_text, m.description, m.unit,
         m.reported_qty, m.planned_qty, m.status,
         t.accepted as accepted_qty, t.pending_accepted as pending_accepted_qty,
         least(greatest(m.reported_qty - t.accepted, 0), t.last_rejected) as rejected_open_qty,
         greatest(m.reported_qty - t.accepted - least(greatest(m.reported_qty - t.accepted, 0), t.last_rejected) - t.pending_inspected, 0) as uninspected_qty,
         round(100 * t.accepted / nullif(greatest(m.reported_qty, coalesce(m.planned_qty, 0)), 0), 2) as eligible_pct,
         (select count(*) from public.quality_ncrs n where n.measurement_id = m.id and n.blocking and n.status not in ('closed','cancelled'))::int as open_blocking_ncrs,
         m.reported_by, m.reported_at, m.created_at, m.updated_at
  from public.quality_measurements m
  join public.elements e on e.id = m.element_id
  left join public.element_activities ea on ea.id = m.element_activity_id
  cross join lateral app.quality_measurement_totals(m.id) t
  where app.quality_reader(m.project_id);
grant select on public.v_accepted_quantities to authenticated;

-- Inspections for quality readers (externals cannot read the internal inspections table).
create or replace view public.v_quality_inspections as
  select i.id, i.project_id, i.number, i.template_id, t.code as template_code, t.name as template_name, i.element_id, e.code as element_code,
         i.element_activity_id, ea.name as activity_name, ea.is_hold_point, i.status, i.result, i.requested_at, i.requested_for,
         i.inspected_at, i.inspector_id, i.consultant_name, i.remarks, i.reinspection_of,
         (select count(*) from public.quality_inspection_witnesses w where w.inspection_id = i.id)::int as witness_count,
         i.created_at, i.updated_at
  from public.inspections i
  join public.checklist_templates t on t.id = i.template_id
  join public.elements e on e.id = i.element_id
  left join public.element_activities ea on ea.id = i.element_activity_id
  where app.quality_reader(i.project_id);
grant select on public.v_quality_inspections to authenticated;

-- Element labels for external readers (code + block / level), no other element data.
create or replace view public.v_quality_elements as
  select e.id, e.project_id, e.code, e.element_type, e.block_id, b.code as block_code, e.level_id, l.code as level_code
  from public.elements e
  left join public.blocks b on b.id = e.block_id
  left join public.levels l on l.id = e.level_id
  where e.deleted_at is null and app.is_external() and app.has_module(e.project_id, 'quality');
grant select on public.v_quality_elements to authenticated;

-- ---------------------------------------------------------------------------
-- Hold points: approved ITP hold items add their checklist; consultant witness required → witnessed pass only.
-- (Same contract as 20261029000006 app.try_clear_hold_point.)
-- ---------------------------------------------------------------------------
create or replace function app.try_clear_hold_point(p_activity uuid, p_inspection uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  a public.element_activities;
  e public.elements;
  v_pending text[];
  v_number text;
begin
  select * into a from public.element_activities where id = p_activity for update;
  if not found or not a.is_hold_point then
    return jsonb_build_object('cleared', false, 'pending', '[]'::jsonb, 'hold_point', false);
  end if;
  if a.verified_pct >= 100 then return jsonb_build_object('cleared', true, 'pending', '[]'::jsonb, 'hold_point', true); end if;
  select * into e from public.elements where id = a.element_id;
  with req as (
    select t.id, t.name, t.code, false as need_witness
    from public.checklist_templates t
    where t.deleted_at is null and t.is_active and (t.project_id is null or t.project_id = a.project_id)
      and exists (select 1 from unnest(t.element_types) et where lower(et) = lower(e.element_type))
      and exists (select 1 from unnest(t.hold_activities) ha where lower(ha) = lower(a.name))
    union all
    select t.id, t.name, t.code, ii.consultant_witness
    from public.quality_itp_items ii
    join public.quality_itps p on p.id = ii.itp_id and p.status = 'approved' and p.deleted_at is null
                               and (p.project_id is null or p.project_id = a.project_id)
    join public.checklist_templates t on t.id = ii.checklist_template_id and t.deleted_at is null and t.is_active
    where ii.deleted_at is null and ii.check_kind = 'hold'
      and (cardinality(p.element_types) = 0 or exists (select 1 from unnest(p.element_types) et where lower(et) = lower(e.element_type)))
      and exists (select 1 from unnest(p.activity_names) an where lower(an) = lower(a.name))
  ), r as (select id, name, code, bool_or(need_witness) as need_witness from req group by id, name, code)
  select coalesce(array_agg(r.name || case when r.need_witness then ' (consultant witness)' else '' end order by r.code), '{}') into v_pending
  from r
  where not coalesce((select ins.result in ('pass','conditional')
                             and (not r.need_witness or ins.consultant_name is not null
                                  or exists (select 1 from public.quality_inspection_witnesses w where w.inspection_id = ins.id and w.outcome = 'agree'))
                      from public.inspections ins
                      where ins.element_activity_id = a.id and ins.template_id = r.id and ins.status = 'completed'
                      order by ins.inspected_at desc, ins.created_at desc limit 1), false);
  if cardinality(v_pending) > 0 then
    return jsonb_build_object('cleared', false, 'pending', to_jsonb(v_pending), 'hold_point', true);
  end if;

  select number into v_number from public.inspections where id = p_inspection;
  update public.element_activities set verified_pct = 100, reported_pct = 100 where id = a.id;
  insert into public.progress_updates (id, project_id, element_id, element_activity_id, report_date, pct_complete,
    remarks, status, reported_by, verified_by, verified_at, verified_pct, verify_comment)
  values (gen_random_uuid(), a.project_id, a.element_id, a.id, app.local_date(now()), 100,
    'Hold point passed — inspection ' || v_number, 'verified', auth.uid(), auth.uid(), now(), 100, 'Inspection ' || v_number);
  perform app.refresh_element_progress(a.element_id);
  perform app.notify_roles(a.project_id, '{site_engineer}', 'Hold point cleared: ' || e.code,
    a.name || ' passed (' || v_number || ')', 'inspection', p_inspection);
  return jsonb_build_object('cleared', true, 'pending', '[]'::jsonb, 'hold_point', true);
end $$;

-- ---------------------------------------------------------------------------
-- RPCs: ITP
-- ---------------------------------------------------------------------------
-- {id?, project_id?, code, name, description?, element_types[], activity_names[], items:[{id?, seq, operation, check_kind,
--  checklist_template_id?, acceptance_criteria?, reference_doc?, required_documents[], responsible_role?, witness_parties[],
--  consultant_witness}]} — draft only; editing an approved ITP returns it to draft with a new version.
create or replace function public.save_quality_itp(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid());
  v_project uuid := (p ->> 'project_id')::uuid;
  r public.quality_itps; x jsonb; v_keep uuid[] := '{}'; v_item uuid; v_n int := 0;
begin
  if v_seen is not null then return v_seen; end if;
  if v_project is null then perform app.require_role_txt('admin','manager');
  else perform app.require_member(v_project); perform app.require_role_txt('office_engineer','coordinator','manager','admin'); end if;
  if nullif(trim(p ->> 'code'), '') is null or nullif(trim(p ->> 'name'), '') is null then raise exception 'Code and name are required'; end if;
  select * into r from public.quality_itps where id = v_id for update;
  if found then
    if r.project_id is distinct from v_project then raise exception 'ITP belongs to another project'; end if;
    update public.quality_itps set code = trim(p ->> 'code'), name = trim(p ->> 'name'), description = nullif(p ->> 'description', ''),
      element_types = coalesce((select array_agg(lower(trim(v))) from jsonb_array_elements_text(p -> 'element_types') v where trim(v) <> ''), '{}'),
      activity_names = coalesce((select array_agg(trim(v)) from jsonb_array_elements_text(p -> 'activity_names') v where trim(v) <> ''), '{}'),
      status = 'draft', version = case when r.status = 'approved' then r.version + 1 else r.version end,
      approved_by = null, approved_at = null, updated_at = now()
    where id = v_id;
  else
    insert into public.quality_itps (id, project_id, code, name, description, element_types, activity_names, created_by)
    values (v_id, v_project, trim(p ->> 'code'), trim(p ->> 'name'), nullif(p ->> 'description', ''),
      coalesce((select array_agg(lower(trim(v))) from jsonb_array_elements_text(p -> 'element_types') v where trim(v) <> ''), '{}'),
      coalesce((select array_agg(trim(v)) from jsonb_array_elements_text(p -> 'activity_names') v where trim(v) <> ''), '{}'),
      auth.uid());
  end if;
  for x in select value from jsonb_array_elements(coalesce(p -> 'items', '[]'::jsonb)) loop
    v_n := v_n + 1;
    if nullif(trim(x ->> 'operation'), '') is null then raise exception 'Item %: describe the operation', v_n; end if;
    if (x ->> 'checklist_template_id') is not null and not exists (select 1 from public.checklist_templates t
        where t.id = (x ->> 'checklist_template_id')::uuid and t.deleted_at is null and (t.project_id is null or t.project_id = v_project)) then
      raise exception 'Item %: checklist not found for this project', v_n;
    end if;
    if coalesce(x ->> 'check_kind', 'review') = 'hold' and (x ->> 'checklist_template_id') is null then
      raise exception 'Item % "%": a hold point needs the checklist that releases it', v_n, x ->> 'operation';
    end if;
    v_item := coalesce((x ->> 'id')::uuid, gen_random_uuid());
    insert into public.quality_itp_items (id, itp_id, project_id, seq, operation, check_kind, checklist_template_id, acceptance_criteria,
      reference_doc, required_documents, responsible_role, witness_parties, consultant_witness, deleted_at)
    values (v_item, v_id, v_project, coalesce((x ->> 'seq')::int, v_n), trim(x ->> 'operation'), coalesce(x ->> 'check_kind', 'review'),
      (x ->> 'checklist_template_id')::uuid, nullif(x ->> 'acceptance_criteria', ''), nullif(x ->> 'reference_doc', ''),
      coalesce((select array_agg(trim(v)) from jsonb_array_elements_text(x -> 'required_documents') v where trim(v) <> ''), '{}'),
      nullif(x ->> 'responsible_role', ''),
      coalesce((select array_agg(trim(v)) from jsonb_array_elements_text(x -> 'witness_parties') v where trim(v) <> ''), '{}'),
      coalesce((x ->> 'consultant_witness')::boolean, false), null)
    on conflict (id) do update set seq = excluded.seq, operation = excluded.operation, check_kind = excluded.check_kind,
      checklist_template_id = excluded.checklist_template_id, acceptance_criteria = excluded.acceptance_criteria,
      reference_doc = excluded.reference_doc, required_documents = excluded.required_documents, responsible_role = excluded.responsible_role,
      witness_parties = excluded.witness_parties, consultant_witness = excluded.consultant_witness, deleted_at = null, updated_at = now()
    where quality_itp_items.itp_id = v_id;
    v_keep := v_keep || v_item;
  end loop;
  update public.quality_itp_items set deleted_at = now() where itp_id = v_id and deleted_at is null and not (id = any (v_keep));
  return app.op_done(p, 'save_quality_itp', jsonb_build_object('ok', true, 'id', v_id, 'status', 'draft'));
end $$;

-- {id, action: approve|retire} — coordinator / manager / admin; not the author (admin may approve its own).
create or replace function public.quality_itp_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); r public.quality_itps; v_action text := p ->> 'action';
begin
  if v_seen is not null then return v_seen; end if;
  select * into r from public.quality_itps where id = (p ->> 'id')::uuid and deleted_at is null for update;
  if not found then raise exception 'ITP not found'; end if;
  if r.project_id is null then perform app.require_role_txt('admin','manager');
  else perform app.require_member(r.project_id); perform app.require_role_txt('coordinator','manager','admin'); end if;
  if v_action = 'approve' then
    if r.status <> 'draft' then raise exception 'Only a draft ITP can be approved'; end if;
    if r.created_by = auth.uid() and not app.has_role_txt('admin') then raise exception 'Another person must approve the ITP you prepared'; end if;
    if not exists (select 1 from public.quality_itp_items where itp_id = r.id and deleted_at is null) then raise exception 'Add at least one operation'; end if;
    update public.quality_itps set status = 'approved', approved_by = auth.uid(), approved_at = now(), updated_at = now() where id = r.id;
  elsif v_action = 'retire' then
    update public.quality_itps set status = 'retired', updated_at = now() where id = r.id;
  else raise exception 'Unknown action %', v_action; end if;
  return app.op_done(p, 'quality_itp_action', jsonb_build_object('ok', true, 'id', r.id, 'status', case when v_action = 'approve' then 'approved' else 'retired' end));
end $$;

-- ---------------------------------------------------------------------------
-- RPCs: witness
-- ---------------------------------------------------------------------------
-- {inspection_id, outcome: agree|disagree|noted, comment?, witness_name?, organisation?}
create or replace function public.witness_inspection(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); i public.inspections; v_name text; v_org text;
begin
  if v_seen is not null then return v_seen; end if;
  select * into i from public.inspections where id = (p ->> 'inspection_id')::uuid;
  if not found then raise exception 'Inspection not found'; end if;
  if not app.quality_qa(i.project_id) then raise exception 'Only QA or an appointed consultant / supervisor can witness inspections' using errcode = '42501'; end if;
  if coalesce(p ->> 'outcome', '') not in ('agree','disagree','noted') then raise exception 'Outcome must be agree, disagree or noted'; end if;
  if p ->> 'outcome' = 'disagree' and nullif(trim(p ->> 'comment'), '') is null then raise exception 'Say why you disagree'; end if;
  select coalesce(nullif(trim(p ->> 'witness_name'), ''), full_name), coalesce(nullif(trim(p ->> 'organisation'), ''), initcap(replace(role::text, '_', ' ')))
    into v_name, v_org from public.profiles where id = auth.uid();
  insert into public.quality_inspection_witnesses (inspection_id, project_id, user_id, witness_name, organisation, outcome, comment)
  values (i.id, i.project_id, auth.uid(), v_name, v_org, p ->> 'outcome', nullif(trim(p ->> 'comment'), ''))
  on conflict (inspection_id, user_id) do update set outcome = excluded.outcome, comment = excluded.comment, updated_at = now();
  if p ->> 'outcome' = 'disagree' then
    perform app.notify_roles_txt(i.project_id, '{office_engineer,coordinator}', 'Witness disagrees: ' || i.number, coalesce(p ->> 'comment', ''), 'inspection', i.id, true);
  end if;
  -- a witnessed pass may now clear a hold point waiting for the consultant
  if i.status = 'completed' and i.result in ('pass','conditional') and i.element_activity_id is not null and p ->> 'outcome' = 'agree' then
    perform app.try_clear_hold_point(i.element_activity_id, i.id);
  end if;
  return app.op_done(p, 'witness_inspection', jsonb_build_object('ok', true, 'inspection_id', i.id, 'outcome', p ->> 'outcome'));
end $$;

-- ---------------------------------------------------------------------------
-- RPCs: measurements & acceptance (DEC09)
-- ---------------------------------------------------------------------------
-- {id, project_id, number?, element_id, element_activity_id?, boq_item_id?, unit, reported_qty, planned_qty?, location_text?,
--  description?, diary_id?}
create or replace function public.save_quality_measurement(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := (p ->> 'id')::uuid;
  v_project uuid := (p ->> 'project_id')::uuid;
  m public.quality_measurements; v_number text;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_member(v_project);
  perform app.require_role_txt('site_engineer','office_engineer','coordinator','manager','admin');
  if not exists (select 1 from public.elements where id = (p ->> 'element_id')::uuid and project_id = v_project) then
    raise exception 'Element does not belong to this project';
  end if;
  if (p ->> 'element_activity_id') is not null and not exists (select 1 from public.element_activities
      where id = (p ->> 'element_activity_id')::uuid and element_id = (p ->> 'element_id')::uuid) then
    raise exception 'Activity does not belong to this element';
  end if;
  if (p ->> 'boq_item_id') is not null and not exists (select 1 from public.boq_items where id = (p ->> 'boq_item_id')::uuid and project_id = v_project) then
    raise exception 'BoQ item does not belong to this project';
  end if;
  if coalesce((p ->> 'reported_qty')::numeric, 0) <= 0 then raise exception 'Enter the measured quantity'; end if;
  if nullif(trim(p ->> 'unit'), '') is null then raise exception 'Enter the unit'; end if;
  select * into m from public.quality_measurements where id = v_id for update;
  if found then
    if m.project_id <> v_project then raise exception 'Measurement belongs to another project'; end if;
    if exists (select 1 from public.quality_acceptances where measurement_id = m.id and status in ('proposed','approved')) then
      raise exception 'Measurement % already has an inspection decision — correct it by reversal and a new measurement', m.number;
    end if;
    update public.quality_measurements set element_id = (p ->> 'element_id')::uuid, element_activity_id = (p ->> 'element_activity_id')::uuid,
      boq_item_id = (p ->> 'boq_item_id')::uuid, unit = trim(p ->> 'unit'), reported_qty = (p ->> 'reported_qty')::numeric,
      planned_qty = (p ->> 'planned_qty')::numeric, location_text = nullif(trim(p ->> 'location_text'), ''),
      description = nullif(trim(p ->> 'description'), ''), diary_id = (p ->> 'diary_id')::uuid, updated_at = now()
    where id = m.id;
    v_number := m.number;
  else
    v_number := coalesce(nullif(p ->> 'number', ''), app.quality_number(v_project, 'QM', 'quality_measurements'));
    insert into public.quality_measurements (id, project_id, number, element_id, element_activity_id, boq_item_id, location_text, description,
      unit, reported_qty, planned_qty, diary_id, reported_by, device_id)
    values (v_id, v_project, v_number, (p ->> 'element_id')::uuid, (p ->> 'element_activity_id')::uuid, (p ->> 'boq_item_id')::uuid,
      nullif(trim(p ->> 'location_text'), ''), nullif(trim(p ->> 'description'), ''), trim(p ->> 'unit'), (p ->> 'reported_qty')::numeric,
      (p ->> 'planned_qty')::numeric, (p ->> 'diary_id')::uuid, auth.uid(), app.device_id());
    perform app.notify_roles_txt(v_project, '{office_engineer}', 'Quantity to inspect: ' || v_number,
      (p ->> 'reported_qty') || ' ' || trim(p ->> 'unit') || ' — ' || (select code from public.elements where id = (p ->> 'element_id')::uuid),
      'quality_measurement', v_id);
  end if;
  -- the cap applies at once: until accepted, measured scope earns nothing beyond earlier acceptances
  if (p ->> 'element_activity_id') is not null then
    perform app.quality_cap_now((p ->> 'element_activity_id')::uuid);
  end if;
  return app.op_done(p, 'save_quality_measurement', jsonb_build_object('ok', true, 'id', v_id, 'number', v_number));
end $$;

-- Lower verified % to the cap when a measurement is recorded / changes (the trigger only fires on a change).
create or replace function app.quality_cap_now(p_activity uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_cap numeric; a public.element_activities;
begin
  v_cap := app.quality_activity_cap(p_activity);
  if v_cap is null then return; end if;
  select * into a from public.element_activities where id = p_activity;
  if a.verified_pct > v_cap then
    update public.element_activities set verified_pct = v_cap where id = p_activity;
    perform app.refresh_element_progress(a.element_id);
  end if;
end $$;

-- {id, measurement_id, inspection_id?, number?, inspected_qty, accepted_qty, rejected_qty?, witness_name?, remarks?}
-- Inspector records the outcome by portion (SE + QA verify). Approval by PM / coordinator follows (approve_quality_acceptance).
create or replace function public.propose_quality_acceptance(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := (p ->> 'id')::uuid;
  m public.quality_measurements; t record;
  v_acc numeric := coalesce((p ->> 'accepted_qty')::numeric, 0);
  v_insp numeric := (p ->> 'inspected_qty')::numeric;
  v_rej numeric; v_remaining numeric; v_seq int; v_number text;
begin
  if v_seen is not null then return v_seen; end if;
  select * into m from public.quality_measurements where id = (p ->> 'measurement_id')::uuid for update;
  if not found then raise exception 'Measurement not found'; end if;
  if not app.quality_qa(m.project_id) then raise exception 'Only QA or an appointed consultant / supervisor records inspection outcomes' using errcode = '42501'; end if;
  if m.status = 'void' then raise exception 'Measurement % is void', m.number; end if;
  if exists (select 1 from public.quality_acceptances where id = v_id) then raise exception 'Acceptance already recorded'; end if;
  if exists (select 1 from public.quality_ncrs n where n.measurement_id = m.id and n.blocking and n.status not in ('closed','cancelled')) then
    raise exception 'A blocking NCR is open on % — close it (corrective work verified) before the retest', m.number;
  end if;
  select * into t from app.quality_measurement_totals(m.id);
  v_remaining := m.reported_qty - t.accepted - t.pending_inspected;
  v_insp := coalesce(v_insp, v_remaining);
  v_rej := coalesce((p ->> 'rejected_qty')::numeric, v_insp - v_acc);
  if v_insp <= 0 then raise exception 'Nothing left to inspect on % (accepted %, awaiting decision %)', m.number, t.accepted, t.pending_inspected; end if;
  if v_insp > v_remaining then
    raise exception 'Inspected % % exceeds the % % still open on % (already accepted %)', v_insp, m.unit, v_remaining, m.unit, m.number, t.accepted;
  end if;
  if v_acc < 0 or v_rej < 0 or v_acc + v_rej <> v_insp then raise exception 'Accepted + rejected must equal the inspected quantity'; end if;
  if (p ->> 'inspection_id') is not null and not exists (select 1 from public.inspections i where i.id = (p ->> 'inspection_id')::uuid
      and i.project_id = m.project_id and i.element_id = m.element_id) then
    raise exception 'The inspection is for another element';
  end if;
  select coalesce(max(seq), 0) + 1 into v_seq from public.quality_acceptances where measurement_id = m.id;
  v_number := coalesce(nullif(p ->> 'number', ''), m.number || '-A' || v_seq);
  insert into public.quality_acceptances (id, project_id, number, measurement_id, inspection_id, seq, effect_key, inspected_qty, accepted_qty,
    rejected_qty, witness_name, remarks, proposed_by, device_id)
  values (v_id, m.project_id, v_number, m.id, (p ->> 'inspection_id')::uuid, v_seq, m.id::text || ':' || v_seq, v_insp, v_acc, v_rej,
    nullif(trim(p ->> 'witness_name'), ''), nullif(trim(p ->> 'remarks'), ''), auth.uid(), app.device_id());
  perform app.notify_roles_txt(m.project_id, '{coordinator,manager}', 'Accept quantity: ' || v_number,
    v_acc || ' of ' || v_insp || ' ' || m.unit || ' accepted at inspection', 'quality_acceptance', v_id);
  return app.op_done(p, 'propose_quality_acceptance', jsonb_build_object('ok', true, 'id', v_id, 'number', v_number, 'seq', v_seq,
    'accepted_qty', v_acc, 'rejected_qty', v_rej));
end $$;

-- {id, approve: true|false, comment?, ncr?: {title?, classification?, owner_user_id?, responsible_party?, due_date?}}
-- PM / coordinator decides; not the proposer. Approval applies the accepted share to the activity and opens an NCR for a
-- rejected portion (blocking until verified closure).
create or replace function public.decide_quality_acceptance(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  a public.quality_acceptances; m public.quality_measurements; t record; e public.elements;
  v_approve boolean := coalesce((p ->> 'approve')::boolean, true);
  v_ncr uuid; v_ncr_no text;
begin
  if v_seen is not null then return v_seen; end if;
  select * into a from public.quality_acceptances where id = (p ->> 'id')::uuid for update;
  if not found then raise exception 'Acceptance not found'; end if;
  perform app.require_member(a.project_id);
  perform app.require_role_txt('coordinator','manager','admin');
  if a.status <> 'proposed' then raise exception 'Acceptance % is already %', a.number, a.status; end if;
  if a.proposed_by = auth.uid() then raise exception 'Another person must approve the quantity you inspected' using errcode = '42501'; end if;
  select * into m from public.quality_measurements where id = a.measurement_id for update;
  if not v_approve then
    if nullif(trim(p ->> 'comment'), '') is null then raise exception 'Say why the inspection outcome is declined'; end if;
    update public.quality_acceptances set status = 'declined', decided_by = auth.uid(), decided_at = now(), decision_comment = trim(p ->> 'comment'), updated_at = now()
    where id = a.id;
    perform app.notify_user(a.proposed_by, a.project_id, 'Declined: ' || a.number, trim(p ->> 'comment'), 'quality_acceptance', a.id, false);
    return app.op_done(p, 'decide_quality_acceptance', jsonb_build_object('ok', true, 'id', a.id, 'status', 'declined'));
  end if;
  select * into t from app.quality_measurement_totals(m.id);
  if t.accepted + a.accepted_qty > m.reported_qty then raise exception 'Accepting % would exceed the measured % %', a.accepted_qty, m.reported_qty, m.unit; end if;
  update public.quality_acceptances set status = 'approved', decided_by = auth.uid(), decided_at = now(),
    decision_comment = nullif(trim(p ->> 'comment'), ''), updated_at = now() where id = a.id;
  perform app.quality_refresh_measurement(m.id);
  perform app.quality_apply_activity(m.element_activity_id, 'Accepted quantity ' || a.number || ': ' || a.accepted_qty || ' ' || m.unit);
  if a.rejected_qty > 0 then
    select * into e from public.elements where id = m.element_id;
    v_ncr := gen_random_uuid();
    v_ncr_no := app.quality_number(m.project_id, 'NCR', 'quality_ncrs');
    insert into public.quality_ncrs (id, project_id, number, element_id, block_id, level_id, location_text, measurement_id, acceptance_id,
      inspection_id, affected_qty, unit, classification, title, description, owner_user_id, responsible_party, due_date, raised_by)
    values (v_ncr, m.project_id, v_ncr_no, m.element_id, e.block_id, e.level_id, m.location_text, m.id, a.id, a.inspection_id, a.rejected_qty,
      m.unit, coalesce(p -> 'ncr' ->> 'classification', 'major'),
      coalesce(nullif(p -> 'ncr' ->> 'title', ''), 'Rejected ' || a.rejected_qty || ' ' || m.unit || ' — ' || e.code),
      coalesce(a.remarks, 'Rejected at inspection ' || a.number), (p -> 'ncr' ->> 'owner_user_id')::uuid, nullif(p -> 'ncr' ->> 'responsible_party', ''),
      (p -> 'ncr' ->> 'due_date')::date, auth.uid());
    insert into public.quality_ncr_events (ncr_id, project_id, action, to_status, comment, actor)
    values (v_ncr, m.project_id, 'raised', 'open', 'From rejected portion of ' || a.number, auth.uid());
    perform app.notify_roles_txt(m.project_id, '{site_engineer,office_engineer}', 'NCR ' || v_ncr_no || ' raised',
      a.rejected_qty || ' ' || m.unit || ' rejected on ' || e.code, 'quality_ncr', v_ncr, true);
  end if;
  perform app.notify_user(a.proposed_by, a.project_id, 'Accepted: ' || a.number, a.accepted_qty || ' ' || m.unit || ' eligible', 'quality_acceptance', a.id, false);
  return app.op_done(p, 'decide_quality_acceptance', jsonb_build_object('ok', true, 'id', a.id, 'status', 'approved', 'ncr_id', v_ncr, 'ncr_number', v_ncr_no));
end $$;

-- {id, reason} — reverse an overstated approved increment (manager / admin). Record kept; activity recapped.
create or replace function public.reverse_quality_acceptance(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); a public.quality_acceptances; m public.quality_measurements;
begin
  if v_seen is not null then return v_seen; end if;
  select * into a from public.quality_acceptances where id = (p ->> 'id')::uuid for update;
  if not found then raise exception 'Acceptance not found'; end if;
  perform app.require_member(a.project_id);
  perform app.require_role_txt('manager','admin');
  if a.status <> 'approved' then raise exception 'Only an approved acceptance can be reversed'; end if;
  if nullif(trim(p ->> 'reason'), '') is null then raise exception 'Give the reason for the reversal'; end if;
  update public.quality_acceptances set status = 'reversed', reversed_by = auth.uid(), reversed_at = now(), reversal_reason = trim(p ->> 'reason'), updated_at = now()
  where id = a.id;
  select * into m from public.quality_measurements where id = a.measurement_id;
  perform app.quality_refresh_measurement(m.id);
  if m.element_activity_id is not null then perform app.quality_cap_now(m.element_activity_id); end if;
  return app.op_done(p, 'reverse_quality_acceptance', jsonb_build_object('ok', true, 'id', a.id, 'status', 'reversed'));
end $$;

-- {id, reason} — void a measurement entered in error (no approved increment).
create or replace function public.void_quality_measurement(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); m public.quality_measurements;
begin
  if v_seen is not null then return v_seen; end if;
  select * into m from public.quality_measurements where id = (p ->> 'id')::uuid for update;
  if not found then raise exception 'Measurement not found'; end if;
  perform app.require_member(m.project_id);
  if m.reported_by is distinct from auth.uid() and not app.has_role_txt('office_engineer','coordinator','manager','admin') then
    raise exception 'Only the person who measured or QA can void this measurement' using errcode = '42501';
  end if;
  if exists (select 1 from public.quality_acceptances where measurement_id = m.id and status = 'approved') then
    raise exception 'Measurement % has accepted quantity — reverse the acceptance first', m.number;
  end if;
  update public.quality_acceptances set status = 'declined', decided_by = auth.uid(), decided_at = now(), decision_comment = 'Measurement voided'
  where measurement_id = m.id and status = 'proposed';
  update public.quality_measurements set status = 'void', void_reason = nullif(trim(p ->> 'reason'), ''), updated_at = now() where id = m.id;
  return app.op_done(p, 'void_quality_measurement', jsonb_build_object('ok', true, 'id', m.id, 'status', 'void'));
end $$;

-- ---------------------------------------------------------------------------
-- RPCs: NCR (DEC10)
-- ---------------------------------------------------------------------------
create or replace function app.ncr_event(n public.quality_ncrs, p_action text, p_to text, p_comment text) returns void
language sql security definer set search_path = public as $$
  insert into public.quality_ncr_events (ncr_id, project_id, action, from_status, to_status, comment, actor)
  values (n.id, n.project_id, p_action, n.status, p_to, p_comment, auth.uid())
$$;

-- {id, project_id, number?, element_id?, location_text?, measurement_id?, inspection_id?, affected_qty?, unit?, classification,
--  category, title, description?, root_cause?, owner_user_id?, responsible_party?, due_date?, blocking?, corrective_action?,
--  preventive_action?} — create, or edit while open / in progress.
create or replace function public.save_quality_ncr(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := (p ->> 'id')::uuid;
  v_project uuid := (p ->> 'project_id')::uuid;
  n public.quality_ncrs; e public.elements; v_number text;
begin
  if v_seen is not null then return v_seen; end if;
  if not ((app.is_member(v_project) and app.has_role_txt('site_engineer','office_engineer','coordinator','manager','admin'))
          or app.quality_external_verifier(v_project)) then
    raise exception 'You cannot raise NCRs on this project' using errcode = '42501';
  end if;
  if nullif(trim(p ->> 'title'), '') is null then raise exception 'Say what does not conform'; end if;
  if (p ->> 'element_id') is not null then
    select * into e from public.elements where id = (p ->> 'element_id')::uuid and project_id = v_project;
    if not found then raise exception 'Element does not belong to this project'; end if;
  elsif nullif(trim(p ->> 'location_text'), '') is null then
    raise exception 'Choose the element or describe the location';
  end if;
  if (p ->> 'measurement_id') is not null and not exists (select 1 from public.quality_measurements where id = (p ->> 'measurement_id')::uuid and project_id = v_project) then
    raise exception 'Measurement does not belong to this project';
  end if;
  select * into n from public.quality_ncrs where id = v_id for update;
  if found then
    if n.project_id <> v_project then raise exception 'NCR belongs to another project'; end if;
    if n.status not in ('open','in_progress') then raise exception 'NCR % is % — it can no longer be edited', n.number, n.status; end if;
    update public.quality_ncrs set element_id = e.id, block_id = e.block_id, level_id = e.level_id,
      location_text = nullif(trim(p ->> 'location_text'), ''), measurement_id = (p ->> 'measurement_id')::uuid,
      inspection_id = (p ->> 'inspection_id')::uuid, affected_qty = (p ->> 'affected_qty')::numeric, unit = nullif(trim(p ->> 'unit'), ''),
      classification = coalesce(p ->> 'classification', classification), category = coalesce(p ->> 'category', category),
      title = trim(p ->> 'title'), description = nullif(trim(p ->> 'description'), ''), root_cause = nullif(trim(p ->> 'root_cause'), ''),
      owner_user_id = (p ->> 'owner_user_id')::uuid, responsible_party = nullif(trim(p ->> 'responsible_party'), ''),
      due_date = (p ->> 'due_date')::date, blocking = coalesce((p ->> 'blocking')::boolean, blocking),
      corrective_action = nullif(trim(p ->> 'corrective_action'), ''), preventive_action = nullif(trim(p ->> 'preventive_action'), ''),
      updated_at = now()
    where id = n.id;
    v_number := n.number;
  else
    v_number := coalesce(nullif(p ->> 'number', ''), app.quality_number(v_project, 'NCR', 'quality_ncrs'));
    insert into public.quality_ncrs (id, project_id, number, element_id, block_id, level_id, location_text, measurement_id, inspection_id,
      affected_qty, unit, classification, category, title, description, root_cause, owner_user_id, responsible_party, due_date, blocking,
      corrective_action, preventive_action, raised_by, device_id)
    values (v_id, v_project, v_number, e.id, e.block_id, e.level_id, nullif(trim(p ->> 'location_text'), ''), (p ->> 'measurement_id')::uuid,
      (p ->> 'inspection_id')::uuid, (p ->> 'affected_qty')::numeric, nullif(trim(p ->> 'unit'), ''), coalesce(p ->> 'classification', 'major'),
      coalesce(p ->> 'category', 'workmanship'), trim(p ->> 'title'), nullif(trim(p ->> 'description'), ''), nullif(trim(p ->> 'root_cause'), ''),
      (p ->> 'owner_user_id')::uuid, nullif(trim(p ->> 'responsible_party'), ''), (p ->> 'due_date')::date, coalesce((p ->> 'blocking')::boolean, true),
      nullif(trim(p ->> 'corrective_action'), ''), nullif(trim(p ->> 'preventive_action'), ''), auth.uid(), app.device_id())
    returning * into n;
    insert into public.quality_ncr_events (ncr_id, project_id, action, to_status, actor) values (v_id, v_project, 'raised', 'open', auth.uid());
    perform app.notify_roles_txt(v_project, '{office_engineer,coordinator}', 'NCR ' || v_number || ' raised', trim(p ->> 'title'), 'quality_ncr', v_id,
      coalesce(p ->> 'classification', 'major') = 'critical');
    perform app.notify_user((p ->> 'owner_user_id')::uuid, v_project, 'NCR assigned to you: ' || v_number, trim(p ->> 'title'), 'quality_ncr', v_id, false);
  end if;
  return app.op_done(p, 'save_quality_ncr', jsonb_build_object('ok', true, 'id', v_id, 'number', v_number));
end $$;

-- {id, action, comment?, disposition?, disposition_note?, corrective_action?, root_cause?, retest_inspection_id?}
--   disposition  (QA): rework / repair → in progress at once; accept_as_is / reject → proposed for independent approval
--   approve_disposition / decline_disposition (coordinator / manager / admin / appointed consultant; not the proposer)
--   start        owner / site starts corrective work
--   ready        SE: corrective work done, retest evidence (retest inspection or note) required → verification
--   verify       QA / consultant (not who marked ready): closes; fail → back to in progress (reopen)
--   cancel       raised in error (QA, with reason)
create or replace function public.quality_ncr_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  n public.quality_ncrs;
  v_action text := p ->> 'action';
  v_comment text := nullif(trim(p ->> 'comment'), '');
  v_disp text := p ->> 'disposition';
  v_to text; ins public.inspections; m public.quality_measurements;
begin
  if v_seen is not null then return v_seen; end if;
  select * into n from public.quality_ncrs where id = (p ->> 'id')::uuid for update;
  if not found then raise exception 'NCR not found'; end if;
  perform app.quality_require_reader(n.project_id);

  if v_action = 'disposition' then
    if not app.quality_qa(n.project_id) then raise exception 'Only QA sets the disposition' using errcode = '42501'; end if;
    if n.status not in ('open','in_progress') then raise exception 'NCR % is %', n.number, n.status; end if;
    if v_disp is null or v_disp not in ('rework','repair','accept_as_is','reject') then raise exception 'Choose rework, repair, accept as is or reject'; end if;
    if v_disp in ('accept_as_is','reject') and nullif(trim(p ->> 'disposition_note'), '') is null then
      raise exception 'Explain the % decision (technical justification)', replace(v_disp, '_', ' ');
    end if;
    v_to := case when v_disp in ('rework','repair') then 'in_progress' else n.status end;
    perform app.ncr_event(n, 'disposition', v_to, v_disp || coalesce(': ' || nullif(trim(p ->> 'disposition_note'), ''), ''));
    update public.quality_ncrs set disposition = v_disp, disposition_note = nullif(trim(p ->> 'disposition_note'), ''),
      disposition_status = case when v_disp in ('rework','repair') then 'approved' else 'proposed' end,
      disposition_by = auth.uid(), disposition_decided_by = case when v_disp in ('rework','repair') then auth.uid() end,
      disposition_decided_at = case when v_disp in ('rework','repair') then now() end,
      root_cause = coalesce(nullif(trim(p ->> 'root_cause'), ''), root_cause),
      corrective_action = coalesce(nullif(trim(p ->> 'corrective_action'), ''), corrective_action),
      status = v_to, updated_at = now()
    where id = n.id;
    if v_disp in ('accept_as_is','reject') then
      perform app.notify_roles_txt(n.project_id, '{coordinator,manager}', 'Decide NCR disposition: ' || n.number,
        replace(v_disp, '_', ' ') || ' — ' || n.title, 'quality_ncr', n.id, false);
    else
      perform app.notify_user(n.owner_user_id, n.project_id, 'Corrective work: ' || n.number, n.title, 'quality_ncr', n.id, false);
    end if;

  elsif v_action in ('approve_disposition','decline_disposition') then
    if not ((app.is_member(n.project_id) and app.has_role_txt('coordinator','manager','admin')) or app.quality_external_verifier(n.project_id)) then
      raise exception 'You cannot decide NCR dispositions' using errcode = '42501';
    end if;
    if n.disposition_status <> 'proposed' then raise exception 'No disposition is waiting for a decision on %', n.number; end if;
    if n.disposition_by = auth.uid() then raise exception 'Another person must approve the disposition you proposed' using errcode = '42501'; end if;
    if v_action = 'decline_disposition' then
      if v_comment is null then raise exception 'Say why the disposition is declined'; end if;
      perform app.ncr_event(n, 'decline_disposition', n.status, v_comment);
      update public.quality_ncrs set disposition_status = 'declined', disposition_decided_by = auth.uid(), disposition_decided_at = now(), updated_at = now()
      where id = n.id;
      perform app.notify_user(n.disposition_by, n.project_id, 'Disposition declined: ' || n.number, v_comment, 'quality_ncr', n.id, false);
    else
      -- accept as is: the affected portion stays rejected for payment (a concession is recorded, not a re-measure); reject: remove & replace
      v_to := case when n.disposition = 'accept_as_is' then 'verification' else 'in_progress' end;
      perform app.ncr_event(n, 'approve_disposition', v_to, v_comment);
      update public.quality_ncrs set disposition_status = 'approved', disposition_decided_by = auth.uid(), disposition_decided_at = now(),
        status = v_to, ready_by = case when v_to = 'verification' then n.disposition_by end,
        ready_at = case when v_to = 'verification' then now() end,
        ready_note = case when v_to = 'verification' then 'Accepted as is (concession)' end, updated_at = now()
      where id = n.id;
    end if;

  elsif v_action = 'start' then
    if n.status not in ('open','in_progress') then raise exception 'NCR % is %', n.number, n.status; end if;
    if n.disposition_status <> 'approved' or n.disposition not in ('rework','repair','reject') then
      raise exception 'Set the disposition before starting corrective work';
    end if;
    perform app.ncr_event(n, 'start', 'in_progress', v_comment);
    update public.quality_ncrs set status = 'in_progress', updated_at = now() where id = n.id;

  elsif v_action = 'ready' then
    if not (app.is_member(n.project_id) and app.has_role_txt('site_engineer','office_engineer','coordinator','manager','admin')) then
      raise exception 'Only the site team marks corrective work done' using errcode = '42501';
    end if;
    if n.status <> 'in_progress' then raise exception 'NCR % is not in progress', n.number; end if;
    if (p ->> 'retest_inspection_id') is not null then
      select * into ins from public.inspections where id = (p ->> 'retest_inspection_id')::uuid and project_id = n.project_id;
      if not found then raise exception 'Retest inspection not found on this project'; end if;
      if ins.status <> 'completed' or ins.result = 'fail' then raise exception 'The retest inspection % has not passed', ins.number; end if;
    elsif v_comment is null then
      raise exception 'Add the retest evidence: link the passing re-inspection or describe the retest';
    end if;
    perform app.ncr_event(n, 'ready', 'verification', v_comment);
    update public.quality_ncrs set status = 'verification', retest_inspection_id = coalesce(ins.id, retest_inspection_id), ready_note = v_comment,
      ready_by = auth.uid(), ready_at = now(), updated_at = now() where id = n.id;
    perform app.notify_roles_txt(n.project_id, '{office_engineer}', 'Verify NCR ' || n.number, n.title, 'quality_ncr', n.id, false);

  elsif v_action in ('verify','fail') then
    if not app.quality_qa(n.project_id) then raise exception 'Only QA or an appointed consultant verifies NCRs' using errcode = '42501'; end if;
    if n.status <> 'verification' then raise exception 'NCR % is not waiting for verification', n.number; end if;
    if n.ready_by = auth.uid() then raise exception 'Verification must be independent of the person who did the corrective work' using errcode = '42501'; end if;
    if v_action = 'fail' then
      if v_comment is null then raise exception 'Say what failed at verification'; end if;
      perform app.ncr_event(n, 'reopened', 'in_progress', v_comment);
      update public.quality_ncrs set status = 'in_progress', verification_note = v_comment, updated_at = now() where id = n.id;
      perform app.notify_user(n.ready_by, n.project_id, 'NCR reopened: ' || n.number, v_comment, 'quality_ncr', n.id, true);
    else
      perform app.ncr_event(n, 'closed', 'closed', v_comment);
      update public.quality_ncrs set status = 'closed', verification_note = v_comment, verified_by = auth.uid(), verified_at = now(),
        closed_by = auth.uid(), closed_at = now(), updated_at = now() where id = n.id;
      perform app.notify_user(n.raised_by, n.project_id, 'NCR closed: ' || n.number, n.title, 'quality_ncr', n.id, false);
      if n.measurement_id is not null then
        select * into m from public.quality_measurements where id = n.measurement_id;
        perform app.notify_roles_txt(n.project_id, '{office_engineer}', 'Retest open quantity: ' || m.number,
          'NCR ' || n.number || ' closed — inspect the remaining quantity', 'quality_measurement', m.id);
      end if;
    end if;

  elsif v_action = 'cancel' then
    if not app.quality_qa(n.project_id) then raise exception 'Only QA cancels NCRs' using errcode = '42501'; end if;
    if n.status in ('closed','cancelled') then raise exception 'NCR % is already %', n.number, n.status; end if;
    if v_comment is null then raise exception 'Give the reason for cancelling'; end if;
    perform app.ncr_event(n, 'cancelled', 'cancelled', v_comment);
    update public.quality_ncrs set status = 'cancelled', updated_at = now() where id = n.id;

  else
    raise exception 'Unknown NCR action %', v_action;
  end if;
  select * into n from public.quality_ncrs where id = n.id;
  return app.op_done(p, 'quality_ncr_action', jsonb_build_object('ok', true, 'id', n.id, 'status', n.status, 'disposition_status', n.disposition_status));
end $$;

-- {id?, ncr_id, cost_type, source_type?, source_id?, description?, qty?, unit?, amount?, remove?}
-- Rework cost (members with price access). A material issue (MIV) is valued from the stock ledger when no amount is given.
create or replace function public.save_quality_ncr_cost(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  n public.quality_ncrs;
  v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid());
  v_src text := coalesce(p ->> 'source_type', 'manual');
  v_amount numeric := (p ->> 'amount')::numeric;
begin
  if v_seen is not null then return v_seen; end if;
  select * into n from public.quality_ncrs where id = (p ->> 'ncr_id')::uuid;
  if not found then raise exception 'NCR not found'; end if;
  perform app.require_member(n.project_id);
  perform app.require_role_txt('office_engineer','coordinator','manager','admin');
  if not app.can_see_prices() then raise exception 'Recording rework cost needs price access' using errcode = '42501'; end if;
  if coalesce((p ->> 'remove')::boolean, false) then
    update public.quality_ncr_costs set deleted_at = now(), updated_at = now() where id = v_id and ncr_id = n.id;
    return app.op_done(p, 'save_quality_ncr_cost', jsonb_build_object('ok', true, 'id', v_id, 'removed', true));
  end if;
  if v_src = 'miv' then
    if not exists (select 1 from public.mivs where id = (p ->> 'source_id')::uuid and project_id = n.project_id) then
      raise exception 'Material issue not found on this project';
    end if;
    if v_amount is null then
      select round(coalesce(sum(-c.value), 0), 2) into v_amount
      from public.stock_ledger x join public.stock_ledger_costs c on c.ledger_id = x.id
      where x.doc_type = 'miv' and x.doc_id = (p ->> 'source_id')::uuid;
    end if;
  elsif v_src = 'time_card' then
    if not exists (select 1 from public.time_cards where id = (p ->> 'source_id')::uuid and project_id = n.project_id) then
      raise exception 'Time card not found on this project';
    end if;
  end if;
  if v_amount is null or v_amount < 0 then raise exception 'Enter the cost amount'; end if;
  insert into public.quality_ncr_costs (id, ncr_id, project_id, cost_type, source_type, source_id, description, qty, unit, amount, recorded_by)
  values (v_id, n.id, n.project_id, coalesce(p ->> 'cost_type', 'other'), v_src, (p ->> 'source_id')::uuid, nullif(trim(p ->> 'description'), ''),
    (p ->> 'qty')::numeric, nullif(trim(p ->> 'unit'), ''), v_amount, auth.uid())
  on conflict (id) do update set cost_type = excluded.cost_type, source_type = excluded.source_type, source_id = excluded.source_id,
    description = excluded.description, qty = excluded.qty, unit = excluded.unit, amount = excluded.amount, deleted_at = null, updated_at = now()
  where quality_ncr_costs.ncr_id = n.id;
  return app.op_done(p, 'save_quality_ncr_cost', jsonb_build_object('ok', true, 'id', v_id, 'amount', v_amount));
end $$;

-- Rework cost per NCR (price roles only) — for cost control to separate rework from productive cost.
create or replace view public.v_quality_rework_costs as
  select n.project_id, n.id as ncr_id, n.number, n.element_id, n.status,
         coalesce(sum(c.amount) filter (where c.cost_type = 'material'), 0) as material,
         coalesce(sum(c.amount) filter (where c.cost_type = 'labour'), 0) as labour,
         coalesce(sum(c.amount) filter (where c.cost_type = 'plant'), 0) as plant,
         coalesce(sum(c.amount) filter (where c.cost_type in ('subcontract','other')), 0) as other,
         coalesce(sum(c.amount), 0) as total
  from public.quality_ncrs n
  join public.quality_ncr_costs c on c.ncr_id = n.id and c.deleted_at is null
  where app.is_member(n.project_id) and app.can_see_prices()
  group by n.project_id, n.id, n.number, n.element_id, n.status;
grant select on public.v_quality_rework_costs to authenticated;

-- Quality dashboard numbers for a project (readers).
create or replace function public.quality_summary(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid;
begin
  perform app.quality_require_reader(v_project);
  return jsonb_build_object(
    'inspections_requested', (select count(*) from public.inspections where project_id = v_project and status = 'requested'),
    'inspections_failed_30d', (select count(*) from public.inspections where project_id = v_project and result = 'fail' and inspected_at > now() - interval '30 days'),
    'inspections_done_30d', (select count(*) from public.inspections where project_id = v_project and status = 'completed' and inspected_at > now() - interval '30 days'),
    'acceptances_pending', (select count(*) from public.quality_acceptances where project_id = v_project and status = 'proposed'),
    'measurements_open', (select count(*) from public.quality_measurements where project_id = v_project and status in ('open','partly_accepted','rejected')),
    'ncrs_open', (select count(*) from public.quality_ncrs where project_id = v_project and status not in ('closed','cancelled')),
    'ncrs_blocking', (select count(*) from public.quality_ncrs where project_id = v_project and blocking and status not in ('closed','cancelled')),
    'ncrs_overdue', (select count(*) from public.quality_ncrs where project_id = v_project and status not in ('closed','cancelled') and due_date < app.local_date(now())),
    'ncrs_verification', (select count(*) from public.quality_ncrs where project_id = v_project and status = 'verification'),
    'itps_approved', (select count(*) from public.quality_itps where (project_id = v_project or project_id is null) and status = 'approved' and deleted_at is null),
    'rework_cost', case when app.is_member(v_project) and app.can_see_prices()
                        then (select coalesce(sum(amount), 0) from public.quality_ncr_costs where project_id = v_project and deleted_at is null) end);
end $$;

-- ---------------------------------------------------------------------------
-- Approvals inbox (kind 'quality')
-- ---------------------------------------------------------------------------
create or replace function app.quality_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
declare v_role text; v_today date := app.local_date(now());
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null then return; end if;
  return query
  -- quantities to accept (PM / coordinator), not my own inspection
  select 'quality'::text, 'quality_acceptance'::text, a.id, a.project_id, a.number,
         'Accept ' || a.accepted_qty || ' of ' || a.inspected_qty || ' ' || m.unit || ' — ' || e.code || coalesce(' · ' || ea.name, ''),
         a.status, a.proposed_by, a.proposed_at, a.rejected_qty > 0, array['approve','decline'],
         round((extract(epoch from now() - a.proposed_at) / 3600)::numeric, 1)
  from public.quality_acceptances a
  join public.quality_measurements m on m.id = a.measurement_id
  join public.elements e on e.id = m.element_id
  left join public.element_activities ea on ea.id = m.element_activity_id
  where a.status = 'proposed' and a.proposed_by is distinct from p_user and v_role in ('coordinator','manager','admin')
    and exists (select 1 from public.project_members pm where pm.project_id = a.project_id and pm.user_id = p_user)
  union all
  -- accept-as-is / reject dispositions to decide
  select 'quality', 'quality_ncr', n.id, n.project_id, n.number,
         'Decide disposition (' || replace(n.disposition, '_', ' ') || ') — ' || n.title,
         'disposition', n.disposition_by, n.updated_at, n.classification = 'critical', array['approve_disposition','decline_disposition'],
         round((extract(epoch from now() - n.updated_at) / 3600)::numeric, 1)
  from public.quality_ncrs n
  where n.disposition_status = 'proposed' and n.disposition_by is distinct from p_user
    and exists (select 1 from public.project_members pm where pm.project_id = n.project_id and pm.user_id = p_user)
    and (v_role in ('coordinator','manager','admin')
         or exists (select 1 from public.user_module_access u where u.project_id = n.project_id and u.user_id = p_user and u.module = 'quality'))
  union all
  -- corrective work to verify (QA / consultant), not mine
  select 'quality', 'quality_ncr', n.id, n.project_id, n.number, 'Verify corrective work — ' || n.title,
         'verification', n.ready_by, n.ready_at, n.classification = 'critical', array['verify','fail'],
         round((extract(epoch from now() - coalesce(n.ready_at, n.updated_at)) / 3600)::numeric, 1)
  from public.quality_ncrs n
  where n.status = 'verification' and n.ready_by is distinct from p_user
    and exists (select 1 from public.project_members pm where pm.project_id = n.project_id and pm.user_id = p_user)
    and (v_role in ('office_engineer','coordinator','manager','admin')
         or exists (select 1 from public.user_module_access u where u.project_id = n.project_id and u.user_id = p_user and u.module = 'quality'))
  union all
  -- NCRs I own that still need corrective work
  select 'quality', 'quality_ncr', n.id, n.project_id, n.number, 'Corrective work — ' || n.title || coalesce(' · due ' || to_char(n.due_date, 'DD Mon'), ''),
         case when n.due_date < v_today then 'overdue' else n.status end, n.raised_by, n.created_at,
         coalesce(n.due_date < v_today, false) or n.classification = 'critical', array['ready'],
         round((extract(epoch from now() - n.created_at) / 3600)::numeric, 1)
  from public.quality_ncrs n
  where n.owner_user_id = p_user and n.status in ('open','in_progress') and n.disposition_status <> 'proposed';
end $$;
revoke execute on function app.quality_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.quality_approvals_for') on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Grants: authenticated only, never anon
-- ---------------------------------------------------------------------------
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p
           where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
             and p.proname in ('set_module_access','save_quality_itp','quality_itp_action','witness_inspection','save_quality_measurement',
                               'propose_quality_acceptance','decide_quality_acceptance','reverse_quality_acceptance','void_quality_measurement',
                               'save_quality_ncr','quality_ncr_action','save_quality_ncr_cost','quality_summary') loop
    execute format('revoke execute on function %s from public', f.sig);
    execute format('revoke execute on function %s from anon', f.sig);
    execute format('grant execute on function %s to authenticated', f.sig);
  end loop;
  for f in select p.oid::regprocedure as sig from pg_proc p
           where p.pronamespace = 'app'::regnamespace and p.prokind = 'f'
             and p.proname in ('quality_reader','quality_reader_any','quality_external_verifier','quality_qa','quality_require_reader',
                               'quality_activity_cap','quality_measurement_totals') loop
    execute format('revoke execute on function %s from public', f.sig);
    execute format('grant execute on function %s to authenticated', f.sig);
  end loop;
end $$;

notify pgrst, 'reload schema';

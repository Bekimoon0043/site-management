-- Budget versions, forecast (estimate to complete) and variance breakdown (spec M23, master A10.3),
-- the frozen estimate as project budget (M10) and approved variations flowing into budget, schedule and forecast (M24).
-- Safe to run again.
--
--   budget_versions        one row per budget change: the ORIGINAL (first approved baseline, never edited again) and
--                          REVISIONS (from a re-frozen estimate, an approved variation, or a manual transfer approved by a
--                          manager). Revised budget = original + all approved revisions. Pending variations are EXPOSURE,
--                          shown separately and never added to the budget until they are approved.
--   budget_version_lines   the amounts of a version per BoQ item and cost type (material / labour / plant / subcontract /
--                          other). A revision holds the CHANGE, so lines can be negative. item_qty = the item quantity carried
--                          (original) or changed (revision) by the version; it is repeated on each cost-type line of the item.
--   variation_impacts      one row per approved variation: the budget revision, schedule tasks and forecast it changed (once).
--
--   budget_lines           still the table Procurement and Cost control read. Lines kept in step with the revised budget are
--                          marked managed = true (one per BoQ item); hand-entered lines for those items are retired the first
--                          time a version is applied, so a budget is never counted twice.
--
--   cost_forecast / cost_variances / cost_variance_detail   read functions for the Cost control pages (price roles only).
--   ETC per item = the larger of (remaining quantity × revised unit cost) and the open orders for the item, so an order that
--   covers remaining work is not counted again. Forecast final cost = actual cost + ETC.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table if not exists public.budget_versions (
  id            uuid primary key default gen_random_uuid(),
  project_id    uuid not null references public.projects (id) on delete cascade,
  number        int not null check (number >= 1),
  kind          text not null check (kind in ('original','revision')),
  source        text not null check (source in ('estimate','variation','manual')),
  estimate_id   uuid references public.estimates (id),
  variation_id  uuid references public.variations (id),
  title         text not null,
  note          text,
  status        text not null default 'approved' check (status in ('draft','submitted','approved','rejected')),
  total         numeric(18,2) not null default 0,
  created_by    uuid references public.profiles (id) default auth.uid(),
  created_at    timestamptz not null default now(),
  submitted_by  uuid references public.profiles (id),
  submitted_at  timestamptz,
  approved_by   uuid references public.profiles (id),
  approved_at   timestamptz,
  decision_note text,
  updated_at    timestamptz not null default now(),
  unique (project_id, number)
);
create unique index if not exists budget_versions_original_uq on public.budget_versions (project_id) where kind = 'original';
create unique index if not exists budget_versions_estimate_uq on public.budget_versions (estimate_id) where estimate_id is not null;
create unique index if not exists budget_versions_variation_uq on public.budget_versions (variation_id) where variation_id is not null;

create table if not exists public.budget_version_lines (
  id            uuid primary key default gen_random_uuid(),
  version_id    uuid not null references public.budget_versions (id) on delete cascade,
  project_id    uuid not null references public.projects (id) on delete cascade,
  boq_item_id   uuid references public.boq_items (id),
  item_code     text not null,
  description   text not null,
  unit          text,
  cost_code_id  uuid references public.cost_codes (id),
  category      text not null check (category in ('material','labour','plant','subcontract','other')),
  item_qty      numeric(16,3) not null default 0,
  amount        numeric(18,2) not null,
  note          text,
  created_at    timestamptz not null default now()
);
create index if not exists budget_version_lines_version_idx on public.budget_version_lines (version_id);
create index if not exists budget_version_lines_item_idx on public.budget_version_lines (project_id, boq_item_id);

create table if not exists public.variation_impacts (
  variation_id       uuid primary key references public.variations (id) on delete cascade,
  project_id         uuid not null references public.projects (id) on delete cascade,
  budget_version_id  uuid references public.budget_versions (id),
  budget_change      numeric(18,2) not null default 0,
  tasks              jsonb not null default '[]'::jsonb,
  forecast_before    numeric(18,2),
  forecast_after     numeric(18,2),
  applied_by         uuid references public.profiles (id),
  applied_at         timestamptz not null default now()
);

-- Schedule effect of a variation (set before approval): the task that absorbs it and the extra days.
alter table public.variations add column if not exists schedule_task_id uuid references public.schedule_tasks (id);
alter table public.variations add column if not exists extra_days int check (extra_days is null or extra_days between -365 and 3650);

alter table public.budget_lines add column if not exists managed boolean not null default false;
alter table public.budget_lines add column if not exists managed_key text;
create unique index if not exists budget_lines_managed_uq on public.budget_lines (project_id, managed_key) where managed and deleted_at is null;

do $$
declare t text;
begin
  foreach t in array array['budget_versions','budget_version_lines','variation_impacts'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke insert, update, delete on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
  execute 'drop trigger if exists touch_updated_at on public.budget_versions';
  execute 'create trigger touch_updated_at before update on public.budget_versions for each row execute function app.touch_updated_at()';
  execute 'drop trigger if exists audit on public.budget_versions';
  execute 'create trigger audit after insert or update or delete on public.budget_versions for each row execute function app.audit()';
end $$;

-- ---------------------------------------------------------------------------
-- Who may do what (same people who see estimates and prices; never external accounts)
-- ---------------------------------------------------------------------------
create or replace function app.bud_can_read(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(app.is_member(p_project) and app.can_see_prices()
    and app.my_role()::text not in ('client','architect','consultant','supervisor'), false)
$$;
create or replace function app.bud_can_write(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.bud_can_read(p_project) and app.my_role()::text in ('office_engineer','coordinator','manager','admin')
$$;
create or replace function app.bud_can_approve(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.bud_can_read(p_project) and app.my_role()::text in ('manager','admin')
$$;
revoke execute on function app.bud_can_read(uuid), app.bud_can_write(uuid), app.bud_can_approve(uuid) from public, anon;
grant execute on function app.bud_can_read(uuid), app.bud_can_write(uuid), app.bud_can_approve(uuid) to authenticated;

drop policy if exists bud_versions_read on public.budget_versions;
create policy bud_versions_read on public.budget_versions for select to authenticated using (app.bud_can_read(project_id));
drop policy if exists bud_lines_read on public.budget_version_lines;
create policy bud_lines_read on public.budget_version_lines for select to authenticated using (app.bud_can_read(project_id));
drop policy if exists var_impacts_read on public.variation_impacts;
create policy var_impacts_read on public.variation_impacts for select to authenticated using (app.bud_can_read(project_id));

-- Approved versions are a record: their lines are never changed or removed.
create or replace function app.trg_budget_line_lock() returns trigger
language plpgsql set search_path = public as $$
declare v_status text;
begin
  select status into v_status from public.budget_versions where id = coalesce(old.version_id, new.version_id);
  if v_status = 'approved' and coalesce(current_setting('app.bud_writing', true), '') <> 'on' then
    raise exception 'An approved budget version is kept as a record — make a revision instead';
  end if;
  return coalesce(new, old);
end $$;
drop trigger if exists budget_line_lock on public.budget_version_lines;
create trigger budget_line_lock before update or delete on public.budget_version_lines
  for each row execute function app.trg_budget_line_lock();

create or replace function app.trg_budget_version_lock() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    if old.status = 'approved' then raise exception 'An approved budget version cannot be deleted'; end if;
    return old;
  end if;
  if old.status = 'approved' and (new.total is distinct from old.total or new.kind <> old.kind or new.status <> old.status
                                  or new.project_id <> old.project_id) then
    raise exception 'An approved budget version is kept as a record — make a revision instead';
  end if;
  return new;
end $$;
drop trigger if exists budget_version_lock on public.budget_versions;
create trigger budget_version_lock before update or delete on public.budget_versions
  for each row execute function app.trg_budget_version_lock();

-- ---------------------------------------------------------------------------
-- Current budget per BoQ item and cost type
-- ---------------------------------------------------------------------------
create or replace function app.bud_key(p_boq uuid, p_code text) returns text
language sql immutable as $$ select coalesce(p_boq::text, 'code:' || p_code) $$;

-- Per item: original and revised quantity and amount by cost type (approved versions only).
create or replace function app.bud_current(p_project uuid)
returns table (key text, boq_item_id uuid, item_code text, description text, unit text, cost_code_id uuid, category text,
               original_qty numeric, original_amount numeric, revised_qty numeric, revised_amount numeric)
language sql stable security definer set search_path = public as $$
  with l as (
    select l.*, v.kind from public.budget_version_lines l join public.budget_versions v on v.id = l.version_id
    where v.project_id = p_project and v.status = 'approved'),
  q as (  -- item quantity per version (repeated on each cost-type line)
    select app.bud_key(boq_item_id, item_code) as key, version_id, kind, max(item_qty) as qty from l group by 1, 2, 3),
  qi as (
    select key, coalesce(sum(qty) filter (where kind = 'original'), 0) as oq, sum(qty) as rq from q group by key),
  a as (
    select app.bud_key(l.boq_item_id, l.item_code) as key, l.category,
           (array_agg(l.boq_item_id) filter (where l.boq_item_id is not null))[1] as boq_item_id,
           (array_agg(l.item_code order by l.created_at desc))[1] as item_code,
           (array_agg(l.description order by l.created_at desc))[1] as description,
           (array_agg(l.unit order by l.created_at desc) filter (where l.unit is not null))[1] as unit,
           (array_agg(l.cost_code_id order by l.created_at desc) filter (where l.cost_code_id is not null))[1] as cost_code_id,
           coalesce(sum(l.amount) filter (where l.kind = 'original'), 0) as oa, sum(l.amount) as ra
    from l group by 1, 2)
  select a.key, a.boq_item_id, a.item_code, a.description, a.unit, coalesce(bi.cost_code_id, a.cost_code_id), a.category,
         qi.oq, a.oa, qi.rq, a.ra
  from a join qi on qi.key = a.key
  left join public.boq_items bi on bi.id = a.boq_item_id
$$;
revoke execute on function app.bud_current(uuid) from public, anon;

-- Keep Procurement's budget_lines in step with the revised budget: one managed line per BoQ item.
create or replace function app.bud_sync(p_project uuid) returns int
language plpgsql security definer set search_path = public as $$
declare v_retired int := 0; r record;
begin
  -- Hand-entered lines for items now covered by a budget version would count the budget twice: retire them once.
  update public.budget_lines b set deleted_at = now()
   where b.project_id = p_project and not b.managed and b.deleted_at is null and b.boq_item_id is not null
     and exists (select 1 from app.bud_current(p_project) c where c.boq_item_id = b.boq_item_id);
  get diagnostics v_retired = row_count;
  for r in
    select key, (array_agg(boq_item_id) filter (where boq_item_id is not null))[1] as boq_item_id, max(item_code) as item_code,
           max(description) as description, max(cost_code_id::text)::uuid as cost_code_id,
           max(revised_qty) as qty, sum(revised_amount) as amount
    from app.bud_current(p_project) group by key
  loop
    insert into public.budget_lines (id, project_id, boq_item_id, category, description, budget_qty, budget_rate, budget_amount,
                                     cost_code_id, managed, managed_key)
    values (gen_random_uuid(), p_project, r.boq_item_id,
            case when r.boq_item_id is null then 'Estimate item ' || r.item_code end,
            r.description, nullif(r.qty, 0), round(r.amount / nullif(r.qty, 0), 2), greatest(round(r.amount, 2), 0),
            r.cost_code_id, true, r.key)
    on conflict (project_id, managed_key) where managed and deleted_at is null do update
      set boq_item_id = excluded.boq_item_id, description = excluded.description, budget_qty = excluded.budget_qty,
          budget_rate = excluded.budget_rate, budget_amount = excluded.budget_amount, cost_code_id = excluded.cost_code_id;
  end loop;
  -- An item that left the budget altogether (revised to nothing) keeps a zero line, so its history stays visible.
  return v_retired;
end $$;
revoke execute on function app.bud_sync(uuid) from public, anon;

create or replace function app.bud_next_no(p_project uuid) returns int
language sql stable security definer set search_path = public as $$
  select coalesce(max(number), 0) + 1 from public.budget_versions where project_id = p_project
$$;
revoke execute on function app.bud_next_no(uuid) from public, anon;

create or replace function app.bud_finish(p_version uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_project uuid;
begin
  select project_id into v_project from public.budget_versions where id = p_version;
  perform set_config('app.bud_writing', 'on', true);
  update public.budget_versions set total = coalesce((select round(sum(amount), 2) from public.budget_version_lines where version_id = p_version), 0)
   where id = p_version and status <> 'approved';
  perform set_config('app.bud_writing', '', true);
end $$;
revoke execute on function app.bud_finish(uuid) from public, anon;

-- ---------------------------------------------------------------------------
-- (a) Frozen estimate → budget version
-- ---------------------------------------------------------------------------
-- Internal cost per BoQ item split by cost type: each type's share of the direct cost carries its share of the
-- additions (waste, freight, overhead, contingency, escalation). Profit and VAT are not cost and never enter the budget.
create or replace function app.est_cost_split(p_estimate uuid)
returns table (item_id uuid, code text, description text, unit text, qty numeric, cost_code text, category text, amount numeric)
language sql stable security definer set search_path = public as $$
  with c as (select * from app.est_calc(p_estimate)),
  i as (
    select it.id, it.code, it.description, it.unit, it.qty, it.cost_code,
           coalesce((it.frozen_rates ->> 'internal_cost')::numeric, c.internal_cost) as unit_cost,
           coalesce((it.frozen_rates ->> 'direct')::numeric, c.direct) as unit_direct
    from public.estimate_items it left join c on c.item_id = it.id where it.estimate_id = p_estimate),
  r as (
    select r.item_id, case when r.kind = 'other' then 'other' else r.kind end as category,
           sum(coalesce(r.factor, 0) * coalesce(r.rate, 0) * (1 + r.waste_pct / 100)) as d
    from public.estimate_resources r where r.estimate_id = p_estimate group by 1, 2)
  select i.id, i.code, i.description, i.unit, i.qty, i.cost_code, coalesce(r.category, 'other'),
         round(i.qty * i.unit_cost * case when coalesce(i.unit_direct, 0) = 0 then 1 else coalesce(r.d, 0) / i.unit_direct end, 2)
  from i left join r on r.item_id = i.id
  where i.qty > 0 and coalesce(i.unit_cost, 0) > 0 and (r.d is null or r.d > 0 or coalesce(i.unit_direct, 0) = 0)
$$;
revoke execute on function app.est_cost_split(uuid) from public, anon;

create or replace function app.budget_from_estimate_apply(p_estimate uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare e public.estimates; v_id uuid; v_kind text; v_retired int;
begin
  select * into e from public.estimates where id = p_estimate;
  if not found then raise exception 'Estimate not found'; end if;
  if e.status <> 'frozen' then raise exception 'Only a frozen estimate becomes the project budget'; end if;
  if e.is_scenario then raise exception 'A scenario copy is for comparison only and cannot become the budget'; end if;
  select id into v_id from public.budget_versions where estimate_id = e.id;
  if found then return v_id; end if;                               -- once per estimate version
  perform pg_advisory_xact_lock(hashtext('budget:' || e.project_id::text));
  v_kind := case when exists (select 1 from public.budget_versions where project_id = e.project_id and kind = 'original'
                              and status = 'approved') then 'revision' else 'original' end;
  v_id := gen_random_uuid();
  insert into public.budget_versions (id, project_id, number, kind, source, estimate_id, title, note, status,
                                      created_by, approved_by, approved_at)
  values (v_id, e.project_id, app.bud_next_no(e.project_id), v_kind, 'estimate', e.id,
          case when v_kind = 'original' then 'Original budget from ' else 'Budget re-based on ' end || e.name || ' v' || e.version,
          case when v_kind = 'revision' then 'Change from the budget in force to the frozen estimate' end,
          'draft', coalesce(auth.uid(), e.approved_by), coalesce(e.approved_by, auth.uid()), coalesce(e.approved_at, now()));

  if v_kind = 'original' then
    insert into public.budget_version_lines (version_id, project_id, boq_item_id, item_code, description, unit, cost_code_id, category, item_qty, amount)
    select v_id, e.project_id, bi.id, s.code, s.description, s.unit, bi.cost_code_id, s.category, s.qty, s.amount
    from app.est_cost_split(e.id) s
    left join public.boq_items bi on bi.project_id = e.project_id and bi.item_no = s.code and bi.deleted_at is null;
  else
    -- Revision = new estimate minus the revised budget now in force, per item and cost type.
    insert into public.budget_version_lines (version_id, project_id, boq_item_id, item_code, description, unit, cost_code_id, category, item_qty, amount)
    select v_id, e.project_id, coalesce(n.boq_item_id, o.boq_item_id), coalesce(n.code, o.item_code), coalesce(n.description, o.description),
           coalesce(n.unit, o.unit), coalesce(n.cost_code_id, o.cost_code_id), coalesce(n.category, o.category),
           coalesce(n.qty, 0) - coalesce(o.revised_qty, 0), coalesce(n.amount, 0) - coalesce(o.revised_amount, 0)
    from (select bi.id as boq_item_id, s.code, s.description, s.unit, bi.cost_code_id, s.category, s.qty, s.amount,
                 app.bud_key(bi.id, s.code) as key
          from app.est_cost_split(e.id) s
          left join public.boq_items bi on bi.project_id = e.project_id and bi.item_no = s.code and bi.deleted_at is null) n
    full join app.bud_current(e.project_id) o on o.key = n.key and o.category = n.category
    where round(coalesce(n.amount, 0) - coalesce(o.revised_amount, 0), 2) <> 0
       or round(coalesce(n.qty, 0) - coalesce(o.revised_qty, 0), 3) <> 0;
  end if;
  perform app.bud_finish(v_id);
  update public.budget_versions set status = 'approved' where id = v_id;
  v_retired := app.bud_sync(e.project_id);
  if v_retired > 0 then
    perform set_config('app.bud_writing', 'on', true);
    update public.budget_versions set note = concat_ws(' ', note, v_retired || ' hand-entered budget line(s) for the same BoQ items were replaced.')
     where id = v_id;
    perform set_config('app.bud_writing', '', true);
  end if;
  return v_id;
end $$;
revoke execute on function app.budget_from_estimate_apply(uuid) from public, anon;

-- Freezing an estimate (manager approval in estimate_action) makes it the budget straight away.
create or replace function app.trg_estimate_to_budget() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'frozen' and old.status is distinct from 'frozen' and not new.is_scenario then
    perform app.budget_from_estimate_apply(new.id);
  end if;
  return new;
end $$;
drop trigger if exists estimate_to_budget on public.estimates;
create trigger estimate_to_budget after update of status on public.estimates
  for each row execute function app.trg_estimate_to_budget();

-- "Use as project budget" for an estimate frozen before this upgrade (manager / admin).
create or replace function public.budget_from_estimate(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare e public.estimates; v_id uuid;
begin
  select * into e from public.estimates where id = (p ->> 'estimate_id')::uuid;
  if not found or not app.bud_can_read(e.project_id) then raise exception 'Estimate not found'; end if;
  if not app.bud_can_approve(e.project_id) then raise exception 'Only the project manager sets the project budget' using errcode = '42501'; end if;
  v_id := app.budget_from_estimate_apply(e.id);
  return jsonb_build_object('ok', true, 'version_id', v_id);
end $$;

-- ---------------------------------------------------------------------------
-- Manual revision (budget transfer between items): prepare → submit → manager approves (not the preparer)
-- ---------------------------------------------------------------------------
create or replace function public.save_budget_revision(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid());
        v public.budget_versions; l jsonb; v_bi public.boq_items; v_code text; v_n int := 0;
begin
  if not app.bud_can_write(v_project) then raise exception 'You cannot change the budget of this project' using errcode = '42501'; end if;
  if not exists (select 1 from public.budget_versions where project_id = v_project and kind = 'original' and status = 'approved') then
    raise exception 'Freeze an estimate first — it becomes the original budget';
  end if;
  if nullif(trim(p ->> 'title'), '') is null then raise exception 'Give the change a title'; end if;
  select * into v from public.budget_versions where id = v_id for update;
  if found then
    if v.project_id <> v_project then raise exception 'Budget change not found'; end if;
    if v.status not in ('draft','rejected') then raise exception 'Only a draft change can be edited'; end if;
    update public.budget_versions set title = trim(p ->> 'title'), note = nullif(trim(p ->> 'note'), ''), status = 'draft' where id = v_id;
    delete from public.budget_version_lines where version_id = v_id;
  else
    perform pg_advisory_xact_lock(hashtext('budget:' || v_project::text));
    insert into public.budget_versions (id, project_id, number, kind, source, title, note, status)
    values (v_id, v_project, app.bud_next_no(v_project), 'revision', 'manual', trim(p ->> 'title'), nullif(trim(p ->> 'note'), ''), 'draft');
  end if;
  for l in select * from jsonb_array_elements(coalesce(p -> 'lines', '[]'::jsonb)) loop
    if coalesce((l ->> 'amount')::numeric, 0) = 0 and coalesce((l ->> 'item_qty')::numeric, 0) = 0 then continue; end if;
    v_bi := null; v_code := nullif(trim(l ->> 'item_code'), '');
    if l ->> 'boq_item_id' is not null then
      select * into v_bi from public.boq_items where id = (l ->> 'boq_item_id')::uuid and project_id = v_project and deleted_at is null;
      if not found then raise exception 'BoQ item not found on this project'; end if;
    elsif v_code is null then raise exception 'Choose the BoQ item for each line';
    end if;
    if coalesce(l ->> 'category', '') not in ('material','labour','plant','subcontract','other') then
      raise exception 'Choose material, labour, plant, subcontract or other for each line';
    end if;
    insert into public.budget_version_lines (version_id, project_id, boq_item_id, item_code, description, unit, cost_code_id, category, item_qty, amount, note)
    values (v_id, v_project, v_bi.id, coalesce(v_bi.item_no, v_code), coalesce(v_bi.description, nullif(trim(l ->> 'description'), ''), v_code),
            v_bi.unit, v_bi.cost_code_id, l ->> 'category', coalesce((l ->> 'item_qty')::numeric, 0), round(coalesce((l ->> 'amount')::numeric, 0), 2),
            nullif(trim(l ->> 'note'), ''));
    v_n := v_n + 1;
  end loop;
  if v_n = 0 then raise exception 'Add at least one line with an amount'; end if;
  perform app.bud_finish(v_id);
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create or replace function public.budget_revision_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v public.budget_versions; a text := p ->> 'action'; v_note text := nullif(trim(p ->> 'note'), '');
begin
  select * into v from public.budget_versions where id = (p ->> 'id')::uuid for update;
  if not found or not app.bud_can_read(v.project_id) then raise exception 'Budget change not found'; end if;
  if v.source <> 'manual' then raise exception 'Only a manual budget change is decided here'; end if;
  if a = 'submit' then
    if not app.bud_can_write(v.project_id) then raise exception 'You cannot change the budget of this project' using errcode = '42501'; end if;
    if v.status not in ('draft','rejected') then raise exception 'This change is already %', v.status; end if;
    update public.budget_versions set status = 'submitted', submitted_by = auth.uid(), submitted_at = now(), decision_note = null where id = v.id;
    perform app.notify_roles_txt(v.project_id, array['manager'], 'Budget change to approve', v.title, 'budget_version', v.id);
  elsif a in ('approve','reject') then
    if not app.bud_can_approve(v.project_id) then raise exception 'Only the project manager decides budget changes' using errcode = '42501'; end if;
    if v.status <> 'submitted' then raise exception 'This change is not waiting for a decision'; end if;
    if coalesce(v.submitted_by, v.created_by) = auth.uid() then raise exception 'You prepared this change — another manager decides it'; end if;
    if a = 'reject' and v_note is null then raise exception 'Say why the change is rejected'; end if;
    update public.budget_versions set status = case when a = 'approve' then 'approved' else 'rejected' end,
           approved_by = case when a = 'approve' then auth.uid() end, approved_at = case when a = 'approve' then now() end,
           decision_note = v_note where id = v.id;
    if a = 'approve' then perform app.bud_sync(v.project_id); end if;
    perform app.notify_user(coalesce(v.submitted_by, v.created_by), v.project_id,
      'Budget change ' || case when a = 'approve' then 'approved' else 'rejected' end, v.title || coalesce(': ' || v_note, ''), 'budget_version', v.id);
  elsif a = 'delete' then
    if not app.bud_can_write(v.project_id) then raise exception 'You cannot change the budget of this project' using errcode = '42501'; end if;
    if v.status not in ('draft','rejected') then raise exception 'Only a draft change can be deleted'; end if;
    delete from public.budget_versions where id = v.id;
  else
    raise exception 'Unknown action %', a;
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------------------
-- Actual cost lines per BoQ item (material, labour, plant, subcontract, other), with waste/damage flagged
-- ---------------------------------------------------------------------------
create or replace function app.cc_actual_lines(p_project uuid)
returns table (boq_item_id uuid, category text, flag text, source_type text, source_id uuid, ref text, txn_date date,
               material_spec_id uuid, qty numeric, uom text, amount numeric)
language sql stable security definer set search_path = public as $$
  with tk as (
    select t.id from public.schedule_tasks t join public.schedules s on s.id = t.schedule_id and s.status = 'active'
    where t.project_id = p_project and t.deleted_at is null),
  bl as (
    select x.task_id, x.boq_item_id, coalesce(nullif(x.qty_share, 0), 1) / sum(coalesce(nullif(x.qty_share, 0), 1)) over (partition by x.task_id) as share
    from public.task_boq_links x join tk on tk.id = x.task_id where x.deleted_at is null)
  -- stock consumption at average cost (issue → use when the project is not on cost-on-use)
  select coalesce(ml.boq_item_id, et.boq_item_id), 'material',
         case when c.cost_kind in ('wastage','loss') then 'waste' else 'use' end,
         'stock', l.id, l.doc_number, app.eat_date(l.txn_at), l.material_spec_id, -l.qty, sp.uom, -c.value
  from public.stock_ledger l
  join public.stock_ledger_costs c on c.ledger_id = l.id and c.is_consumption
  left join public.mr_lines ml on ml.id = l.mr_line_id
  left join public.element_takeoffs et on et.element_id = l.element_id and et.material_spec_id = l.material_spec_id and et.deleted_at is null
  left join public.material_specs sp on sp.id = l.material_spec_id
  where l.project_id = p_project
  union all
  -- site custody (cost on verified use / approved damage, waste and loss)
  select coalesce(k.boq_item_id, ml.boq_item_id, et.boq_item_id), 'material',
         case when k.kind in ('damage','waste','loss') then 'waste' else 'use' end,
         'custody', k.move_id, null, app.eat_date(k.txn_at), k.material_spec_id, k.qty, sp.uom, k.amount
  from public.custody_costs k
  left join public.mr_lines ml on ml.id = k.mr_line_id
  left join public.element_takeoffs et on et.element_id = k.element_id and et.material_spec_id = k.material_spec_id and et.deleted_at is null
  left join public.material_specs sp on sp.id = k.material_spec_id
  where k.project_id = p_project
  union all
  -- cost entries (labour, plant, subcontract, direct material, overheads): to the BoQ item, or spread over the task's items
  select coalesce(ce.boq_item_id, bl.boq_item_id),
         case ce.category when 'labour' then 'labour' when 'equipment' then 'plant' when 'subcontract' then 'subcontract'
                          when 'material_direct' then 'material' else 'other' end,
         'use', 'cost_entry', ce.id, ce.number, ce.entry_date, null::uuid,
         round(ce.qty * coalesce(bl.share, 1), 3), ce.uom, round(ce.amount * coalesce(bl.share, 1), 2)
  from public.cost_entries ce
  left join bl on ce.boq_item_id is null and bl.task_id = ce.task_id
  where ce.project_id = p_project
$$;
revoke execute on function app.cc_actual_lines(uuid) from public, anon;

-- Work done per BoQ item: accepted quantity where quality measurements exist, otherwise schedule progress.
create or replace function app.cc_done_qty(p_project uuid)
returns table (boq_item_id uuid, done_qty numeric, source text)
language sql stable security definer set search_path = public as $$
  with acc as (
    select m.boq_item_id, sum(t.accepted) as q from public.quality_measurements m
    cross join lateral app.quality_measurement_totals(m.id) t
    where m.project_id = p_project and m.boq_item_id is not null and m.status <> 'void'
    group by m.boq_item_id),
  sch as (
    select r.boq_item_id, r.qty_to_date as q
    from public.schedules s cross join lateral app.boq_progress_raw(s.id, coalesce(s.status_date, app.eat_date(now()))) r
    where s.project_id = p_project and s.status = 'active')
  select coalesce(acc.boq_item_id, sch.boq_item_id), coalesce(acc.q, sch.q, 0),
         case when acc.boq_item_id is not null then 'accepted' else 'schedule' end
  from acc full join sch on sch.boq_item_id = acc.boq_item_id
$$;
revoke execute on function app.cc_done_qty(uuid) from public, anon;

-- One row per budget item: budget (original, revised, pending), done, actual, open orders, ETC, forecast.
create or replace function app.cc_forecast_rows(p_project uuid)
returns table (key text, boq_item_id uuid, item_code text, description text, unit text, cost_code_id uuid,
               original numeric, revised numeric, pending numeric, budget_qty numeric, done_qty numeric, done_source text,
               actual numeric, committed numeric, etc numeric, forecast numeric, vac numeric, earned numeric, basis text)
language sql stable security definer set search_path = public as $$
  with cur as (
    select key, (array_agg(boq_item_id) filter (where boq_item_id is not null))[1] as boq_item_id, max(item_code) as item_code,
           max(description) as description, max(unit) as unit, max(cost_code_id::text)::uuid as cost_code_id,
           sum(original_amount) as original, sum(revised_amount) as revised, max(revised_qty) as qty
    from app.bud_current(p_project) group by key),
  -- no budget versions yet: fall back to the hand-entered budget lines per BoQ item
  man as (
    select b.boq_item_id::text as key, b.boq_item_id, bi.item_no as item_code, coalesce(b.description, bi.description) as description,
           bi.unit, coalesce(b.cost_code_id, bi.cost_code_id) as cost_code_id, sum(b.budget_amount) as original,
           sum(b.budget_amount) as revised, coalesce(max(b.budget_qty), max(bi.quantity)) as qty
    from public.budget_lines b join public.boq_items bi on bi.id = b.boq_item_id
    where b.project_id = p_project and b.deleted_at is null and not b.managed and b.boq_item_id is not null
      and not exists (select 1 from cur)
    group by b.boq_item_id, bi.item_no, b.description, bi.description, bi.unit, b.cost_code_id, bi.cost_code_id),
  items as (select *, 'versions'::text as basis from cur union all select *, 'budget_lines' from man),
  pend as (
    select vl.boq_item_id, sum(vl.qty) as dq,
           sum(vl.amount) as value
    from public.variation_lines vl join public.variations v on v.id = vl.variation_id
    where v.project_id = p_project and v.status in ('pending','submitted') and vl.boq_item_id is not null
    group by vl.boq_item_id),
  act as (select boq_item_id, sum(amount) as amt from app.cc_actual_lines(p_project) where boq_item_id is not null group by boq_item_id),
  com as (select boq_item_id, sum(committed_value) as amt from public.v_committed_cost where project_id = p_project and boq_item_id is not null group by boq_item_id),
  done as (select * from app.cc_done_qty(p_project)),
  r as (
    select i.*, coalesce(d.done_qty, 0) as done_qty, d.source as done_source, coalesce(a.amt, 0) as actual, coalesce(c.amt, 0) as committed,
           -- pending exposure at the budget's own unit cost (the variation value is the client price, not our cost)
           coalesce(case when coalesce(i.qty, 0) > 0 then pe.dq * i.revised / i.qty else pe.value end, 0) as pending,
           i.revised / nullif(i.qty, 0) as unit_cost
    from items i
    left join done d on d.boq_item_id = i.boq_item_id
    left join act a on a.boq_item_id = i.boq_item_id
    left join com c on c.boq_item_id = i.boq_item_id
    left join pend pe on pe.boq_item_id = i.boq_item_id)
  select key, boq_item_id, item_code, description, unit, cost_code_id,
         round(original, 2), round(revised, 2), round(pending, 2), qty, round(done_qty, 3), done_source,
         round(actual, 2), round(committed, 2),
         round(greatest(coalesce(greatest(qty - done_qty, 0) * unit_cost, greatest(revised - actual, 0)), committed, 0), 2) as etc,
         round(actual + greatest(coalesce(greatest(qty - done_qty, 0) * unit_cost, greatest(revised - actual, 0)), committed, 0), 2) as forecast,
         round(revised - (actual + greatest(coalesce(greatest(qty - done_qty, 0) * unit_cost, greatest(revised - actual, 0)), committed, 0)), 2) as vac,
         round(least(done_qty, coalesce(qty, done_qty)) * coalesce(unit_cost, 0), 2) as earned,
         basis
  from r
$$;
revoke execute on function app.cc_forecast_rows(uuid) from public, anon;

-- Cost not tied to any budget item (shown as one line so totals reconcile with actual cost).
create or replace function app.cc_unallocated(p_project uuid) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce(round(sum(a.amount), 2), 0) from app.cc_actual_lines(p_project) a
  where a.boq_item_id is null or not exists (select 1 from app.cc_forecast_rows(p_project) f where f.boq_item_id = a.boq_item_id)
$$;
revoke execute on function app.cc_unallocated(uuid) from public, anon;

create or replace function app.cc_total_forecast(p_project uuid) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce((select sum(forecast) from app.cc_forecast_rows(p_project)), 0) + app.cc_unallocated(p_project)
$$;
revoke execute on function app.cc_total_forecast(uuid) from public, anon;

-- cost_forecast { project_id, group: 'item' | 'cost_code' } → totals, rows, versions, pending variations
create or replace function public.cost_forecast(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; v_group text := coalesce(p ->> 'group', 'item'); v_rows jsonb; v_un numeric;
begin
  if not app.bud_can_read(v_project) then raise exception 'You cannot see costs on this project' using errcode = '42501'; end if;
  v_un := app.cc_unallocated(v_project);
  if v_group = 'cost_code' then
    -- roll each item up to its top-level code (tree in cost_codes); items with no code go under "No cost code"
    with recursive f as (select * from app.cc_forecast_rows(v_project)),
    anc as (
      select c.id, c.id as top_id from public.cost_codes c where c.parent_id is null
      union all
      select c.id, anc.top_id from public.cost_codes c join anc on c.parent_id = anc.id),
    g as (
      select coalesce(anc.top_id::text, 'none') as key, sum(f.original) as original, sum(f.revised) as revised, sum(f.pending) as pending,
             sum(f.actual) as actual, sum(f.committed) as committed, sum(f.etc) as etc, sum(f.forecast) as forecast, sum(f.vac) as vac,
             sum(f.earned) as earned, count(*) as items
      from f left join anc on anc.id = f.cost_code_id group by 1)
    select coalesce(jsonb_agg(jsonb_build_object('key', g.key, 'code', cc.code, 'label', coalesce(cc.code || ' ' || cc.name, 'No cost code'),
             'original', g.original, 'revised', g.revised, 'pending', g.pending, 'actual', g.actual, 'committed', g.committed,
             'etc', g.etc, 'forecast', g.forecast, 'vac', g.vac, 'earned', g.earned, 'items', g.items) order by cc.code nulls last), '[]'::jsonb)
      into v_rows
    from g left join public.cost_codes cc on cc.id::text = g.key;
  else
    select coalesce(jsonb_agg(to_jsonb(f) || jsonb_build_object('cost_code', cc.code) order by f.item_code), '[]'::jsonb) into v_rows
    from app.cc_forecast_rows(v_project) f left join public.cost_codes cc on cc.id = f.cost_code_id;
  end if;
  return jsonb_build_object(
    'basis', coalesce((select max(basis) from app.cc_forecast_rows(v_project)), 'none'),
    'totals', (select jsonb_build_object('original', coalesce(sum(original), 0), 'revised', coalesce(sum(revised), 0),
                 'pending', coalesce(sum(pending), 0), 'actual', coalesce(sum(actual), 0) + v_un, 'committed', coalesce(sum(committed), 0),
                 'etc', coalesce(sum(etc), 0), 'forecast', coalesce(sum(forecast), 0) + v_un,
                 'vac', coalesce(sum(revised), 0) - coalesce(sum(forecast), 0) - v_un, 'earned', coalesce(sum(earned), 0), 'unallocated', v_un)
               from app.cc_forecast_rows(v_project)),
    'rows', v_rows,
    'versions', coalesce((select jsonb_agg(jsonb_build_object('id', v.id, 'number', v.number, 'kind', v.kind, 'source', v.source,
                   'title', v.title, 'note', v.note, 'status', v.status, 'total', v.total, 'estimate_id', v.estimate_id,
                   'variation_id', v.variation_id, 'created_by', v.created_by, 'created_at', v.created_at, 'submitted_by', v.submitted_by,
                   'approved_by', v.approved_by, 'approved_at', v.approved_at, 'decision_note', v.decision_note,
                   'lines', (select count(*) from public.budget_version_lines l where l.version_id = v.id)) order by v.number desc)
                 from public.budget_versions v where v.project_id = v_project), '[]'::jsonb),
    'pending_variations', coalesce((select jsonb_agg(jsonb_build_object('id', v.id, 'number', v.number, 'title', v.title, 'status', v.status,
                   'value', v.amount, 'schedule_task_id', v.schedule_task_id, 'extra_days', v.extra_days,
                   'task_name', (select t.name from public.schedule_tasks t where t.id = v.schedule_task_id)) order by v.number)
                 from public.variations v where v.project_id = v_project and v.status in ('draft','pending','submitted')), '[]'::jsonb),
    'impacts', coalesce((select jsonb_agg(jsonb_build_object('variation_id', i.variation_id, 'number', v.number, 'title', v.title,
                   'budget_version_id', i.budget_version_id, 'budget_change', i.budget_change, 'tasks', i.tasks,
                   'forecast_before', i.forecast_before, 'forecast_after', i.forecast_after, 'applied_at', i.applied_at) order by i.applied_at desc)
                 from public.variation_impacts i join public.variations v on v.id = i.variation_id where i.project_id = v_project), '[]'::jsonb),
    'frozen_estimates', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name, 'version', e.version,
                   'internal_cost', e.totals -> 'internal_cost', 'in_budget', exists (select 1 from public.budget_versions b where b.estimate_id = e.id)) order by e.approved_at desc)
                 from public.estimates e where e.project_id = v_project and e.status = 'frozen' and not e.is_scenario), '[]'::jsonb));
end $$;

-- Lines of one budget version.
create or replace function public.budget_version_lines_of(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v public.budget_versions;
begin
  select * into v from public.budget_versions where id = (p ->> 'id')::uuid;
  if not found or not app.bud_can_read(v.project_id) then raise exception 'Budget version not found'; end if;
  return jsonb_build_object('version', to_jsonb(v), 'lines', coalesce((select jsonb_agg(to_jsonb(l) order by l.item_code, l.category)
    from public.budget_version_lines l where l.version_id = v.id), '[]'::jsonb));
end $$;

-- ---------------------------------------------------------------------------
-- Variance breakdown: price, quantity, productivity, waste & damage, rework, remainder
-- ---------------------------------------------------------------------------
-- Norms from the estimate the budget is based on: material price and quantity per unit by material, labour / plant hours
-- per unit and rate.
create or replace function app.cc_norms(p_project uuid)
returns table (boq_item_id uuid, kind text, material_spec_id uuid, factor numeric, rate numeric, waste_pct numeric)
language sql stable security definer set search_path = public as $$
  with e as (
    select v.estimate_id from public.budget_versions v
    where v.project_id = p_project and v.status = 'approved' and v.estimate_id is not null order by v.number desc limit 1)
  select bi.id, r.kind, r.material_spec_id, sum(r.factor), case when sum(r.factor) > 0 then sum(r.factor * r.rate) / sum(r.factor) end,
         max(r.waste_pct)
  from e join public.estimate_items i on i.estimate_id = e.estimate_id
  join public.estimate_resources r on r.item_id = i.id
  join public.boq_items bi on bi.project_id = p_project and bi.item_no = i.code and bi.deleted_at is null
  where r.factor is not null and r.rate is not null
  group by bi.id, r.kind, r.material_spec_id
$$;
revoke execute on function app.cc_norms(uuid) from public, anon;

create or replace function app.cc_hours(p_qty numeric, p_uom text) returns numeric
language sql immutable as $$
  select case when lower(coalesce(p_uom, '')) in ('h','hr','hrs','hour','hours') then p_qty
              when lower(coalesce(p_uom, '')) in ('day','days','d','man-day','md','shift') then p_qty * 8 end
$$;

create or replace function app.cc_variance_rows(p_project uuid)
returns table (boq_item_id uuid, item_code text, description text, unit text, done_qty numeric, earned numeric, actual numeric,
               variance numeric, price numeric, quantity numeric, productivity numeric, waste numeric, rework numeric, other numeric)
language sql stable security definer set search_path = public as $$
  with f as (select * from app.cc_forecast_rows(p_project) where boq_item_id is not null),
  a as (select * from app.cc_actual_lines(p_project) where boq_item_id is not null),
  n as (select * from app.cc_norms(p_project)),
  -- materials with a norm: price = (actual unit price − budget price) × qty used; quantity = (used − allowed) × budget price
  mat as (
    select a.boq_item_id,
           sum(case when n.rate is not null then a.amount - a.qty * n.rate else 0 end) filter (where a.flag = 'use') as price,
           sum(a.qty) filter (where a.flag = 'use') as used_qty, max(n.rate) as rate, max(n.factor) as factor, max(n.waste_pct) as waste_pct,
           a.material_spec_id
    from a left join n on n.boq_item_id = a.boq_item_id and n.kind = 'material' and n.material_spec_id = a.material_spec_id
    where a.category = 'material' and a.material_spec_id is not null
    group by a.boq_item_id, a.material_spec_id),
  matq as (
    select m.boq_item_id, sum(m.price) as price,
           sum(case when m.rate is not null then (m.used_qty - f.done_qty * m.factor * (1 + coalesce(m.waste_pct, 0) / 100)) * m.rate else 0 end) as quantity
    from mat m join f on f.boq_item_id = m.boq_item_id group by m.boq_item_id),
  -- labour and plant: productivity = (hours − allowed hours) × budget rate; price = cost − hours × budget rate
  lp as (
    select a.boq_item_id, a.category, sum(app.cc_hours(a.qty, a.uom)) as hours, sum(a.amount) as amt,
           bool_and(app.cc_hours(a.qty, a.uom) is not null) as all_hours
    from a where a.category in ('labour','plant') group by a.boq_item_id, a.category),
  lpv as (
    select lp.boq_item_id,
           sum(case when n.rate is null then 0 when lp.all_hours then lp.amt - lp.hours * n.rate else 0 end) as price,
           sum(case when n.rate is null then 0 when lp.all_hours then (lp.hours - f.done_qty * n.factor) * n.rate
                    else lp.amt - f.done_qty * n.factor * n.rate end) as productivity
    from lp join f on f.boq_item_id = lp.boq_item_id
    left join (select boq_item_id, kind, sum(factor) as factor, case when sum(factor) > 0 then sum(factor * rate) / sum(factor) end as rate
               from n where kind in ('labour','plant') group by boq_item_id, kind) n on n.boq_item_id = lp.boq_item_id and n.kind = lp.category
    group by lp.boq_item_id),
  w as (select boq_item_id, sum(amount) as amt from a where flag = 'waste' group by boq_item_id),
  rw as (
    select coalesce(m.boq_item_id, et.boq_item_id) as boq_item_id, sum(c.amount) as amt
    from public.quality_ncr_costs c join public.quality_ncrs q on q.id = c.ncr_id
    left join public.quality_measurements m on m.id = q.measurement_id
    left join lateral (select x.boq_item_id from public.element_takeoffs x where x.element_id = q.element_id and x.deleted_at is null
                       and x.boq_item_id is not null limit 1) et on m.boq_item_id is null
    where c.project_id = p_project and c.deleted_at is null and q.status <> 'cancelled'
    group by 1)
  select f.boq_item_id, f.item_code, f.description, f.unit, f.done_qty, f.earned, f.actual,
         round(f.actual - f.earned, 2),
         round(coalesce(matq.price, 0) + coalesce(lpv.price, 0), 2),
         round(coalesce(matq.quantity, 0), 2),
         round(coalesce(lpv.productivity, 0), 2),
         round(coalesce(w.amt, 0), 2),
         round(coalesce(rw.amt, 0), 2),
         round((f.actual - f.earned) - coalesce(matq.price, 0) - coalesce(lpv.price, 0) - coalesce(matq.quantity, 0)
               - coalesce(lpv.productivity, 0) - coalesce(w.amt, 0) - coalesce(rw.amt, 0), 2)
  from f
  left join matq on matq.boq_item_id = f.boq_item_id
  left join lpv on lpv.boq_item_id = f.boq_item_id
  left join w on w.boq_item_id = f.boq_item_id
  left join rw on rw.boq_item_id = f.boq_item_id
  where f.actual <> 0 or f.earned <> 0 or coalesce(rw.amt, 0) <> 0
$$;
revoke execute on function app.cc_variance_rows(uuid) from public, anon;

-- cost_variances { project_id } → per item: actual − earned split into price, quantity, productivity, waste, rework, other
create or replace function public.cost_variances(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid;
begin
  if not app.bud_can_read(v_project) then raise exception 'You cannot see costs on this project' using errcode = '42501'; end if;
  return jsonb_build_object(
    'rows', coalesce((select jsonb_agg(to_jsonb(r) order by abs(r.variance) desc) from app.cc_variance_rows(v_project) r), '[]'::jsonb),
    'totals', (select jsonb_build_object('earned', coalesce(sum(earned), 0), 'actual', coalesce(sum(actual), 0), 'variance', coalesce(sum(variance), 0),
                 'price', coalesce(sum(price), 0), 'quantity', coalesce(sum(quantity), 0), 'productivity', coalesce(sum(productivity), 0),
                 'waste', coalesce(sum(waste), 0), 'rework', coalesce(sum(rework), 0), 'other', coalesce(sum(other), 0))
               from app.cc_variance_rows(v_project)),
    'has_norms', exists (select 1 from app.cc_norms(v_project)));
end $$;

-- cost_variance_detail { project_id, boq_item_id } → the source records behind an item's actual cost and variance
create or replace function public.cost_variance_detail(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; v_item uuid := (p ->> 'boq_item_id')::uuid;
begin
  if not app.bud_can_read(v_project) then raise exception 'You cannot see costs on this project' using errcode = '42501'; end if;
  return jsonb_build_object(
    'actual', coalesce((select jsonb_agg(jsonb_build_object('category', a.category, 'flag', a.flag, 'source_type', a.source_type,
                 'source_id', a.source_id, 'ref', a.ref, 'date', a.txn_date, 'material', sp.label, 'qty', a.qty, 'uom', a.uom, 'amount', a.amount)
                 order by a.txn_date desc nulls last)
               from app.cc_actual_lines(v_project) a left join public.v_specs sp on sp.id = a.material_spec_id
               where a.boq_item_id = v_item), '[]'::jsonb),
    'rework', coalesce((select jsonb_agg(jsonb_build_object('ncr_id', q.id, 'number', q.number, 'cost_type', c.cost_type,
                 'description', c.description, 'amount', c.amount, 'date', c.created_at::date) order by c.created_at desc)
               from public.quality_ncr_costs c join public.quality_ncrs q on q.id = c.ncr_id
               left join public.quality_measurements m on m.id = q.measurement_id
               where c.project_id = v_project and c.deleted_at is null and q.status <> 'cancelled'
                 and (m.boq_item_id = v_item or (m.boq_item_id is null and exists (select 1 from public.element_takeoffs x
                      where x.element_id = q.element_id and x.boq_item_id = v_item and x.deleted_at is null)))), '[]'::jsonb),
    'norms', coalesce((select jsonb_agg(jsonb_build_object('kind', n.kind, 'material', sp.label, 'factor', n.factor, 'rate', n.rate,
                 'waste_pct', n.waste_pct)) from app.cc_norms(v_project) n left join public.v_specs sp on sp.id = n.material_spec_id
               where n.boq_item_id = v_item), '[]'::jsonb),
    'budget', coalesce((select jsonb_agg(jsonb_build_object('version', v.number, 'kind', v.kind, 'title', v.title, 'category', l.category,
                 'item_qty', l.item_qty, 'amount', l.amount) order by v.number, l.category)
               from public.budget_version_lines l join public.budget_versions v on v.id = l.version_id
               where l.project_id = v_project and l.boq_item_id = v_item and v.status = 'approved'), '[]'::jsonb));
end $$;

-- ---------------------------------------------------------------------------
-- (c) Approved variation → budget revision, schedule tasks, forecast (once)
-- ---------------------------------------------------------------------------
create or replace function public.set_variation_schedule_effect(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v public.variations; v_task uuid := nullif(p ->> 'schedule_task_id', '')::uuid; v_days int := nullif(p ->> 'extra_days', '')::int;
begin
  select * into v from public.variations where id = (p ->> 'variation_id')::uuid for update;
  if not found or not app.bud_can_write(v.project_id) then raise exception 'Variation not found' using errcode = '42501'; end if;
  if v.status in ('approved','rejected','cancelled') then raise exception 'The variation is already %', v.status; end if;
  if v_task is not null and not exists (select 1 from public.schedule_tasks t join public.schedules s on s.id = t.schedule_id
                                        where t.id = v_task and t.project_id = v.project_id and s.status = 'active' and t.deleted_at is null) then
    raise exception 'Choose a task of the active schedule';
  end if;
  if v_days is not null and v_task is null then raise exception 'Choose the task that takes the extra days'; end if;
  update public.variations set schedule_task_id = v_task, extra_days = v_days where id = v.id;
  return jsonb_build_object('ok', true);
end $$;

create or replace function app.variation_apply(p_variation uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v public.variations; v_ver uuid; v_before numeric; v_tasks jsonb := '[]'::jsonb; l record; t record; v_total numeric;
        v_ratio numeric; v_n int := 0;
begin
  select * into v from public.variations where id = p_variation;
  if not found or v.status <> 'approved' then return; end if;
  if exists (select 1 from public.variation_impacts where variation_id = v.id) then return; end if;   -- once
  perform pg_advisory_xact_lock(hashtext('budget:' || v.project_id::text));
  v_before := app.cc_total_forecast(v.project_id);

  -- Budget: only once an original budget exists. Existing items change at their revised cost per unit (by cost type);
  -- new items are costed at the client rate scaled by the project's cost-to-price ratio from the frozen estimate.
  if exists (select 1 from public.budget_versions where project_id = v.project_id and kind = 'original' and status = 'approved') then
    select (e.totals ->> 'internal_cost')::numeric / nullif((e.totals ->> 'tender')::numeric, 0) into v_ratio
    from public.budget_versions b join public.estimates e on e.id = b.estimate_id
    where b.project_id = v.project_id and b.status = 'approved' order by b.number desc limit 1;
    v_ver := gen_random_uuid();
    insert into public.budget_versions (id, project_id, number, kind, source, variation_id, title, note, status, created_by, approved_by, approved_at)
    values (v_ver, v.project_id, app.bud_next_no(v.project_id), 'revision', 'variation', v.id,
            'Variation ' || v.number || ' — ' || v.title, 'Approved variation', 'draft', coalesce(auth.uid(), v.approved_by, v.created_by),
            coalesce(v.approved_by, auth.uid()), coalesce(v.approved_at, now()));
    for l in select vl.*, coalesce(vl.boq_item_id, vl.created_boq_item_id) as item_id from public.variation_lines vl where vl.variation_id = v.id loop
      if exists (select 1 from app.bud_current(v.project_id) c where c.boq_item_id = l.item_id and c.revised_qty > 0) then
        insert into public.budget_version_lines (version_id, project_id, boq_item_id, item_code, description, unit, cost_code_id, category, item_qty, amount, note)
        select v_ver, v.project_id, c.boq_item_id, c.item_code, c.description, c.unit, c.cost_code_id, c.category, l.qty,
               round(l.qty * c.revised_amount / c.revised_qty, 2), 'Variation ' || v.number || ' line ' || l.line_no
        from app.bud_current(v.project_id) c where c.boq_item_id = l.item_id and c.revised_qty > 0;
      else
        insert into public.budget_version_lines (version_id, project_id, boq_item_id, item_code, description, unit, cost_code_id, category, item_qty, amount, note)
        select v_ver, v.project_id, bi.id, coalesce(bi.item_no, l.item_no), coalesce(bi.description, l.description), coalesce(bi.unit, l.unit),
               bi.cost_code_id, 'other', l.qty, round(l.qty * l.rate * coalesce(v_ratio, 1), 2),
               'Variation ' || v.number || ' line ' || l.line_no || case when v_ratio is null then ' (at the client rate)' else ' (client rate × cost ratio)' end
        from (select 1) x left join public.boq_items bi on bi.id = l.item_id;
      end if;
      v_n := v_n + 1;
    end loop;
    if v_n = 0 then
      delete from public.budget_versions where id = v_ver; v_ver := null;
    else
      perform app.bud_finish(v_ver);
      update public.budget_versions set status = 'approved' where id = v_ver;
      perform app.bud_sync(v.project_id);
    end if;
  end if;

  -- Schedule: the BoQ quantity change goes to the tasks delivering the item (in proportion to their shares);
  -- a new item goes to the chosen task; extra days lengthen the chosen task.
  for l in select vl.*, coalesce(vl.boq_item_id, vl.created_boq_item_id) as item_id from public.variation_lines vl where vl.variation_id = v.id loop
    select coalesce(sum(x.qty_share), 0) into v_total from public.task_boq_links x
      join public.schedule_tasks st on st.id = x.task_id join public.schedules s on s.id = st.schedule_id and s.status = 'active'
     where x.boq_item_id = l.item_id and x.deleted_at is null;
    if v_total > 0 then
      for t in select x.id, x.task_id, x.qty_share from public.task_boq_links x
                 join public.schedule_tasks st on st.id = x.task_id join public.schedules s on s.id = st.schedule_id and s.status = 'active'
                where x.boq_item_id = l.item_id and x.deleted_at is null loop
        update public.task_boq_links set qty_share = greatest(qty_share + round(l.qty * t.qty_share / v_total, 3), 0) where id = t.id;
        v_tasks := v_tasks || jsonb_build_object('task_id', t.task_id, 'boq_item_id', l.item_id, 'qty_change', round(l.qty * t.qty_share / v_total, 3));
      end loop;
    elsif v.schedule_task_id is not null and l.item_id is not null and l.qty > 0 then
      insert into public.task_boq_links (project_id, task_id, boq_item_id, qty_share, source)
      values (v.project_id, v.schedule_task_id, l.item_id, l.qty, 'ui')
      on conflict (task_id, boq_item_id) do update set qty_share = public.task_boq_links.qty_share + excluded.qty_share, deleted_at = null;
      v_tasks := v_tasks || jsonb_build_object('task_id', v.schedule_task_id, 'boq_item_id', l.item_id, 'qty_change', l.qty);
    end if;
  end loop;
  if v.schedule_task_id is not null and coalesce(v.extra_days, 0) <> 0 then
    update public.schedule_tasks set duration_days = greatest(coalesce(duration_days, 0) + v.extra_days, 0),
           planned_finish = case when planned_finish is not null then planned_finish + v.extra_days end
     where id = v.schedule_task_id and not is_summary;
    v_tasks := v_tasks || jsonb_build_object('task_id', v.schedule_task_id, 'extra_days', v.extra_days);
  end if;

  insert into public.variation_impacts (variation_id, project_id, budget_version_id, budget_change, tasks, forecast_before, forecast_after, applied_by)
  values (v.id, v.project_id, v_ver, coalesce((select total from public.budget_versions where id = v_ver), 0), v_tasks,
          v_before, app.cc_total_forecast(v.project_id), auth.uid())
  on conflict (variation_id) do nothing;
end $$;
revoke execute on function app.variation_apply(uuid) from public, anon;

create or replace function app.trg_variation_apply() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'approved' and old.status is distinct from 'approved' then perform app.variation_apply(new.id); end if;
  return new;
end $$;
drop trigger if exists variation_apply on public.variations;
create trigger variation_apply after update of status on public.variations
  for each row execute function app.trg_variation_apply();

-- ---------------------------------------------------------------------------
-- Inbox: manual budget changes waiting for a manager (kind 'office')
-- ---------------------------------------------------------------------------
create or replace function app.bud_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language sql stable security definer set search_path = public as $$
  select 'office'::text, 'budget_version'::text, v.id, v.project_id, 'BUD-' || lpad(v.number::text, 2, '0'),
         'Approve budget change: ' || v.title || ' (' || to_char(v.total, 'FM999,999,999,990.00') || ')',
         v.status, coalesce(v.submitted_by, v.created_by), v.submitted_at, false, array['approve','reject'],
         round(extract(epoch from now() - v.submitted_at) / 3600, 1)
  from public.budget_versions v join public.profiles pr on pr.id = p_user and pr.is_active
  where v.status = 'submitted' and v.source = 'manual' and pr.role::text in ('manager','admin')
    and coalesce(v.submitted_by, v.created_by) <> p_user
    and exists (select 1 from public.project_members m where m.project_id = v.project_id and m.user_id = p_user)
$$;
revoke execute on function app.bud_approvals_for(uuid) from public, anon;

insert into app.approval_sources (fn) values ('app.bud_approvals_for') on conflict do nothing;

do $$
declare f text;
begin
  foreach f in array array['budget_from_estimate','save_budget_revision','budget_revision_action','cost_forecast','budget_version_lines_of',
                           'cost_variances','cost_variance_detail','set_variation_schedule_effect'] loop
    execute format('revoke execute on function public.%I(jsonb) from public, anon', f);
    execute format('grant execute on function public.%I(jsonb) to authenticated', f);
  end loop;
end $$;

-- Estimates frozen before this upgrade keep their state; a manager uses "Use as project budget" on the Cost control page.

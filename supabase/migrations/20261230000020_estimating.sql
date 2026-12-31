-- =============================================================================
-- Estimating: rate analysis and BoQ estimate versions (spec M10).
--
--   estimates             one version of a priced BoQ: working → checked → submitted → frozen (→ superseded once a
--                         later revision is frozen). Scenario copies (is_scenario) are never submitted.
--   estimate_items        BoQ lines of the version (code, description, unit, quantity, cost code, optional selling rate)
--   estimate_resources    rate build-up per item: quantity factor per output unit × landed rate (+ own waste %)
--   estimate_allowances   ordered additions for the whole version: waste, freight, overhead, contingency, escalation
--                         (internal cost), then profit and tax (tender price). Each kind once; base shown per line.
--
-- Rule of the calculation (app.est_calc, mirrored in web/src/components/estimating/calc.ts):
--   extension   = factor × rate × (1 + own waste % / 100)
--   direct      = Σ extensions                      (2 × 100 + 3 × 50 = 350)
--   allowance   = base × % / 100, applied in order; base is 'direct' or 'running' (subtotal so far), except
--                 waste → material lines without their own waste %, freight → material lines not priced delivered,
--                 so neither is ever applied twice.                    (10 % on direct: 350 → 385)
--   internal cost = direct + cost allowances;  tender = internal cost + profit (+ tax);  selling = internal cost ×
--   (1 + selling margin %) unless the item has its own selling rate. Changing the selling margin never changes
--   internal cost or the tender.
--   An item without resource lines, or a line without factor or rate, is incomplete; incomplete versions cannot be
--   submitted or frozen.
--
-- Freezing (manager / admin, not the person who submitted) stores the rates of every item and the totals, so a frozen
-- version is reproducible after prices change. A frozen version is read-only; "Revise" makes the next version.
-- Cost data: only roles that can see prices (app_settings.price_roles); external roles and clients never.
-- Writes only through the RPCs below (idempotent op_id).
-- =============================================================================

create table if not exists public.estimates (
  id                 uuid primary key,
  project_id         uuid not null references public.projects (id) on delete cascade,
  name               text not null,
  version            int not null default 1 check (version >= 1),
  prior_id           uuid references public.estimates (id),
  is_scenario        boolean not null default false,
  currency           text not null default 'ETB',
  status             text not null default 'working' check (status in ('working','checked','submitted','frozen','superseded')),
  selling_margin_pct numeric(9,3) not null default 0,
  assumptions        text,
  notes              text,
  return_comment     text,
  created_by         uuid references public.profiles (id) default auth.uid(),
  checked_by         uuid references public.profiles (id),
  checked_at         timestamptz,
  submitted_by       uuid references public.profiles (id),
  submitted_at       timestamptz,
  approved_by        uuid references public.profiles (id),
  approved_at        timestamptz,
  totals             jsonb,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (project_id, name, version)
);
create index if not exists estimates_project_idx on public.estimates (project_id, name, version desc);

create table if not exists public.estimate_items (
  id            uuid primary key,
  estimate_id   uuid not null references public.estimates (id) on delete cascade,
  project_id    uuid not null references public.projects (id) on delete cascade,
  code          text not null,
  description   text not null,
  unit          text not null,
  qty           numeric(16,3) not null default 0 check (qty >= 0),
  cost_code     text,
  selling_rate  numeric(18,2) check (selling_rate is null or selling_rate >= 0),
  sort          int not null default 0,
  frozen_rates  jsonb,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (estimate_id, code)
);
create index if not exists estimate_items_estimate_idx on public.estimate_items (estimate_id, sort);

create table if not exists public.estimate_resources (
  id                uuid primary key,
  item_id           uuid not null references public.estimate_items (id) on delete cascade,
  estimate_id       uuid not null references public.estimates (id) on delete cascade,
  project_id        uuid not null references public.projects (id) on delete cascade,
  kind              text not null check (kind in ('material','labour','plant','subcontract','other')),
  description       text not null,
  unit              text,
  factor            numeric(18,6) check (factor is null or factor >= 0),
  rate              numeric(18,4) check (rate is null or rate >= 0),
  waste_pct         numeric(9,3) not null default 0 check (waste_pct >= 0 and waste_pct < 100),
  delivered         boolean not null default true,
  price_source      text,
  price_date        date,
  material_spec_id  uuid references public.material_specs (id),
  sort              int not null default 0,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists estimate_resources_item_idx on public.estimate_resources (item_id, sort);

create table if not exists public.estimate_allowances (
  id           uuid primary key default gen_random_uuid(),
  estimate_id  uuid not null references public.estimates (id) on delete cascade,
  project_id   uuid not null references public.projects (id) on delete cascade,
  kind         text not null check (kind in ('waste','freight','overhead','contingency','escalation','other','profit','tax')),
  label        text,
  basis        text not null default 'running' check (basis in ('direct','running')),
  pct          numeric(9,3) not null default 0 check (pct >= 0 and pct < 1000),
  seq          int not null default 0,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create unique index if not exists estimate_allowances_kind_uq on public.estimate_allowances (estimate_id, kind) where kind <> 'other';

do $$
declare t text;
begin
  foreach t in array array['estimates','estimate_items','estimate_resources','estimate_allowances'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop trigger if exists touch_updated_at on public.%I', t);
    execute format('create trigger touch_updated_at before update on public.%I for each row execute function app.touch_updated_at()', t);
  end loop;
  execute 'drop trigger if exists audit on public.estimates';
  execute 'create trigger audit after insert or update or delete on public.estimates for each row execute function app.audit()';
end $$;

-- Who may read cost estimates: project members whose role can see prices; never clients or external parties.
create or replace function app.est_can_read(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(app.is_member(p_project) and app.can_see_prices()
    and app.my_role()::text not in ('client','architect','consultant','supervisor'), false)
$$;
revoke execute on function app.est_can_read(uuid) from public;
grant execute on function app.est_can_read(uuid) to authenticated;

create or replace function app.est_can_write(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.est_can_read(p_project)
     and app.my_role()::text in ('office_engineer','coordinator','manager','procurement','admin')
$$;
revoke execute on function app.est_can_write(uuid) from public;
grant execute on function app.est_can_write(uuid) to authenticated;

drop policy if exists est_read on public.estimates;
create policy est_read on public.estimates for select to authenticated using (app.est_can_read(project_id));
drop policy if exists est_items_read on public.estimate_items;
create policy est_items_read on public.estimate_items for select to authenticated using (app.est_can_read(project_id));
drop policy if exists est_res_read on public.estimate_resources;
create policy est_res_read on public.estimate_resources for select to authenticated using (app.est_can_read(project_id));
drop policy if exists est_allow_read on public.estimate_allowances;
create policy est_allow_read on public.estimate_allowances for select to authenticated using (app.est_can_read(project_id));

-- Frozen, superseded and submitted versions are read-only (also guards direct writes by privileged roles).
create or replace function app.est_lock_guard() returns trigger
language plpgsql as $$
declare v_status text; v_est uuid;
begin
  if current_setting('app.est_freezing', true) = 'on' then return coalesce(new, old); end if;
  v_est := case when tg_op = 'DELETE' then old.estimate_id else new.estimate_id end;
  select status into v_status from public.estimates where id = v_est;
  if v_status in ('submitted','frozen','superseded') then
    raise exception 'This estimate version is % and cannot be changed — make a revision or a scenario copy', v_status;
  end if;
  return coalesce(new, old);
end $$;
do $$
declare t text;
begin
  foreach t in array array['estimate_items','estimate_resources','estimate_allowances'] loop
    execute format('drop trigger if exists est_lock on public.%I', t);
    execute format('create trigger est_lock before insert or update or delete on public.%I for each row execute function app.est_lock_guard()', t);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Calculation (unit rates per item, then × quantity)
-- ---------------------------------------------------------------------------
create or replace function app.est_calc(p_estimate uuid)
returns table (item_id uuid, direct numeric, internal_cost numeric, profit numeric, tax numeric, tender numeric,
               tender_incl_tax numeric, selling numeric, incomplete boolean, lines int, breakdown jsonb)
language plpgsql stable security definer set search_path = public as $$
declare
  e public.estimates; it record; a record;
  v_direct numeric; v_mat_nowaste numeric; v_mat_undelivered numeric; v_running numeric; v_cost numeric;
  v_profit numeric; v_tax numeric; v_base numeric; v_amt numeric; v_bd jsonb; v_inc boolean; v_lines int;
begin
  select * into e from public.estimates where id = p_estimate;
  if not found then return; end if;
  for it in select i.* from public.estimate_items i where i.estimate_id = p_estimate order by i.sort, i.code loop
    select coalesce(sum(r.factor * r.rate * (1 + r.waste_pct / 100)), 0),
           coalesce(sum(r.factor * r.rate) filter (where r.kind = 'material' and r.waste_pct = 0), 0),
           coalesce(sum(r.factor * r.rate * (1 + r.waste_pct / 100)) filter (where r.kind = 'material' and not r.delivered), 0),
           count(*), bool_or(r.factor is null or r.rate is null)
      into v_direct, v_mat_nowaste, v_mat_undelivered, v_lines, v_inc
      from public.estimate_resources r where r.item_id = it.id;
    v_inc := coalesce(v_inc, false) or v_lines = 0;
    v_running := v_direct; v_profit := 0; v_tax := 0; v_bd := '[]'::jsonb;
    for a in select x.* from public.estimate_allowances x where x.estimate_id = p_estimate
             order by (x.kind in ('profit','tax')), (x.kind = 'tax'), x.seq, x.kind loop
      if a.kind in ('profit','tax') and v_cost is null then v_cost := v_running; end if;
      v_base := case a.kind when 'waste' then v_mat_nowaste when 'freight' then v_mat_undelivered
                  when 'tax' then v_running
                  else case a.basis when 'direct' then v_direct else v_running end end;
      v_amt := v_base * a.pct / 100;
      v_running := v_running + v_amt;
      if a.kind = 'profit' then v_profit := v_profit + v_amt; elsif a.kind = 'tax' then v_tax := v_tax + v_amt; end if;
      v_bd := v_bd || jsonb_build_object('kind', a.kind, 'label', a.label, 'pct', a.pct, 'base', round(v_base, 4), 'amount', round(v_amt, 4));
    end loop;
    v_cost := coalesce(v_cost, v_running);
    item_id := it.id; direct := round(v_direct, 4); internal_cost := round(v_cost, 4);
    profit := round(v_profit, 4); tax := round(v_tax, 4);
    tender := round(v_cost + v_profit, 4); tender_incl_tax := round(v_cost + v_profit + v_tax, 4);
    selling := round(coalesce(it.selling_rate, v_cost * (1 + e.selling_margin_pct / 100)), 4);
    incomplete := v_inc; lines := v_lines; breakdown := v_bd;
    v_cost := null;
    return next;
  end loop;
end $$;
revoke execute on function app.est_calc(uuid) from public;

-- Totals of a version: frozen versions return their stored snapshot.
create or replace function app.est_totals(p_estimate uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'direct', coalesce(round(sum(c.direct * i.qty), 2), 0),
    'internal_cost', coalesce(round(sum(c.internal_cost * i.qty), 2), 0),
    'profit', coalesce(round(sum(c.profit * i.qty), 2), 0),
    'tax', coalesce(round(sum(c.tax * i.qty), 2), 0),
    'tender', coalesce(round(sum(c.tender * i.qty), 2), 0),
    'tender_incl_tax', coalesce(round(sum(c.tender_incl_tax * i.qty), 2), 0),
    'selling', coalesce(round(sum(c.selling * i.qty), 2), 0),
    'items', count(*), 'incomplete_items', count(*) filter (where c.incomplete))
  from app.est_calc(p_estimate) c join public.estimate_items i on i.id = c.item_id
$$;
revoke execute on function app.est_totals(uuid) from public;

-- Units accepted on import: common construction units plus any unit already used in the project's BoQ or materials.
create or replace function app.est_unit_ok(p_project uuid, p_unit text) returns boolean
language sql stable security definer set search_path = public as $$
  select lower(trim(p_unit)) = any (array['m','m2','m²','m3','m³','lm','ml','km','ha','kg','t','ton','tonne','q','quintal',
      'no','nos','nr','pcs','pc','each','ea','set','pair','ls','lot','sum','item','l','lt','ltr','litre','bag','bags','roll',
      'sheet','box','hr','h','hrs','day','days','week','month','trip','m.r','pt','point'])
    or exists (select 1 from public.boq_items b where b.project_id = p_project and lower(b.unit) = lower(trim(p_unit)))
    or exists (select 1 from public.material_specs s where lower(s.uom) = lower(trim(p_unit)))
$$;
revoke execute on function app.est_unit_ok(uuid, text) from public;

create or replace function app.est_get(p_id uuid, p_lock boolean default false) returns public.estimates
language plpgsql security definer set search_path = public as $$
declare e public.estimates;
begin
  if p_lock then select * into e from public.estimates where id = p_id for update;
  else select * into e from public.estimates where id = p_id; end if;
  if not found or not app.est_can_read(e.project_id) then raise exception 'Estimate not found'; end if;
  return e;
end $$;
revoke execute on function app.est_get(uuid, boolean) from public;

create or replace function app.est_require_editable(e public.estimates) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not app.est_can_write(e.project_id) then
    raise exception 'Only office engineers, coordinators, managers and procurement with price access edit estimates' using errcode = '42501';
  end if;
  if e.status in ('submitted','frozen','superseded') then
    raise exception '% v% is % and cannot be changed — make a revision or a scenario copy', e.name, e.version, e.status;
  end if;
end $$;
revoke execute on function app.est_require_editable(public.estimates) from public;

-- An edit to a checked version sends it back to working (the check no longer covers it); totals are kept current
-- on working versions so lists can show them (frozen versions keep the totals stored when frozen).
create or replace function app.est_touch(p_id uuid, p_keep_check boolean default false) returns void
language sql security definer set search_path = public as $$
  update public.estimates set status = 'working', checked_by = null, checked_at = null
   where id = p_id and status = 'checked' and not p_keep_check;
  update public.estimates set updated_at = now(), totals = app.est_totals(p_id) where id = p_id and status in ('working','checked');
$$;
revoke execute on function app.est_touch(uuid, boolean) from public;

create or replace function app.est_default_allowances(p_estimate uuid, p_project uuid) returns void
language sql security definer set search_path = public as $$
  insert into public.estimate_allowances (estimate_id, project_id, kind, label, basis, pct, seq) values
    (p_estimate, p_project, 'waste', 'Material waste', 'running', 0, 1),
    (p_estimate, p_project, 'freight', 'Freight to site', 'running', 0, 2),
    (p_estimate, p_project, 'overhead', 'Project overhead', 'running', 0, 3),
    (p_estimate, p_project, 'contingency', 'Contingency', 'running', 0, 4),
    (p_estimate, p_project, 'escalation', 'Price escalation', 'running', 0, 5),
    (p_estimate, p_project, 'profit', 'Profit', 'running', 0, 6),
    (p_estimate, p_project, 'tax', 'VAT', 'running', 15, 7)
$$;
revoke execute on function app.est_default_allowances(uuid, uuid) from public;

-- Copy items, resources and allowances of one version into another (new ids).
create or replace function app.est_copy(p_from uuid, p_to uuid) returns void
language plpgsql security definer set search_path = public as $$
declare it record; v_new uuid; v_project uuid;
begin
  select project_id into v_project from public.estimates where id = p_to;
  for it in select * from public.estimate_items where estimate_id = p_from loop
    v_new := gen_random_uuid();
    insert into public.estimate_items (id, estimate_id, project_id, code, description, unit, qty, cost_code, selling_rate, sort)
    values (v_new, p_to, v_project, it.code, it.description, it.unit, it.qty, it.cost_code, it.selling_rate, it.sort);
    insert into public.estimate_resources (id, item_id, estimate_id, project_id, kind, description, unit, factor, rate, waste_pct,
      delivered, price_source, price_date, material_spec_id, sort)
    select gen_random_uuid(), v_new, p_to, v_project, r.kind, r.description, r.unit, r.factor, r.rate, r.waste_pct, r.delivered,
      r.price_source, r.price_date, r.material_spec_id, r.sort
    from public.estimate_resources r where r.item_id = it.id;
  end loop;
  insert into public.estimate_allowances (estimate_id, project_id, kind, label, basis, pct, seq)
  select p_to, v_project, a.kind, a.label, a.basis, a.pct, a.seq from public.estimate_allowances a where a.estimate_id = p_from;
end $$;
revoke execute on function app.est_copy(uuid, uuid) from public;

-- ---------------------------------------------------------------------------
-- RPCs
-- ---------------------------------------------------------------------------
-- save_estimate { id, project_id, name, currency?, selling_margin_pct?, assumptions?, notes?,
--                 from?: 'blank' | 'project_boq' | 'estimate', source_estimate_id? }   (from only on create)
create or replace function public.save_estimate(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid;
  v_name text := nullif(trim(p ->> 'name'), ''); e public.estimates; v_from text := coalesce(nullif(p ->> 'from', ''), 'blank');
  v_src public.estimates; v_margin numeric := nullif(p ->> 'selling_margin_pct', '')::numeric;
begin
  if v_seen is not null then return v_seen; end if;
  if v_id is null or v_project is null then raise exception 'Missing id or project'; end if;
  if not app.est_can_write(v_project) then
    raise exception 'Only office engineers, coordinators, managers and procurement with price access edit estimates' using errcode = '42501';
  end if;
  if v_margin is not null and (v_margin < 0 or v_margin >= 1000) then raise exception 'The selling margin must be between 0 and 999 %%'; end if;
  select * into e from public.estimates where id = v_id for update;
  if found then
    if e.project_id <> v_project then raise exception 'This estimate belongs to another project'; end if;
    perform app.est_require_editable(e);
    update public.estimates set
      name = coalesce(v_name, name),
      currency = coalesce(nullif(trim(p ->> 'currency'), ''), currency),
      selling_margin_pct = coalesce(v_margin, selling_margin_pct),
      assumptions = case when p ? 'assumptions' then nullif(trim(p ->> 'assumptions'), '') else assumptions end,
      notes = case when p ? 'notes' then nullif(trim(p ->> 'notes'), '') else notes end
    where id = v_id;
    -- the selling margin does not touch internal cost or tender, so it does not undo a check
    if (v_name is not null and v_name <> e.name) or coalesce(nullif(trim(p ->> 'currency'), ''), e.currency) <> e.currency then
      perform app.est_touch(v_id);
    else
      perform app.est_touch(v_id, true);
    end if;
    return app.op_done(p, 'save_estimate', jsonb_build_object('ok', true, 'id', v_id, 'version', e.version));
  end if;

  if v_name is null then raise exception 'Name the estimate'; end if;
  if exists (select 1 from public.estimates where project_id = v_project and name = v_name) then
    raise exception 'An estimate called "%" already exists — open it and make a revision or scenario copy', v_name;
  end if;
  insert into public.estimates (id, project_id, name, version, currency, selling_margin_pct, assumptions, notes, created_by)
  values (v_id, v_project, v_name, 1, coalesce(nullif(trim(p ->> 'currency'), ''), (select coalesce(currency, 'ETB') from public.projects where id = v_project), 'ETB'),
          coalesce(v_margin, 0), nullif(trim(p ->> 'assumptions'), ''), nullif(trim(p ->> 'notes'), ''), auth.uid());
  if v_from = 'estimate' then
    select * into v_src from public.estimates where id = (p ->> 'source_estimate_id')::uuid;
    if not found or v_src.project_id <> v_project then raise exception 'Choose an estimate of this project to copy'; end if;
    perform app.est_copy(v_src.id, v_id);
  else
    perform app.est_default_allowances(v_id, v_project);
    if v_from = 'project_boq' then
      insert into public.estimate_items (id, estimate_id, project_id, code, description, unit, qty, sort)
      select gen_random_uuid(), v_id, v_project, b.item_no, b.description, b.unit, b.quantity,
             row_number() over (order by b.item_no)::int
      from public.boq_items b where b.project_id = v_project and b.deleted_at is null;
    end if;
  end if;
  perform app.est_touch(v_id);
  return app.op_done(p, 'save_estimate', jsonb_build_object('ok', true, 'id', v_id, 'version', 1,
    'items', (select count(*) from public.estimate_items where estimate_id = v_id)));
end $$;

-- save_estimate_item { id, estimate_id, code, description, unit, qty, cost_code?, selling_rate?, sort?,
--                      resources?: [{ id?, kind, description, unit?, factor?, rate?, waste_pct?, delivered?,
--                                     price_source?, price_date?, material_spec_id? }] }  (resources replace the item's lines)
create or replace function public.save_estimate_item(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; e public.estimates; v_old public.estimate_items;
  v_code text := nullif(trim(p ->> 'code'), ''); v_qty numeric := coalesce(nullif(p ->> 'qty', '')::numeric, 0);
  r jsonb; i int := 0; v_calc record;
begin
  if v_seen is not null then return v_seen; end if;
  e := app.est_get((p ->> 'estimate_id')::uuid, true);
  perform app.est_require_editable(e);
  if v_id is null then raise exception 'Missing id'; end if;
  if v_code is null then raise exception 'Enter the item number'; end if;
  if nullif(trim(p ->> 'description'), '') is null then raise exception 'Describe item %', v_code; end if;
  if nullif(trim(p ->> 'unit'), '') is null then raise exception 'Enter the unit of item %', v_code; end if;
  if v_qty < 0 then raise exception 'The quantity cannot be negative'; end if;
  select * into v_old from public.estimate_items where id = v_id;
  if found and v_old.estimate_id <> e.id then raise exception 'This item belongs to another estimate'; end if;
  if exists (select 1 from public.estimate_items where estimate_id = e.id and code = v_code and id <> v_id) then
    raise exception 'Item number % is already used in this estimate', v_code;
  end if;
  insert into public.estimate_items (id, estimate_id, project_id, code, description, unit, qty, cost_code, selling_rate, sort)
  values (v_id, e.id, e.project_id, v_code, trim(p ->> 'description'), trim(p ->> 'unit'), v_qty, nullif(trim(p ->> 'cost_code'), ''),
          nullif(p ->> 'selling_rate', '')::numeric,
          coalesce(nullif(p ->> 'sort', '')::int, (select coalesce(max(sort), 0) + 1 from public.estimate_items where estimate_id = e.id)))
  on conflict (id) do update set code = excluded.code, description = excluded.description, unit = excluded.unit, qty = excluded.qty,
    cost_code = excluded.cost_code, selling_rate = excluded.selling_rate,
    sort = case when p ? 'sort' then excluded.sort else public.estimate_items.sort end;
  if p ? 'resources' then
    if jsonb_typeof(p -> 'resources') <> 'array' then raise exception 'resources must be a list'; end if;
    delete from public.estimate_resources where item_id = v_id;
    for r in select * from jsonb_array_elements(p -> 'resources') loop
      i := i + 1;
      if nullif(trim(r ->> 'description'), '') is null then raise exception 'Line % of item %: describe the resource', i, v_code; end if;
      if coalesce(r ->> 'kind', '') not in ('material','labour','plant','subcontract','other') then
        raise exception 'Line % of item %: choose material, labour, plant, subcontract or other', i, v_code;
      end if;
      if nullif(r ->> 'factor', '')::numeric < 0 or nullif(r ->> 'rate', '')::numeric < 0 then
        raise exception 'Line % of item %: quantity and rate cannot be negative', i, v_code;
      end if;
      insert into public.estimate_resources (id, item_id, estimate_id, project_id, kind, description, unit, factor, rate, waste_pct,
        delivered, price_source, price_date, material_spec_id, sort)
      values (coalesce(nullif(r ->> 'id', '')::uuid, gen_random_uuid()), v_id, e.id, e.project_id, r ->> 'kind', trim(r ->> 'description'),
        nullif(trim(r ->> 'unit'), ''), nullif(r ->> 'factor', '')::numeric, nullif(r ->> 'rate', '')::numeric,
        coalesce(nullif(r ->> 'waste_pct', '')::numeric, 0), coalesce((r ->> 'delivered')::boolean, true),
        nullif(trim(r ->> 'price_source'), ''), nullif(r ->> 'price_date', '')::date, nullif(r ->> 'material_spec_id', '')::uuid, i);
    end loop;
  end if;
  perform app.est_touch(e.id);
  select * into v_calc from app.est_calc(e.id) c where c.item_id = v_id;
  return app.op_done(p, 'save_estimate_item', jsonb_build_object('ok', true, 'id', v_id, 'direct', v_calc.direct,
    'internal_cost', v_calc.internal_cost, 'tender', v_calc.tender, 'incomplete', v_calc.incomplete));
end $$;

-- save_estimate_allowances { estimate_id, allowances: [{ kind, label?, basis?, pct, seq? }] }  (replaces the stack)
create or replace function public.save_estimate_allowances(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); e public.estimates; a jsonb; i int := 0; v_kinds text[] := '{}'; v_kind text; v_pct numeric;
begin
  if v_seen is not null then return v_seen; end if;
  e := app.est_get((p ->> 'estimate_id')::uuid, true);
  perform app.est_require_editable(e);
  if jsonb_typeof(p -> 'allowances') is distinct from 'array' then raise exception 'allowances must be a list'; end if;
  delete from public.estimate_allowances where estimate_id = e.id;
  for a in select * from jsonb_array_elements(p -> 'allowances') loop
    i := i + 1; v_kind := a ->> 'kind'; v_pct := coalesce(nullif(a ->> 'pct', '')::numeric, 0);
    if v_kind not in ('waste','freight','overhead','contingency','escalation','other','profit','tax') then
      raise exception 'Unknown addition %', coalesce(v_kind, '(none)');
    end if;
    if v_kind <> 'other' and v_kind = any (v_kinds) then
      raise exception '% is listed twice — a percentage may only be applied once', initcap(v_kind);
    end if;
    if v_pct < 0 or v_pct >= 1000 then raise exception 'The % percentage must be between 0 and 999', v_kind; end if;
    v_kinds := v_kinds || v_kind;
    insert into public.estimate_allowances (estimate_id, project_id, kind, label, basis, pct, seq)
    values (e.id, e.project_id, v_kind, nullif(trim(a ->> 'label'), ''),
            case when v_kind in ('tax','waste','freight') then 'running' else coalesce(nullif(a ->> 'basis', ''), 'running') end,
            v_pct, coalesce(nullif(a ->> 'seq', '')::int, i));
  end loop;
  perform app.est_touch(e.id);
  return app.op_done(p, 'save_estimate_allowances', jsonb_build_object('ok', true, 'id', e.id, 'totals', app.est_totals(e.id)));
end $$;

-- estimate_import { estimate_id, rows: [{ code, description, unit, qty, cost_code? }], dry_run?: bool }
-- Validates every row first (duplicate codes in the file or against the estimate, unknown units, missing quantities).
-- Any error → nothing is written and { ok: false, errors: [{ row, code, problem }] } is returned.
create or replace function public.estimate_import(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); e public.estimates; r jsonb; v_row int := 0; v_errors jsonb := '[]'::jsonb;
  v_codes text[] := '{}'; v_code text; v_qty text; v_added int := 0; v_updated int := 0; v_sort int; v_res jsonb;
  v_dry boolean := coalesce((p ->> 'dry_run')::boolean, false);
begin
  if v_seen is not null then return v_seen; end if;
  e := app.est_get((p ->> 'estimate_id')::uuid, true);
  perform app.est_require_editable(e);
  if jsonb_typeof(p -> 'rows') is distinct from 'array' or jsonb_array_length(p -> 'rows') = 0 then
    raise exception 'The file has no rows';
  end if;
  for r in select * from jsonb_array_elements(p -> 'rows') loop
    v_row := v_row + 1; v_code := nullif(trim(r ->> 'code'), ''); v_qty := nullif(trim(r ->> 'qty'), '');
    if v_code is null then
      v_errors := v_errors || jsonb_build_object('row', v_row, 'code', null, 'problem', 'Item number is missing');
      continue;
    end if;
    if v_code = any (v_codes) then
      v_errors := v_errors || jsonb_build_object('row', v_row, 'code', v_code, 'problem', 'Item number appears twice in the file');
    end if;
    v_codes := v_codes || v_code;
    if nullif(trim(r ->> 'description'), '') is null then
      v_errors := v_errors || jsonb_build_object('row', v_row, 'code', v_code, 'problem', 'Description is missing');
    end if;
    if nullif(trim(r ->> 'unit'), '') is null then
      v_errors := v_errors || jsonb_build_object('row', v_row, 'code', v_code, 'problem', 'Unit is missing');
    elsif not app.est_unit_ok(e.project_id, r ->> 'unit') then
      v_errors := v_errors || jsonb_build_object('row', v_row, 'code', v_code, 'problem', format('Unit "%s" is not recognised', trim(r ->> 'unit')));
    end if;
    if v_qty is null then
      v_errors := v_errors || jsonb_build_object('row', v_row, 'code', v_code, 'problem', 'Quantity is missing');
    elsif v_qty !~ '^[0-9]+(\.[0-9]+)?$' then
      v_errors := v_errors || jsonb_build_object('row', v_row, 'code', v_code, 'problem', format('Quantity "%s" is not a number', v_qty));
    end if;
  end loop;
  if jsonb_array_length(v_errors) > 0 then
    -- not recorded as processed: the user fixes the file and retries with a new op id
    return jsonb_build_object('ok', false, 'rows', v_row, 'errors', v_errors);
  end if;
  select count(*) filter (where code = any (v_codes)) into v_updated from public.estimate_items where estimate_id = e.id;
  v_added := v_row - v_updated;
  if v_dry then
    return jsonb_build_object('ok', true, 'dry_run', true, 'rows', v_row, 'added', v_added, 'updated', v_updated, 'errors', '[]'::jsonb);
  end if;
  select coalesce(max(sort), 0) into v_sort from public.estimate_items where estimate_id = e.id;
  for r in select * from jsonb_array_elements(p -> 'rows') loop
    v_sort := v_sort + 1;
    insert into public.estimate_items (id, estimate_id, project_id, code, description, unit, qty, cost_code, sort)
    values (gen_random_uuid(), e.id, e.project_id, trim(r ->> 'code'), trim(r ->> 'description'), trim(r ->> 'unit'),
            (r ->> 'qty')::numeric, nullif(trim(r ->> 'cost_code'), ''), v_sort)
    on conflict (estimate_id, code) do update set description = excluded.description, unit = excluded.unit, qty = excluded.qty,
      cost_code = coalesce(excluded.cost_code, public.estimate_items.cost_code);
  end loop;
  perform app.est_touch(e.id);
  v_res := jsonb_build_object('ok', true, 'rows', v_row, 'added', v_added, 'updated', v_updated, 'errors', '[]'::jsonb);
  return app.op_done(p, 'estimate_import', v_res);
end $$;

-- estimate_action { id, action, note?, item_id?, name? }
--   check        a second person confirms the build-up (not the preparer, unless admin)
--   uncheck      back to working
--   submit       checked → submitted for freezing (complete versions only; not scenarios)
--   approve      manager / admin (not the submitter): submitted → frozen, rates stored; earlier frozen → superseded
--   return       manager / admin: submitted → working with a comment
--   revise       frozen → next version (working copy)
--   scenario     copy of any version as a separate "what-if" estimate, never submitted
--   delete_item  remove one item (editable versions)
--   delete       delete a working version that was never frozen
create or replace function public.estimate_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); e public.estimates; a text := p ->> 'action'; v_note text := nullif(trim(p ->> 'note'), '');
  v_new uuid; v_totals jsonb; v_name text;
begin
  if v_seen is not null then return v_seen; end if;
  e := app.est_get((p ->> 'id')::uuid, true);
  if not app.est_can_write(e.project_id) then
    raise exception 'Only office engineers, coordinators, managers and procurement with price access edit estimates' using errcode = '42501';
  end if;
  if a = 'check' then
    if e.status <> 'working' then raise exception '% v% is % — only a working version is checked', e.name, e.version, e.status; end if;
    if e.created_by = auth.uid() and not app.has_role_txt('admin') then
      raise exception 'Someone other than the preparer checks the estimate';
    end if;
    update public.estimates set status = 'checked', checked_by = auth.uid(), checked_at = now() where id = e.id;
    perform app.notify_user(e.created_by, e.project_id, 'Estimate checked', e.name || ' v' || e.version || ' was checked and can be submitted', 'estimate', e.id);
  elsif a = 'uncheck' then
    if e.status <> 'checked' then raise exception '% v% is not checked', e.name, e.version; end if;
    update public.estimates set status = 'working', checked_by = null, checked_at = null where id = e.id;
  elsif a = 'submit' then
    if e.is_scenario then raise exception 'Scenario copies are for comparison only and are not submitted'; end if;
    if e.status <> 'checked' then raise exception 'Have the estimate checked before submitting it'; end if;
    v_totals := app.est_totals(e.id);
    if (v_totals ->> 'items')::int = 0 then raise exception 'The estimate has no items'; end if;
    if (v_totals ->> 'incomplete_items')::int > 0 then
      raise exception '% item(s) still have no rate build-up or a missing quantity or rate', v_totals ->> 'incomplete_items';
    end if;
    update public.estimates set status = 'submitted', submitted_by = auth.uid(), submitted_at = now(), return_comment = null where id = e.id;
    perform app.notify_roles_txt(e.project_id, array['manager'], 'Estimate to approve',
      e.name || ' v' || e.version || ' was submitted to freeze as the cost baseline', 'estimate', e.id);
  elsif a = 'approve' then
    if not app.has_role_txt('manager', 'admin') then raise exception 'Only the project manager freezes an estimate' using errcode = '42501'; end if;
    if e.status <> 'submitted' then raise exception '% v% is not waiting for approval', e.name, e.version; end if;
    if e.submitted_by = auth.uid() then raise exception 'You submitted this estimate — another manager approves it'; end if;
    v_totals := app.est_totals(e.id);
    if (v_totals ->> 'incomplete_items')::int > 0 then raise exception 'Some items are incomplete'; end if;
    perform set_config('app.est_freezing', 'on', true);
    update public.estimate_items i set frozen_rates = jsonb_build_object('direct', c.direct, 'internal_cost', c.internal_cost,
        'profit', c.profit, 'tax', c.tax, 'tender', c.tender, 'tender_incl_tax', c.tender_incl_tax, 'selling', c.selling, 'breakdown', c.breakdown)
      from app.est_calc(e.id) c where c.item_id = i.id;
    perform set_config('app.est_freezing', 'off', true);
    update public.estimates set status = 'superseded'
     where project_id = e.project_id and name = e.name and status = 'frozen' and id <> e.id;
    update public.estimates set status = 'frozen', approved_by = auth.uid(), approved_at = now(),
      totals = v_totals || jsonb_build_object('frozen_at', now()) where id = e.id;
    perform app.notify_user(e.submitted_by, e.project_id, 'Estimate frozen', e.name || ' v' || e.version || ' is the approved cost baseline', 'estimate', e.id);
  elsif a = 'return' then
    if not app.has_role_txt('manager', 'admin') then raise exception 'Only the project manager returns an estimate' using errcode = '42501'; end if;
    if e.status <> 'submitted' then raise exception '% v% is not waiting for approval', e.name, e.version; end if;
    if v_note is null then raise exception 'Say what needs correcting'; end if;
    update public.estimates set status = 'working', checked_by = null, checked_at = null, return_comment = v_note where id = e.id;
    perform app.notify_user(e.submitted_by, e.project_id, 'Estimate returned', e.name || ' v' || e.version || ': ' || v_note, 'estimate', e.id);
  elsif a = 'revise' then
    if e.status <> 'frozen' then raise exception 'Only the frozen version is revised'; end if;
    if exists (select 1 from public.estimates where project_id = e.project_id and name = e.name and status in ('working','checked','submitted')) then
      raise exception 'A revision of % is already in progress', e.name;
    end if;
    v_new := gen_random_uuid();
    insert into public.estimates (id, project_id, name, version, prior_id, currency, selling_margin_pct, assumptions, notes, created_by)
    values (v_new, e.project_id, e.name, (select max(version) + 1 from public.estimates where project_id = e.project_id and name = e.name),
            e.id, e.currency, e.selling_margin_pct, e.assumptions, v_note, auth.uid());
    perform app.est_copy(e.id, v_new);
    perform app.est_touch(v_new);
  elsif a = 'scenario' then
    v_name := coalesce(nullif(trim(p ->> 'name'), ''), e.name || ' — scenario');
    if exists (select 1 from public.estimates where project_id = e.project_id and name = v_name) then
      raise exception 'An estimate called "%" already exists — choose another name', v_name;
    end if;
    v_new := gen_random_uuid();
    insert into public.estimates (id, project_id, name, version, prior_id, is_scenario, currency, selling_margin_pct, assumptions, notes, created_by)
    values (v_new, e.project_id, v_name, 1, e.id, true, e.currency, e.selling_margin_pct, e.assumptions, v_note, auth.uid());
    perform app.est_copy(e.id, v_new);
    perform app.est_touch(v_new);
  elsif a = 'delete_item' then
    perform app.est_require_editable(e);
    delete from public.estimate_items where id = (p ->> 'item_id')::uuid and estimate_id = e.id;
    if not found then raise exception 'Item not found'; end if;
    perform app.est_touch(e.id);
  elsif a = 'delete' then
    if e.status in ('submitted','frozen','superseded') then raise exception 'A % version is kept as a record and cannot be deleted', e.status; end if;
    if exists (select 1 from public.estimates where prior_id = e.id) then raise exception 'Other versions were copied from this one; it is kept'; end if;
    delete from public.estimates where id = e.id;
    return app.op_done(p, 'estimate_action', jsonb_build_object('ok', true, 'id', e.id, 'deleted', true));
  else
    raise exception 'Unknown action %', coalesce(a, '(none)');
  end if;
  return app.op_done(p, 'estimate_action', jsonb_build_object('ok', true, 'id', coalesce(v_new, e.id),
    'status', (select status from public.estimates where id = coalesce(v_new, e.id))));
end $$;

-- estimate_summary { id } → header, totals, allowances and one row per item with its calculated unit rates,
-- frozen rates when frozen, and the link to the project BoQ / schedule (spec M10-F05).
create or replace function public.estimate_summary(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare e public.estimates; v_frozen boolean;
begin
  e := app.est_get((p ->> 'id')::uuid);
  v_frozen := e.status in ('frozen','superseded');
  return jsonb_build_object(
    'estimate', to_jsonb(e),
    'totals', case when v_frozen and e.totals is not null then e.totals else app.est_totals(e.id) end,
    'allowances', coalesce((select jsonb_agg(to_jsonb(a) order by (a.kind in ('profit','tax')), (a.kind = 'tax'), a.seq, a.kind)
                            from public.estimate_allowances a where a.estimate_id = e.id), '[]'::jsonb),
    'items', coalesce((select jsonb_agg(jsonb_build_object(
        'id', i.id, 'code', i.code, 'description', i.description, 'unit', i.unit, 'qty', i.qty, 'cost_code', i.cost_code,
        'selling_rate', i.selling_rate, 'sort', i.sort,
        'rates', case when v_frozen and i.frozen_rates is not null then i.frozen_rates
                      else jsonb_build_object('direct', c.direct, 'internal_cost', c.internal_cost, 'profit', c.profit, 'tax', c.tax,
                        'tender', c.tender, 'tender_incl_tax', c.tender_incl_tax, 'selling', c.selling, 'breakdown', c.breakdown) end,
        'incomplete', coalesce(c.incomplete, true), 'lines', coalesce(c.lines, 0),
        'in_project_boq', b.id is not null,
        'task_linked', exists (select 1 from public.task_boq_links l where l.boq_item_id = b.id and l.deleted_at is null))
      order by i.sort, i.code)
      from public.estimate_items i
      left join app.est_calc(e.id) c on c.item_id = i.id
      left join public.boq_items b on b.project_id = e.project_id and b.item_no = i.code and b.deleted_at is null
      where i.estimate_id = e.id), '[]'::jsonb));
end $$;

do $$
declare f text;
begin
  foreach f in array array['save_estimate','save_estimate_item','save_estimate_allowances','estimate_import','estimate_action','estimate_summary'] loop
    execute format('revoke execute on function public.%I(jsonb) from public', f);
    execute format('grant execute on function public.%I(jsonb) to authenticated', f);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Inbox (kind 'office'): submitted → managers (not the submitter); returned → the submitter.
-- ---------------------------------------------------------------------------
create or replace function app.est_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
declare v_role text;
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null or v_role in ('client','architect','consultant','supervisor') then return; end if;
  return query
  with mem as (
    select pm.project_id as pid from public.project_members pm where pm.user_id = p_user
    union select pj.id from public.projects pj where v_role = 'admin')
  select 'office'::text, 'estimate'::text, e.id, e.project_id, e.name || ' v' || e.version,
         'Approve and freeze the estimate ' || e.name || ' v' || e.version || ' as the cost baseline',
         e.status, e.submitted_by, e.submitted_at, false, array['open'],
         round((extract(epoch from now() - e.submitted_at) / 3600)::numeric, 1)
  from public.estimates e join mem on mem.pid = e.project_id
  where e.status = 'submitted' and v_role in ('manager','admin') and e.submitted_by is distinct from p_user
  union all
  select 'office', 'estimate', e.id, e.project_id, e.name || ' v' || e.version,
         'Correct the estimate ' || e.name || ' v' || e.version || ': ' || e.return_comment,
         e.status, e.submitted_by, e.updated_at, false, array['open'],
         round((extract(epoch from now() - e.updated_at) / 3600)::numeric, 1)
  from public.estimates e join mem on mem.pid = e.project_id
  where e.status = 'working' and e.return_comment is not null and e.submitted_by = p_user;
end $$;
revoke execute on function app.est_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.est_approvals_for') on conflict do nothing;

notify pgrst, 'reload schema';

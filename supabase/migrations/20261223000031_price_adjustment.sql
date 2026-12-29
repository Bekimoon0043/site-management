-- =============================================================================
-- Price adjustment (escalation) by formula, as in Ethiopian public contracts (PPA / ERA / MoUDC conditions):
--
--     Pn = a + Σ wᵢ · (Iᵢ,n / Iᵢ,0)          a = fixed (non-adjustable) part, a + Σ wᵢ = 1
--     adjustment for the period = W × (Pn − 1)
--
--   W     value of work executed in the certificate period (Σ (qty to date − previous qty) × rate of the IPC lines;
--         materials on site, earlier adjustments and dayworks are not adjusted)
--   Iᵢ,0  index of series i in the base month (usually 28 days before the bid deadline), or a base value typed
--         from the contract
--   Iᵢ,n  index of the valuation month (period end) minus the contract's lag; when it is not published yet the
--         latest earlier index is used and the result is marked provisional (to be corrected in a later IPC)
--   threshold  "excess" — only the part of (Pn − 1) beyond ±threshold % is paid; "full" — all of it once beyond
--
--  * price_index_series / price_index_values  monthly indices (CSA construction input indices, NBE, MoTL fuel
--    prices …) with their source; company-wide, entered by admin / manager / coordinator.
--  * pa_formulas / pa_formula_terms  the contract's formula per project (price data).
--  * public.calc_price_adjustment  computes the IPC's adjustment with the working shown (pa_detail) and, with
--    apply = true, writes the cumulative amount into client_ipcs.price_adjustment of a draft IPC.
-- Client accounts are excluded explicitly. Re-runnable.
-- =============================================================================

create table if not exists public.price_index_series (
  id          uuid primary key default gen_random_uuid(),
  code        text not null unique check (code ~ '^[A-Z0-9][A-Z0-9_.-]{0,31}$'),
  name        text not null,
  category    text not null default 'other'
                check (category in ('labour','cement','reinforcement','aggregate','fuel','bitumen','timber','equipment','general','other')),
  source      text not null default 'CSA',
  unit        text,
  notes       text,
  is_active   boolean not null default true,
  created_by  uuid references public.profiles (id),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table if not exists public.price_index_values (
  id          uuid primary key default gen_random_uuid(),
  series_id   uuid not null references public.price_index_series (id) on delete cascade,
  month       date not null check (extract(day from month) = 1),
  value       numeric(14,4) not null check (value > 0),
  source_ref  text,
  entered_by  uuid references public.profiles (id),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (series_id, month)
);

create table if not exists public.pa_formulas (
  project_id     uuid primary key references public.projects (id) on delete cascade,
  fixed_part     numeric(6,4) not null check (fixed_part between 0 and 1),
  base_month     date not null check (extract(day from base_month) = 1),
  lag_months     int not null default 0 check (lag_months between 0 and 6),
  threshold_pct  numeric(5,2) not null default 0 check (threshold_pct between 0 and 100),
  threshold_mode text not null default 'excess' check (threshold_mode in ('excess','full')),
  notes          text,
  updated_by     uuid references public.profiles (id),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create table if not exists public.pa_formula_terms (
  id          uuid primary key default gen_random_uuid(),
  project_id  uuid not null references public.pa_formulas (project_id) on delete cascade,
  series_id   uuid not null references public.price_index_series (id),
  weight      numeric(6,4) not null check (weight > 0 and weight <= 1),
  base_value  numeric(14,4) check (base_value > 0),
  updated_at  timestamptz not null default now(),
  unique (project_id, series_id)
);

alter table public.client_ipcs add column if not exists pa_detail jsonb;

do $$
declare t text;
begin
  foreach t in array array['price_index_series','price_index_values','pa_formulas','pa_formula_terms'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop trigger if exists touch_updated_at on public.%I', t);
    execute format('create trigger touch_updated_at before update on public.%I for each row execute function app.touch_updated_at()', t);
  end loop;
  foreach t in array array['price_index_values','pa_formulas'] loop
    execute format('drop trigger if exists audit on public.%I', t);
    execute format('create trigger audit after insert or update or delete on public.%I for each row execute function app.audit()', t);
  end loop;
end $$;

drop policy if exists pis_read on public.price_index_series;
create policy pis_read on public.price_index_series for select to authenticated
  using (app.is_active_user() and app.my_role()::text <> 'client');
drop policy if exists piv_read on public.price_index_values;
create policy piv_read on public.price_index_values for select to authenticated
  using (app.is_active_user() and app.my_role()::text <> 'client');
drop policy if exists paf_read on public.pa_formulas;
create policy paf_read on public.pa_formulas for select to authenticated
  using (app.is_member(project_id) and app.can_see_prices() and app.my_role()::text <> 'client');
drop policy if exists pat_read on public.pa_formula_terms;
create policy pat_read on public.pa_formula_terms for select to authenticated
  using (app.is_member(project_id) and app.can_see_prices() and app.my_role()::text <> 'client');

insert into public.price_index_series (code, name, category, source) values
  ('ET-LABOUR', 'Construction labour (wages)', 'labour', 'CSA'),
  ('ET-CEMENT', 'Cement (OPC / PPC)', 'cement', 'CSA'),
  ('ET-REBAR', 'Reinforcement steel', 'reinforcement', 'CSA'),
  ('ET-AGGREGATE', 'Sand and aggregate', 'aggregate', 'CSA'),
  ('ET-FUEL', 'Diesel fuel', 'fuel', 'MoTL / EPSE'),
  ('ET-TIMBER', 'Timber and formwork', 'timber', 'CSA'),
  ('ET-BITUMEN', 'Bitumen', 'bitumen', 'CSA'),
  ('ET-GENERAL', 'General construction input price index', 'general', 'CSA')
on conflict (code) do nothing;

-- ---------------------------------------------------------------------------
-- indices & formula
-- ---------------------------------------------------------------------------
-- {id?, code, name, category?, source?, unit?, notes?, is_active?}
create or replace function public.save_price_index_series(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid());
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_role_txt('coordinator', 'manager', 'admin');
  if nullif(trim(p ->> 'code'), '') is null or nullif(trim(p ->> 'name'), '') is null then raise exception 'Enter the code and the name'; end if;
  insert into public.price_index_series (id, code, name, category, source, unit, notes, is_active, created_by)
  values (v_id, upper(trim(p ->> 'code')), trim(p ->> 'name'), coalesce(nullif(p ->> 'category', ''), 'other'),
          coalesce(nullif(trim(p ->> 'source'), ''), 'CSA'), nullif(p ->> 'unit', ''), nullif(p ->> 'notes', ''),
          coalesce((p ->> 'is_active')::boolean, true), auth.uid())
  on conflict (id) do update set code = excluded.code, name = excluded.name, category = excluded.category, source = excluded.source,
    unit = excluded.unit, notes = excluded.notes, is_active = excluded.is_active;
  return app.op_done(p, 'save_price_index_series', jsonb_build_object('ok', true, 'id', v_id));
end $$;

-- {series_id, values: [{month, value | null (admin: delete), source_ref?}]}
create or replace function public.save_price_index_values(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_series uuid := (p ->> 'series_id')::uuid; x record; n int := 0; m date;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_role_txt('coordinator', 'manager', 'admin');
  if not exists (select 1 from public.price_index_series where id = v_series) then raise exception 'Index series not found'; end if;
  for x in select * from jsonb_to_recordset(coalesce(p -> 'values', '[]'::jsonb)) as y(month date, value numeric, source_ref text) loop
    if x.month is null then raise exception 'Every value needs its month'; end if;
    m := date_trunc('month', x.month)::date;
    if m > date_trunc('month', app.eat_date(now()))::date then raise exception 'Index for % is in the future', to_char(m, 'FMMonth YYYY'); end if;
    if x.value is null then
      perform app.require_role_txt('admin');
      delete from public.price_index_values where series_id = v_series and month = m;
    else
      if x.value <= 0 then raise exception 'Index values must be positive'; end if;
      insert into public.price_index_values (series_id, month, value, source_ref, entered_by)
      values (v_series, m, x.value, nullif(trim(x.source_ref), ''), auth.uid())
      on conflict (series_id, month) do update set value = excluded.value,
        source_ref = coalesce(excluded.source_ref, public.price_index_values.source_ref), entered_by = auth.uid();
    end if;
    n := n + 1;
  end loop;
  return app.op_done(p, 'save_price_index_values', jsonb_build_object('ok', true, 'saved', n));
end $$;

-- {project_id, fixed_part, base_month, lag_months?, threshold_pct?, threshold_mode?, notes?, terms: [{series_id, weight, base_value?}]}
create or replace function public.save_pa_formula(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_project uuid := (p ->> 'project_id')::uuid; v_base date; v_sum numeric; x record;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.billing_guard(v_project, 'coordinator', 'manager', 'admin');
  v_base := date_trunc('month', (p ->> 'base_month')::date)::date;
  if v_base is null then raise exception 'Enter the base month (usually 28 days before the bid deadline)'; end if;
  if jsonb_array_length(coalesce(p -> 'terms', '[]'::jsonb)) = 0 then raise exception 'Add at least one indexed part (labour, cement, steel …)'; end if;
  select coalesce((p ->> 'fixed_part')::numeric, 0) + coalesce(sum(y.weight), 0) into v_sum
    from jsonb_to_recordset(p -> 'terms') as y(series_id uuid, weight numeric);
  if abs(v_sum - 1) > 0.0001 then raise exception 'The fixed part and the weights must add up to 1 (now %)', round(v_sum, 4); end if;
  insert into public.pa_formulas (project_id, fixed_part, base_month, lag_months, threshold_pct, threshold_mode, notes, updated_by)
  values (v_project, (p ->> 'fixed_part')::numeric, v_base, coalesce((p ->> 'lag_months')::int, 0), coalesce((p ->> 'threshold_pct')::numeric, 0),
          coalesce(nullif(p ->> 'threshold_mode', ''), 'excess'), nullif(p ->> 'notes', ''), auth.uid())
  on conflict (project_id) do update set fixed_part = excluded.fixed_part, base_month = excluded.base_month, lag_months = excluded.lag_months,
    threshold_pct = excluded.threshold_pct, threshold_mode = excluded.threshold_mode, notes = excluded.notes, updated_by = auth.uid();
  delete from public.pa_formula_terms where project_id = v_project;
  for x in select * from jsonb_to_recordset(p -> 'terms') as y(series_id uuid, weight numeric, base_value numeric) loop
    if not exists (select 1 from public.price_index_series where id = x.series_id) then raise exception 'Index series not found'; end if;
    if x.base_value is null and not exists (select 1 from public.price_index_values v where v.series_id = x.series_id and v.month = v_base) then
      raise exception 'No % index for the base month % — enter it on the indices page or type the base value',
        (select code from public.price_index_series where id = x.series_id), to_char(v_base, 'FMMonth YYYY');
    end if;
    insert into public.pa_formula_terms (project_id, series_id, weight, base_value) values (v_project, x.series_id, x.weight, x.base_value);
  end loop;
  return app.op_done(p, 'save_pa_formula', jsonb_build_object('ok', true));
end $$;

-- ---------------------------------------------------------------------------
-- calculation
-- ---------------------------------------------------------------------------
create or replace function app.pa_compute(p_ipc uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  i public.client_ipcs; f public.pa_formulas; t record; v_w numeric; v_n date; v_base numeric; v_cur numeric; v_cur_month date;
  v_p numeric; v_terms jsonb := '[]'; v_prov boolean := false; v_factor numeric; v_applied numeric; v_this numeric; v_prev numeric := 0;
  v_th numeric;
begin
  select * into i from public.client_ipcs where id = p_ipc;
  if not found then raise exception 'IPC not found'; end if;
  select * into f from public.pa_formulas where project_id = i.project_id;
  if not found then raise exception 'Set up the price adjustment formula first (Client billing › Contract terms)'; end if;
  select coalesce(sum(round(l.cum_qty * l.rate, 2)), 0) - coalesce(sum(round(l.prev_qty * l.rate, 2)), 0) into v_w
    from public.client_ipc_lines l where l.ipc_id = p_ipc;
  v_n := (date_trunc('month', i.period_to) - make_interval(months => f.lag_months))::date;
  v_p := f.fixed_part;
  for t in select ft.*, s.code, s.name from public.pa_formula_terms ft join public.price_index_series s on s.id = ft.series_id
           where ft.project_id = i.project_id order by ft.weight desc, s.code loop
    v_base := coalesce(t.base_value, (select v.value from public.price_index_values v where v.series_id = t.series_id and v.month = f.base_month));
    if v_base is null then raise exception 'No % index for the base month %', t.code, to_char(f.base_month, 'FMMonth YYYY'); end if;
    select v.value, v.month into v_cur, v_cur_month from public.price_index_values v
     where v.series_id = t.series_id and v.month <= v_n order by v.month desc limit 1;
    if v_cur is null then raise exception 'No % index up to %', t.code, to_char(v_n, 'FMMonth YYYY'); end if;
    if v_cur_month < v_n then v_prov := true; end if;
    v_p := v_p + t.weight * v_cur / v_base;
    v_terms := v_terms || jsonb_build_object('code', t.code, 'name', t.name, 'weight', t.weight, 'base_value', v_base,
      'base_month', f.base_month, 'base_typed', t.base_value is not null, 'current_value', v_cur, 'current_month', v_cur_month,
      'provisional', v_cur_month < v_n, 'ratio', round(v_cur / v_base, 6), 'contribution', round(t.weight * v_cur / v_base, 6));
  end loop;
  if jsonb_array_length(v_terms) = 0 then raise exception 'The formula has no indexed parts'; end if;
  v_factor := round(v_p - 1, 6);
  v_th := f.threshold_pct / 100;
  v_applied := case when abs(v_factor) <= v_th then 0
                    when f.threshold_mode = 'excess' then sign(v_factor) * (abs(v_factor) - v_th)
                    else v_factor end;
  v_this := round(v_w * v_applied, 2);
  select coalesce(coalesce(x.certified_price_adjustment, x.price_adjustment), 0) into v_prev from public.client_ipcs x
   where x.project_id = i.project_id and x.ipc_no < i.ipc_no and x.status <> 'cancelled' order by x.ipc_no desc limit 1;
  return jsonb_build_object('ipc_id', i.id, 'ipc_no', i.ipc_no, 'period_to', i.period_to, 'valuation_month', v_n,
    'lag_months', f.lag_months, 'fixed_part', f.fixed_part, 'base_month', f.base_month, 'terms', v_terms,
    'pn', round(v_p, 6), 'factor', v_factor, 'threshold_pct', f.threshold_pct, 'threshold_mode', f.threshold_mode,
    'factor_applied', round(v_applied, 6), 'work_value', v_w, 'adjustment_this', v_this,
    'previous_cumulative', coalesce(v_prev, 0), 'cumulative', coalesce(v_prev, 0) + v_this,
    'provisional', v_prov, 'computed_at', now());
end $$;
revoke execute on function app.pa_compute(uuid) from public;

-- {ipc_id, apply?: bool} → the working; apply writes the cumulative amount into a draft IPC and recalculates it.
create or replace function public.calc_price_adjustment(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); i public.client_ipcs; d jsonb;
begin
  if v_seen is not null then return v_seen; end if;
  select * into i from public.client_ipcs where id = (p ->> 'ipc_id')::uuid;
  if not found then raise exception 'IPC not found'; end if;
  perform app.billing_guard(i.project_id, 'office_engineer', 'coordinator', 'manager', 'admin');
  d := app.pa_compute(i.id);
  if coalesce((p ->> 'apply')::boolean, false) then
    if i.status <> 'draft' then raise exception 'IPC % is % — return it to draft to change the price adjustment', i.ipc_no, i.status; end if;
    update public.client_ipcs set price_adjustment = (d ->> 'cumulative')::numeric, pa_detail = d where id = i.id;
    update public.client_ipcs set claimed = app.ipc_totals(i.id, 'claimed') where id = i.id;
  end if;
  return app.op_done(p, 'calc_price_adjustment', d);
end $$;

-- =============================================================================
-- Plant & equipment (spec M18): extends the register and daily log of 20261105000030_site_ops.sql.
--
-- * plant_items           + asset tag, specification, service interval (hours / days), last service, fuel norm (l/h)
--                           and a 'service_hold' status (unavailable until a documented service release).
-- * plant_logs            + task_id (the schedule activity the hours went to). Logs in a posted cost period are frozen.
-- * plant_rates           internal hourly rate of OWN machines (price data).
-- * plant_hire_agreements hire terms of HIRED machines: rate per hour / day / week / month, minimum hours per day,
--                           whether idle and breakdown time is chargeable, mobilisation / demobilisation (price data).
-- * plant_hire_invoices   the hirer's invoice / statement matched against the logged hours under the agreement.
--                           A difference above 0.5 % is routed for review (approvals inbox); silence never accepts it.
-- * plant_fuel_issues     fuel given to a machine (litres, meter reading). Litres per worked hour is compared to the
--                           machine's norm; fuel with zero worked hours is flagged for review.
-- * plant_fuel_prices     price per litre by date (price data).
-- * plant_bookings        machine reserved for days and a task. Conflicts (another booking, under repair, service
--                           hold, service overdue, off hire) are refused before the booking is confirmed.
-- * plant_maintenance     services and repairs. A done service resets the service counter; releasing a service hold
--                           needs a release note.
-- * plant_cost_postings   period posting of plant cost to cost control / EVM as cost_entries (category 'equipment',
--                           source 'plant'): own machines rate × worked hours, hire = accepted invoice amount spread
--                           over the tasks by worked hours, fuel = litres × price. Overlapping periods are refused and a
--                           posting is reversed by negative mirror rows, so nothing is counted twice.
--
-- External roles (architect, consultant, supervisor, client) are not project members (app.is_member) and see none of
-- this; price tables are readable only by price roles and finance. Re-runnable.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Register and log extensions
-- ---------------------------------------------------------------------------
alter table public.plant_items add column if not exists asset_tag text;
alter table public.plant_items add column if not exists specification text;
alter table public.plant_items add column if not exists service_interval_hours numeric(10,1) check (service_interval_hours is null or service_interval_hours > 0);
alter table public.plant_items add column if not exists service_interval_days int check (service_interval_days is null or service_interval_days > 0);
alter table public.plant_items add column if not exists last_service_meter numeric(12,1);
alter table public.plant_items add column if not exists last_service_date date;
alter table public.plant_items add column if not exists fuel_norm_lph numeric(8,2) check (fuel_norm_lph is null or fuel_norm_lph > 0);
alter table public.plant_items add column if not exists hold_reason text;

do $$
declare c text;
begin
  for c in select conname from pg_constraint where conrelid = 'public.plant_items'::regclass and contype = 'c'
             and pg_get_constraintdef(oid) like '%under_repair%' and pg_get_constraintdef(oid) not like '%service_hold%' loop
    execute format('alter table public.plant_items drop constraint %I', c);
  end loop;
  if not exists (select 1 from pg_constraint where conrelid = 'public.plant_items'::regclass and conname = 'plant_items_status_chk') then
    alter table public.plant_items add constraint plant_items_status_chk check (status in ('active','under_repair','service_hold','off_hire'));
  end if;
end $$;

alter table public.plant_logs add column if not exists task_id uuid references public.schedule_tasks (id);

-- cost_entries.source gains 'plant' (keeps whatever values other modules added).
do $$
declare c record; v_vals text[];
begin
  for c in select conname, pg_get_constraintdef(oid) def from pg_constraint
           where conrelid = 'public.cost_entries'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%source%'
             and pg_get_constraintdef(oid) like '%payroll%' loop
    if c.def like '%''plant''%' then continue; end if;
    select array_agg(m[1]) into v_vals from regexp_matches(c.def, '''([a-z_]+)''', 'g') m;
    execute format('alter table public.cost_entries drop constraint %I', c.conname);
    execute format('alter table public.cost_entries add constraint %I check (source = any (%L::text[]))', c.conname,
      array_append(v_vals, 'plant'));
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- New tables
-- ---------------------------------------------------------------------------
create table if not exists public.plant_rates (
  id            uuid primary key default gen_random_uuid(),
  project_id    uuid not null references public.projects (id),
  plant_id      uuid not null references public.plant_items (id),
  rate_per_hour numeric(14,2) not null check (rate_per_hour >= 0),
  valid_from    date not null,
  note          text,
  created_by    uuid references public.profiles (id) default auth.uid(),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (plant_id, valid_from)
);

create table if not exists public.plant_hire_agreements (
  id                   uuid primary key,
  project_id           uuid not null references public.projects (id),
  plant_id             uuid not null references public.plant_items (id),
  supplier_id          uuid references public.suppliers (id),
  supplier_name        text,
  reference            text,
  rate_basis           text not null check (rate_basis in ('hour','day','week','month')),
  rate                 numeric(14,2) not null check (rate >= 0),
  min_hours_per_day    numeric(4,1) not null default 0 check (min_hours_per_day between 0 and 24),
  idle_chargeable      boolean not null default true,
  breakdown_chargeable boolean not null default false,
  mob_charge           numeric(14,2) not null default 0 check (mob_charge >= 0),
  demob_charge         numeric(14,2) not null default 0 check (demob_charge >= 0),
  start_date           date not null,
  end_date             date,
  terms                text,
  status               text not null default 'active' check (status in ('active','ended')),
  created_by           uuid references public.profiles (id),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  check (end_date is null or end_date >= start_date)
);
create unique index if not exists plant_hire_one_active on public.plant_hire_agreements (plant_id) where status = 'active';

create table if not exists public.plant_cost_postings (
  id           uuid primary key,
  project_id   uuid not null references public.projects (id),
  number       text not null unique,
  period_from  date not null,
  period_to    date not null,
  owned_amount numeric(18,2) not null default 0,
  hire_amount  numeric(18,2) not null default 0,
  fuel_amount  numeric(18,2) not null default 0,
  total        numeric(18,2) not null default 0,
  line_count   int not null default 0,
  status       text not null default 'posted' check (status in ('posted','reversed')),
  posted_by    uuid references public.profiles (id),
  posted_at    timestamptz not null default now(),
  reversed_by  uuid references public.profiles (id),
  reversed_at  timestamptz,
  reverse_reason text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check (period_to >= period_from)
);

create table if not exists public.plant_hire_invoices (
  id              uuid primary key,
  project_id      uuid not null references public.projects (id),
  agreement_id    uuid not null references public.plant_hire_agreements (id),
  plant_id        uuid not null references public.plant_items (id),
  invoice_no      text not null,
  invoice_date    date,
  period_from     date not null,
  period_to       date not null,
  billed_qty      numeric(12,2),
  billed_amount   numeric(18,2) not null check (billed_amount >= 0),
  includes_mob    boolean not null default false,
  includes_demob  boolean not null default false,
  expected_qty    numeric(12,2) not null default 0,
  expected_amount numeric(18,2) not null default 0,
  difference      numeric(18,2) not null default 0,
  calc            jsonb not null default '{}'::jsonb,
  status          text not null default 'query' check (status in ('matched','query','accepted','disputed')),
  review_note     text,
  entered_by      uuid references public.profiles (id),
  reviewed_by     uuid references public.profiles (id),
  reviewed_at     timestamptz,
  posting_id      uuid references public.plant_cost_postings (id),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (agreement_id, invoice_no),
  check (period_to >= period_from)
);

create table if not exists public.plant_fuel_issues (
  id            uuid primary key,
  project_id    uuid not null references public.projects (id),
  plant_id      uuid not null references public.plant_items (id),
  issue_date    date not null,
  litres        numeric(8,1) not null check (litres > 0),
  meter_reading numeric(12,1),
  note          text,
  issued_by     uuid references public.profiles (id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists plant_fuel_issues_plant_idx on public.plant_fuel_issues (plant_id, issue_date);

create table if not exists public.plant_fuel_prices (
  id              uuid primary key default gen_random_uuid(),
  project_id      uuid not null references public.projects (id),
  valid_from      date not null,
  price_per_litre numeric(10,2) not null check (price_per_litre >= 0),
  created_by      uuid references public.profiles (id) default auth.uid(),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (project_id, valid_from)
);

create table if not exists public.plant_bookings (
  id            uuid primary key,
  project_id    uuid not null references public.projects (id),
  plant_id      uuid not null references public.plant_items (id),
  date_from     date not null,
  date_to       date not null,
  task_id       uuid references public.schedule_tasks (id),
  operator_name text,
  purpose       text,
  status        text not null default 'booked' check (status in ('booked','cancelled')),
  booked_by     uuid references public.profiles (id),
  cancelled_by  uuid references public.profiles (id),
  cancel_reason text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  check (date_to >= date_from)
);
create index if not exists plant_bookings_plant_idx on public.plant_bookings (plant_id, date_from, date_to) where status = 'booked';

create table if not exists public.plant_maintenance (
  id            uuid primary key,
  project_id    uuid not null references public.projects (id),
  plant_id      uuid not null references public.plant_items (id),
  number        text not null,
  kind          text not null check (kind in ('service','repair')),
  status        text not null default 'open' check (status in ('open','done')),
  reported_on   date not null,
  done_on       date,
  meter_reading numeric(12,1),
  description   text not null,
  work_done     text,
  release_note  text,
  released_hold boolean not null default false,
  reported_by   uuid references public.profiles (id),
  done_by       uuid references public.profiles (id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (project_id, number)
);
create index if not exists plant_maintenance_plant_idx on public.plant_maintenance (plant_id, status);

do $$
declare t text;
begin
  foreach t in array array['plant_rates','plant_hire_agreements','plant_cost_postings','plant_hire_invoices','plant_fuel_issues',
                           'plant_fuel_prices','plant_bookings','plant_maintenance'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop trigger if exists touch_updated_at on public.%I', t);
    execute format('create trigger touch_updated_at before update on public.%I for each row execute function app.touch_updated_at()', t);
    execute format('drop trigger if exists audit on public.%I', t);
    execute format('create trigger audit after insert or update or delete on public.%I for each row execute function app.audit()', t);
    execute format('drop policy if exists member_read on public.%I', t);
    execute format('drop policy if exists price_read on public.%I', t);
    if t in ('plant_fuel_issues','plant_bookings','plant_maintenance') then
      execute format('create policy member_read on public.%I for select to authenticated using (app.is_member(project_id))', t);
    else
      execute format('create policy price_read on public.%I for select to authenticated using (app.is_member(project_id) and (app.can_see_prices() or app.has_role_txt(''finance'')))', t);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create or replace function app.plant_price_guard(p_project uuid) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  perform app.require_member(p_project);
  perform app.require_role_txt('coordinator', 'manager', 'finance', 'admin');
end $$;
revoke execute on function app.plant_price_guard(uuid) from public;

-- Posting that covers a day (own hours / fuel), if any.
create or replace function app.plant_posted_for(p_project uuid, p_date date) returns text
language sql stable security definer set search_path = public as $$
  select number from public.plant_cost_postings
  where project_id = p_project and status = 'posted' and p_date between period_from and period_to limit 1
$$;
revoke execute on function app.plant_posted_for(uuid, date) from public;

-- Litres per day: fuel issues of that day when there are any, otherwise the litres typed in the daily log.
create or replace function app.plant_day_fuel(p_project uuid, p_from date, p_to date)
returns table (plant_id uuid, d date, litres numeric, hours_worked numeric, task_id uuid)
language sql stable security definer set search_path = public as $$
  with days as (
    select l.plant_id, l.log_date d from public.plant_logs l where l.project_id = p_project and l.log_date between p_from and p_to
    union
    select f.plant_id, f.issue_date from public.plant_fuel_issues f where f.project_id = p_project and f.issue_date between p_from and p_to)
  select dd.plant_id, dd.d,
         coalesce((select sum(f.litres) from public.plant_fuel_issues f where f.plant_id = dd.plant_id and f.issue_date = dd.d), l.fuel_litres, 0),
         coalesce(l.hours_worked, 0), l.task_id
  from days dd left join public.plant_logs l on l.plant_id = dd.plant_id and l.log_date = dd.d
$$;
revoke execute on function app.plant_day_fuel(uuid, date, date) from public;

-- Service due state of a machine.
create or replace function public.plant_service_status(p_project uuid)
returns table (plant_id uuid, code text, name text, status text, last_meter numeric, last_service_meter numeric, last_service_date date,
               next_due_meter numeric, next_due_date date, hours_to_due numeric, days_to_due int, state text, open_repairs int)
language sql stable security definer set search_path = public as $$
  select x.id, x.code, x.name, x.status, x.last_meter, x.last_service_meter, x.last_service_date,
         nd.m, nd.dt,
         case when nd.m is not null then round(nd.m - coalesce(x.last_meter, 0), 1) end,
         case when nd.dt is not null then (nd.dt - app.local_date(now()))::int end,
         case
           when x.service_interval_hours is null and x.service_interval_days is null then 'no_plan'
           when (nd.m is not null and coalesce(x.last_meter, 0) >= nd.m) or (nd.dt is not null and nd.dt <= app.local_date(now())) then 'overdue'
           when (nd.m is not null and nd.m - coalesce(x.last_meter, 0) <= greatest(0.1 * x.service_interval_hours, 10))
             or (nd.dt is not null and nd.dt - app.local_date(now()) <= 7) then 'due_soon'
           else 'ok' end,
         (select count(*)::int from public.plant_maintenance m where m.plant_id = x.id and m.kind = 'repair' and m.status = 'open')
  from public.plant_items x
  cross join lateral (select
      case when x.service_interval_hours is not null then coalesce(x.last_service_meter, 0) + x.service_interval_hours end as m,
      case when x.service_interval_days is not null then coalesce(x.last_service_date, x.on_site_from, x.created_at::date) + x.service_interval_days end as dt) nd
  where x.project_id = p_project and app.is_member(p_project)
  order by x.code
$$;
revoke execute on function public.plant_service_status(uuid) from public;
grant execute on function public.plant_service_status(uuid) to authenticated;

create or replace function app.plant_service_overdue(p_plant uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select s.state = 'overdue' from public.plant_items x, lateral public.plant_service_status(x.project_id) s
                   where x.id = p_plant and s.plant_id = p_plant), false)
$$;
revoke execute on function app.plant_service_overdue(uuid) from public;

-- Fuel review: litres per worked hour by machine and day, flagged against the norm (+25 %) or zero hours.
create or replace function public.plant_fuel_review(p_project uuid, p_from date, p_to date)
returns table (plant_id uuid, code text, name text, d date, litres numeric, hours_worked numeric, litres_per_hour numeric,
               norm_lph numeric, flag text)
language sql stable security definer set search_path = public as $$
  select x.id, x.code, x.name, f.d, f.litres, f.hours_worked,
         case when f.hours_worked > 0 then round(f.litres / f.hours_worked, 2) end,
         x.fuel_norm_lph,
         case when f.litres > 0 and f.hours_worked = 0 then 'zero_hours'
              when x.fuel_norm_lph is not null and f.hours_worked > 0 and f.litres / f.hours_worked > x.fuel_norm_lph * 1.25 then 'over_norm'
         end
  from app.plant_day_fuel(p_project, p_from, p_to) f
  join public.plant_items x on x.id = f.plant_id
  where app.is_member(p_project) and f.litres > 0
  order by f.d desc, x.code
$$;
revoke execute on function public.plant_fuel_review(uuid, date, date) from public;
grant execute on function public.plant_fuel_review(uuid, date, date) to authenticated;

-- Expected hire charge for an agreement over a period, from the daily logs.
create or replace function app.plant_hire_expected(p_agreement uuid, p_from date, p_to date, p_mob boolean, p_demob boolean)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  a public.plant_hire_agreements; v_from date; v_to date; v_qty numeric := 0; v_amount numeric := 0;
  v_days int := 0; v_down_days int := 0; v_hours numeric := 0; v_cal int;
begin
  select * into a from public.plant_hire_agreements where id = p_agreement;
  if not found then raise exception 'Hire agreement not found'; end if;
  v_from := greatest(p_from, a.start_date); v_to := least(p_to, coalesce(a.end_date, p_to));
  if v_to >= v_from then
    select count(*) filter (where l.hours_worked + case when a.idle_chargeable then l.hours_idle else 0 end
                                  + case when a.breakdown_chargeable then l.hours_breakdown else 0 end > 0
                                  or (a.idle_chargeable and l.status = 'idle')),
           count(*) filter (where not a.breakdown_chargeable and l.status = 'breakdown' and l.hours_worked = 0),
           coalesce(sum(greatest(l.hours_worked + case when a.idle_chargeable then l.hours_idle else 0 end
                                 + case when a.breakdown_chargeable then l.hours_breakdown else 0 end,
                                 case when l.status = 'breakdown' and not a.breakdown_chargeable and l.hours_worked = 0 then 0 else a.min_hours_per_day end)), 0)
      into v_days, v_down_days, v_hours
    from public.plant_logs l where l.plant_id = a.plant_id and l.log_date between v_from and v_to;
    v_cal := v_to - v_from + 1;
    if a.rate_basis = 'hour' then v_qty := v_hours;
    elsif a.rate_basis = 'day' then v_qty := v_days;
    elsif a.rate_basis = 'week' then v_qty := round((v_cal - v_down_days)::numeric / 7, 2);
    else v_qty := round((v_cal - v_down_days)::numeric / 30, 2);
    end if;
    v_amount := v_qty * a.rate;
  end if;
  v_amount := v_amount + case when p_mob then a.mob_charge else 0 end + case when p_demob then a.demob_charge else 0 end;
  return jsonb_build_object('qty', round(v_qty, 2), 'amount', round(v_amount, 2), 'basis', a.rate_basis, 'rate', a.rate,
    'chargeable_hours', round(v_hours, 1), 'days_charged', v_days, 'breakdown_days_excluded', v_down_days,
    'mob', case when p_mob then a.mob_charge else 0 end, 'demob', case when p_demob then a.demob_charge else 0 end,
    'from', v_from, 'to', v_to);
end $$;
revoke execute on function app.plant_hire_expected(uuid, date, date, boolean, boolean) from public;

-- ---------------------------------------------------------------------------
-- Guards (triggers)
-- ---------------------------------------------------------------------------
-- A service hold is only lifted by a documented service release (plant_maintenance), not by a log or an edit.
create or replace function app.plant_hold_guard() returns trigger
language plpgsql as $$
begin
  if old.status = 'service_hold' and new.status is distinct from 'service_hold'
     and coalesce(current_setting('app.plant_release', true), '') <> 'on' then
    new.status := 'service_hold';
  end if;
  return new;
end $$;
drop trigger if exists plant_hold_guard on public.plant_items;
create trigger plant_hold_guard before update of status on public.plant_items for each row execute function app.plant_hold_guard();

-- Logs: no work hours on a machine under service hold; nothing cost-relevant may change in a posted period.
create or replace function app.plant_log_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_no text; v_status text;
begin
  if tg_op in ('INSERT','UPDATE') then
    select status into v_status from public.plant_items where id = new.plant_id;
    if v_status = 'service_hold' and new.hours_worked > 0 and new.log_date >= app.local_date(now()) - 1
       and (tg_op = 'INSERT' or new.hours_worked is distinct from old.hours_worked) then
      raise exception 'This machine is on service hold — record the service release before it works again';
    end if;
  end if;
  if tg_op = 'UPDATE' then
    if (new.hours_worked, new.hours_idle, new.hours_breakdown, new.fuel_litres, new.task_id, new.log_date, new.status)
       is not distinct from (old.hours_worked, old.hours_idle, old.hours_breakdown, old.fuel_litres, old.task_id, old.log_date, old.status) then
      return new;
    end if;
    v_no := coalesce(app.plant_posted_for(old.project_id, old.log_date), app.plant_posted_for(new.project_id, new.log_date));
  elsif tg_op = 'INSERT' then
    v_no := app.plant_posted_for(new.project_id, new.log_date);
  else
    v_no := app.plant_posted_for(old.project_id, old.log_date);
  end if;
  if v_no is not null then
    raise exception 'Plant costs for this day are posted (%) — reverse that posting first', v_no;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
drop trigger if exists plant_log_guard on public.plant_logs;
create trigger plant_log_guard before insert or update or delete on public.plant_logs for each row execute function app.plant_log_guard();

-- Service due notification when a log takes the meter past the next service.
create or replace function app.plant_log_service_alert() returns trigger
language plpgsql security definer set search_path = public as $$
declare x public.plant_items; v_due numeric;
begin
  select * into x from public.plant_items where id = new.plant_id;
  if x.service_interval_hours is null then return new; end if;
  v_due := coalesce(x.last_service_meter, 0) + x.service_interval_hours;
  if coalesce(new.meter_end, new.meter_start) >= v_due
     and (tg_op = 'INSERT' or coalesce(old.meter_end, old.meter_start, 0) < v_due) then
    perform app.notify_roles_txt(x.project_id, '{site_engineer,coordinator}', x.code || ' ' || x.name || ' is due for service',
      'Meter ' || coalesce(new.meter_end, new.meter_start) || ' — service was due at ' || v_due || '. It cannot be booked until serviced.',
      'plant_item', x.id);
  end if;
  return new;
end $$;
drop trigger if exists plant_log_service_alert on public.plant_logs;
create trigger plant_log_service_alert after insert or update of meter_end, meter_start on public.plant_logs
  for each row execute function app.plant_log_service_alert();

-- Fuel issues in a posted period are frozen too.
create or replace function app.plant_fuel_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_no text;
begin
  v_no := app.plant_posted_for(coalesce(new.project_id, old.project_id), case when tg_op = 'DELETE' then old.issue_date else new.issue_date end);
  if v_no is null and tg_op = 'UPDATE' then v_no := app.plant_posted_for(old.project_id, old.issue_date); end if;
  if v_no is not null then raise exception 'Plant costs for this day are posted (%) — reverse that posting first', v_no; end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
drop trigger if exists plant_fuel_guard on public.plant_fuel_issues;
create trigger plant_fuel_guard before insert or update or delete on public.plant_fuel_issues for each row execute function app.plant_fuel_guard();

-- ---------------------------------------------------------------------------
-- RPCs: register details, daily log task, rates, hire
-- ---------------------------------------------------------------------------
-- {plant_id, asset_tag?, specification?, service_interval_hours?, service_interval_days?, last_service_meter?, last_service_date?, fuel_norm_lph?}
create or replace function public.set_plant_details(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); x public.plant_items;
begin
  if v_seen is not null then return v_seen; end if;
  select * into x from public.plant_items where id = (p ->> 'plant_id')::uuid;
  if not found then raise exception 'Plant not found'; end if;
  perform app.site_guard(x.project_id, 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  update public.plant_items set
    asset_tag = nullif(trim(p ->> 'asset_tag'), ''), specification = nullif(trim(p ->> 'specification'), ''),
    service_interval_hours = nullif(p ->> 'service_interval_hours', '')::numeric, service_interval_days = nullif(p ->> 'service_interval_days', '')::int,
    last_service_meter = coalesce(nullif(p ->> 'last_service_meter', '')::numeric, last_service_meter),
    last_service_date = coalesce(nullif(p ->> 'last_service_date', '')::date, last_service_date),
    fuel_norm_lph = nullif(p ->> 'fuel_norm_lph', '')::numeric
  where id = x.id;
  return app.op_done(p, 'set_plant_details', jsonb_build_object('ok', true, 'id', x.id));
end $$;

-- {log_id, task_id|null}: which schedule activity the machine's hours went to.
create or replace function public.set_plant_log_task(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); l public.plant_logs; v_task uuid := nullif(p ->> 'task_id', '')::uuid;
begin
  if v_seen is not null then return v_seen; end if;
  select * into l from public.plant_logs where id = (p ->> 'log_id')::uuid;
  if not found then raise exception 'Plant log not found'; end if;
  perform app.site_guard(l.project_id, 'site_engineer', 'store_keeper', 'office_engineer', 'coordinator', 'manager', 'admin');
  if v_task is not null and not exists (select 1 from public.schedule_tasks t join public.schedules s on s.id = t.schedule_id
                                        where t.id = v_task and s.project_id = l.project_id) then
    raise exception 'That activity is not in this project''s schedule';
  end if;
  update public.plant_logs set task_id = v_task where id = l.id;
  return app.op_done(p, 'set_plant_log_task', jsonb_build_object('ok', true));
end $$;

-- {plant_id, rate_per_hour, valid_from, note?}
create or replace function public.set_plant_rate(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); x public.plant_items;
begin
  if v_seen is not null then return v_seen; end if;
  select * into x from public.plant_items where id = (p ->> 'plant_id')::uuid;
  if not found then raise exception 'Plant not found'; end if;
  perform app.plant_price_guard(x.project_id);
  if x.ownership <> 'owned' then raise exception 'Hired machines are costed from their hire agreement, not an internal rate'; end if;
  if (p ->> 'rate_per_hour') is null or (p ->> 'rate_per_hour')::numeric < 0 then raise exception 'Enter the hourly rate'; end if;
  insert into public.plant_rates (project_id, plant_id, rate_per_hour, valid_from, note)
  values (x.project_id, x.id, (p ->> 'rate_per_hour')::numeric, coalesce(nullif(p ->> 'valid_from', '')::date, x.on_site_from, app.local_date(now())), nullif(p ->> 'note', ''))
  on conflict (plant_id, valid_from) do update set rate_per_hour = excluded.rate_per_hour, note = excluded.note;
  return app.op_done(p, 'set_plant_rate', jsonb_build_object('ok', true));
end $$;

-- {project_id, valid_from, price_per_litre}
create or replace function public.set_fuel_price(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_project uuid := (p ->> 'project_id')::uuid;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.plant_price_guard(v_project);
  if (p ->> 'price_per_litre') is null or (p ->> 'price_per_litre')::numeric < 0 then raise exception 'Enter the price per litre'; end if;
  insert into public.plant_fuel_prices (project_id, valid_from, price_per_litre)
  values (v_project, coalesce(nullif(p ->> 'valid_from', '')::date, app.local_date(now())), (p ->> 'price_per_litre')::numeric)
  on conflict (project_id, valid_from) do update set price_per_litre = excluded.price_per_litre;
  return app.op_done(p, 'set_fuel_price', jsonb_build_object('ok', true));
end $$;

-- {id, plant_id, supplier_id?, supplier_name?, reference?, rate_basis, rate, min_hours_per_day?, idle_chargeable?, breakdown_chargeable?,
--  mob_charge?, demob_charge?, start_date, end_date?, terms?, status?}
create or replace function public.save_hire_agreement(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; x public.plant_items; a public.plant_hire_agreements;
begin
  if v_seen is not null then return v_seen; end if;
  select * into x from public.plant_items where id = (p ->> 'plant_id')::uuid;
  if not found then raise exception 'Plant not found'; end if;
  perform app.plant_price_guard(x.project_id);
  if x.ownership <> 'hired' then raise exception '% is an own machine — set it as hired first', x.code; end if;
  if coalesce(p ->> 'rate_basis', '') not in ('hour','day','week','month') then raise exception 'Choose how the hire is charged (hour, day, week or month)'; end if;
  if (p ->> 'rate') is null then raise exception 'Enter the hire rate'; end if;
  if (p ->> 'start_date') is null then raise exception 'Enter the hire start date'; end if;
  select * into a from public.plant_hire_agreements where id = v_id;
  if found and a.plant_id <> x.id then raise exception 'Agreement belongs to another machine'; end if;
  if found and exists (select 1 from public.plant_hire_invoices i where i.agreement_id = v_id and i.posting_id is not null)
     and (a.rate <> (p ->> 'rate')::numeric or a.rate_basis <> (p ->> 'rate_basis')) then
    raise exception 'Invoices under this agreement are posted — end it and start a new agreement for the new rate';
  end if;
  if coalesce(p ->> 'status', 'active') = 'active'
     and exists (select 1 from public.plant_hire_agreements o where o.plant_id = x.id and o.status = 'active' and o.id <> v_id) then
    raise exception '% already has an active hire agreement — end it first', x.code;
  end if;
  insert into public.plant_hire_agreements (id, project_id, plant_id, supplier_id, supplier_name, reference, rate_basis, rate, min_hours_per_day,
    idle_chargeable, breakdown_chargeable, mob_charge, demob_charge, start_date, end_date, terms, status, created_by)
  values (v_id, x.project_id, x.id, nullif(p ->> 'supplier_id', '')::uuid, coalesce(nullif(trim(p ->> 'supplier_name'), ''), x.supplier),
    nullif(trim(p ->> 'reference'), ''), p ->> 'rate_basis', (p ->> 'rate')::numeric, coalesce(nullif(p ->> 'min_hours_per_day', '')::numeric, 0),
    coalesce((p ->> 'idle_chargeable')::boolean, true), coalesce((p ->> 'breakdown_chargeable')::boolean, false),
    coalesce(nullif(p ->> 'mob_charge', '')::numeric, 0), coalesce(nullif(p ->> 'demob_charge', '')::numeric, 0),
    (p ->> 'start_date')::date, nullif(p ->> 'end_date', '')::date, nullif(p ->> 'terms', ''), coalesce(nullif(p ->> 'status', ''), 'active'), auth.uid())
  on conflict (id) do update set supplier_id = excluded.supplier_id, supplier_name = excluded.supplier_name, reference = excluded.reference,
    rate_basis = excluded.rate_basis, rate = excluded.rate, min_hours_per_day = excluded.min_hours_per_day, idle_chargeable = excluded.idle_chargeable,
    breakdown_chargeable = excluded.breakdown_chargeable, mob_charge = excluded.mob_charge, demob_charge = excluded.demob_charge,
    start_date = excluded.start_date, end_date = excluded.end_date, terms = excluded.terms, status = excluded.status;
  return app.op_done(p, 'save_hire_agreement', jsonb_build_object('ok', true, 'id', v_id));
end $$;

-- {id, agreement_id, invoice_no, invoice_date?, period_from, period_to, billed_qty?, billed_amount, includes_mob?, includes_demob?}
-- Matches the invoice to the logs. Within 0.5 % (or 1 birr) → matched; otherwise → query, in the inbox for review.
create or replace function public.save_hire_invoice(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; a public.plant_hire_agreements; i public.plant_hire_invoices;
  v_calc jsonb; v_billed numeric := (p ->> 'billed_amount')::numeric; v_diff numeric; v_status text; x public.plant_items;
begin
  if v_seen is not null then return v_seen; end if;
  select * into a from public.plant_hire_agreements where id = (p ->> 'agreement_id')::uuid;
  if not found then raise exception 'Hire agreement not found'; end if;
  perform app.plant_price_guard(a.project_id);
  if nullif(trim(p ->> 'invoice_no'), '') is null then raise exception 'Enter the invoice number'; end if;
  if (p ->> 'period_from') is null or (p ->> 'period_to') is null then raise exception 'Enter the period the invoice covers'; end if;
  if v_billed is null then raise exception 'Enter the invoiced amount (before VAT)'; end if;
  select * into i from public.plant_hire_invoices where id = v_id;
  if found and i.posting_id is not null then raise exception 'Invoice % is posted to cost — reverse the posting to change it', i.invoice_no; end if;
  if found and i.status = 'accepted' and i.reviewed_by is not null then
    raise exception 'Invoice % was already accepted', i.invoice_no;
  end if;
  if exists (select 1 from public.plant_hire_invoices o where o.agreement_id = a.id and o.id <> v_id
               and daterange(o.period_from, o.period_to, '[]') && daterange((p ->> 'period_from')::date, (p ->> 'period_to')::date, '[]')) then
    raise exception 'Another invoice of this hire already covers part of that period';
  end if;
  v_calc := app.plant_hire_expected(a.id, (p ->> 'period_from')::date, (p ->> 'period_to')::date,
    coalesce((p ->> 'includes_mob')::boolean, false), coalesce((p ->> 'includes_demob')::boolean, false));
  v_diff := round(v_billed - (v_calc ->> 'amount')::numeric, 2);
  v_status := case when abs(v_diff) <= greatest(1, 0.005 * (v_calc ->> 'amount')::numeric) then 'matched' else 'query' end;
  insert into public.plant_hire_invoices (id, project_id, agreement_id, plant_id, invoice_no, invoice_date, period_from, period_to, billed_qty,
    billed_amount, includes_mob, includes_demob, expected_qty, expected_amount, difference, calc, status, entered_by)
  values (v_id, a.project_id, a.id, a.plant_id, trim(p ->> 'invoice_no'), nullif(p ->> 'invoice_date', '')::date, (p ->> 'period_from')::date,
    (p ->> 'period_to')::date, nullif(p ->> 'billed_qty', '')::numeric, v_billed, coalesce((p ->> 'includes_mob')::boolean, false),
    coalesce((p ->> 'includes_demob')::boolean, false), (v_calc ->> 'qty')::numeric, (v_calc ->> 'amount')::numeric, v_diff, v_calc, v_status, auth.uid())
  on conflict (id) do update set invoice_no = excluded.invoice_no, invoice_date = excluded.invoice_date, period_from = excluded.period_from,
    period_to = excluded.period_to, billed_qty = excluded.billed_qty, billed_amount = excluded.billed_amount, includes_mob = excluded.includes_mob,
    includes_demob = excluded.includes_demob, expected_qty = excluded.expected_qty, expected_amount = excluded.expected_amount,
    difference = excluded.difference, calc = excluded.calc, status = excluded.status, review_note = null, reviewed_by = null, reviewed_at = null;
  if v_status = 'query' then
    select * into x from public.plant_items where id = a.plant_id;
    perform app.notify_roles_txt(a.project_id, '{coordinator,manager}', 'Hire invoice ' || trim(p ->> 'invoice_no') || ' (' || x.code || ') does not match the logs',
      'Invoiced ' || v_billed || ', expected ' || (v_calc ->> 'amount') || ' from the daily logs — review it.', 'plant_hire_invoice', v_id);
  end if;
  return app.op_done(p, 'save_hire_invoice', jsonb_build_object('ok', true, 'id', v_id, 'status', v_status,
    'expected_amount', (v_calc ->> 'amount')::numeric, 'difference', v_diff));
end $$;

-- {invoice_id, action: accept | dispute, note}. Not by the person who entered it.
create or replace function public.review_hire_invoice(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); i public.plant_hire_invoices; a text := p ->> 'action';
begin
  if v_seen is not null then return v_seen; end if;
  select * into i from public.plant_hire_invoices where id = (p ->> 'invoice_id')::uuid for update;
  if not found then raise exception 'Hire invoice not found'; end if;
  perform app.site_guard(i.project_id, 'coordinator', 'manager', 'admin');
  if i.status <> 'query' then raise exception 'Invoice % is not waiting for review', i.invoice_no; end if;
  if i.entered_by = auth.uid() and not app.has_role_txt('admin') then
    raise exception 'You entered this invoice — another person must review it' using errcode = '42501';
  end if;
  if a not in ('accept','dispute') then raise exception 'Unknown action %', a; end if;
  if length(coalesce(trim(p ->> 'note'), '')) < 5 then raise exception 'Give the reason for your decision'; end if;
  update public.plant_hire_invoices set status = case a when 'accept' then 'accepted' else 'disputed' end,
    review_note = trim(p ->> 'note'), reviewed_by = auth.uid(), reviewed_at = now() where id = i.id;
  return app.op_done(p, 'review_hire_invoice', jsonb_build_object('ok', true, 'status', case a when 'accept' then 'accepted' else 'disputed' end));
end $$;

-- ---------------------------------------------------------------------------
-- RPCs: fuel, bookings, maintenance
-- ---------------------------------------------------------------------------
-- {id, plant_id, issue_date, litres, meter_reading?, note?} (offline from the phone)
create or replace function public.issue_plant_fuel(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; x public.plant_items; f public.plant_fuel_issues;
  v_date date := coalesce(nullif(p ->> 'issue_date', '')::date, app.local_date(now()));
begin
  if v_seen is not null then return v_seen; end if;
  select * into x from public.plant_items where id = (p ->> 'plant_id')::uuid;
  if not found then raise exception 'Plant not found'; end if;
  perform app.site_guard(x.project_id, 'site_engineer', 'store_keeper', 'office_engineer', 'coordinator', 'manager', 'admin');
  if coalesce((p ->> 'litres')::numeric, 0) <= 0 then raise exception 'Enter the litres given'; end if;
  if (p ->> 'litres')::numeric > 2000 then raise exception 'More than 2000 litres in one issue — check the figure'; end if;
  if v_date > app.local_date(now()) then raise exception 'Cannot issue fuel on a future day'; end if;
  select * into f from public.plant_fuel_issues where id = v_id;
  if found and f.plant_id <> x.id then raise exception 'Fuel issue belongs to another machine'; end if;
  insert into public.plant_fuel_issues (id, project_id, plant_id, issue_date, litres, meter_reading, note, issued_by)
  values (v_id, x.project_id, x.id, v_date, (p ->> 'litres')::numeric, nullif(p ->> 'meter_reading', '')::numeric, nullif(trim(p ->> 'note'), ''), auth.uid())
  on conflict (id) do update set issue_date = excluded.issue_date, litres = excluded.litres, meter_reading = excluded.meter_reading, note = excluded.note;
  return app.op_done(p, 'issue_plant_fuel', jsonb_build_object('ok', true, 'id', v_id));
end $$;

-- {id, plant_id, date_from, date_to, task_id?, operator_name?, purpose?}
create or replace function public.book_plant(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; x public.plant_items; o record;
  v_from date := (p ->> 'date_from')::date; v_to date := coalesce(nullif(p ->> 'date_to', '')::date, (p ->> 'date_from')::date);
  v_task uuid := nullif(p ->> 'task_id', '')::uuid;
begin
  if v_seen is not null then return v_seen; end if;
  select * into x from public.plant_items where id = (p ->> 'plant_id')::uuid for update;
  if not found then raise exception 'Plant not found'; end if;
  perform app.site_guard(x.project_id, 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  if v_from is null then raise exception 'Enter the first day'; end if;
  if v_to < v_from then raise exception 'The last day is before the first day'; end if;
  if v_from < app.local_date(now()) - 1 then raise exception 'Bookings are for today or later'; end if;
  if x.status = 'off_hire' then raise exception '% is off hire / has left site', x.code; end if;
  if x.status = 'under_repair' then raise exception '% is under repair — it cannot be booked until the repair is done', x.code; end if;
  if x.status = 'service_hold' then raise exception '% is on service hold — release it after the service first', x.code; end if;
  if app.plant_service_overdue(x.id) then raise exception '% is overdue for service — record the service before booking it', x.code; end if;
  if v_task is not null and not exists (select 1 from public.schedule_tasks t join public.schedules s on s.id = t.schedule_id
                                        where t.id = v_task and s.project_id = x.project_id) then
    raise exception 'That activity is not in this project''s schedule';
  end if;
  select b.date_from, b.date_to, coalesce(pr.full_name, 'someone') who, b.purpose into o
  from public.plant_bookings b left join public.profiles pr on pr.id = b.booked_by
  where b.plant_id = x.id and b.status = 'booked' and b.id <> v_id and b.date_from <= v_to and b.date_to >= v_from
  order by b.date_from limit 1;
  if found then
    raise exception '% is already booked % – % by %', x.code, o.date_from, o.date_to, o.who;
  end if;
  insert into public.plant_bookings (id, project_id, plant_id, date_from, date_to, task_id, operator_name, purpose, booked_by)
  values (v_id, x.project_id, x.id, v_from, v_to, v_task, nullif(trim(p ->> 'operator_name'), ''), nullif(trim(p ->> 'purpose'), ''), auth.uid())
  on conflict (id) do update set date_from = excluded.date_from, date_to = excluded.date_to, task_id = excluded.task_id,
    operator_name = excluded.operator_name, purpose = excluded.purpose
  where public.plant_bookings.status = 'booked';
  return app.op_done(p, 'book_plant', jsonb_build_object('ok', true, 'id', v_id));
end $$;

-- {booking_id, reason?}
create or replace function public.cancel_plant_booking(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); b public.plant_bookings;
begin
  if v_seen is not null then return v_seen; end if;
  select * into b from public.plant_bookings where id = (p ->> 'booking_id')::uuid for update;
  if not found then raise exception 'Booking not found'; end if;
  perform app.site_guard(b.project_id, 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  if b.booked_by <> auth.uid() and not app.has_role_txt('coordinator', 'manager', 'admin') then
    raise exception 'Only the person who booked it or the coordinator can cancel' using errcode = '42501';
  end if;
  update public.plant_bookings set status = 'cancelled', cancelled_by = auth.uid(), cancel_reason = nullif(trim(p ->> 'reason'), '')
  where id = b.id and status = 'booked';
  return app.op_done(p, 'cancel_plant_booking', jsonb_build_object('ok', true));
end $$;

-- {plant_id, reason}: put a machine on service hold (unavailable until a service release).
create or replace function public.hold_plant(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); x public.plant_items; v_n int;
begin
  if v_seen is not null then return v_seen; end if;
  select * into x from public.plant_items where id = (p ->> 'plant_id')::uuid for update;
  if not found then raise exception 'Plant not found'; end if;
  perform app.site_guard(x.project_id, 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  if nullif(trim(p ->> 'reason'), '') is null then raise exception 'Give the reason for the hold'; end if;
  if x.status = 'off_hire' then raise exception '% is off hire', x.code; end if;
  update public.plant_items set status = 'service_hold', hold_reason = trim(p ->> 'reason') where id = x.id;
  update public.plant_bookings set status = 'cancelled', cancelled_by = auth.uid(), cancel_reason = 'Machine put on service hold'
  where plant_id = x.id and status = 'booked' and date_to >= app.local_date(now());
  get diagnostics v_n = row_count;
  perform app.notify_roles_txt(x.project_id, '{site_engineer,coordinator}', x.code || ' ' || x.name || ' is on service hold',
    trim(p ->> 'reason') || case when v_n > 0 then ' — ' || v_n || ' booking(s) cancelled' else '' end, 'plant_item', x.id);
  return app.op_done(p, 'hold_plant', jsonb_build_object('ok', true, 'bookings_cancelled', v_n));
end $$;

-- {id, plant_id, kind: service|repair, status?: open|done, reported_on?, done_on?, meter_reading?, description, work_done?, release_note?}
create or replace function public.save_plant_maintenance(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; x public.plant_items; m public.plant_maintenance;
  v_status text := coalesce(nullif(p ->> 'status', ''), 'open'); v_kind text := p ->> 'kind'; v_no text; v_release boolean := false;
  v_done date; v_meter numeric := nullif(p ->> 'meter_reading', '')::numeric;
begin
  if v_seen is not null then return v_seen; end if;
  select * into x from public.plant_items where id = (p ->> 'plant_id')::uuid for update;
  if not found then raise exception 'Plant not found'; end if;
  perform app.site_guard(x.project_id, 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  if v_kind not in ('service','repair') then raise exception 'Choose service or repair'; end if;
  if v_status not in ('open','done') then raise exception 'Unknown status %', v_status; end if;
  if nullif(trim(p ->> 'description'), '') is null then raise exception 'Describe the service or fault'; end if;
  select * into m from public.plant_maintenance where id = v_id for update;
  if found then
    if m.plant_id <> x.id then raise exception 'Record belongs to another machine'; end if;
    if m.status = 'done' then raise exception '% is already closed', m.number; end if;
  end if;
  if v_status = 'done' then
    if nullif(trim(p ->> 'work_done'), '') is null then raise exception 'Record the work done'; end if;
    v_done := coalesce(nullif(p ->> 'done_on', '')::date, app.local_date(now()));
    if v_done > app.local_date(now()) then raise exception 'The completion date is in the future'; end if;
    if x.status = 'service_hold' then
      if length(coalesce(trim(p ->> 'release_note'), '')) < 5 then
        raise exception '% is on service hold — add a release note (who checked it and that it is safe to work)', x.code;
      end if;
      v_release := true;
    end if;
  end if;
  v_no := coalesce(m.number, app.site_doc_no(x.project_id, case v_kind when 'service' then 'SRV' else 'REP' end, 'plant_maintenance', null));
  insert into public.plant_maintenance (id, project_id, plant_id, number, kind, status, reported_on, done_on, meter_reading, description, work_done,
    release_note, released_hold, reported_by, done_by)
  values (v_id, x.project_id, x.id, v_no, v_kind, v_status, coalesce(nullif(p ->> 'reported_on', '')::date, app.local_date(now())), v_done, v_meter,
    trim(p ->> 'description'), nullif(trim(p ->> 'work_done'), ''), nullif(trim(p ->> 'release_note'), ''), v_release, auth.uid(),
    case when v_status = 'done' then auth.uid() end)
  on conflict (id) do update set status = excluded.status, done_on = excluded.done_on, meter_reading = coalesce(excluded.meter_reading, public.plant_maintenance.meter_reading),
    description = excluded.description, work_done = excluded.work_done, release_note = excluded.release_note, released_hold = excluded.released_hold,
    done_by = excluded.done_by;
  if v_status = 'open' and v_kind = 'repair' and x.status = 'active' then
    update public.plant_items set status = 'under_repair' where id = x.id;
  end if;
  if v_status = 'done' then
    if v_kind = 'service' then
      update public.plant_items set last_service_date = v_done,
        last_service_meter = coalesce(v_meter, last_meter, last_service_meter),
        last_meter = greatest(coalesce(last_meter, 0), coalesce(v_meter, 0))
      where id = x.id;
    end if;
    if v_release then
      perform set_config('app.plant_release', 'on', true);
      update public.plant_items set status = 'active', hold_reason = null where id = x.id;
      perform set_config('app.plant_release', '', true);
    elsif x.status = 'under_repair' and v_kind = 'repair'
          and not exists (select 1 from public.plant_maintenance o where o.plant_id = x.id and o.kind = 'repair' and o.status = 'open' and o.id <> v_id) then
      update public.plant_items set status = 'active' where id = x.id;
    end if;
  end if;
  return app.op_done(p, 'save_plant_maintenance', jsonb_build_object('ok', true, 'id', v_id, 'number', v_no, 'released', v_release));
end $$;

-- ---------------------------------------------------------------------------
-- Cost posting to cost control / EVM
-- ---------------------------------------------------------------------------
-- What would be posted for a period (price roles only).
create or replace function public.plant_cost_preview(p_project uuid, p_from date, p_to date)
returns table (plant_id uuid, code text, kind text, task_id uuid, qty numeric, uom text, rate numeric, amount numeric, ref text, note text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not (app.is_member(p_project) and (app.can_see_prices() or app.has_role_txt('finance'))) then return; end if;
  return query
  -- own machines: worked hours × the rate in force on the day
  select x.id, x.code, 'owned'::text, l.task_id, round(sum(l.hours_worked), 1), 'h'::text, r.rate_per_hour,
         round(sum(l.hours_worked) * r.rate_per_hour, 2), null::text, null::text
  from public.plant_logs l
  join public.plant_items x on x.id = l.plant_id and x.ownership = 'owned'
  join lateral (select pr.rate_per_hour from public.plant_rates pr where pr.plant_id = x.id and pr.valid_from <= l.log_date
                order by pr.valid_from desc limit 1) r on true
  where l.project_id = p_project and l.log_date between p_from and p_to and l.hours_worked > 0
  group by x.id, x.code, l.task_id, r.rate_per_hour
  union all
  -- hire: matched / accepted invoices ending in the period, spread over the tasks by worked hours in the invoice period
  select x.id, x.code, 'hire', s.task_id, s.hrs, 'h', null::numeric,
         round(i.billed_amount * case when s.tot > 0 then s.hrs / s.tot else 1 end, 2), i.invoice_no,
         case when s.tot = 0 then 'No logged hours — not allocated to an activity' end
  from public.plant_hire_invoices i
  join public.plant_items x on x.id = i.plant_id
  join lateral (
    select g.task_id, g.hrs, sum(g.hrs) over () tot from (
      select l.task_id, sum(l.hours_worked) hrs from public.plant_logs l
      where l.plant_id = i.plant_id and l.log_date between i.period_from and i.period_to and l.hours_worked > 0 group by l.task_id) g
    union all
    select null::uuid, 0::numeric, 0::numeric
    where not exists (select 1 from public.plant_logs l where l.plant_id = i.plant_id and l.log_date between i.period_from and i.period_to and l.hours_worked > 0)
  ) s on true
  where i.project_id = p_project and i.posting_id is null and i.status in ('matched','accepted') and i.period_to between p_from and p_to
  union all
  -- fuel: litres × the price in force on the day, on the activity of that day's log
  select x.id, x.code, 'fuel', f.task_id, round(sum(f.litres), 1), 'l', fp.price_per_litre, round(sum(f.litres) * fp.price_per_litre, 2), null, null
  from app.plant_day_fuel(p_project, p_from, p_to) f
  join public.plant_items x on x.id = f.plant_id
  join lateral (select q.price_per_litre from public.plant_fuel_prices q where q.project_id = p_project and q.valid_from <= f.d
                order by q.valid_from desc limit 1) fp on true
  where f.litres > 0
  group by x.id, x.code, f.task_id, fp.price_per_litre;
end $$;
revoke execute on function public.plant_cost_preview(uuid, date, date) from public;
grant execute on function public.plant_cost_preview(uuid, date, date) to authenticated;

-- Checks before posting: unpriced machines / fuel, open invoice queries, manual equipment costs in the period (possible double count).
create or replace function public.plant_cost_checks(p_project uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not (app.is_member(p_project) and (app.can_see_prices() or app.has_role_txt('finance'))) then return '{}'::jsonb; end if;
  return jsonb_build_object(
    'unpriced_own', coalesce((select jsonb_agg(distinct x.code) from public.plant_logs l join public.plant_items x on x.id = l.plant_id
        where l.project_id = p_project and l.log_date between p_from and p_to and l.hours_worked > 0 and x.ownership = 'owned'
          and not exists (select 1 from public.plant_rates r where r.plant_id = x.id and r.valid_from <= l.log_date)), '[]'::jsonb),
    'fuel_unpriced', exists (select 1 from app.plant_day_fuel(p_project, p_from, p_to) f where f.litres > 0
        and not exists (select 1 from public.plant_fuel_prices q where q.project_id = p_project and q.valid_from <= f.d)),
    'hired_without_invoice', coalesce((select jsonb_agg(distinct x.code) from public.plant_logs l join public.plant_items x on x.id = l.plant_id
        where l.project_id = p_project and l.log_date between p_from and p_to and x.ownership = 'hired'
          and not exists (select 1 from public.plant_hire_invoices i where i.plant_id = x.id and l.log_date between i.period_from and i.period_to)), '[]'::jsonb),
    'invoices_in_query', (select count(*) from public.plant_hire_invoices i where i.project_id = p_project and i.status = 'query'
        and i.period_to between p_from and p_to),
    'unassigned_hours', coalesce((select sum(l.hours_worked) from public.plant_logs l where l.project_id = p_project
        and l.log_date between p_from and p_to and l.task_id is null), 0),
    'manual_equipment_costs', coalesce((select sum(ce.amount) from public.cost_entries ce where ce.project_id = p_project
        and ce.category = 'equipment' and ce.source <> 'plant' and ce.entry_date between p_from and p_to), 0),
    'overlapping_posting', (select number from public.plant_cost_postings c where c.project_id = p_project and c.status = 'posted'
        and c.period_from <= p_to and c.period_to >= p_from limit 1));
end $$;
revoke execute on function public.plant_cost_checks(uuid, date, date) from public;
grant execute on function public.plant_cost_checks(uuid, date, date) to authenticated;

-- {id, project_id, period_from, period_to}
create or replace function public.post_plant_costs(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid;
  v_from date := (p ->> 'period_from')::date; v_to date := (p ->> 'period_to')::date; v_no text; r record; n int := 0;
  v_owned numeric := 0; v_hire numeric := 0; v_fuel numeric := 0; v_o text;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.plant_price_guard(v_project);
  if v_from is null or v_to is null or v_to < v_from then raise exception 'Choose the period to post'; end if;
  if v_to > app.local_date(now()) then raise exception 'The period cannot end in the future'; end if;
  perform pg_advisory_xact_lock(hashtext('plant-post:' || v_project::text));
  select number into v_o from public.plant_cost_postings where project_id = v_project and status = 'posted'
    and period_from <= v_to and period_to >= v_from limit 1;
  if v_o is not null then raise exception 'Posting % already covers part of this period — reverse it first or choose another period', v_o; end if;
  if exists (select 1 from public.plant_hire_invoices i where i.project_id = v_project and i.status = 'query' and i.period_to between v_from and v_to) then
    raise exception 'A hire invoice in this period is waiting for review — review it before posting';
  end if;
  v_no := app.pay_next_no(v_project, 'PLC', 'plant_cost_postings');
  insert into public.plant_cost_postings (id, project_id, number, period_from, period_to, posted_by)
  values (v_id, v_project, v_no, v_from, v_to, auth.uid());
  for r in select * from public.plant_cost_preview(v_project, v_from, v_to) where amount <> 0 order by kind, code loop
    n := n + 1;
    perform app.pay_cost(v_project, v_no || '-CE' || n, v_to, 'equipment', r.task_id, null,
      r.code || ' ' || case r.kind when 'owned' then 'own plant ' || r.qty || ' h' when 'hire' then 'hire invoice ' || r.ref else 'fuel ' || r.qty || ' l' end,
      null, r.qty, r.uom, r.rate, r.amount, 'plant', v_no);
    if r.kind = 'owned' then v_owned := v_owned + r.amount; elsif r.kind = 'hire' then v_hire := v_hire + r.amount; else v_fuel := v_fuel + r.amount; end if;
  end loop;
  if n = 0 then raise exception 'Nothing to post in this period — check rates, fuel prices and hire invoices'; end if;
  update public.plant_hire_invoices set posting_id = v_id
  where project_id = v_project and posting_id is null and status in ('matched','accepted') and period_to between v_from and v_to;
  update public.plant_cost_postings set owned_amount = v_owned, hire_amount = v_hire, fuel_amount = v_fuel,
    total = v_owned + v_hire + v_fuel, line_count = n where id = v_id;
  return app.op_done(p, 'post_plant_costs', jsonb_build_object('ok', true, 'id', v_id, 'number', v_no, 'total', v_owned + v_hire + v_fuel, 'lines', n));
end $$;

-- {posting_id, reason}: negative mirror rows; the logs and invoices of the period become editable again.
create or replace function public.reverse_plant_posting(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); c public.plant_cost_postings; ce record; v_cut date; v_date date; v_orig date; v_period uuid;
begin
  if v_seen is not null then return v_seen; end if;
  select * into c from public.plant_cost_postings where id = (p ->> 'posting_id')::uuid for update;
  if not found then raise exception 'Posting not found'; end if;
  perform app.plant_price_guard(c.project_id);
  if c.status <> 'posted' then raise exception '% is already reversed', c.number; end if;
  if length(coalesce(trim(p ->> 'reason'), '')) < 5 then raise exception 'Give the reason for reversing'; end if;
  v_cut := app.closed_cutoff(c.project_id);
  for ce in select * from public.cost_entries where source = 'plant' and source_ref = c.number and reversal_of is null and amount <> 0
              and not exists (select 1 from public.cost_entries r where r.reversal_of = cost_entries.id) loop
    v_date := app.eat_date(now()); v_orig := null; v_period := null;
    if v_cut is not null and ce.entry_date <= v_cut then v_orig := ce.entry_date; v_period := ce.relates_to_period_id; end if;
    if v_cut is not null and v_date <= v_cut then v_date := v_cut + 1; end if;
    insert into public.cost_entries (id, project_id, number, entry_date, original_entry_date, relates_to_period_id, category, task_id,
      boq_item_id, description, subcontractor, qty, uom, rate, amount, source, source_ref, reversal_of)
    values (gen_random_uuid(), ce.project_id, ce.number || '-R', greatest(v_date, ce.entry_date), v_orig, v_period, ce.category, ce.task_id,
      ce.boq_item_id, 'Reversal: ' || ce.description, ce.subcontractor, ce.qty, ce.uom, ce.rate, -ce.amount, 'plant', c.number, ce.id);
  end loop;
  update public.plant_hire_invoices set posting_id = null where posting_id = c.id;
  update public.plant_cost_postings set status = 'reversed', reversed_by = auth.uid(), reversed_at = now(), reverse_reason = trim(p ->> 'reason')
  where id = c.id;
  return app.op_done(p, 'reverse_plant_posting', jsonb_build_object('ok', true));
end $$;

do $$
declare f text;
begin
  foreach f in array array['set_plant_details','set_plant_log_task','set_plant_rate','set_fuel_price','save_hire_agreement','save_hire_invoice',
    'review_hire_invoice','issue_plant_fuel','book_plant','cancel_plant_booking','hold_plant','save_plant_maintenance','post_plant_costs',
    'reverse_plant_posting'] loop
    execute format('revoke execute on function public.%I(jsonb) from public', f);
    execute format('grant execute on function public.%I(jsonb) to authenticated', f);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Approvals inbox: hire invoices that do not match the logs; open repairs / service holds for the site engineer
-- ---------------------------------------------------------------------------
create or replace function app.plant_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
declare v_role text;
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null or v_role not in ('coordinator','manager','admin') then return; end if;
  return query
  select 'plant'::text, 'plant_hire_invoice'::text, i.id, i.project_id, i.invoice_no,
         'Hire invoice does not match the logs — ' || x.code || ' ' || x.name || ' (difference ' || i.difference || ')',
         i.status, i.entered_by, i.created_at, abs(i.difference) > greatest(0.1 * i.expected_amount, 10000), array['accept','dispute'],
         round((extract(epoch from now() - i.created_at) / 3600)::numeric, 1)
  from public.plant_hire_invoices i join public.plant_items x on x.id = i.plant_id
  where i.status = 'query' and (i.entered_by is distinct from p_user or v_role = 'admin')
    and (v_role = 'admin' or exists (select 1 from public.project_members pm where pm.project_id = i.project_id and pm.user_id = p_user));
end $$;
revoke execute on function app.plant_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.plant_approvals_for') on conflict do nothing;

-- =============================================================================
-- FINANCE CONTROLS (31 Dec, spec M22) and hire cost accrual (fix to M18 plant posting). Safe to run again.
--
--   A. Hire accrual     Logged chargeable hire days with no accepted invoice are accrued at the agreement rate when plant cost
--                       is posted. When the invoice is posted later, the accrual for the days it covers is reversed in the
--                       same posting, so a hire day is never in cost twice.
--   B. Month close      finance_periods: a closed month refuses new or changed financial records dated in it. Actual cost
--                       dated in a closed month moves to the first open day (original date kept). Reopening needs a reason
--                       and is logged; dated corrections go into an open month.
--   C. Payee changes    Changing a payee's bank account, bank or TIN creates a pending request; a second person (finance /
--                       manager / admin, not the requester) confirms it before it applies. Payments to that payee wait.
--   D. Advances         Staff, supplier and subcontractor advances: request → approve (manager) → issue (finance, up to the
--                       ceiling outstanding) → supported / refunded / recovered → settled. Overdue balances are flagged.
--   E. Payment batches  Approved payments frozen into a bank transfer / cheque list: prepare → submit → approve (manager,
--                       not the preparer, two-factor) → send (finance). Sending pays every document in the batch.
--   F. Bank reconciliation  Company bank accounts, statement lines (CSV import, duplicates skipped), auto and manual
--                       matching to paid batch lines and direct payments, monthly reconciliation confirmed by finance.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Shared helpers
-- ---------------------------------------------------------------------------
-- Finance actions on a project: member, one of the roles, within the project role limit.
create or replace function app.fin_act(p_project uuid, variadic p_roles text[]) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  perform app.require_member(p_project);
  if not app.has_role_txt(variadic p_roles) then
    raise exception 'Only % can do this', array_to_string(p_roles, ', ') using errcode = '42501';
  end if;
  perform app.require_project_role(p_project, variadic p_roles);
end $$;
revoke execute on function app.fin_act(uuid, text[]) from public;

-- Company-level finance action (bank accounts, statements): one of the roles.
create or replace function app.fin_company_act(variadic p_roles text[]) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Sign in first' using errcode = '42501'; end if;
  if app.is_external() or not app.has_role_txt(variadic p_roles) then
    raise exception 'Only % can do this', array_to_string(p_roles, ', ') using errcode = '42501';
  end if;
end $$;
revoke execute on function app.fin_company_act(text[]) from public;

-- cost_entries.source gains 'advance' (keeps whatever values other modules added).
-- Never a hard-coded list: union of the values in every existing source check + values already in the table + ours.
do $$
declare c record; v_vals text[] := array['advance']; v_names text[] := '{}'; v_new text[];
begin
  for c in select conname, pg_get_constraintdef(oid) def from pg_constraint
           where conrelid = 'public.cost_entries'::regclass and contype = 'c'
             and pg_get_constraintdef(oid) ~ '\msource\M' loop
    v_names := v_names || c.conname::text;
    v_vals := v_vals || coalesce((select array_agg(m[1]) from regexp_matches(c.def, '''((?:[^'']|'''')+)''', 'g') m), '{}');
  end loop;
  v_vals := v_vals || coalesce((select array_agg(distinct source) from public.cost_entries where source is not null), '{}');
  select array_agg(distinct replace(x, '''''', '''') order by replace(x, '''''', '''')) into v_new from unnest(v_vals) x;
  -- Already exactly this set (re-run): leave it alone.
  if cardinality(v_names) = 1 and exists (
       select 1 from pg_constraint where conrelid = 'public.cost_entries'::regclass and conname = v_names[1]
         and (select array_agg(distinct replace(m[1], '''''', '''') order by replace(m[1], '''''', ''''))
                from regexp_matches(pg_get_constraintdef(oid), '''((?:[^'']|'''')+)''', 'g') m) = v_new) then
    return;
  end if;
  for i in 1 .. coalesce(cardinality(v_names), 0) loop
    execute format('alter table public.cost_entries drop constraint %I', v_names[i]);
  end loop;
  execute format('alter table public.cost_entries add constraint cost_entries_source_check check (source is null or source = any (%L::text[]))', v_new);
end $$;

-- =============================================================================
-- A. HIRE ACCRUAL
-- =============================================================================
alter table public.plant_cost_postings add column if not exists accrual_amount numeric(18,2) not null default 0;

create table if not exists public.plant_hire_accruals (
  id            uuid primary key default gen_random_uuid(),
  project_id    uuid not null references public.projects (id),
  posting_id    uuid not null references public.plant_cost_postings (id),
  agreement_id  uuid not null references public.plant_hire_agreements (id),
  plant_id      uuid not null references public.plant_items (id),
  accrual_date  date not null,
  task_id       uuid,
  qty           numeric(12,3) not null default 0,
  amount        numeric(18,2) not null,
  status        text not null default 'open' check (status in ('open','reversed','cancelled')),
  reversed_in   uuid references public.plant_cost_postings (id),
  created_at    timestamptz not null default now()
);
create unique index if not exists plant_hire_accruals_day on public.plant_hire_accruals (agreement_id, accrual_date) where status <> 'cancelled';
create index if not exists plant_hire_accruals_posting on public.plant_hire_accruals (posting_id);
alter table public.plant_hire_accruals enable row level security;
revoke insert, update, delete on public.plant_hire_accruals from anon, authenticated;
drop policy if exists plant_accrual_read on public.plant_hire_accruals;
create policy plant_accrual_read on public.plant_hire_accruals for select to authenticated
  using (app.is_member(project_id) and (app.can_see_prices() or app.has_role_txt('finance')));

-- Chargeable hire per day without an invoice that is (or is being) posted: what the agreement says the day costs.
create or replace function app.plant_hire_accrual_days(p_project uuid, p_from date, p_to date)
returns table (agreement_id uuid, plant_id uuid, code text, d date, task_id uuid, qty numeric, amount numeric, basis text)
language plpgsql stable security definer set search_path = public as $$
declare a record; g date; e jsonb; v_down boolean; v_qty numeric; v_amt numeric;
begin
  for a in select h.*, x.code as plant_code from public.plant_hire_agreements h join public.plant_items x on x.id = h.plant_id
           where h.project_id = p_project and h.start_date <= p_to and coalesce(h.end_date, p_to) >= p_from loop
    g := greatest(p_from, a.start_date);
    while g <= least(p_to, coalesce(a.end_date, p_to)) loop
      if not exists (select 1 from public.plant_hire_invoices i where i.agreement_id = a.id and g between i.period_from and i.period_to
                       and i.status in ('matched','accepted') and (i.posting_id is not null or i.period_to between p_from and p_to))
         and not exists (select 1 from public.plant_hire_accruals ac where ac.agreement_id = a.id and ac.accrual_date = g and ac.status <> 'cancelled') then
        if a.rate_basis in ('hour','day') then
          e := app.plant_hire_expected(a.id, g, g, false, false);
          v_qty := (e ->> 'qty')::numeric; v_amt := (e ->> 'amount')::numeric;
        else
          v_down := not a.breakdown_chargeable and exists (select 1 from public.plant_logs l where l.plant_id = a.plant_id and l.log_date = g
                                                             and l.status = 'breakdown' and l.hours_worked = 0);
          v_qty := case when v_down then 0 else 1.0 / case a.rate_basis when 'week' then 7 else 30 end end;
          v_amt := round(v_qty * a.rate, 2);
        end if;
        if coalesce(v_amt, 0) > 0 then
          agreement_id := a.id; plant_id := a.plant_id; code := a.plant_code; d := g; basis := a.rate_basis;
          task_id := (select l.task_id from public.plant_logs l where l.plant_id = a.plant_id and l.log_date = g limit 1);
          qty := round(v_qty, 3); amount := v_amt;
          return next;
        end if;
      end if;
      g := g + 1;
    end loop;
  end loop;
end $$;
revoke execute on function app.plant_hire_accrual_days(uuid, date, date) from public;

-- Preview: as before, plus 'hire_accrual' (days with no invoice yet) and 'accrual_reversal' (accruals of the days an invoice
-- posted now covers).
create or replace function public.plant_cost_preview(p_project uuid, p_from date, p_to date)
returns table (plant_id uuid, code text, kind text, task_id uuid, qty numeric, uom text, rate numeric, amount numeric, ref text, note text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not (app.is_member(p_project) and (app.can_see_prices() or app.has_role_txt('finance'))) then return; end if;
  return query
  select x.id, x.code, 'owned'::text, l.task_id, round(sum(l.hours_worked), 1), 'h'::text, r.rate_per_hour,
         round(sum(l.hours_worked) * r.rate_per_hour, 2), null::text, null::text
  from public.plant_logs l
  join public.plant_items x on x.id = l.plant_id and x.ownership = 'owned'
  join lateral (select pr.rate_per_hour from public.plant_rates pr where pr.plant_id = x.id and pr.valid_from <= l.log_date
                order by pr.valid_from desc limit 1) r on true
  where l.project_id = p_project and l.log_date between p_from and p_to and l.hours_worked > 0
  group by x.id, x.code, l.task_id, r.rate_per_hour
  union all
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
  select ad.plant_id, ad.code, 'hire_accrual', ad.task_id, round(sum(ad.qty), 2),
         case min(ad.basis) when 'hour' then 'h' when 'day' then 'day' when 'week' then 'wk' else 'mo' end, null::numeric,
         round(sum(ad.amount), 2), 'accrual', 'Accrued at the hire rate — no accepted invoice yet'
  from app.plant_hire_accrual_days(p_project, p_from, p_to) ad
  group by ad.plant_id, ad.code, ad.task_id
  union all
  select ac.plant_id, x.code, 'accrual_reversal', ac.task_id, round(sum(ac.qty), 2), null::text, null::numeric,
         -round(sum(ac.amount), 2), min(i.invoice_no), 'Earlier accrual reversed — the invoice is posted now'
  from public.plant_hire_accruals ac
  join public.plant_items x on x.id = ac.plant_id
  join public.plant_hire_invoices i on i.agreement_id = ac.agreement_id and ac.accrual_date between i.period_from and i.period_to
       and i.posting_id is null and i.status in ('matched','accepted') and i.period_to between p_from and p_to
  where ac.project_id = p_project and ac.status = 'open'
  group by ac.plant_id, x.code, ac.task_id
  union all
  select x.id, x.code, 'fuel', f.task_id, round(sum(f.litres), 1), 'l', fp.price_per_litre, round(sum(f.litres) * fp.price_per_litre, 2), null, null
  from app.plant_day_fuel(p_project, p_from, p_to) f
  join public.plant_items x on x.id = f.plant_id
  join lateral (select q.price_per_litre from public.plant_fuel_prices q where q.project_id = p_project and q.valid_from <= f.d
                order by q.valid_from desc limit 1) fp on true
  where f.litres > 0
  group by x.id, x.code, f.task_id, fp.price_per_litre;
end $$;
revoke execute on function public.plant_cost_preview(uuid, date, date) from public, anon;
grant execute on function public.plant_cost_preview(uuid, date, date) to authenticated;

-- {id, project_id, period_from, period_to}: as before, plus the accrual rows and their reversal.
create or replace function public.post_plant_costs(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid;
  v_from date := (p ->> 'period_from')::date; v_to date := (p ->> 'period_to')::date; v_no text; r record; n int := 0;
  v_owned numeric := 0; v_hire numeric := 0; v_fuel numeric := 0; v_accr numeric := 0; v_o text;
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
      r.code || ' ' || case r.kind when 'owned' then 'own plant ' || r.qty || ' h'
                                   when 'hire' then 'hire invoice ' || r.ref
                                   when 'hire_accrual' then 'hire accrual (no invoice yet) ' || r.qty || ' ' || coalesce(r.uom, '')
                                   when 'accrual_reversal' then 'hire accrual reversed — invoice ' || r.ref
                                   else 'fuel ' || r.qty || ' l' end,
      null, r.qty, r.uom, r.rate, r.amount, 'plant', v_no);
    if r.kind = 'owned' then v_owned := v_owned + r.amount;
    elsif r.kind = 'hire' then v_hire := v_hire + r.amount;
    elsif r.kind in ('hire_accrual', 'accrual_reversal') then v_accr := v_accr + r.amount;
    else v_fuel := v_fuel + r.amount; end if;
  end loop;
  if n = 0 then raise exception 'Nothing to post in this period — check rates, fuel prices and hire invoices'; end if;
  -- the accruals posted now (before the invoices of this posting are marked, so the same days are excluded as in the preview)
  insert into public.plant_hire_accruals (project_id, posting_id, agreement_id, plant_id, accrual_date, task_id, qty, amount)
  select v_project, v_id, ad.agreement_id, ad.plant_id, ad.d, ad.task_id, ad.qty, ad.amount
  from app.plant_hire_accrual_days(v_project, v_from, v_to) ad;
  -- earlier accruals covered by an invoice posted now
  update public.plant_hire_accruals ac set status = 'reversed', reversed_in = v_id
  where ac.project_id = v_project and ac.status = 'open' and ac.posting_id <> v_id
    and exists (select 1 from public.plant_hire_invoices i where i.agreement_id = ac.agreement_id and ac.accrual_date between i.period_from and i.period_to
                  and i.posting_id is null and i.status in ('matched','accepted') and i.period_to between v_from and v_to);
  update public.plant_hire_invoices set posting_id = v_id
  where project_id = v_project and posting_id is null and status in ('matched','accepted') and period_to between v_from and v_to;
  update public.plant_cost_postings set owned_amount = v_owned, hire_amount = v_hire, fuel_amount = v_fuel, accrual_amount = v_accr,
    total = v_owned + v_hire + v_fuel + v_accr, line_count = n where id = v_id;
  return app.op_done(p, 'post_plant_costs', jsonb_build_object('ok', true, 'id', v_id, 'number', v_no,
    'total', v_owned + v_hire + v_fuel + v_accr, 'accrued', v_accr, 'lines', n));
end $$;
revoke execute on function public.post_plant_costs(jsonb) from public, anon;
grant execute on function public.post_plant_costs(jsonb) to authenticated;

-- Reversing a posting: its accruals are cancelled; accruals it had reversed are open again. A posting whose accruals a later,
-- still-posted posting reversed must wait until that one is reversed (otherwise the cost would go negative twice).
create or replace function app.trg_plant_posting_accruals() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_later text;
begin
  if new.status = 'reversed' and old.status = 'posted' then
    select c.number into v_later from public.plant_hire_accruals ac join public.plant_cost_postings c on c.id = ac.reversed_in
    where ac.posting_id = new.id and ac.status = 'reversed' and c.status = 'posted' limit 1;
    if v_later is not null then
      raise exception 'Posting % reversed hire accruals of this posting — reverse % first', v_later, v_later;
    end if;
    update public.plant_hire_accruals set status = 'cancelled' where posting_id = new.id;
    update public.plant_hire_accruals set status = 'open', reversed_in = null where reversed_in = new.id;
  end if;
  return new;
end $$;
drop trigger if exists plant_posting_accruals on public.plant_cost_postings;
create trigger plant_posting_accruals before update of status on public.plant_cost_postings
  for each row execute function app.trg_plant_posting_accruals();

-- =============================================================================
-- B. MONTH CLOSE (finance periods)
-- =============================================================================
create table if not exists public.finance_periods (
  id             uuid primary key default gen_random_uuid(),
  project_id     uuid not null references public.projects (id),
  month          date not null check (extract(day from month) = 1),
  status         text not null check (status in ('closed','reopened')),
  note           text,
  closed_by      uuid references public.profiles (id),
  closed_at      timestamptz,
  reopened_by    uuid references public.profiles (id),
  reopened_at    timestamptz,
  reopen_reason  text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (project_id, month)
);
create table if not exists public.finance_period_events (
  id          uuid primary key default gen_random_uuid(),
  project_id  uuid not null references public.projects (id),
  month       date not null,
  action      text not null check (action in ('close','reopen')),
  reason      text,
  actor       uuid references public.profiles (id) default auth.uid(),
  created_at  timestamptz not null default now()
);
alter table public.finance_periods enable row level security;
alter table public.finance_period_events enable row level security;
revoke insert, update, delete on public.finance_periods, public.finance_period_events from anon, authenticated;
drop policy if exists fin_period_read on public.finance_periods;
create policy fin_period_read on public.finance_periods for select to authenticated
  using (not app.is_external() and app.is_member(project_id));
drop policy if exists fin_period_event_read on public.finance_period_events;
create policy fin_period_event_read on public.finance_period_events for select to authenticated
  using (app.can_see_payments(project_id));
drop trigger if exists immutable on public.finance_period_events;
create trigger immutable before update or delete on public.finance_period_events for each row execute function app.block_mutation();

create or replace function app.fin_locked(p_project uuid, p_date date) returns boolean
language sql stable security definer set search_path = public as $$
  select p_date is not null and exists (select 1 from public.finance_periods f where f.project_id = p_project
           and f.month = date_trunc('month', p_date)::date and f.status = 'closed')
$$;
revoke execute on function app.fin_locked(uuid, date) from public;
grant execute on function app.fin_locked(uuid, date) to authenticated;

-- First day of the first open month on or after the date (the date itself when its month is open).
create or replace function app.fin_next_open(p_project uuid, p_date date) returns date
language plpgsql stable security definer set search_path = public as $$
declare d date := p_date;
begin
  if not app.fin_locked(p_project, d) then return d; end if;
  d := date_trunc('month', d)::date;
  while app.fin_locked(p_project, d) loop d := (d + interval '1 month')::date; end loop;
  return d;
end $$;
revoke execute on function app.fin_next_open(uuid, date) from public;

create or replace function app.fin_month_label(p_date date) returns text
language sql immutable as $$ select trim(to_char(p_date, 'Month')) || ' ' || to_char(p_date, 'YYYY') $$;

-- Actual cost dated in a closed month moves to the first open day; changing or deleting it is refused.
create or replace function app.trg_fin_lock_cost() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if app.fin_locked(new.project_id, new.entry_date) then
      new.original_entry_date := coalesce(new.original_entry_date, new.entry_date);
      new.entry_date := app.fin_next_open(new.project_id, new.entry_date);
    end if;
    return new;
  elsif tg_op = 'UPDATE' then
    if app.fin_locked(old.project_id, old.entry_date)
       and (new.amount, new.entry_date, new.category, new.task_id, new.project_id) is distinct from (old.amount, old.entry_date, old.category, old.task_id, old.project_id) then
      raise exception '% is closed for finance — record a correction in an open month instead', app.fin_month_label(old.entry_date) using errcode = '42501';
    end if;
    return new;
  else
    if app.fin_locked(old.project_id, old.entry_date) then
      raise exception '% is closed for finance — cost entries in it cannot be deleted', app.fin_month_label(old.entry_date) using errcode = '42501';
    end if;
    return old;
  end if;
end $$;
drop trigger if exists fin_lock_cost on public.cost_entries;
create trigger fin_lock_cost before insert or update or delete on public.cost_entries
  for each row execute function app.trg_fin_lock_cost();

-- Supplier invoices: no new invoice and no change of amounts or date in a closed month.
create or replace function app.trg_fin_lock_invoice() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if app.fin_locked(new.project_id, new.invoice_date)
     and (tg_op = 'INSERT' or (new.invoice_date, new.subtotal, new.vat, new.total, new.withholding, new.net_payable)
                               is distinct from (old.invoice_date, old.subtotal, old.vat, old.total, old.withholding, old.net_payable)) then
    raise exception '% is closed for finance — date the invoice in an open month or ask finance to reopen the month',
      app.fin_month_label(new.invoice_date) using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and new.invoice_date is distinct from old.invoice_date and app.fin_locked(old.project_id, old.invoice_date) then
    raise exception '% is closed for finance — the invoice date cannot be moved out of it', app.fin_month_label(old.invoice_date) using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists fin_lock_invoice on public.supplier_invoices;
create trigger fin_lock_invoice before insert or update on public.supplier_invoices
  for each row execute function app.trg_fin_lock_invoice();

-- Petty cash expenses: none recorded, changed or voided in a closed month (claiming them later is fine).
create or replace function app.trg_fin_lock_petty() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' and app.fin_locked(new.project_id, new.entry_date) then
    raise exception '% is closed for finance — record the expense in an open month', app.fin_month_label(new.entry_date) using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and app.fin_locked(old.project_id, old.entry_date)
     and (new.amount, new.entry_date, new.voided) is distinct from (old.amount, old.entry_date, old.voided) then
    raise exception '% is closed for finance — the expense cannot be changed or voided', app.fin_month_label(old.entry_date) using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists fin_lock_petty on public.petty_cash_entries;
create trigger fin_lock_petty before insert or update on public.petty_cash_entries
  for each row execute function app.trg_fin_lock_petty();

-- =============================================================================
-- C. PAYEE BANK DETAIL CHANGES (second person confirms)
-- =============================================================================
alter table public.suppliers add column if not exists bank_name text;
alter table public.suppliers add column if not exists bank_account text;
alter table public.labour_workers add column if not exists bank_name text;
alter table public.subcontractors add column if not exists bank_verified_by uuid references public.profiles (id);
alter table public.subcontractors add column if not exists bank_verified_at timestamptz;
alter table public.suppliers add column if not exists bank_verified_by uuid references public.profiles (id);
alter table public.suppliers add column if not exists bank_verified_at timestamptz;
alter table public.labour_workers add column if not exists bank_verified_by uuid references public.profiles (id);
alter table public.labour_workers add column if not exists bank_verified_at timestamptz;

create table if not exists public.payee_bank_changes (
  id                uuid primary key default gen_random_uuid(),
  number            text not null unique,
  payee_kind        text not null check (payee_kind in ('subcontractor','supplier','labour_worker')),
  payee_id          uuid not null,
  project_id        uuid references public.projects (id),     -- labour workers: their project; suppliers / subcontractors: company-wide
  payee_name        text not null,
  old_bank_name     text, old_bank_account text, old_tin text,
  new_bank_name     text, new_bank_account text, new_tin text,
  reason            text,
  status            text not null default 'pending' check (status in ('pending','confirmed','rejected','cancelled')),
  requested_by      uuid references public.profiles (id) default auth.uid(),
  requested_at      timestamptz not null default now(),
  decided_by        uuid references public.profiles (id),
  decided_at        timestamptz,
  decision_note     text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create unique index if not exists payee_bank_changes_one_pending on public.payee_bank_changes (payee_kind, payee_id) where status = 'pending';
alter table public.payee_bank_changes enable row level security;
revoke insert, update, delete on public.payee_bank_changes from anon, authenticated;
drop policy if exists payee_change_read on public.payee_bank_changes;
create policy payee_change_read on public.payee_bank_changes for select to authenticated
  using (app.is_payment_role() and (project_id is null or app.is_member(project_id)));

create or replace function app.payee_pending(p_kind text, p_id uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.payee_bank_changes c where c.payee_kind = p_kind and c.payee_id = p_id and c.status = 'pending')
$$;
revoke execute on function app.payee_pending(text, uuid) from public;

create or replace function app.payee_change_no() returns text
language plpgsql security definer set search_path = public as $$
declare v_n int;
begin
  perform pg_advisory_xact_lock(hashtext('payee-change-no'));
  select coalesce(max(nullif(substring(number from '-(\d+)$'), '')::int), 0) into v_n from public.payee_bank_changes;
  return 'BANK-' || lpad((v_n + 1)::text, 4, '0');
end $$;
revoke execute on function app.payee_change_no() from public;

-- Who confirms bank changes: finance / manager / admin on the project (labour workers) or anywhere (company payees).
create or replace function app.notify_payee_reviewers(c public.payee_bank_changes) returns void
language plpgsql security definer set search_path = public as $$
declare u record;
begin
  for u in select pr.id from public.profiles pr where pr.is_active and pr.role::text in ('finance','manager','admin')
             and pr.id is distinct from c.requested_by
             and (c.project_id is null or exists (select 1 from public.project_members m where m.project_id = c.project_id and m.user_id = pr.id)) loop
    perform app.notify_user(u.id, c.project_id, 'Confirm bank details change — ' || c.payee_name,
      c.number || ': a second person must confirm the new bank account / TIN before it is used for payments', 'payee_bank_change', c.id);
  end loop;
end $$;
revoke execute on function app.notify_payee_reviewers(public.payee_bank_changes) from public;

-- Bank / account / TIN edits by a signed-in user do not apply directly: they become a pending change and the old values stay.
create or replace function app.trg_payee_bank_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  n jsonb := to_jsonb(new); o jsonb := to_jsonb(old); v_kind text; c public.payee_bank_changes; v_name text; v_project uuid;
begin
  if auth.uid() is null or coalesce(current_setting('app.payee_apply', true), '') = 'on' then return new; end if;
  if (n ->> 'bank_name', n ->> 'bank_account', n ->> 'tin') is not distinct from (o ->> 'bank_name', o ->> 'bank_account', o ->> 'tin') then
    return new;
  end if;
  v_kind := case tg_table_name when 'subcontractors' then 'subcontractor' when 'suppliers' then 'supplier' else 'labour_worker' end;
  v_name := coalesce(n ->> 'name', n ->> 'full_name', '');
  v_project := nullif(n ->> 'project_id', '')::uuid;
  select * into c from public.payee_bank_changes where payee_kind = v_kind and payee_id = old.id and status = 'pending' for update;
  if found then
    update public.payee_bank_changes set new_bank_name = n ->> 'bank_name', new_bank_account = n ->> 'bank_account', new_tin = n ->> 'tin',
      requested_by = auth.uid(), requested_at = now(), updated_at = now() where id = c.id returning * into c;
  else
    insert into public.payee_bank_changes (number, payee_kind, payee_id, project_id, payee_name, old_bank_name, old_bank_account, old_tin,
      new_bank_name, new_bank_account, new_tin, requested_by)
    values (app.payee_change_no(), v_kind, old.id, v_project, v_name, o ->> 'bank_name', o ->> 'bank_account', o ->> 'tin',
      n ->> 'bank_name', n ->> 'bank_account', n ->> 'tin', auth.uid())
    returning * into c;
  end if;
  perform app.notify_payee_reviewers(c);
  -- keep the confirmed values until a second person confirms the change
  new := jsonb_populate_record(new, jsonb_build_object('bank_name', o -> 'bank_name', 'bank_account', o -> 'bank_account', 'tin', o -> 'tin'));
  return new;
end $$;
do $$
declare t text;
begin
  foreach t in array array['subcontractors','suppliers','labour_workers'] loop
    execute format('drop trigger if exists payee_bank_guard on public.%I', t);
    execute format('create trigger payee_bank_guard before update on public.%I for each row execute function app.trg_payee_bank_guard()', t);
  end loop;
end $$;

-- {payee_kind, payee_id, bank_name?, bank_account?, tin?, reason}: request a change explicitly (the forms may also just save).
create or replace function public.request_payee_change(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_kind text := p ->> 'payee_kind'; v_id uuid := (p ->> 'payee_id')::uuid; v_project uuid; c public.payee_bank_changes;
begin
  if v_seen is not null then return v_seen; end if;
  if not app.is_payment_role() and not app.has_role_txt('procurement') then raise exception 'Only payment staff change bank details' using errcode = '42501'; end if;
  if length(coalesce(trim(p ->> 'reason'), '')) < 5 then raise exception 'Say why the bank details change (e.g. the payee''s letter of …)'; end if;
  if v_kind = 'subcontractor' then
    update public.subcontractors set bank_name = coalesce(nullif(trim(p ->> 'bank_name'), ''), bank_name),
      bank_account = coalesce(nullif(trim(p ->> 'bank_account'), ''), bank_account), tin = coalesce(nullif(trim(p ->> 'tin'), ''), tin) where id = v_id;
  elsif v_kind = 'supplier' then
    update public.suppliers set bank_name = coalesce(nullif(trim(p ->> 'bank_name'), ''), bank_name),
      bank_account = coalesce(nullif(trim(p ->> 'bank_account'), ''), bank_account), tin = coalesce(nullif(trim(p ->> 'tin'), ''), tin) where id = v_id;
  elsif v_kind = 'labour_worker' then
    select project_id into v_project from public.labour_workers where id = v_id;
    if v_project is null then raise exception 'Worker not found'; end if;
    perform app.require_member(v_project);
    update public.labour_workers set bank_name = coalesce(nullif(trim(p ->> 'bank_name'), ''), bank_name),
      bank_account = coalesce(nullif(trim(p ->> 'bank_account'), ''), bank_account), tin = coalesce(nullif(trim(p ->> 'tin'), ''), tin) where id = v_id;
  else
    raise exception 'Unknown payee type %', v_kind;
  end if;
  if not found then raise exception 'Payee not found'; end if;
  select * into c from public.payee_bank_changes where payee_kind = v_kind and payee_id = v_id and status = 'pending';
  if not found then raise exception 'Nothing changed — enter the new bank, account or TIN'; end if;
  update public.payee_bank_changes set reason = trim(p ->> 'reason') where id = c.id;
  return app.op_done(p, 'request_payee_change', jsonb_build_object('ok', true, 'id', c.id, 'number', c.number));
end $$;

-- {change_id, action: confirm | reject | cancel, note}
create or replace function public.payee_change_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); c public.payee_bank_changes; a text := p ->> 'action'; v_note text := nullif(trim(p ->> 'note'), '');
begin
  if v_seen is not null then return v_seen; end if;
  select * into c from public.payee_bank_changes where id = (p ->> 'change_id')::uuid for update;
  if not found then raise exception 'Bank details change not found'; end if;
  if c.status <> 'pending' then raise exception '% is already %', c.number, c.status; end if;
  if c.project_id is not null then perform app.require_member(c.project_id); end if;
  if a = 'cancel' then
    if c.requested_by is distinct from auth.uid() and not app.has_role_txt('finance', 'admin') then
      raise exception 'Only the person who asked for it, finance or an administrator cancels this change' using errcode = '42501';
    end if;
    update public.payee_bank_changes set status = 'cancelled', decided_by = auth.uid(), decided_at = now(), decision_note = v_note where id = c.id;
  elsif a in ('confirm', 'reject') then
    if not app.has_role_txt('finance', 'manager', 'admin') then raise exception 'Only finance, a manager or an administrator confirms bank details' using errcode = '42501'; end if;
    if c.requested_by = auth.uid() then
      raise exception 'You asked for this change — a second person must confirm it' using errcode = '42501';
    end if;
    if a = 'reject' and v_note is null then raise exception 'Say why the change is rejected'; end if;
    if a = 'confirm' then
      perform app.require_mfa();
      perform set_config('app.payee_apply', 'on', true);
      if c.payee_kind = 'subcontractor' then
        update public.subcontractors set bank_name = c.new_bank_name, bank_account = c.new_bank_account, tin = c.new_tin,
          bank_verified_by = auth.uid(), bank_verified_at = now() where id = c.payee_id;
      elsif c.payee_kind = 'supplier' then
        update public.suppliers set bank_name = c.new_bank_name, bank_account = c.new_bank_account, tin = c.new_tin,
          bank_verified_by = auth.uid(), bank_verified_at = now() where id = c.payee_id;
      else
        update public.labour_workers set bank_name = c.new_bank_name, bank_account = c.new_bank_account, tin = c.new_tin,
          bank_verified_by = auth.uid(), bank_verified_at = now() where id = c.payee_id;
      end if;
      perform set_config('app.payee_apply', '', true);
    end if;
    update public.payee_bank_changes set status = case a when 'confirm' then 'confirmed' else 'rejected' end,
      decided_by = auth.uid(), decided_at = now(), decision_note = v_note where id = c.id;
    perform app.notify_user(c.requested_by, c.project_id, 'Bank details ' || case a when 'confirm' then 'confirmed' else 'rejected' end || ' — ' || c.payee_name,
      coalesce(v_note, c.number), 'payee_bank_change', c.id);
  else
    raise exception 'Unknown action %', a;
  end if;
  return app.op_done(p, 'payee_change_action', jsonb_build_object('ok', true, 'id', c.id,
    'status', (select status from public.payee_bank_changes where id = c.id)));
end $$;

-- Payments wait while a payee has a pending bank change, and are never dated in a closed month.
create or replace function app.trg_fin_pay_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  n jsonb := to_jsonb(new); o jsonb := to_jsonb(old); v_paid boolean; v_date date; v_kind text; v_payee uuid; v_name text;
begin
  v_paid := (n ->> 'status') in ('paid', 'settled') and (o ->> 'status') is distinct from (n ->> 'status');
  v_date := coalesce(nullif(n ->> 'payment_date', ''), nullif(n ->> 'settle_date', ''))::date;
  if v_date is not null and v_date is distinct from coalesce(nullif(o ->> 'payment_date', ''), nullif(o ->> 'settle_date', ''))::date
     and app.fin_locked(new.project_id, v_date) then
    raise exception '% is closed for finance — date the payment in an open month', app.fin_month_label(v_date) using errcode = '42501';
  end if;
  if not v_paid then return new; end if;
  if tg_table_name = 'sc_certificates' then
    select 'subcontractor', s.subcontractor_id, sc.name into v_kind, v_payee, v_name
      from public.subcontracts s join public.subcontractors sc on sc.id = s.subcontractor_id where s.id = (n ->> 'subcontract_id')::uuid;
  elsif tg_table_name = 'supplier_invoices' then
    select 'supplier', sp.id, sp.name into v_kind, v_payee, v_name from public.suppliers sp where sp.id = (n ->> 'supplier_id')::uuid;
  elsif tg_table_name = 'payroll_corrections' then
    select 'labour_worker', w.id, w.full_name into v_kind, v_payee, v_name from public.labour_workers w where w.id = (n ->> 'worker_id')::uuid;
  elsif tg_table_name = 'labour_payrolls' then
    select 'labour_worker', w.id, w.full_name into v_kind, v_payee, v_name
      from public.labour_payroll_lines l join public.labour_workers w on w.id = l.worker_id
     where l.payroll_id = new.id and app.payee_pending('labour_worker', w.id) limit 1;
  end if;
  if v_payee is not null and app.payee_pending(v_kind, v_payee) then
    raise exception 'Bank details of % are waiting for a second person to confirm — confirm or cancel the change before paying', v_name
      using errcode = '42501';
  end if;
  return new;
end $$;
do $$
declare t text;
begin
  foreach t in array array['sc_certificates','labour_payrolls','supplier_invoices','petty_cash_claims','payroll_corrections'] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop trigger if exists fin_pay_guard on public.%I', t);
      execute format('create trigger fin_pay_guard before update on public.%I for each row execute function app.trg_fin_pay_guard()', t);
    end if;
  end loop;
end $$;

-- =============================================================================
-- D. ADVANCES
-- =============================================================================
create table if not exists public.fin_advances (
  id                uuid primary key,
  project_id        uuid not null references public.projects (id),
  number            text not null unique,
  holder_kind       text not null check (holder_kind in ('staff','supplier','subcontractor')),
  holder_user_id    uuid references public.profiles (id),
  supplier_id       uuid references public.suppliers (id),
  subcontractor_id  uuid references public.subcontractors (id),
  holder_name       text not null,
  purpose           text not null,
  amount            numeric(18,2) not null check (amount > 0),         -- first issue asked for / approved
  ceiling           numeric(18,2) not null check (ceiling > 0),        -- most that may be outstanding at any time
  due_date          date not null,
  status            text not null default 'requested' check (status in ('requested','approved','issued','settled','rejected','cancelled')),
  requested_by      uuid references public.profiles (id) default auth.uid(),
  requested_at      timestamptz not null default now(),
  approved_by       uuid references public.profiles (id),
  approved_at       timestamptz,
  decision_note     text,
  closed_by         uuid references public.profiles (id),
  closed_at         timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  check (amount <= ceiling),
  check ((holder_kind = 'staff' and holder_user_id is not null) or (holder_kind = 'supplier' and supplier_id is not null)
         or (holder_kind = 'subcontractor' and subcontractor_id is not null))
);
create index if not exists fin_advances_project on public.fin_advances (project_id, status);

create table if not exists public.fin_advance_entries (
  id                 uuid primary key,
  advance_id         uuid not null references public.fin_advances (id),
  project_id         uuid not null references public.projects (id),
  kind               text not null check (kind in ('issue','support','refund','recovery','write_off')),
  entry_date         date not null,
  amount             numeric(18,2) not null check (amount > 0),
  method             text check (method in ('bank_transfer','cheque','cash')),
  reference          text,                    -- transfer / cheque no., receipt or invoice no.
  recovery_doc_type  text check (recovery_doc_type in ('sc_certificate','payroll','supplier_invoice','other')),
  recovery_doc       text,
  cost_category      text check (cost_category in ('labour','equipment','material_direct','overhead','other')),
  evidence_path      text,
  note               text,
  recorded_by        uuid references public.profiles (id) default auth.uid(),
  created_at         timestamptz not null default now()
);
create index if not exists fin_advance_entries_adv on public.fin_advance_entries (advance_id, entry_date);

alter table public.fin_advances enable row level security;
alter table public.fin_advance_entries enable row level security;
revoke insert, update, delete on public.fin_advances, public.fin_advance_entries from anon, authenticated;
-- Payment roles see the project's advances; a staff holder sees their own.
drop policy if exists fin_adv_read on public.fin_advances;
create policy fin_adv_read on public.fin_advances for select to authenticated
  using (app.can_see_payments(project_id) or (holder_user_id = auth.uid() and app.is_member(project_id)));
drop policy if exists fin_adv_entry_read on public.fin_advance_entries;
create policy fin_adv_entry_read on public.fin_advance_entries for select to authenticated
  using (app.can_see_payments(project_id)
         or exists (select 1 from public.fin_advances a where a.id = advance_id and a.holder_user_id = auth.uid() and app.is_member(a.project_id)));
drop trigger if exists immutable on public.fin_advance_entries;
create trigger immutable before update or delete on public.fin_advance_entries for each row execute function app.block_mutation();
drop trigger if exists touch_updated_at on public.fin_advances;
create trigger touch_updated_at before update on public.fin_advances for each row execute function app.touch_updated_at();
drop trigger if exists audit on public.fin_advances;
create trigger audit after insert or update or delete on public.fin_advances for each row execute function app.audit();

create or replace function app.advance_balance(p_advance uuid) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce(sum(case when kind = 'issue' then amount else -amount end), 0) from public.fin_advance_entries where advance_id = p_advance
$$;
revoke execute on function app.advance_balance(uuid) from public;

create or replace view public.v_fin_advances with (security_invoker = true) as
select a.*,
  coalesce(t.issued, 0) as issued, coalesce(t.supported, 0) as supported, coalesce(t.refunded, 0) as refunded,
  coalesce(t.recovered, 0) as recovered, coalesce(t.written_off, 0) as written_off,
  coalesce(t.issued, 0) - coalesce(t.supported, 0) - coalesce(t.refunded, 0) - coalesce(t.recovered, 0) - coalesce(t.written_off, 0) as balance,
  (a.status = 'issued' and a.due_date < app.eat_date(now())
     and coalesce(t.issued, 0) - coalesce(t.supported, 0) - coalesce(t.refunded, 0) - coalesce(t.recovered, 0) - coalesce(t.written_off, 0) > 0) as overdue,
  t.last_entry
from public.fin_advances a
left join lateral (
  select sum(e.amount) filter (where e.kind = 'issue') issued, sum(e.amount) filter (where e.kind = 'support') supported,
         sum(e.amount) filter (where e.kind = 'refund') refunded, sum(e.amount) filter (where e.kind = 'recovery') recovered,
         sum(e.amount) filter (where e.kind = 'write_off') written_off, max(e.entry_date) last_entry
  from public.fin_advance_entries e where e.advance_id = a.id) t on true;

-- {id, project_id, holder_kind, holder_user_id | supplier_id | subcontractor_id, purpose, amount, ceiling?, due_date}
create or replace function public.save_advance(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid; a public.fin_advances;
  v_kind text := coalesce(p ->> 'holder_kind', 'staff'); v_user uuid; v_sup uuid; v_sub uuid; v_name text;
  v_amount numeric := (p ->> 'amount')::numeric; v_ceiling numeric := coalesce(nullif(p ->> 'ceiling', '')::numeric, (p ->> 'amount')::numeric);
  v_due date := nullif(p ->> 'due_date', '')::date; v_no text;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_member(v_project);
  if app.is_external() or app.has_role_txt('client') then raise exception 'Advances are for company staff' using errcode = '42501'; end if;
  select * into a from public.fin_advances where id = v_id for update;
  if found and a.status <> 'requested' then raise exception '% is % — it can no longer be edited', a.number, a.status; end if;
  if found and a.requested_by is distinct from auth.uid() and not app.has_role_txt('finance', 'admin') then
    raise exception 'Only the person who asked for it or finance edits this advance' using errcode = '42501';
  end if;
  if v_kind = 'staff' then
    v_user := coalesce(nullif(p ->> 'holder_user_id', '')::uuid, auth.uid());
    if v_user <> auth.uid() and not app.has_role_txt('finance', 'coordinator', 'manager', 'admin') then
      raise exception 'You can ask for an advance for yourself only' using errcode = '42501';
    end if;
    select full_name into v_name from public.profiles where id = v_user;
  elsif v_kind = 'supplier' then
    perform app.fin_act(v_project, 'finance', 'procurement', 'coordinator', 'manager', 'admin');
    v_sup := (p ->> 'supplier_id')::uuid; select name into v_name from public.suppliers where id = v_sup;
  elsif v_kind = 'subcontractor' then
    perform app.fin_act(v_project, 'finance', 'office_engineer', 'coordinator', 'manager', 'admin');
    v_sub := (p ->> 'subcontractor_id')::uuid; select name into v_name from public.subcontractors where id = v_sub;
  else
    raise exception 'Unknown holder type %', v_kind;
  end if;
  if v_name is null then raise exception 'Choose who receives the advance'; end if;
  if length(coalesce(trim(p ->> 'purpose'), '')) < 3 then raise exception 'Say what the advance is for'; end if;
  if v_amount is null or v_amount <= 0 then raise exception 'Enter the amount'; end if;
  if v_ceiling < v_amount then raise exception 'The ceiling cannot be lower than the amount'; end if;
  if v_due is null or v_due < app.eat_date(now()) then raise exception 'Enter when it must be settled (today or later)'; end if;
  v_no := coalesce(a.number, app.pay_next_no(v_project, 'ADV', 'fin_advances'));
  insert into public.fin_advances (id, project_id, number, holder_kind, holder_user_id, supplier_id, subcontractor_id, holder_name, purpose,
    amount, ceiling, due_date, requested_by)
  values (v_id, v_project, v_no, v_kind, v_user, v_sup, v_sub, v_name, trim(p ->> 'purpose'), v_amount, v_ceiling, v_due, auth.uid())
  on conflict (id) do update set holder_kind = excluded.holder_kind, holder_user_id = excluded.holder_user_id, supplier_id = excluded.supplier_id,
    subcontractor_id = excluded.subcontractor_id, holder_name = excluded.holder_name, purpose = excluded.purpose, amount = excluded.amount,
    ceiling = excluded.ceiling, due_date = excluded.due_date;
  if a.id is null then
    perform app.notify_roles_txt(v_project, '{manager}', 'Advance to approve — ' || v_name,
      v_no || ': ' || to_char(v_amount, 'FM999,999,999,990.00') || ' ETB for ' || trim(p ->> 'purpose'), 'fin_advance', v_id);
  end if;
  return app.op_done(p, 'save_advance', jsonb_build_object('ok', true, 'id', v_id, 'number', v_no));
end $$;

-- Issue money on an advance (first issue or a top-up), up to the ceiling outstanding.
create or replace function app.advance_issue(p_advance uuid, p_amount numeric, p_method text, p_ref text, p_date date, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare a public.fin_advances; v_bal numeric;
begin
  select * into a from public.fin_advances where id = p_advance for update;
  if a.status not in ('approved', 'issued') then raise exception '% is % — it must be approved before money is issued', a.number, a.status; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Enter the amount issued'; end if;
  if coalesce(p_method, '') not in ('bank_transfer','cheque','cash') then raise exception 'Choose how it was paid'; end if;
  if p_method <> 'cash' and nullif(trim(p_ref), '') is null then raise exception 'Enter the transfer / cheque reference'; end if;
  if p_date is null or p_date > app.eat_date(now()) then raise exception 'Enter the date it was paid (not in the future)'; end if;
  if app.fin_locked(a.project_id, p_date) then raise exception '% is closed for finance — date it in an open month', app.fin_month_label(p_date); end if;
  if (a.holder_kind = 'supplier' and app.payee_pending('supplier', a.supplier_id))
     or (a.holder_kind = 'subcontractor' and app.payee_pending('subcontractor', a.subcontractor_id)) then
    raise exception 'Bank details of % are waiting for a second person to confirm — confirm or cancel the change before paying', a.holder_name;
  end if;
  v_bal := app.advance_balance(a.id);
  if v_bal + p_amount > a.ceiling + 0.005 then
    raise exception 'That would leave % ETB outstanding — the ceiling of % is % ETB', to_char(v_bal + p_amount, 'FM999,999,990.00'),
      a.number, to_char(a.ceiling, 'FM999,999,990.00');
  end if;
  insert into public.fin_advance_entries (id, advance_id, project_id, kind, entry_date, amount, method, reference, note)
  values (gen_random_uuid(), a.id, a.project_id, 'issue', p_date, p_amount, p_method, nullif(trim(p_ref), ''), nullif(trim(p_note), ''));
  update public.fin_advances set status = 'issued' where id = a.id and status = 'approved';
  if a.holder_user_id is not null then
    perform app.notify_user(a.holder_user_id, a.project_id, 'Advance paid — ' || a.number,
      to_char(p_amount, 'FM999,999,990.00') || ' ETB · settle with receipts by ' || to_char(a.due_date, 'DD Mon YYYY'), 'fin_advance', a.id);
  end if;
end $$;
revoke execute on function app.advance_issue(uuid, numeric, text, text, date, text) from public;

-- {advance_id, action: approve | reject | cancel | issue | support | refund | recovery | write_off | settle, ...}
create or replace function public.advance_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); a public.fin_advances; v text := p ->> 'action'; v_note text := nullif(trim(p ->> 'note'), '');
  v_amt numeric := nullif(p ->> 'amount', '')::numeric; v_date date := coalesce(nullif(p ->> 'entry_date', '')::date, app.eat_date(now()));
  v_bal numeric; v_cat text := coalesce(nullif(p ->> 'cost_category', ''), 'overhead'); v_eid uuid := gen_random_uuid();
begin
  if v_seen is not null then return v_seen; end if;
  select * into a from public.fin_advances where id = (p ->> 'advance_id')::uuid for update;
  if not found then raise exception 'Advance not found'; end if;
  if v in ('approve', 'reject') then
    perform app.fin_act(a.project_id, 'manager', 'admin');
    if a.status <> 'requested' then raise exception '% is % — only a requested advance is decided', a.number, a.status; end if;
    if a.requested_by = auth.uid() or a.holder_user_id = auth.uid() then
      raise exception 'You asked for or receive this advance — another person must decide it' using errcode = '42501';
    end if;
    if v = 'reject' and v_note is null then raise exception 'Say why the advance is rejected'; end if;
    if v = 'approve' then perform app.require_mfa(); end if;
    update public.fin_advances set status = case v when 'approve' then 'approved' else 'rejected' end, approved_by = auth.uid(), approved_at = now(),
      decision_note = v_note where id = a.id;
    perform app.notify_user(a.requested_by, a.project_id, 'Advance ' || a.number || ' ' || case v when 'approve' then 'approved' else 'rejected' end,
      coalesce(v_note, a.purpose), 'fin_advance', a.id);
    if v = 'approve' then
      perform app.notify_roles_txt(a.project_id, '{finance}', 'Advance approved — to pay', a.number || ' · ' || a.holder_name || ' · '
        || to_char(a.amount, 'FM999,999,990.00') || ' ETB', 'fin_advance', a.id);
    end if;
  elsif v = 'cancel' then
    if a.status not in ('requested', 'approved') then raise exception '% is % — it can no longer be cancelled', a.number, a.status; end if;
    if a.requested_by is distinct from auth.uid() then perform app.fin_act(a.project_id, 'finance', 'manager', 'admin'); end if;
    update public.fin_advances set status = 'cancelled', decision_note = coalesce(v_note, decision_note) where id = a.id;
  elsif v = 'issue' then
    perform app.fin_act(a.project_id, 'finance', 'admin');
    perform app.advance_issue(a.id, coalesce(v_amt, case when a.status = 'approved' then a.amount end), p ->> 'method', p ->> 'reference', v_date, v_note);
  elsif v in ('support', 'refund', 'recovery', 'write_off') then
    if v = 'write_off' then perform app.fin_act(a.project_id, 'manager', 'admin'); perform app.require_mfa();
    else perform app.fin_act(a.project_id, 'finance', 'admin'); end if;
    if a.status <> 'issued' then raise exception '% is % — nothing is outstanding on it', a.number, a.status; end if;
    if v_amt is null or v_amt <= 0 then raise exception 'Enter the amount'; end if;
    if v_date > app.eat_date(now()) then raise exception 'The date cannot be in the future'; end if;
    if app.fin_locked(a.project_id, v_date) then raise exception '% is closed for finance — date it in an open month', app.fin_month_label(v_date); end if;
    v_bal := app.advance_balance(a.id);
    if v_amt > v_bal + 0.005 then
      raise exception 'Only % ETB is outstanding on %', to_char(v_bal, 'FM999,999,990.00'), a.number;
    end if;
    if v = 'support' and nullif(trim(p ->> 'reference'), '') is null then raise exception 'Enter the receipt or invoice number'; end if;
    if v = 'recovery' and nullif(trim(p ->> 'recovery_doc'), '') is null then raise exception 'Enter the payroll, certificate or invoice it was taken from'; end if;
    if v = 'write_off' and v_note is null then raise exception 'Say why the balance is written off'; end if;
    insert into public.fin_advance_entries (id, advance_id, project_id, kind, entry_date, amount, method, reference, recovery_doc_type, recovery_doc,
      cost_category, evidence_path, note)
    values (v_eid, a.id, a.project_id, v, v_date, v_amt, nullif(p ->> 'method', ''), nullif(trim(p ->> 'reference'), ''),
      case when v = 'recovery' then coalesce(nullif(p ->> 'recovery_doc_type', ''), 'other') end, nullif(trim(p ->> 'recovery_doc'), ''),
      case when v = 'support' and a.holder_kind = 'staff' then v_cat end, nullif(p ->> 'evidence_path', ''), v_note);
    -- money a staff member spent from the advance is project cost (supplier / subcontractor advances are costed by their invoice)
    if v in ('support', 'write_off') and a.holder_kind = 'staff' then
      perform app.pay_cost(a.project_id, a.number || '-' || upper(left(v, 1)) || substr(v_eid::text, 1, 6), v_date,
        case when v = 'support' then v_cat else 'overhead' end, null, null,
        'Advance ' || a.number || ' (' || a.holder_name || '): ' || case when v = 'support' then coalesce(trim(p ->> 'reference'), '') || ' ' || coalesce(v_note, a.purpose)
                                                                        else 'written off — ' || v_note end,
        null, null, null, null, v_amt, 'advance', a.number);
    end if;
  elsif v = 'settle' then
    perform app.fin_act(a.project_id, 'finance', 'admin');
    if a.status <> 'issued' then raise exception '% is % — only an issued advance is settled', a.number, a.status; end if;
    v_bal := app.advance_balance(a.id);
    if abs(v_bal) > 0.005 then raise exception '% ETB is still outstanding on % — record receipts, a refund or a recovery first',
      to_char(v_bal, 'FM999,999,990.00'), a.number; end if;
    update public.fin_advances set status = 'settled', closed_by = auth.uid(), closed_at = now() where id = a.id;
  else
    raise exception 'Unknown action %', v;
  end if;
  return app.op_done(p, 'advance_action', jsonb_build_object('ok', true, 'id', a.id,
    'status', (select status from public.fin_advances where id = a.id), 'balance', app.advance_balance(a.id)));
end $$;

-- Daily: holders and finance hear about advances past their settle-by date.
create or replace function app.advance_reminders() returns int
language plpgsql security definer set search_path = public as $$
declare r record; n int := 0;
begin
  for r in select * from public.v_fin_advances v where v.overdue
             and not exists (select 1 from public.notifications x where x.entity_type = 'fin_advance' and x.entity_id = v.id
                               and x.created_at > now() - interval '20 hours' and x.title like 'Advance overdue%') loop
    if r.holder_user_id is not null then
      perform app.notify_user(r.holder_user_id, r.project_id, 'Advance overdue — ' || r.number,
        to_char(r.balance, 'FM999,999,990.00') || ' ETB not yet supported or refunded (due ' || to_char(r.due_date, 'DD Mon') || ')', 'fin_advance', r.id);
    end if;
    perform app.notify_roles_txt(r.project_id, '{finance}', 'Advance overdue — ' || r.number || ' (' || r.holder_name || ')',
      to_char(r.balance, 'FM999,999,990.00') || ' ETB outstanding since ' || to_char(r.due_date, 'DD Mon'), 'fin_advance', r.id);
    n := n + 1;
  end loop;
  return n;
end $$;
revoke execute on function app.advance_reminders() from public;
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule('sm-advance-reminders') where exists (select 1 from cron.job where jobname = 'sm-advance-reminders');
    perform cron.schedule('sm-advance-reminders', '15 6 * * *', 'select app.advance_reminders()');
  end if;
exception when others then null;
end $$;

-- =============================================================================
-- E. COMPANY BANK ACCOUNTS AND PAYMENT BATCHES
-- =============================================================================
create table if not exists public.company_bank_accounts (
  id          uuid primary key,
  name        text not null,
  bank_name   text not null,
  account_no  text not null,
  currency    text not null default 'ETB',
  project_id  uuid references public.projects (id),        -- null = company account used by every project
  is_active   boolean not null default true,
  created_by  uuid references public.profiles (id) default auth.uid(),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create unique index if not exists company_bank_accounts_no on public.company_bank_accounts (bank_name, account_no);
alter table public.company_bank_accounts enable row level security;
revoke insert, update, delete on public.company_bank_accounts from anon, authenticated;
drop policy if exists bank_account_read on public.company_bank_accounts;
create policy bank_account_read on public.company_bank_accounts for select to authenticated
  using (app.is_payment_role() and (project_id is null or app.is_member(project_id)));

create table if not exists public.payment_batches (
  id              uuid primary key,
  project_id      uuid not null references public.projects (id),
  number          text not null unique,
  bank_account_id uuid not null references public.company_bank_accounts (id),
  method          text not null check (method in ('bank_transfer','cheque')),
  value_date      date not null,
  status          text not null default 'draft' check (status in ('draft','submitted','approved','sent','cancelled')),
  total           numeric(18,2) not null default 0,
  line_count      int not null default 0,
  note            text,
  return_comment  text,
  prepared_by     uuid references public.profiles (id) default auth.uid(),
  submitted_at    timestamptz,
  approved_by     uuid references public.profiles (id),
  approved_at     timestamptz,
  sent_by         uuid references public.profiles (id),
  sent_at         timestamptz,
  cancel_reason   text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists payment_batches_project on public.payment_batches (project_id, status);

create table if not exists public.payment_batch_lines (
  id            uuid primary key default gen_random_uuid(),
  batch_id      uuid not null references public.payment_batches (id) on delete cascade,
  project_id    uuid not null references public.projects (id),
  line_no       int not null,
  doc_type      text not null check (doc_type in ('sc_certificate','payroll','supplier_invoice','petty_cash','payroll_correction','advance')),
  doc_id        uuid not null,
  doc_number    text not null,
  payee_name    text not null,
  payee_account text,
  amount        numeric(18,2) not null check (amount > 0),
  reference     text,
  status        text not null default 'included' check (status in ('included','paid','removed')),
  created_at    timestamptz not null default now()
);
create unique index if not exists payment_batch_lines_one_live on public.payment_batch_lines (doc_type, doc_id) where status in ('included','paid');
create index if not exists payment_batch_lines_batch on public.payment_batch_lines (batch_id, line_no);

alter table public.payment_batches enable row level security;
alter table public.payment_batch_lines enable row level security;
revoke insert, update, delete on public.payment_batches, public.payment_batch_lines from anon, authenticated;
drop policy if exists batch_read on public.payment_batches;
create policy batch_read on public.payment_batches for select to authenticated using (app.can_see_payments(project_id));
drop policy if exists batch_line_read on public.payment_batch_lines;
create policy batch_line_read on public.payment_batch_lines for select to authenticated using (app.can_see_payments(project_id));
drop trigger if exists touch_updated_at on public.payment_batches;
create trigger touch_updated_at before update on public.payment_batches for each row execute function app.touch_updated_at();
drop trigger if exists audit on public.payment_batches;
create trigger audit after insert or update or delete on public.payment_batches for each row execute function app.audit();
drop trigger if exists mfa_step_up on public.payment_batches;
create trigger mfa_step_up before update on public.payment_batches for each row execute function app.mfa_step_up('approved', 'sent');

-- {id, name, bank_name, account_no, currency?, project_id?, is_active?}
create or replace function public.save_bank_account(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.fin_company_act('finance', 'admin');
  if nullif(trim(p ->> 'name'), '') is null or nullif(trim(p ->> 'bank_name'), '') is null or nullif(trim(p ->> 'account_no'), '') is null then
    raise exception 'Enter the name, bank and account number';
  end if;
  if nullif(p ->> 'project_id', '') is not null then perform app.require_member((p ->> 'project_id')::uuid); end if;
  insert into public.company_bank_accounts (id, name, bank_name, account_no, currency, project_id, is_active)
  values (v_id, trim(p ->> 'name'), trim(p ->> 'bank_name'), trim(p ->> 'account_no'), coalesce(nullif(p ->> 'currency', ''), 'ETB'),
    nullif(p ->> 'project_id', '')::uuid, coalesce((p ->> 'is_active')::boolean, true))
  on conflict (id) do update set name = excluded.name, bank_name = excluded.bank_name, account_no = excluded.account_no,
    currency = excluded.currency, project_id = excluded.project_id, is_active = excluded.is_active, updated_at = now();
  return app.op_done(p, 'save_bank_account', jsonb_build_object('ok', true, 'id', v_id));
end $$;

-- Approved documents waiting for payment on the project (not already in a live batch).
create or replace function public.payable_documents(p_project uuid)
returns table (doc_type text, doc_id uuid, doc_number text, payee_name text, payee_account text, amount numeric,
               approved_at timestamptz, blocked text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not app.can_see_payments(p_project) then return; end if;
  return query
  select x.doc_type, x.doc_id, x.doc_number, x.payee_name, x.payee_account, x.amount, x.approved_at,
         case when x.pending then 'Bank details change waiting for confirmation' end
  from (
    select 'sc_certificate'::text doc_type, c.id doc_id, c.number doc_number, sc.name payee_name,
           nullif(concat_ws(' ', sc.bank_name, sc.bank_account), '') payee_account, c.net_payable amount, c.approved_at,
           app.payee_pending('subcontractor', sc.id) pending
    from public.sc_certificates c join public.subcontracts s on s.id = c.subcontract_id join public.subcontractors sc on sc.id = s.subcontractor_id
    where c.project_id = p_project and c.status = 'approved' and c.net_payable > 0
    union all
    select 'payroll', r.id, r.number, 'Labour payroll ' || r.number, 'Workers'' accounts', r.net, r.approved_at,
           exists (select 1 from public.labour_payroll_lines l where l.payroll_id = r.id and app.payee_pending('labour_worker', l.worker_id))
    from public.labour_payrolls r where r.project_id = p_project and r.status = 'approved' and r.net > 0
    union all
    select 'supplier_invoice', i.id, i.number, sp.name, nullif(concat_ws(' ', sp.bank_name, sp.bank_account), ''), i.net_payable, i.approved_at,
           app.payee_pending('supplier', sp.id)
    from public.supplier_invoices i join public.suppliers sp on sp.id = i.supplier_id
    where i.project_id = p_project and i.status = 'approved' and i.net_payable > 0
    union all
    select 'petty_cash', pc.id, pc.number, coalesce(pr.full_name, 'Petty cash') || ' (petty cash)', null, pc.total, pc.approved_at, false
    from public.petty_cash_claims pc join public.petty_cash_floats f on f.id = pc.float_id left join public.profiles pr on pr.id = f.custodian_id
    where pc.project_id = p_project and pc.status = 'approved' and pc.total > 0
    union all
    select 'payroll_correction', pk.id, pk.number, w.full_name, w.bank_account, pk.net, pk.approved_at, app.payee_pending('labour_worker', w.id)
    from public.payroll_corrections pk join public.labour_workers w on w.id = pk.worker_id
    where pk.project_id = p_project and pk.status = 'approved' and pk.kind = 'supplementary' and pk.net > 0
    union all
    select 'advance', a.id, a.number, a.holder_name,
           case a.holder_kind when 'supplier' then (select nullif(concat_ws(' ', s2.bank_name, s2.bank_account), '') from public.suppliers s2 where s2.id = a.supplier_id)
                              when 'subcontractor' then (select nullif(concat_ws(' ', s3.bank_name, s3.bank_account), '') from public.subcontractors s3 where s3.id = a.subcontractor_id) end,
           a.amount, a.approved_at,
           (a.holder_kind = 'supplier' and app.payee_pending('supplier', a.supplier_id)) or (a.holder_kind = 'subcontractor' and app.payee_pending('subcontractor', a.subcontractor_id))
    from public.fin_advances a where a.project_id = p_project and a.status = 'approved'
  ) x
  where not exists (select 1 from public.payment_batch_lines bl where bl.doc_type = x.doc_type and bl.doc_id = x.doc_id and bl.status in ('included','paid'))
  order by x.approved_at nulls last, x.doc_number;
end $$;
revoke execute on function public.payable_documents(uuid) from public, anon;
grant execute on function public.payable_documents(uuid) to authenticated;

create or replace function app.batch_totals(p_batch uuid) returns void
language sql security definer set search_path = public as $$
  update public.payment_batches b set total = coalesce((select sum(amount) from public.payment_batch_lines l where l.batch_id = b.id and l.status <> 'removed'), 0),
    line_count = (select count(*) from public.payment_batch_lines l where l.batch_id = b.id and l.status <> 'removed') where b.id = p_batch
$$;
revoke execute on function app.batch_totals(uuid) from public;

-- {id, project_id, bank_account_id, method, value_date, note?, docs: [{doc_type, doc_id}]}: draft batches only.
create or replace function public.save_payment_batch(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid; b public.payment_batches;
  d jsonb; r record; n int := 0; v_no text; v_date date := (p ->> 'value_date')::date;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.fin_act(v_project, 'finance', 'admin');
  select * into b from public.payment_batches where id = v_id for update;
  if found and b.status not in ('draft') then raise exception '% is % — return it to draft to change it', b.number, b.status; end if;
  if found and b.project_id <> v_project then raise exception 'Batch belongs to another project'; end if;
  if coalesce(p ->> 'method', '') not in ('bank_transfer', 'cheque') then raise exception 'Choose bank transfer or cheque'; end if;
  if v_date is null then raise exception 'Enter the value date'; end if;
  if app.fin_locked(v_project, v_date) then raise exception '% is closed for finance — choose a value date in an open month', app.fin_month_label(v_date); end if;
  if not exists (select 1 from public.company_bank_accounts a where a.id = (p ->> 'bank_account_id')::uuid and a.is_active
                   and (a.project_id is null or a.project_id = v_project)) then
    raise exception 'Choose the company bank account to pay from';
  end if;
  if jsonb_array_length(coalesce(p -> 'docs', '[]'::jsonb)) = 0 then raise exception 'Add at least one payment to the batch'; end if;
  v_no := coalesce(b.number, app.pay_next_no(v_project, 'PB', 'payment_batches'));
  insert into public.payment_batches (id, project_id, number, bank_account_id, method, value_date, note, prepared_by)
  values (v_id, v_project, v_no, (p ->> 'bank_account_id')::uuid, p ->> 'method', v_date, nullif(trim(p ->> 'note'), ''), auth.uid())
  on conflict (id) do update set bank_account_id = excluded.bank_account_id, method = excluded.method, value_date = excluded.value_date,
    note = excluded.note, return_comment = null;
  delete from public.payment_batch_lines where batch_id = v_id;
  for d in select * from jsonb_array_elements(p -> 'docs') loop
    select * into r from public.payable_documents(v_project) x where x.doc_type = d ->> 'doc_type' and x.doc_id = (d ->> 'doc_id')::uuid;
    if not found then raise exception 'A payment in the list is no longer approved and unpaid, or is already in another batch — reload and try again'; end if;
    if r.blocked is not null then raise exception '%: %', r.doc_number, r.blocked; end if;
    n := n + 1;
    insert into public.payment_batch_lines (batch_id, project_id, line_no, doc_type, doc_id, doc_number, payee_name, payee_account, amount)
    values (v_id, v_project, n, r.doc_type, r.doc_id, r.doc_number, r.payee_name, r.payee_account, r.amount);
  end loop;
  perform app.batch_totals(v_id);
  return app.op_done(p, 'save_payment_batch', jsonb_build_object('ok', true, 'id', v_id, 'number', v_no, 'lines', n,
    'total', (select total from public.payment_batches where id = v_id)));
end $$;

-- Pay one document of a sent batch through its own approval function (same rules, events and notifications).
create or replace function app.batch_pay_line(l public.payment_batch_lines, p_method text, p_ref text, p_date date) returns void
language plpgsql security definer set search_path = public as $$
begin
  if l.doc_type in ('sc_certificate', 'payroll') then
    perform public.payment_action(jsonb_build_object('op_id', gen_random_uuid(), 'doc_type', l.doc_type, 'id', l.doc_id, 'action', 'pay',
      'payment_method', p_method, 'payment_ref', p_ref, 'payment_date', p_date));
  elsif l.doc_type in ('supplier_invoice', 'petty_cash') then
    perform public.finance_doc_action(jsonb_build_object('op_id', gen_random_uuid(), 'doc_type', l.doc_type, 'id', l.doc_id, 'action', 'pay',
      'payment_method', p_method, 'payment_ref', p_ref, 'payment_date', p_date));
  elsif l.doc_type = 'payroll_correction' then
    perform public.payroll_correction_action(jsonb_build_object('op_id', gen_random_uuid(), 'correction_id', l.doc_id, 'action', 'settle',
      'settle_method', p_method, 'settle_ref', p_ref, 'settle_date', p_date));
  elsif l.doc_type = 'advance' then
    perform app.advance_issue(l.doc_id, l.amount, p_method, p_ref, p_date, 'Paid in batch');
  end if;
end $$;
revoke execute on function app.batch_pay_line(public.payment_batch_lines, text, text, date) from public;

-- {batch_id, action: submit | approve | return | send | cancel, comment?, refs?: {line_id: reference}}
create or replace function public.payment_batch_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); b public.payment_batches; a text := p ->> 'action'; v_c text := nullif(trim(p ->> 'comment'), '');
  l public.payment_batch_lines; v_ref text;
begin
  if v_seen is not null then return v_seen; end if;
  select * into b from public.payment_batches where id = (p ->> 'batch_id')::uuid for update;
  if not found then raise exception 'Payment batch not found'; end if;
  if a = 'submit' then
    perform app.fin_act(b.project_id, 'finance', 'admin');
    if b.status <> 'draft' then raise exception '% is % — only a draft is submitted', b.number, b.status; end if;
    if b.line_count = 0 then raise exception 'The batch is empty'; end if;
    update public.payment_batches set status = 'submitted', submitted_at = now() where id = b.id;
    perform app.notify_roles_txt(b.project_id, '{manager}', 'Payment batch to approve — ' || b.number,
      b.line_count || ' payment(s) · ' || to_char(b.total, 'FM999,999,999,990.00') || ' ETB', 'payment_batch', b.id);
  elsif a = 'approve' then
    perform app.fin_act(b.project_id, 'manager', 'admin');
    if b.status <> 'submitted' then raise exception '% is % — only a submitted batch is approved', b.number, b.status; end if;
    if b.prepared_by = auth.uid() then raise exception 'You prepared % — another person must approve it', b.number using errcode = '42501'; end if;
    perform app.require_mfa();
    for l in select * from public.payment_batch_lines where batch_id = b.id and status = 'included' loop
      -- still approved and unpaid (the document's own status) and no bank change waiting
      if not app.batch_doc_payable(l) then
        raise exception '% in the batch is no longer approved and unpaid — return the batch to finance', l.doc_number;
      end if;
    end loop;
    update public.payment_batches set status = 'approved', approved_by = auth.uid(), approved_at = now() where id = b.id;
    perform app.notify_user(b.prepared_by, b.project_id, 'Payment batch approved — ' || b.number, 'Send it to the bank and record the references', 'payment_batch', b.id);
  elsif a = 'return' then
    perform app.fin_act(b.project_id, 'manager', 'admin');
    if b.status not in ('submitted', 'approved') then raise exception '% is % — it cannot be returned', b.number, b.status; end if;
    if v_c is null then raise exception 'Say why the batch is returned'; end if;
    update public.payment_batches set status = 'draft', return_comment = v_c, approved_by = null, approved_at = null where id = b.id;
    perform app.notify_user(b.prepared_by, b.project_id, 'Payment batch returned — ' || b.number, v_c, 'payment_batch', b.id);
  elsif a = 'send' then
    perform app.fin_act(b.project_id, 'finance', 'admin');
    if b.status <> 'approved' then raise exception '% is % — it must be approved before it is sent', b.number, b.status; end if;
    if b.value_date > app.eat_date(now()) then raise exception 'The value date is %. Send the batch on or after that day', to_char(b.value_date, 'DD Mon YYYY'); end if;
    if app.fin_locked(b.project_id, b.value_date) then raise exception '% is closed for finance — return the batch and change the value date', app.fin_month_label(b.value_date); end if;
    for l in select * from public.payment_batch_lines where batch_id = b.id and status = 'included' order by line_no loop
      v_ref := coalesce(nullif(trim(p -> 'refs' ->> l.id::text), ''), b.number || '/' || l.line_no);
      perform app.batch_pay_line(l, b.method, v_ref, b.value_date);
      update public.payment_batch_lines set status = 'paid', reference = v_ref where id = l.id;
    end loop;
    update public.payment_batches set status = 'sent', sent_by = auth.uid(), sent_at = now() where id = b.id;
  elsif a = 'cancel' then
    perform app.fin_act(b.project_id, 'finance', 'manager', 'admin');
    if b.status in ('sent', 'cancelled') then raise exception '% is % — it can no longer be cancelled', b.number, b.status; end if;
    if v_c is null then raise exception 'Say why the batch is cancelled'; end if;
    update public.payment_batch_lines set status = 'removed' where batch_id = b.id;
    update public.payment_batches set status = 'cancelled', cancel_reason = v_c where id = b.id;
  else
    raise exception 'Unknown action %', a;
  end if;
  return app.op_done(p, 'payment_batch_action', jsonb_build_object('ok', true, 'id', b.id,
    'status', (select status from public.payment_batches where id = b.id)));
end $$;

-- A batch line's document is still approved and unpaid, and its payee has no bank change waiting.
create or replace function app.batch_doc_payable(l public.payment_batch_lines) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare v_ok boolean;
begin
  if l.doc_type = 'sc_certificate' then
    select c.status = 'approved' and not app.payee_pending('subcontractor', s.subcontractor_id) into v_ok
      from public.sc_certificates c join public.subcontracts s on s.id = c.subcontract_id where c.id = l.doc_id;
  elsif l.doc_type = 'payroll' then
    select r.status = 'approved' and not exists (select 1 from public.labour_payroll_lines x where x.payroll_id = r.id and app.payee_pending('labour_worker', x.worker_id))
      into v_ok from public.labour_payrolls r where r.id = l.doc_id;
  elsif l.doc_type = 'supplier_invoice' then
    select i.status = 'approved' and not app.payee_pending('supplier', i.supplier_id) into v_ok from public.supplier_invoices i where i.id = l.doc_id;
  elsif l.doc_type = 'petty_cash' then
    select c.status = 'approved' into v_ok from public.petty_cash_claims c where c.id = l.doc_id;
  elsif l.doc_type = 'payroll_correction' then
    select c.status = 'approved' and not app.payee_pending('labour_worker', c.worker_id) into v_ok from public.payroll_corrections c where c.id = l.doc_id;
  elsif l.doc_type = 'advance' then
    select a.status = 'approved' into v_ok from public.fin_advances a where a.id = l.doc_id;
  end if;
  return coalesce(v_ok, false);
end $$;
revoke execute on function app.batch_doc_payable(public.payment_batch_lines) from public;

-- =============================================================================
-- F. BANK RECONCILIATION
-- =============================================================================
create table if not exists public.bank_statement_lines (
  id               uuid primary key default gen_random_uuid(),
  bank_account_id  uuid not null references public.company_bank_accounts (id),
  txn_date         date not null,
  description      text,
  reference        text,
  amount           numeric(18,2) not null check (amount <> 0),     -- negative = money out of the account
  balance          numeric(18,2),
  fingerprint      text not null,
  import_ref       text,
  imported_by      uuid references public.profiles (id) default auth.uid(),
  imported_at      timestamptz not null default now(),
  status           text not null default 'unmatched' check (status in ('unmatched','matched','ignored')),
  match_kind       text,                -- batch_line | sc_certificate | payroll | supplier_invoice | petty_cash | advance_entry
  match_id         uuid,
  matched_by       uuid references public.profiles (id),
  matched_at       timestamptz,
  note             text,
  unique (bank_account_id, fingerprint)
);
create index if not exists bank_statement_lines_acct on public.bank_statement_lines (bank_account_id, txn_date);
create unique index if not exists bank_statement_lines_one_match on public.bank_statement_lines (match_kind, match_id) where status = 'matched';

create table if not exists public.bank_reconciliations (
  id                   uuid primary key default gen_random_uuid(),
  bank_account_id      uuid not null references public.company_bank_accounts (id),
  month                date not null check (extract(day from month) = 1),
  opening_balance      numeric(18,2),
  closing_balance      numeric(18,2),
  book_outstanding     numeric(18,2) not null default 0,      -- paid in the books, not yet on the statement
  status               text not null check (status in ('confirmed','reopened')),
  note                 text,
  confirmed_by         uuid references public.profiles (id),
  confirmed_at         timestamptz,
  reopened_by          uuid references public.profiles (id),
  reopened_at          timestamptz,
  reopen_reason        text,
  unique (bank_account_id, month)
);
alter table public.bank_statement_lines enable row level security;
alter table public.bank_reconciliations enable row level security;
revoke insert, update, delete on public.bank_statement_lines, public.bank_reconciliations from anon, authenticated;
drop policy if exists bank_line_read on public.bank_statement_lines;
create policy bank_line_read on public.bank_statement_lines for select to authenticated
  using (app.has_role_txt('finance', 'manager', 'admin')
         and exists (select 1 from public.company_bank_accounts a where a.id = bank_account_id and (a.project_id is null or app.is_member(a.project_id))));
drop policy if exists bank_rec_read on public.bank_reconciliations;
create policy bank_rec_read on public.bank_reconciliations for select to authenticated
  using (app.has_role_txt('finance', 'manager', 'admin')
         and exists (select 1 from public.company_bank_accounts a where a.id = bank_account_id and (a.project_id is null or app.is_member(a.project_id))));

create or replace function app.bank_month_confirmed(p_account uuid, p_date date) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.bank_reconciliations r where r.bank_account_id = p_account and r.month = date_trunc('month', p_date)::date
                   and r.status = 'confirmed')
$$;
revoke execute on function app.bank_month_confirmed(uuid, date) from public;

-- Money out in the books: paid batch lines (with their account) and direct bank / cheque payments (account not recorded).
create or replace view public.v_bank_book_items with (security_invoker = true) as
select 'batch_line'::text as kind, l.id, l.project_id, b.bank_account_id, b.value_date as pay_date, l.amount, l.reference,
       l.payee_name, l.doc_number, b.number as batch_number
from public.payment_batch_lines l join public.payment_batches b on b.id = l.batch_id
where l.status = 'paid'
union all
select 'sc_certificate', c.id, c.project_id, null, c.payment_date, c.net_payable, c.payment_ref, sc.name, c.number, null
from public.sc_certificates c join public.subcontracts s on s.id = c.subcontract_id join public.subcontractors sc on sc.id = s.subcontractor_id
where c.status = 'paid' and c.payment_method in ('bank_transfer','cheque')
  and not exists (select 1 from public.payment_batch_lines x where x.doc_type = 'sc_certificate' and x.doc_id = c.id and x.status = 'paid')
union all
select 'payroll', r.id, r.project_id, null, r.payment_date, r.net, r.payment_ref, 'Labour payroll ' || r.number, r.number, null
from public.labour_payrolls r
where r.status = 'paid' and r.payment_method in ('bank_transfer','cheque')
  and not exists (select 1 from public.payment_batch_lines x where x.doc_type = 'payroll' and x.doc_id = r.id and x.status = 'paid')
union all
select 'supplier_invoice', i.id, i.project_id, null, i.payment_date, i.net_payable, i.payment_ref, sp.name, i.number, null
from public.supplier_invoices i join public.suppliers sp on sp.id = i.supplier_id
where i.status = 'paid' and i.payment_method in ('bank_transfer','cheque')
  and not exists (select 1 from public.payment_batch_lines x where x.doc_type = 'supplier_invoice' and x.doc_id = i.id and x.status = 'paid')
union all
select 'petty_cash', pc.id, pc.project_id, null, pc.payment_date, pc.total, pc.payment_ref, 'Petty cash ' || pc.number, pc.number, null
from public.petty_cash_claims pc
where pc.status = 'paid' and pc.payment_method in ('bank_transfer','cheque')
  and not exists (select 1 from public.payment_batch_lines x where x.doc_type = 'petty_cash' and x.doc_id = pc.id and x.status = 'paid')
union all
select 'advance_entry', e.id, e.project_id, null, e.entry_date, e.amount, e.reference, a.holder_name, a.number, null
from public.fin_advance_entries e join public.fin_advances a on a.id = e.advance_id
where e.kind = 'issue' and e.method in ('bank_transfer','cheque') and coalesce(e.note, '') <> 'Paid in batch';

-- {bank_account_id, import_ref?, lines: [{txn_date, description?, reference?, amount, balance?}]}: duplicates (same date, amount,
-- reference, description and balance) are skipped, so the same CSV can be imported twice safely.
create or replace function public.import_bank_statement(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_acct uuid := (p ->> 'bank_account_id')::uuid; x jsonb; v_n int := 0; v_skip int := 0;
        v_date date; v_amt numeric; v_fp text; i int := 0;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.fin_company_act('finance', 'admin');
  if not exists (select 1 from public.company_bank_accounts a where a.id = v_acct and (a.project_id is null or app.is_member(a.project_id))) then
    raise exception 'Choose the bank account';
  end if;
  if jsonb_array_length(coalesce(p -> 'lines', '[]'::jsonb)) = 0 then raise exception 'The statement has no lines'; end if;
  for x in select * from jsonb_array_elements(p -> 'lines') loop
    i := i + 1;
    begin
      v_date := (x ->> 'txn_date')::date; v_amt := (x ->> 'amount')::numeric;
    exception when others then raise exception 'Row %: the date or amount cannot be read', i; end;
    if v_date is null or v_amt is null or v_amt = 0 then raise exception 'Row %: enter the date and a non-zero amount', i; end if;
    if app.bank_month_confirmed(v_acct, v_date) then
      raise exception 'Row %: % is already reconciled for this account — reopen it first', i, app.fin_month_label(v_date);
    end if;
    v_fp := md5(concat_ws('|', v_date, round(v_amt, 2), lower(trim(coalesce(x ->> 'reference', ''))), lower(trim(coalesce(x ->> 'description', ''))),
                          coalesce(x ->> 'balance', '')));
    insert into public.bank_statement_lines (bank_account_id, txn_date, description, reference, amount, balance, fingerprint, import_ref)
    values (v_acct, v_date, nullif(trim(x ->> 'description'), ''), nullif(trim(x ->> 'reference'), ''), round(v_amt, 2),
      nullif(x ->> 'balance', '')::numeric, v_fp, nullif(trim(p ->> 'import_ref'), ''))
    on conflict (bank_account_id, fingerprint) do nothing;
    if found then v_n := v_n + 1; else v_skip := v_skip + 1; end if;
  end loop;
  return app.op_done(p, 'import_bank_statement', jsonb_build_object('ok', true, 'imported', v_n, 'skipped', v_skip));
end $$;

-- Book items not yet matched that may belong to this account (its own batch lines, or direct payments with no account).
create or replace function app.bank_open_book(p_account uuid)
returns table (kind text, id uuid, project_id uuid, pay_date date, amount numeric, reference text, payee_name text, doc_number text)
language sql stable security definer set search_path = public as $$
  select v.kind, v.id, v.project_id, v.pay_date, v.amount, v.reference, v.payee_name, v.doc_number
  from public.v_bank_book_items v
  join public.company_bank_accounts a on a.id = p_account
  where (v.bank_account_id = p_account or (v.bank_account_id is null and (a.project_id is null or v.project_id = a.project_id)))
    and not exists (select 1 from public.bank_statement_lines s where s.status = 'matched' and s.match_kind = v.kind and s.match_id = v.id)
$$;
revoke execute on function app.bank_open_book(uuid) from public;

-- {bank_account_id, month}: match money out by reference and amount, then by amount within 7 days when only one candidate fits.
create or replace function public.bank_auto_match(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_acct uuid := (p ->> 'bank_account_id')::uuid; v_m date := date_trunc('month', (p ->> 'month')::date)::date;
        s record; c record; n int := 0; v_cnt int;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.fin_company_act('finance', 'admin');
  if app.bank_month_confirmed(v_acct, v_m) then raise exception '% is already reconciled', app.fin_month_label(v_m); end if;
  -- 1. same reference and amount
  for s in select * from public.bank_statement_lines where bank_account_id = v_acct and status = 'unmatched' and amount < 0
             and txn_date >= v_m and txn_date < v_m + interval '1 month' and nullif(trim(reference), '') is not null order by txn_date loop
    select b.* into c from app.bank_open_book(v_acct) b
     where round(b.amount, 2) = round(-s.amount, 2) and lower(trim(b.reference)) = lower(trim(s.reference)) limit 1;
    if found then
      update public.bank_statement_lines set status = 'matched', match_kind = c.kind, match_id = c.id, matched_by = auth.uid(), matched_at = now() where id = s.id;
      n := n + 1;
    end if;
  end loop;
  -- 2. same amount within 7 days, one candidate each way
  for s in select * from public.bank_statement_lines where bank_account_id = v_acct and status = 'unmatched' and amount < 0
             and txn_date >= v_m and txn_date < v_m + interval '1 month' order by txn_date loop
    select count(*) into v_cnt from app.bank_open_book(v_acct) b where round(b.amount, 2) = round(-s.amount, 2) and abs(b.pay_date - s.txn_date) <= 7;
    if v_cnt = 1 and (select count(*) from public.bank_statement_lines s2 where s2.bank_account_id = v_acct and s2.status = 'unmatched'
                        and round(s2.amount, 2) = round(s.amount, 2) and abs(s2.txn_date - s.txn_date) <= 7) = 1 then
      select b.* into c from app.bank_open_book(v_acct) b where round(b.amount, 2) = round(-s.amount, 2) and abs(b.pay_date - s.txn_date) <= 7;
      update public.bank_statement_lines set status = 'matched', match_kind = c.kind, match_id = c.id, matched_by = auth.uid(), matched_at = now() where id = s.id;
      n := n + 1;
    end if;
  end loop;
  return app.op_done(p, 'bank_auto_match', jsonb_build_object('ok', true, 'matched', n));
end $$;

-- {line_id, action: match | unmatch | ignore | unignore, match_kind?, match_id?, note?}
create or replace function public.bank_match(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); s public.bank_statement_lines; a text := p ->> 'action'; c record;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.fin_company_act('finance', 'admin');
  select * into s from public.bank_statement_lines where id = (p ->> 'line_id')::uuid for update;
  if not found then raise exception 'Statement line not found'; end if;
  if app.bank_month_confirmed(s.bank_account_id, s.txn_date) then raise exception '% is already reconciled — reopen it first', app.fin_month_label(s.txn_date); end if;
  if a = 'match' then
    if s.status <> 'unmatched' then raise exception 'This line is already %', s.status; end if;
    select b.* into c from app.bank_open_book(s.bank_account_id) b where b.kind = p ->> 'match_kind' and b.id = (p ->> 'match_id')::uuid;
    if not found then raise exception 'That payment is not open for this account (already matched or not paid from it)'; end if;
    if round(c.amount, 2) <> round(-s.amount, 2) and nullif(trim(p ->> 'note'), '') is null then
      raise exception 'The amounts differ (% in the books, % on the statement) — add a note to match them anyway',
        to_char(c.amount, 'FM999,999,990.00'), to_char(-s.amount, 'FM999,999,990.00');
    end if;
    update public.bank_statement_lines set status = 'matched', match_kind = c.kind, match_id = c.id, matched_by = auth.uid(), matched_at = now(),
      note = nullif(trim(p ->> 'note'), '') where id = s.id;
  elsif a = 'ignore' then
    if s.status <> 'unmatched' then raise exception 'This line is already %', s.status; end if;
    if length(coalesce(trim(p ->> 'note'), '')) < 3 then raise exception 'Say what this line is (e.g. bank charges, client receipt)'; end if;
    update public.bank_statement_lines set status = 'ignored', note = trim(p ->> 'note'), matched_by = auth.uid(), matched_at = now() where id = s.id;
  elsif a in ('unmatch', 'unignore') then
    update public.bank_statement_lines set status = 'unmatched', match_kind = null, match_id = null, matched_by = null, matched_at = null, note = null where id = s.id;
  else
    raise exception 'Unknown action %', a;
  end if;
  return app.op_done(p, 'bank_match', jsonb_build_object('ok', true));
end $$;

-- Summary for a month: statement lines by status, open book items, totals and the reconciliation record.
create or replace function public.bank_reconciliation(p_account uuid, p_month date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_m date := date_trunc('month', p_month)::date; v_end date := (date_trunc('month', p_month) + interval '1 month')::date;
begin
  if not app.has_role_txt('finance', 'manager', 'admin')
     or not exists (select 1 from public.company_bank_accounts a where a.id = p_account and (a.project_id is null or app.is_member(a.project_id))) then
    return '{}'::jsonb;
  end if;
  return jsonb_build_object(
    'month', v_m,
    'statement', coalesce((select jsonb_agg(to_jsonb(s) order by s.txn_date, s.imported_at) from public.bank_statement_lines s
                            where s.bank_account_id = p_account and s.txn_date >= v_m and s.txn_date < v_end), '[]'::jsonb),
    'book_open', coalesce((select jsonb_agg(to_jsonb(b) order by b.pay_date) from app.bank_open_book(p_account) b where b.pay_date < v_end), '[]'::jsonb),
    'book_matched', coalesce((select jsonb_agg(jsonb_build_object('kind', v.kind, 'id', v.id, 'payee_name', v.payee_name, 'doc_number', v.doc_number,
                                 'amount', v.amount, 'reference', v.reference))
                               from public.v_bank_book_items v join public.bank_statement_lines s on s.status = 'matched' and s.match_kind = v.kind and s.match_id = v.id
                               where s.bank_account_id = p_account and s.txn_date >= v_m and s.txn_date < v_end), '[]'::jsonb),
    'record', (select to_jsonb(r) from public.bank_reconciliations r where r.bank_account_id = p_account and r.month = v_m));
end $$;
revoke execute on function public.bank_reconciliation(uuid, date) from public, anon;
grant execute on function public.bank_reconciliation(uuid, date) to authenticated;

-- {bank_account_id, month, action: confirm | reopen, opening_balance?, closing_balance?, note?/reason}
create or replace function public.bank_reconciliation_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_acct uuid := (p ->> 'bank_account_id')::uuid; v_m date := date_trunc('month', (p ->> 'month')::date)::date;
        a text := p ->> 'action'; v_open int; v_out numeric;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.fin_company_act('finance', 'manager', 'admin');
  if not exists (select 1 from public.company_bank_accounts x where x.id = v_acct and (x.project_id is null or app.is_member(x.project_id))) then
    raise exception 'Choose the bank account';
  end if;
  if a = 'confirm' then
    if not app.has_role_txt('finance', 'admin') then raise exception 'Finance confirms a bank reconciliation' using errcode = '42501'; end if;
    if v_m >= date_trunc('month', app.eat_date(now()))::date then raise exception 'Only a past month can be reconciled'; end if;
    select count(*) into v_open from public.bank_statement_lines where bank_account_id = v_acct and status = 'unmatched'
      and txn_date >= v_m and txn_date < v_m + interval '1 month';
    if v_open > 0 then raise exception '% statement line(s) are not matched or explained yet', v_open; end if;
    select coalesce(sum(amount), 0) into v_out from app.bank_open_book(v_acct) where pay_date < v_m + interval '1 month';
    insert into public.bank_reconciliations (bank_account_id, month, opening_balance, closing_balance, book_outstanding, status, note, confirmed_by, confirmed_at)
    values (v_acct, v_m, nullif(p ->> 'opening_balance', '')::numeric, nullif(p ->> 'closing_balance', '')::numeric, v_out, 'confirmed',
      nullif(trim(p ->> 'note'), ''), auth.uid(), now())
    on conflict (bank_account_id, month) do update set opening_balance = excluded.opening_balance, closing_balance = excluded.closing_balance,
      book_outstanding = excluded.book_outstanding, status = 'confirmed', note = excluded.note, confirmed_by = auth.uid(), confirmed_at = now();
  elsif a = 'reopen' then
    if length(coalesce(trim(p ->> 'reason'), '')) < 5 then raise exception 'Say why the reconciliation is reopened'; end if;
    update public.bank_reconciliations set status = 'reopened', reopened_by = auth.uid(), reopened_at = now(), reopen_reason = trim(p ->> 'reason')
     where bank_account_id = v_acct and month = v_m and status = 'confirmed';
    if not found then raise exception '% is not reconciled', app.fin_month_label(v_m); end if;
  else
    raise exception 'Unknown action %', a;
  end if;
  return app.op_done(p, 'bank_reconciliation_action', jsonb_build_object('ok', true));
end $$;

-- =============================================================================
-- B (continued). Month close actions
-- =============================================================================
-- What is still open in a month before it is closed.
create or replace function public.finance_period_checks(p_project uuid, p_month date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_m date := date_trunc('month', p_month)::date; v_end date := (date_trunc('month', p_month) + interval '1 month')::date;
begin
  if not app.can_see_payments(p_project) then return '{}'::jsonb; end if;
  return jsonb_build_object(
    'invoices_not_approved', (select count(*) from public.supplier_invoices i where i.project_id = p_project and i.invoice_date >= v_m and i.invoice_date < v_end
                                and i.status in ('draft','submitted','checked','returned')),
    'approved_unpaid', (select count(*) from public.payable_documents(p_project) d where d.approved_at < v_end),
    'batches_not_sent', (select count(*) from public.payment_batches b where b.project_id = p_project and b.value_date >= v_m and b.value_date < v_end
                           and b.status in ('draft','submitted','approved')),
    'petty_unclaimed', (select count(*) from public.petty_cash_entries e where e.project_id = p_project and e.entry_date >= v_m and e.entry_date < v_end
                          and not e.voided and e.claim_id is null),
    'advances_overdue', (select count(*) from public.v_fin_advances a where a.project_id = p_project and a.overdue),
    'payee_changes_pending', (select count(*) from public.payee_bank_changes c where c.status = 'pending' and (c.project_id is null or c.project_id = p_project)),
    'plant_unposted', not exists (select 1 from public.plant_cost_postings c where c.project_id = p_project and c.status = 'posted'
                                    and c.period_to >= v_end - 1)
                      and exists (select 1 from public.plant_logs l where l.project_id = p_project and l.log_date >= v_m and l.log_date < v_end),
    'cost_total', (select coalesce(sum(amount), 0) from public.cost_entries ce where ce.project_id = p_project and ce.entry_date >= v_m and ce.entry_date < v_end));
end $$;
revoke execute on function public.finance_period_checks(uuid, date) from public, anon;
grant execute on function public.finance_period_checks(uuid, date) to authenticated;

-- {project_id, month, action: close | reopen, note? / reason}
create or replace function public.finance_period_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_project uuid := (p ->> 'project_id')::uuid; v_m date := date_trunc('month', (p ->> 'month')::date)::date;
        a text := p ->> 'action'; f public.finance_periods; v_reason text := nullif(trim(coalesce(p ->> 'reason', p ->> 'note')), '');
begin
  if v_seen is not null then return v_seen; end if;
  if v_m is null then raise exception 'Choose the month'; end if;
  select * into f from public.finance_periods where project_id = v_project and month = v_m for update;
  if a = 'close' then
    perform app.fin_act(v_project, 'finance', 'manager', 'admin');
    if v_m >= date_trunc('month', app.eat_date(now()))::date then raise exception 'Only a past month can be closed'; end if;
    if f.status = 'closed' then raise exception '% is already closed', app.fin_month_label(v_m); end if;
    insert into public.finance_periods (project_id, month, status, note, closed_by, closed_at)
    values (v_project, v_m, 'closed', v_reason, auth.uid(), now())
    on conflict (project_id, month) do update set status = 'closed', note = excluded.note, closed_by = auth.uid(), closed_at = now(), updated_at = now();
    insert into public.finance_period_events (project_id, month, action, reason) values (v_project, v_m, 'close', v_reason);
  elsif a = 'reopen' then
    perform app.fin_act(v_project, 'finance', 'manager', 'admin');
    if coalesce(f.status, '') <> 'closed' then raise exception '% is not closed', app.fin_month_label(v_m); end if;
    if length(coalesce(v_reason, '')) < 10 then raise exception 'Say why the month is reopened (at least a short sentence)'; end if;
    perform app.require_mfa();
    update public.finance_periods set status = 'reopened', reopened_by = auth.uid(), reopened_at = now(), reopen_reason = v_reason, updated_at = now()
     where id = f.id;
    insert into public.finance_period_events (project_id, month, action, reason) values (v_project, v_m, 'reopen', v_reason);
    perform app.notify_roles_txt(v_project, '{finance,manager}', app.fin_month_label(v_m) || ' reopened for finance', v_reason, 'finance_period', f.id);
  else
    raise exception 'Unknown action %', a;
  end if;
  return app.op_done(p, 'finance_period_action', jsonb_build_object('ok', true, 'month', v_m,
    'status', (select status from public.finance_periods where project_id = v_project and month = v_m)));
end $$;

-- =============================================================================
-- Approvals inbox: payment batches to approve, bank detail changes to confirm, advances to approve / overdue
-- =============================================================================
create or replace function app.finance_controls_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
declare v_role text;
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null or v_role not in ('finance','manager','admin','coordinator','office_engineer') then return; end if;
  return query
  -- batches to approve (manager, not the preparer)
  select 'finance'::text, 'payment_batch'::text, b.id, b.project_id, b.number,
         'Approve payment batch ' || b.number || ' — ' || b.line_count || ' payment(s), ' || to_char(b.total, 'FM999,999,999,990.00') || ' ETB',
         b.status, b.prepared_by, coalesce(b.submitted_at, b.created_at), b.value_date <= app.eat_date(now()), array['approve','return'],
         round((extract(epoch from now() - coalesce(b.submitted_at, b.created_at)) / 3600)::numeric, 1)
  from public.payment_batches b
  where b.status = 'submitted' and v_role in ('manager','admin') and b.prepared_by is distinct from p_user
    and exists (select 1 from public.project_members pm where pm.project_id = b.project_id and pm.user_id = p_user)
  union all
  -- approved batches to send (finance)
  select 'finance', 'payment_batch', b.id, b.project_id, b.number,
         'Send payment batch ' || b.number || ' to the bank — ' || to_char(b.total, 'FM999,999,999,990.00') || ' ETB',
         b.status, b.approved_by, coalesce(b.approved_at, b.created_at), b.value_date < app.eat_date(now()), array['send'],
         round((extract(epoch from now() - coalesce(b.approved_at, b.created_at)) / 3600)::numeric, 1)
  from public.payment_batches b
  where b.status = 'approved' and v_role in ('finance','admin')
    and exists (select 1 from public.project_members pm where pm.project_id = b.project_id and pm.user_id = p_user)
  union all
  -- bank detail changes to confirm (finance / manager / admin, not the requester); company payees show on each of the reviewer's projects
  select 'finance', 'payee_bank_change', c.id, pm.project_id, c.number,
         'Confirm new bank details — ' || c.payee_name, c.status, c.requested_by, c.requested_at, true, array['confirm','reject'],
         round((extract(epoch from now() - c.requested_at) / 3600)::numeric, 1)
  from public.payee_bank_changes c
  join public.project_members pm on pm.user_id = p_user and (c.project_id is null or pm.project_id = c.project_id)
  where c.status = 'pending' and v_role in ('finance','manager','admin') and c.requested_by is distinct from p_user
  union all
  -- advances to approve (manager)
  select 'finance', 'fin_advance', a.id, a.project_id, a.number,
         'Approve advance ' || a.number || ' — ' || a.holder_name || ', ' || to_char(a.amount, 'FM999,999,990.00') || ' ETB', a.status,
         a.requested_by, a.requested_at, false, array['approve','reject'],
         round((extract(epoch from now() - a.requested_at) / 3600)::numeric, 1)
  from public.fin_advances a
  where a.status = 'requested' and v_role in ('manager','admin') and a.requested_by is distinct from p_user and a.holder_user_id is distinct from p_user
    and exists (select 1 from public.project_members pm where pm.project_id = a.project_id and pm.user_id = p_user)
  union all
  -- overdue advances (finance follows up)
  select 'finance', 'fin_advance', v.id, v.project_id, v.number,
         'Advance overdue — ' || v.holder_name || ', ' || to_char(v.balance, 'FM999,999,990.00') || ' ETB outstanding', 'overdue',
         v.requested_by, v.due_date::timestamptz, true, array['follow_up'],
         round((extract(epoch from now() - v.due_date::timestamptz) / 3600)::numeric, 1)
  from public.v_fin_advances v
  where v.overdue and v_role in ('finance','admin')
    and exists (select 1 from public.project_members pm where pm.project_id = v.project_id and pm.user_id = p_user);
end $$;
revoke execute on function app.finance_controls_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.finance_controls_approvals_for') on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Grants: signed-in users only (each function checks the role itself)
-- ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array['request_payee_change','payee_change_action','save_advance','advance_action','save_bank_account','save_payment_batch',
    'payment_batch_action','import_bank_statement','bank_auto_match','bank_match','bank_reconciliation_action','finance_period_action'] loop
    execute format('revoke execute on function public.%I(jsonb) from public, anon', f);
    execute format('grant execute on function public.%I(jsonb) to authenticated', f);
  end loop;
end $$;
grant select on public.v_fin_advances, public.v_bank_book_items to authenticated;

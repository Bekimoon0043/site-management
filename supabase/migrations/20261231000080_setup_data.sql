-- Setup data (M05, 31 Dec): exchange rates & foreign-currency purchases, and the cost-code tree.
-- Builds on 20261231000001_cost_codes_base.sql (the cost_codes table and nullable cost_code_id columns). Safe to run again.
--
-- A. Exchange rates
--   fx_rates                  one rate per (base, quote, effective date, source): 1 unit of quote currency = rate × base.
--                             Entered as 'pending'; a different person (finance, manager or admin) approves it. Only approved
--                             rates are used. History is kept; nothing is ever recalculated when a newer rate is added.
--   app_settings.fx_max_age_days  a PO is approved with a warning (po_events 'fx_warning') when its rate is older than this.
--   Base currency = the project's currency (projects.currency, ETB by default).
--
--   Foreign-currency purchase orders and quotations
--     purchase_orders / quotations gain currency, fx_rate, fx_rate_date, fx_rate_id, fx_source (null currency = base).
--     po_line_prices / quotation_line_prices gain orig_unit_price (and orig_transport_cost for quotes): the price in the
--     document currency. unit_price stays the base-currency price used by every total, match and cost report, so all
--     existing arithmetic is unchanged. A trigger keeps the two in step: set_po_currency / set_quotation_currency (and a
--     changed original price) set unit_price = round(orig × rate, 2); a base price sent by save_po / amend_po /
--     record_quotation sets orig = unit_price / rate.
--     set_po_currency / set_quotation_currency set the currency, take the latest approved rate on or before the order /
--     quote date (or a stated contract rate) and the original prices. The rate is frozen once the PO leaves draft.
--     Approving a foreign-currency PO without a rate is refused.
--   Supplier invoices of a foreign-currency PO get a supplier_invoice_fx row with the PO's currency and rate and the
--   original-currency totals; when the invoice is paid the rate on the payment date is stored there with the exchange
--   difference (information only, never re-posted).
--
-- B. Cost-code tree
--   save_cost_code / remove_cost_code / set_cost_code_active / copy_cost_code_template / assign_cost_code.
--   Company codes (project_id null) are edited by managers and admins; project codes by office engineers, coordinators,
--   managers and admins on that project. A code that is in use is deactivated instead of deleted.
--   New budget lines and cost entries take the cost code of their BoQ item, PO lines the one of their request line's BoQ item.
--   v_cost_code_rollup: budget, committed and actual per project and cost code, each code including its children.

-- ===========================================================================
-- A. Exchange rates
-- ===========================================================================
alter table public.app_settings add column if not exists fx_max_age_days int not null default 7;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'app_settings_fx_max_age_chk') then
    alter table public.app_settings add constraint app_settings_fx_max_age_chk check (fx_max_age_days between 0 and 365);
  end if;
end $$;

create table if not exists public.fx_rates (
  id              uuid primary key default gen_random_uuid(),
  base_currency   text not null check (base_currency ~ '^[A-Z]{3}$'),
  quote_currency  text not null check (quote_currency ~ '^[A-Z]{3}$'),
  rate            numeric(18,6) not null check (rate > 0),
  effective_date  date not null,
  source          text not null default 'bank' check (source in ('nbe', 'bank', 'contract', 'other')),
  source_ref      text,
  note            text,
  status          text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  entered_by      uuid not null references public.profiles (id) default auth.uid(),
  entered_at      timestamptz not null default now(),
  approved_by     uuid references public.profiles (id),
  approved_at     timestamptz,
  decision_note   text,
  check (base_currency <> quote_currency)
);
create index if not exists fx_rates_lookup_idx on public.fx_rates (base_currency, quote_currency, effective_date desc) where status = 'approved';

alter table public.fx_rates enable row level security;
revoke insert, update, delete on public.fx_rates from anon, authenticated;
grant select on public.fx_rates to authenticated;
drop policy if exists fx_rates_read on public.fx_rates;
create policy fx_rates_read on public.fx_rates for select to authenticated
  using (app.is_active_user() and not app.is_external() and not app.has_role('client'));

-- Latest approved rate on or before the date (null when base = quote or none exists).
create or replace function app.fx_rate_for(p_base text, p_quote text, p_date date) returns public.fx_rates
language sql stable security definer set search_path = public as $$
  select r.* from public.fx_rates r
  where r.base_currency = upper(p_base) and r.quote_currency = upper(p_quote) and r.status = 'approved'
    and r.effective_date <= coalesce(p_date, current_date)
  order by r.effective_date desc, r.approved_at desc
  limit 1
$$;
revoke execute on function app.fx_rate_for(text, text, date) from public;
grant execute on function app.fx_rate_for(text, text, date) to authenticated;

create or replace function app.base_currency(p_project uuid) returns text
language sql stable security definer set search_path = public as $$
  select coalesce((select upper(currency) from public.projects where id = p_project), 'ETB')
$$;
revoke execute on function app.base_currency(uuid) from public;
grant execute on function app.base_currency(uuid) to authenticated;

create or replace function public.save_fx_rate(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid());
  v_base text := upper(trim(coalesce(p ->> 'base_currency', 'ETB')));
  v_quote text := upper(trim(p ->> 'quote_currency'));
  v_rate numeric := (p ->> 'rate')::numeric;
  v_date date := coalesce((p ->> 'effective_date')::date, current_date);
  v_source text := coalesce(nullif(p ->> 'source', ''), 'bank');
  r public.fx_rates;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_role('finance', 'procurement', 'coordinator', 'manager', 'admin');
  if v_quote is null or v_quote !~ '^[A-Z]{3}$' then raise exception 'Enter the currency as a 3-letter code, for example USD'; end if;
  if v_base !~ '^[A-Z]{3}$' then raise exception 'Enter the base currency as a 3-letter code, for example ETB'; end if;
  if v_base = v_quote then raise exception 'The two currencies must be different'; end if;
  if v_rate is null or v_rate <= 0 then raise exception 'Enter a rate greater than zero'; end if;
  if v_date > current_date then raise exception 'The rate date cannot be in the future'; end if;
  if v_source not in ('nbe', 'bank', 'contract', 'other') then raise exception 'Unknown rate source %', v_source; end if;
  select * into r from public.fx_rates where id = v_id for update;
  if found then
    if r.status <> 'pending' then raise exception 'This rate is already %; enter a new rate instead', r.status; end if;
    if r.entered_by <> auth.uid() then raise exception 'Only the person who entered this rate can change it'; end if;
    update public.fx_rates set base_currency = v_base, quote_currency = v_quote, rate = v_rate, effective_date = v_date,
      source = v_source, source_ref = nullif(trim(p ->> 'source_ref'), ''), note = nullif(trim(p ->> 'note'), '')
     where id = v_id;
  else
    insert into public.fx_rates (id, base_currency, quote_currency, rate, effective_date, source, source_ref, note)
    values (v_id, v_base, v_quote, v_rate, v_date, v_source, nullif(trim(p ->> 'source_ref'), ''), nullif(trim(p ->> 'note'), ''));
  end if;
  return app.op_done(p, 'save_fx_rate', jsonb_build_object('ok', true, 'id', v_id, 'status', 'pending'));
end $$;

create or replace function public.fx_rate_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_action text := p ->> 'action';
  v_note text := nullif(trim(p ->> 'note'), '');
  r public.fx_rates;
begin
  if v_seen is not null then return v_seen; end if;
  select * into r from public.fx_rates where id = (p ->> 'id')::uuid for update;
  if not found then raise exception 'Exchange rate not found'; end if;
  case v_action
  when 'approve', 'reject' then
    perform app.require_role('finance', 'manager', 'admin');
    if r.status <> 'pending' then raise exception 'This rate is already %', r.status; end if;
    if r.entered_by = auth.uid() then raise exception 'Someone other than the person who entered the rate must approve it'; end if;
    if v_action = 'reject' and v_note is null then raise exception 'Give a reason for rejecting the rate'; end if;
    update public.fx_rates set status = case when v_action = 'approve' then 'approved' else 'rejected' end,
      approved_by = auth.uid(), approved_at = now(), decision_note = v_note
     where id = r.id;
  when 'withdraw' then
    if r.status <> 'pending' then raise exception 'Only a pending rate can be withdrawn'; end if;
    if r.entered_by <> auth.uid() then raise exception 'Only the person who entered this rate can withdraw it'; end if;
    delete from public.fx_rates where id = r.id;
  else
    raise exception 'Unknown action %', v_action;
  end case;
  return app.op_done(p, 'fx_rate_action', jsonb_build_object('ok', true, 'id', r.id, 'action', v_action));
end $$;

-- ---------------------------------------------------------------------------
-- Purchase orders and quotations in a foreign currency
-- ---------------------------------------------------------------------------
alter table public.purchase_orders add column if not exists currency     text;
alter table public.purchase_orders add column if not exists fx_rate      numeric(18,6);
alter table public.purchase_orders add column if not exists fx_rate_date date;
alter table public.purchase_orders add column if not exists fx_rate_id   uuid references public.fx_rates (id);
alter table public.purchase_orders add column if not exists fx_source    text;
alter table public.po_line_prices  add column if not exists orig_unit_price numeric(18,4);

alter table public.quotations add column if not exists currency     text;
alter table public.quotations add column if not exists fx_rate      numeric(18,6);
alter table public.quotations add column if not exists fx_rate_date date;
alter table public.quotations add column if not exists fx_rate_id   uuid references public.fx_rates (id);
alter table public.quotations add column if not exists fx_source    text;
alter table public.quotation_line_prices add column if not exists orig_unit_price     numeric(18,4);
alter table public.quotation_line_prices add column if not exists orig_transport_cost numeric(18,4);

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'purchase_orders_currency_chk') then
    alter table public.purchase_orders add constraint purchase_orders_currency_chk
      check ((currency is null and fx_rate is null) or (currency ~ '^[A-Z]{3}$' and fx_rate is not null and fx_rate > 0));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'quotations_currency_chk') then
    alter table public.quotations add constraint quotations_currency_chk
      check ((currency is null and fx_rate is null) or (currency ~ '^[A-Z]{3}$' and fx_rate is not null and fx_rate > 0));
  end if;
end $$;

-- Base price ↔ original-currency price (PO lines).
--   set_po_currency (flag app.fx_apply) and a changed orig_unit_price: unit_price := round(orig × rate, 2).
--   Any other change of unit_price (save_po, amend_po send base prices): orig_unit_price := unit_price / rate.
create or replace function app.trg_po_line_price_fx() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_rate numeric;
begin
  select po.fx_rate into v_rate from public.po_lines l join public.purchase_orders po on po.id = l.po_id where l.id = new.po_line_id;
  if v_rate is null then
    new.orig_unit_price := null;
  elsif coalesce(current_setting('app.fx_apply', true), '') = 'on'
        or (tg_op = 'INSERT' and new.orig_unit_price is not null)
        or (tg_op = 'UPDATE' and new.orig_unit_price is distinct from old.orig_unit_price and new.orig_unit_price is not null) then
    new.unit_price := round(new.orig_unit_price * v_rate, 2);
  elsif tg_op = 'INSERT' or new.unit_price is distinct from old.unit_price or new.orig_unit_price is null then
    new.orig_unit_price := round(new.unit_price / v_rate, 4);
  end if;
  return new;
end $$;
drop trigger if exists po_line_price_fx on public.po_line_prices;
create trigger po_line_price_fx before insert or update on public.po_line_prices
  for each row execute function app.trg_po_line_price_fx();

create or replace function app.trg_quote_line_price_fx() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_rate numeric; v_apply boolean := coalesce(current_setting('app.fx_apply', true), '') = 'on';
begin
  select q.fx_rate into v_rate from public.quotation_lines l join public.quotations q on q.id = l.quotation_id where l.id = new.quotation_line_id;
  if v_rate is null then
    new.orig_unit_price := null; new.orig_transport_cost := null;
    return new;
  end if;
  if v_apply or (tg_op = 'INSERT' and new.orig_unit_price is not null)
     or (tg_op = 'UPDATE' and new.orig_unit_price is distinct from old.orig_unit_price and new.orig_unit_price is not null) then
    new.unit_price := round(new.orig_unit_price * v_rate, 2);
  elsif tg_op = 'INSERT' or new.unit_price is distinct from old.unit_price or new.orig_unit_price is null then
    new.orig_unit_price := round(new.unit_price / v_rate, 4);
  end if;
  if v_apply or (tg_op = 'INSERT' and new.orig_transport_cost is not null)
     or (tg_op = 'UPDATE' and new.orig_transport_cost is distinct from old.orig_transport_cost and new.orig_transport_cost is not null) then
    new.transport_cost := round(coalesce(new.orig_transport_cost, 0) * v_rate, 2);
  elsif tg_op = 'INSERT' or new.transport_cost is distinct from old.transport_cost or new.orig_transport_cost is null then
    new.orig_transport_cost := round(new.transport_cost / v_rate, 4);
  end if;
  return new;
end $$;
drop trigger if exists quote_line_price_fx on public.quotation_line_prices;
create trigger quote_line_price_fx before insert or update on public.quotation_line_prices
  for each row execute function app.trg_quote_line_price_fx();

-- The rate of a PO is frozen once it leaves draft; approving a foreign-currency PO needs a rate.
create or replace function app.trg_po_fx_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if (new.currency, new.fx_rate, new.fx_rate_date) is distinct from (old.currency, old.fx_rate, old.fx_rate_date)
     and old.status not in ('draft', 'rejected') then
    raise exception 'The exchange rate of PO % is frozen (status: %); amend the PO to change it', old.number, old.status;
  end if;
  if new.approved_at is distinct from old.approved_at and new.approved_at is not null
     and new.currency is not null and new.fx_rate is null then
    raise exception 'Set the exchange rate of PO % before approving it', new.number;
  end if;
  return new;
end $$;
drop trigger if exists po_fx_guard on public.purchase_orders;
create trigger po_fx_guard before update on public.purchase_orders
  for each row execute function app.trg_po_fx_guard();

-- Warning on approval when the rate is older than the setting (information only, approval goes ahead).
create or replace function app.trg_po_fx_warning() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_max int; v_age int;
begin
  if new.approved_at is distinct from old.approved_at and new.approved_at is not null and new.currency is not null then
    select fx_max_age_days into v_max from public.app_settings where id = 1;
    v_age := app.local_date(new.approved_at) - new.fx_rate_date;
    if v_age > coalesce(v_max, 7) then
      insert into public.po_events (po_id, project_id, action, from_status, to_status, comment, actor)
      values (new.id, new.project_id, 'fx_warning', old.status, new.status,
              format('Approved with a %s rate %s days old (dated %s); the limit is %s days', new.currency, v_age, new.fx_rate_date, coalesce(v_max, 7)),
              auth.uid());
    end if;
  end if;
  return new;
end $$;
drop trigger if exists po_fx_warning on public.purchase_orders;
create trigger po_fx_warning after update on public.purchase_orders
  for each row execute function app.trg_po_fx_warning();

-- Pick the rate: a stated contract rate, or the latest approved rate on or before the document date.
create or replace function app.fx_pick(p_base text, p_currency text, p_date date, p jsonb,
  out o_rate numeric, out o_date date, out o_id uuid, out o_source text)
language plpgsql stable security definer set search_path = public as $$
declare r public.fx_rates;
begin
  if (p ->> 'rate') is not null then
    o_rate := (p ->> 'rate')::numeric;
    if o_rate <= 0 then raise exception 'Enter a rate greater than zero'; end if;
    if nullif(trim(p ->> 'rate_note'), '') is null then raise exception 'Say where the rate comes from (for example the contract clause)'; end if;
    o_date := coalesce((p ->> 'rate_date')::date, p_date);
    o_source := 'contract: ' || trim(p ->> 'rate_note');
    return;
  end if;
  r := app.fx_rate_for(p_base, p_currency, p_date);
  if r.id is null then
    raise exception 'No approved % to % rate on or before % — add one in Exchange rates', p_currency, p_base, p_date;
  end if;
  o_rate := r.rate; o_date := r.effective_date; o_id := r.id; o_source := r.source;
end $$;
revoke execute on function app.fx_pick(text, text, date, jsonb) from public;

create or replace function public.set_po_currency(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  po public.purchase_orders;
  v_base text; v_cur text; f record; l record; v_orig numeric; v_n int := 0;
begin
  if v_seen is not null then return v_seen; end if;
  select * into po from public.purchase_orders where id = (p ->> 'po_id')::uuid for update;
  if not found then raise exception 'Purchase order not found'; end if;
  perform app.require_member(po.project_id);
  perform app.require_role('procurement', 'coordinator', 'manager', 'admin');
  perform app.require_prices();
  if po.status not in ('draft', 'rejected') then raise exception 'PO % can no longer be edited (status: %)', po.number, po.status; end if;
  v_base := app.base_currency(po.project_id);
  v_cur := nullif(upper(trim(coalesce(p ->> 'currency', ''))), '');

  if v_cur is null or v_cur = v_base then
    update public.purchase_orders set currency = null, fx_rate = null, fx_rate_date = null, fx_rate_id = null, fx_source = null where id = po.id;
    update public.po_line_prices pr set orig_unit_price = null from public.po_lines pl where pl.id = pr.po_line_id and pl.po_id = po.id;
  else
    if v_cur !~ '^[A-Z]{3}$' then raise exception 'Enter the currency as a 3-letter code, for example USD'; end if;
    select * into f from app.fx_pick(v_base, v_cur, po.order_date, p);
    update public.purchase_orders set currency = v_cur, fx_rate = f.o_rate, fx_rate_date = f.o_date, fx_rate_id = f.o_id, fx_source = f.o_source
     where id = po.id;
    perform set_config('app.fx_apply', 'on', true);
    for l in select pl.id, pl.line_no, pr.orig_unit_price from public.po_lines pl join public.po_line_prices pr on pr.po_line_id = pl.id
              where pl.po_id = po.id and pl.deleted_at is null order by pl.line_no loop
      v_n := v_n + 1;
      select (x ->> 'orig_unit_price')::numeric into v_orig from jsonb_array_elements(coalesce(p -> 'lines', '[]'::jsonb)) x
       where (x ->> 'po_line_id')::uuid = l.id;
      v_orig := coalesce(v_orig, l.orig_unit_price);
      if v_orig is null or v_orig < 0 then raise exception 'Line %: enter the unit price in %', l.line_no, v_cur; end if;
      update public.po_line_prices set orig_unit_price = v_orig where po_line_id = l.id;
    end loop;
    perform set_config('app.fx_apply', '', true);
  end if;
  perform app.po_recompute_totals(po.id);
  return app.op_done(p, 'set_po_currency', jsonb_build_object('ok', true, 'po_id', po.id,
    'currency', (select currency from public.purchase_orders where id = po.id),
    'fx_rate', (select fx_rate from public.purchase_orders where id = po.id),
    'fx_rate_date', (select fx_rate_date from public.purchase_orders where id = po.id)));
end $$;

create or replace function public.set_quotation_currency(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  q public.quotations;
  v_base text; v_cur text; f record; l record; x jsonb;
begin
  if v_seen is not null then return v_seen; end if;
  select * into q from public.quotations where id = (p ->> 'quotation_id')::uuid for update;
  if not found then raise exception 'Quotation not found'; end if;
  perform app.require_member(q.project_id);
  perform app.require_role('procurement', 'coordinator', 'manager', 'admin');
  perform app.require_prices();
  if q.status <> 'received' then raise exception 'Quotation can no longer be edited (status: %)', q.status; end if;
  v_base := app.base_currency(q.project_id);
  v_cur := nullif(upper(trim(coalesce(p ->> 'currency', ''))), '');

  if v_cur is null or v_cur = v_base then
    update public.quotations set currency = null, fx_rate = null, fx_rate_date = null, fx_rate_id = null, fx_source = null where id = q.id;
    update public.quotation_line_prices pr set orig_unit_price = null, orig_transport_cost = null
      from public.quotation_lines ql where ql.id = pr.quotation_line_id and ql.quotation_id = q.id;
  else
    if v_cur !~ '^[A-Z]{3}$' then raise exception 'Enter the currency as a 3-letter code, for example USD'; end if;
    select * into f from app.fx_pick(v_base, v_cur, q.quote_date, p);
    update public.quotations set currency = v_cur, fx_rate = f.o_rate, fx_rate_date = f.o_date, fx_rate_id = f.o_id, fx_source = f.o_source
     where id = q.id;
    perform set_config('app.fx_apply', 'on', true);
    for l in select ql.id, pr.orig_unit_price, pr.orig_transport_cost from public.quotation_lines ql
              join public.quotation_line_prices pr on pr.quotation_line_id = ql.id where ql.quotation_id = q.id loop
      select e into x from jsonb_array_elements(coalesce(p -> 'lines', '[]'::jsonb)) e where (e ->> 'quotation_line_id')::uuid = l.id;
      if coalesce((x ->> 'orig_unit_price')::numeric, l.orig_unit_price) is null then
        raise exception 'Enter every quoted unit price in %', v_cur;
      end if;
      update public.quotation_line_prices
         set orig_unit_price = coalesce((x ->> 'orig_unit_price')::numeric, l.orig_unit_price),
             orig_transport_cost = coalesce((x ->> 'orig_transport_cost')::numeric, l.orig_transport_cost, 0)
       where quotation_line_id = l.id;
    end loop;
    perform set_config('app.fx_apply', '', true);
  end if;
  return app.op_done(p, 'set_quotation_currency', jsonb_build_object('ok', true, 'quotation_id', q.id,
    'currency', (select currency from public.quotations where id = q.id),
    'fx_rate', (select fx_rate from public.quotations where id = q.id)));
end $$;

-- Rate check before approval (the web shows it on the approve dialog).
create or replace function public.po_fx_check(p_po uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare po public.purchase_orders; v_max int; v_latest public.fx_rates; v_age int;
begin
  select * into po from public.purchase_orders where id = p_po;
  if not found or not app.is_member(po.project_id) then raise exception 'Purchase order not found'; end if;
  if po.currency is null then return jsonb_build_object('currency', app.base_currency(po.project_id), 'foreign', false); end if;
  select fx_max_age_days into v_max from public.app_settings where id = 1;
  v_age := app.local_date(now()) - po.fx_rate_date;
  v_latest := app.fx_rate_for(app.base_currency(po.project_id), po.currency, current_date);
  return jsonb_build_object('currency', po.currency, 'foreign', true, 'base_currency', app.base_currency(po.project_id),
    'fx_rate', po.fx_rate, 'fx_rate_date', po.fx_rate_date, 'fx_source', po.fx_source, 'age_days', v_age, 'max_days', coalesce(v_max, 7),
    'latest_rate', v_latest.rate, 'latest_rate_date', v_latest.effective_date,
    'warning', case when po.fx_rate is null then format('No %s rate is set on this PO', po.currency)
                    when v_age > coalesce(v_max, 7) then format('The %s rate is %s days old (limit %s days)', po.currency, v_age, coalesce(v_max, 7)) end);
end $$;

-- ---------------------------------------------------------------------------
-- Supplier invoices: original currency and the exchange difference at payment
-- (kept in a side table so the supplier_invoices columns, and the views built on them, stay unchanged)
-- ---------------------------------------------------------------------------
create table if not exists public.supplier_invoice_fx (
  invoice_id            uuid primary key references public.supplier_invoices (id) on delete cascade,
  project_id            uuid not null references public.projects (id),
  currency              text not null,
  fx_rate               numeric(18,6) not null,
  fx_rate_date          date,
  orig_total            numeric(18,2),
  orig_net_payable      numeric(18,2),
  payment_fx_rate       numeric(18,6),
  payment_fx_rate_date  date,
  fx_difference         numeric(18,2),
  updated_at            timestamptz not null default now()
);
alter table public.supplier_invoice_fx enable row level security;
revoke insert, update, delete on public.supplier_invoice_fx from anon, authenticated;
grant select on public.supplier_invoice_fx to authenticated;
drop policy if exists price_read on public.supplier_invoice_fx;
create policy price_read on public.supplier_invoice_fx for select to authenticated
  using (app.is_member(project_id) and app.can_see_prices());

create or replace function app.trg_invoice_fx() returns trigger
language plpgsql security definer set search_path = public as $$
declare po public.purchase_orders; x public.supplier_invoice_fx; r public.fx_rates;
begin
  select * into x from public.supplier_invoice_fx where invoice_id = new.id;
  if x.invoice_id is null then
    select * into po from public.purchase_orders where id = new.po_id;
    if po.currency is null or po.fx_rate is null then return new; end if;
    x.currency := po.currency; x.fx_rate := po.fx_rate; x.fx_rate_date := po.fx_rate_date;
  end if;
  x.orig_total := round(new.total / x.fx_rate, 2);
  x.orig_net_payable := round(new.net_payable / x.fx_rate, 2);
  if new.status = 'paid' and (tg_op = 'INSERT' or old.status is distinct from 'paid') then
    r := app.fx_rate_for(app.base_currency(new.project_id), x.currency, coalesce(new.payment_date, app.local_date(now())));
    if r.id is not null then
      x.payment_fx_rate := r.rate; x.payment_fx_rate_date := r.effective_date;
      x.fx_difference := round(x.orig_net_payable * r.rate - new.net_payable, 2);
    end if;
  end if;
  insert into public.supplier_invoice_fx (invoice_id, project_id, currency, fx_rate, fx_rate_date, orig_total, orig_net_payable,
    payment_fx_rate, payment_fx_rate_date, fx_difference)
  values (new.id, new.project_id, x.currency, x.fx_rate, x.fx_rate_date, x.orig_total, x.orig_net_payable,
    x.payment_fx_rate, x.payment_fx_rate_date, x.fx_difference)
  on conflict (invoice_id) do update set orig_total = excluded.orig_total, orig_net_payable = excluded.orig_net_payable,
    payment_fx_rate = excluded.payment_fx_rate, payment_fx_rate_date = excluded.payment_fx_rate_date,
    fx_difference = excluded.fx_difference, updated_at = now();
  return new;
end $$;
drop trigger if exists invoice_fx on public.supplier_invoices;
create trigger invoice_fx after insert or update on public.supplier_invoices
  for each row execute function app.trg_invoice_fx();

-- Original vs base amounts per PO (price roles only).
create or replace view public.v_po_currency as
select po.id as po_id, po.project_id, po.number, po.status,
       coalesce(po.currency, app.base_currency(po.project_id)) as currency, app.base_currency(po.project_id) as base_currency,
       po.fx_rate, po.fx_rate_date, po.fx_source,
       round(sum(case when po.currency is not null then pl.qty * pr.orig_unit_price end), 2) as orig_subtotal,
       round(sum(pl.qty * pr.unit_price), 2) as base_subtotal
from public.purchase_orders po
join public.po_lines pl on pl.po_id = po.id and pl.deleted_at is null
join public.po_line_prices pr on pr.po_line_id = pl.id
where app.can_see_prices() and app.is_member(po.project_id)
group by po.id;

-- ===========================================================================
-- B. Cost-code tree
-- ===========================================================================

-- Repair cost_entries.source check. Earlier "add a value" blocks parse
-- 'quoted' tokens, but once a block has rewritten the check as a
-- '{a,b}'::text[] literal the next parse finds nothing and the check
-- collapses to one value (manual, payroll, invoice and plant were refused).
-- Rebuild it as the union of the known values, values parsed from either
-- form, and values already in the table, in the quoted ARRAY form.
do $$
declare c record; v_vals text[] := array['manual','diary_estimate','import','payroll','invoice','plant','advance'];
begin
  for c in select conname, pg_get_constraintdef(oid) def from pg_constraint
           where conrelid = 'public.cost_entries'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%source%' loop
    v_vals := v_vals || coalesce((select array_agg(m[1]) from regexp_matches(c.def, '''([a-z_]+)''', 'g') m), '{}')
                     || coalesce((select array_agg(t) from regexp_matches(c.def, '''\{([a-z_,]+)\}''', 'g') m,
                                    unnest(string_to_array(m[1], ',')) t), '{}');
    execute format('alter table public.cost_entries drop constraint %I', c.conname);
  end loop;
  v_vals := v_vals || coalesce((select array_agg(distinct source) from public.cost_entries where source is not null), '{}');
  select array_agg(distinct v order by v) into v_vals from unnest(v_vals) v where v <> 'text';
  execute format('alter table public.cost_entries add constraint cost_entries_source_check check (source in (%s))',
    (select string_agg(quote_literal(v), ',') from unnest(v_vals) v));
end $$;

create or replace function app.can_edit_cost_codes(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select case when p_project is null then app.has_role('manager', 'admin')
              else app.has_role('office_engineer', 'coordinator', 'manager', 'admin') and app.is_member(p_project) end
$$;
revoke execute on function app.can_edit_cost_codes(uuid) from public;
grant execute on function app.can_edit_cost_codes(uuid) to authenticated;

create or replace function app.cost_code_in_use(p_id uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.budget_lines where cost_code_id = p_id)
      or exists (select 1 from public.boq_items where cost_code_id = p_id)
      or exists (select 1 from public.cost_entries where cost_code_id = p_id)
      or exists (select 1 from public.po_lines where cost_code_id = p_id)
      or exists (select 1 from public.cost_codes where parent_id = p_id)
$$;
revoke execute on function app.cost_code_in_use(uuid) from public;

create or replace function public.save_cost_code(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid());
  v_project uuid := (p ->> 'project_id')::uuid;
  v_code text := trim(p ->> 'code');
  v_name text := trim(p ->> 'name');
  v_parent uuid := (p ->> 'parent_id')::uuid;
  v_kind text := coalesce(nullif(p ->> 'kind', ''), 'mixed');
  v_level int := 1;
  c public.cost_codes; pc public.cost_codes;
begin
  if v_seen is not null then return v_seen; end if;
  select * into c from public.cost_codes where id = v_id for update;
  if found then v_project := c.project_id; end if;
  if not app.can_edit_cost_codes(v_project) then
    raise exception '%', case when v_project is null then 'Only managers and administrators can change company cost codes'
                              else 'Your role cannot change the cost codes of this project' end using errcode = '42501';
  end if;
  if v_code is null or v_code !~ '^[0-9A-Za-z][0-9A-Za-z.\-]{0,19}$' then
    raise exception 'Enter a code of up to 20 letters, digits, dots or dashes, for example 03.20';
  end if;
  if coalesce(v_name, '') = '' then raise exception 'Enter a name for the cost code'; end if;
  if v_kind not in ('material', 'labour', 'plant', 'subcontract', 'overhead', 'mixed') then raise exception 'Unknown cost type %', v_kind; end if;
  if v_parent is not null then
    select * into pc from public.cost_codes where id = v_parent;
    if not found then raise exception 'Parent cost code not found'; end if;
    if pc.project_id is distinct from v_project then raise exception 'The parent must be in the same list (company or this project)'; end if;
    if v_parent = v_id or exists (
      with recursive d(id) as (select v_id union all select k.id from public.cost_codes k join d on k.parent_id = d.id)
      select 1 from d where d.id = v_parent) then
      raise exception 'A cost code cannot be placed under itself or one of its own sub-codes';
    end if;
    v_level := pc.level + 1;
    if v_level > 6 then raise exception 'Cost codes can be at most 6 levels deep'; end if;
  end if;
  if exists (select 1 from public.cost_codes where id <> v_id and project_id is not distinct from v_project and code = v_code) then
    raise exception 'Cost code % already exists in this list', v_code;
  end if;
  if c.id is not null then
    update public.cost_codes set code = v_code, name = v_name, parent_id = v_parent, level = v_level, kind = v_kind,
      sort_order = coalesce((p ->> 'sort_order')::int, sort_order), updated_at = now()
     where id = v_id;
    -- Children follow their parent's depth.
    with recursive d(id, lvl) as (select v_id, v_level union all select k.id, d.lvl + 1 from public.cost_codes k join d on k.parent_id = d.id)
    update public.cost_codes k set level = d.lvl from d where k.id = d.id and k.level <> d.lvl;
    if exists (select 1 from public.cost_codes where level > 6) then raise exception 'Moving this code would make the tree deeper than 6 levels'; end if;
  else
    insert into public.cost_codes (id, project_id, code, name, parent_id, level, kind, sort_order)
    values (v_id, v_project, v_code, v_name, v_parent, v_level, v_kind, coalesce((p ->> 'sort_order')::int, 0));
  end if;
  return app.op_done(p, 'save_cost_code', jsonb_build_object('ok', true, 'id', v_id, 'level', v_level));
end $$;

create or replace function public.remove_cost_code(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.cost_codes;
begin
  select * into c from public.cost_codes where id = (p ->> 'id')::uuid for update;
  if not found then raise exception 'Cost code not found'; end if;
  if not app.can_edit_cost_codes(c.project_id) then raise exception 'Your role cannot change these cost codes' using errcode = '42501'; end if;
  if app.cost_code_in_use(c.id) then
    update public.cost_codes set is_active = false, updated_at = now() where id = c.id;
    return jsonb_build_object('ok', true, 'id', c.id, 'deactivated', true);
  end if;
  delete from public.cost_codes where id = c.id;
  return jsonb_build_object('ok', true, 'id', c.id, 'deleted', true);
end $$;

create or replace function public.set_cost_code_active(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.cost_codes; v_on boolean := coalesce((p ->> 'active')::boolean, true);
begin
  select * into c from public.cost_codes where id = (p ->> 'id')::uuid for update;
  if not found then raise exception 'Cost code not found'; end if;
  if not app.can_edit_cost_codes(c.project_id) then raise exception 'Your role cannot change these cost codes' using errcode = '42501'; end if;
  if v_on and c.parent_id is not null and not (select is_active from public.cost_codes where id = c.parent_id) then
    raise exception 'Reactivate the parent code first';
  end if;
  -- Deactivating a code also deactivates its sub-codes.
  with recursive d(id) as (select c.id union all select k.id from public.cost_codes k join d on k.parent_id = d.id)
  update public.cost_codes k set is_active = v_on, updated_at = now() from d
   where k.id = d.id and (k.id = c.id or not v_on);
  return jsonb_build_object('ok', true, 'id', c.id, 'active', v_on);
end $$;

-- Default template for building works in Ethiopia (codes, names, parent code, type).
create or replace function app.cost_code_template(p_name text)
returns table (code text, name text, parent_code text, kind text, sort_order int)
language sql immutable as $$
  select t.code, t.name, t.parent_code, t.kind, t.ord from (values
    ('01',    'Preliminaries and general',            null, 'overhead',   1),
    ('01.10', 'Site establishment and mobilisation',  '01', 'overhead',   1),
    ('01.20', 'Temporary works and facilities',       '01', 'overhead',   2),
    ('01.30', 'Site supervision and staff',           '01', 'labour',     3),
    ('01.40', 'Insurance, bonds and permits',         '01', 'overhead',   4),
    ('02',    'Earthworks',                           null, 'mixed',      2),
    ('02.10', 'Site clearing',                        '02', 'plant',      1),
    ('02.20', 'Excavation',                           '02', 'plant',      2),
    ('02.30', 'Backfill and compaction',              '02', 'mixed',      3),
    ('02.40', 'Cart away and disposal',               '02', 'plant',      4),
    ('03',    'Concrete works',                       null, 'mixed',      3),
    ('03.10', 'Blinding and lean concrete',           '03', 'material',   1),
    ('03.20', 'Structural concrete',                  '03', 'material',   2),
    ('03.30', 'Reinforcement',                        '03', 'material',   3),
    ('03.40', 'Formwork',                             '03', 'mixed',      4),
    ('04',    'Masonry',                              null, 'mixed',      4),
    ('04.10', 'Hollow concrete block walls',          '04', 'material',   1),
    ('04.20', 'Stone masonry',                        '04', 'material',   2),
    ('05',    'Metal works',                          null, 'mixed',      5),
    ('05.10', 'Structural steel',                     '05', 'material',   1),
    ('05.20', 'Metal doors, windows and railings',    '05', 'material',   2),
    ('06',    'Carpentry and joinery',                null, 'mixed',      6),
    ('06.10', 'Timber doors and frames',              '06', 'material',   1),
    ('06.20', 'Built-in furniture',                   '06', 'material',   2),
    ('07',    'Roofing',                              null, 'mixed',      7),
    ('07.10', 'Roof structure',                       '07', 'material',   1),
    ('07.20', 'Roof covering and waterproofing',      '07', 'material',   2),
    ('08',    'Finishing works',                      null, 'mixed',      8),
    ('08.10', 'Plastering and screeding',             '08', 'mixed',      1),
    ('08.20', 'Floor and wall tiling',                '08', 'mixed',      2),
    ('08.30', 'Painting',                             '08', 'mixed',      3),
    ('08.40', 'Ceilings',                             '08', 'mixed',      4),
    ('08.50', 'Glazing',                              '08', 'material',   5),
    ('09',    'Sanitary installation',                null, 'mixed',      9),
    ('09.10', 'Water supply',                         '09', 'material',   1),
    ('09.20', 'Drainage and sewerage',                '09', 'material',   2),
    ('09.30', 'Sanitary fixtures',                    '09', 'material',   3),
    ('10',    'Electrical installation',              null, 'mixed',     10),
    ('10.10', 'Wiring and conduits',                  '10', 'material',   1),
    ('10.20', 'Lighting and power points',            '10', 'material',   2),
    ('10.30', 'Distribution boards and earthing',     '10', 'material',   3),
    ('10.40', 'Generator and transformer',            '10', 'subcontract',4),
    ('11',    'Mechanical and HVAC',                  null, 'subcontract',11),
    ('11.10', 'Lifts',                                '11', 'subcontract',1),
    ('11.20', 'Ventilation and air conditioning',     '11', 'subcontract',2),
    ('11.30', 'Fire fighting',                        '11', 'subcontract',3),
    ('11.40', 'Pumps and water tanks',                '11', 'subcontract',4),
    ('12',    'External works',                       null, 'mixed',     12),
    ('12.10', 'Paving and parking',                   '12', 'mixed',      1),
    ('12.20', 'Fence and gate',                       '12', 'mixed',      2),
    ('12.30', 'Landscaping',                          '12', 'mixed',      3),
    ('13',    'Overheads',                            null, 'overhead',  13),
    ('13.10', 'Head office overhead',                 '13', 'overhead',   1),
    ('13.20', 'Site running costs (fuel, power, water, communication)', '13', 'overhead', 2),
    ('13.30', 'Transport',                            '13', 'overhead',   3)
  ) as t(code, name, parent_code, kind, ord)
  where p_name = 'ethiopian_building'
$$;
revoke execute on function app.cost_code_template(text) from public;

create or replace function public.copy_cost_code_template(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_project uuid := (p ->> 'project_id')::uuid;
  v_template text := coalesce(nullif(p ->> 'template', ''), 'ethiopian_building');
  t record; v_parent public.cost_codes; v_added int := 0; v_skipped int := 0;
begin
  if not app.can_edit_cost_codes(v_project) then raise exception 'Your role cannot change these cost codes' using errcode = '42501'; end if;
  if v_template = 'company' then
    if v_project is null then raise exception 'Choose the project to copy the company codes into'; end if;
  elsif not exists (select 1 from app.cost_code_template(v_template)) then
    raise exception 'Unknown template %', v_template;
  end if;
  for t in
    select x.code, x.name, x.parent_code, x.kind, x.sort_order from (
      select tt.code, tt.name, tt.parent_code, tt.kind, tt.sort_order from app.cost_code_template(v_template) tt where v_template <> 'company'
      union all
      select c.code, c.name, pc.code, c.kind, c.sort_order from public.cost_codes c left join public.cost_codes pc on pc.id = c.parent_id
       where v_template = 'company' and c.project_id is null and c.is_active
    ) x order by length(x.code), x.code
  loop
    if exists (select 1 from public.cost_codes where project_id is not distinct from v_project and code = t.code) then
      v_skipped := v_skipped + 1; continue;
    end if;
    v_parent := null;
    if t.parent_code is not null then
      select * into v_parent from public.cost_codes where project_id is not distinct from v_project and code = t.parent_code;
    end if;
    insert into public.cost_codes (project_id, code, name, parent_id, level, kind, sort_order)
    values (v_project, t.code, t.name, v_parent.id, coalesce(v_parent.level + 1, 1), t.kind, t.sort_order);
    v_added := v_added + 1;
  end loop;
  return jsonb_build_object('ok', true, 'added', v_added, 'skipped', v_skipped);
end $$;

-- Assign a cost code to BoQ items: listed items, or every item whose number starts with a prefix (a BoQ section).
create or replace function public.assign_cost_code(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_project uuid := (p ->> 'project_id')::uuid;
  v_code uuid := (p ->> 'cost_code_id')::uuid;
  v_prefix text := nullif(trim(p ->> 'item_no_prefix'), '');
  v_ids uuid[] := array(select (jsonb_array_elements_text(coalesce(p -> 'boq_item_ids', '[]'::jsonb)))::uuid);
  v_overwrite boolean := coalesce((p ->> 'overwrite')::boolean, false);
  c public.cost_codes; v_n int; v_b int;
begin
  perform app.require_member(v_project);
  if not app.can_edit_cost_codes(v_project) then raise exception 'Your role cannot assign cost codes on this project' using errcode = '42501'; end if;
  if v_code is not null then
    select * into c from public.cost_codes where id = v_code;
    if not found or (c.project_id is not null and c.project_id <> v_project) then raise exception 'Cost code not found for this project'; end if;
    if not c.is_active then raise exception 'Cost code % is not active', c.code; end if;
  end if;
  if v_prefix is null and coalesce(array_length(v_ids, 1), 0) = 0 then raise exception 'Choose BoQ items or a BoQ section'; end if;
  update public.boq_items b set cost_code_id = v_code, updated_at = now()
   where b.project_id = v_project and b.deleted_at is null
     and (b.id = any (v_ids) or (v_prefix is not null and b.item_no like v_prefix || '%'))
     and (v_overwrite or b.cost_code_id is null or v_code is null);
  get diagnostics v_n = row_count;
  -- Budget lines of those items without a code follow.
  update public.budget_lines bl set cost_code_id = b.cost_code_id
    from public.boq_items b
   where bl.boq_item_id = b.id and b.project_id = v_project and bl.cost_code_id is null and b.cost_code_id is not null
     and (b.id = any (v_ids) or (v_prefix is not null and b.item_no like v_prefix || '%'));
  get diagnostics v_b = row_count;
  return jsonb_build_object('ok', true, 'items', v_n, 'budget_lines', v_b);
end $$;

-- Default and check the cost code on new rows.
create or replace function app.trg_cost_code_default() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_boq uuid; v_cc public.cost_codes;
begin
  if new.cost_code_id is null then
    if tg_table_name = 'po_lines' then
      select boq_item_id into v_boq from public.mr_lines where id = new.mr_line_id;
    else
      v_boq := new.boq_item_id;
    end if;
    if v_boq is not null then
      select cost_code_id into new.cost_code_id from public.boq_items where id = v_boq;
    end if;
  elsif tg_op = 'INSERT' or new.cost_code_id is distinct from old.cost_code_id then
    select * into v_cc from public.cost_codes where id = new.cost_code_id;
    if v_cc.project_id is not null and v_cc.project_id <> new.project_id then
      raise exception 'Cost code % belongs to another project', v_cc.code;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists cost_code_default on public.budget_lines;
create trigger cost_code_default before insert or update of cost_code_id on public.budget_lines
  for each row execute function app.trg_cost_code_default();
drop trigger if exists cost_code_default on public.cost_entries;
create trigger cost_code_default before insert or update of cost_code_id on public.cost_entries
  for each row execute function app.trg_cost_code_default();
drop trigger if exists cost_code_default on public.po_lines;
create trigger cost_code_default before insert or update of cost_code_id on public.po_lines
  for each row execute function app.trg_cost_code_default();
drop trigger if exists cost_code_default on public.boq_items;
create or replace function app.trg_boq_cost_code_check() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_cc public.cost_codes;
begin
  if new.cost_code_id is not null then
    select * into v_cc from public.cost_codes where id = new.cost_code_id;
    if v_cc.project_id is not null and v_cc.project_id <> new.project_id then
      raise exception 'Cost code % belongs to another project', v_cc.code;
    end if;
  end if;
  return new;
end $$;
create trigger cost_code_default before insert or update of cost_code_id on public.boq_items
  for each row execute function app.trg_boq_cost_code_check();

-- Roll-up per project and cost code; every code includes all of its sub-codes.
--   budget     sum of budget_lines.budget_amount (not deleted)
--   committed  qty × base unit price of PO lines on approved / sent / received POs (ex VAT, not cancelled)
--   actual     sum of cost_entries.amount (reversals are negative)
-- Company codes appear under every project the user belongs to; a row with cost_code_id null collects what has no code.
-- Price roles only. BUILDER-COST (budgets / estimate to complete) reads this view.
create or replace view public.v_cost_code_rollup as
with recursive tree (ancestor, descendant) as (
  select id, id from public.cost_codes
  union all
  select t.ancestor, c.id from tree t join public.cost_codes c on c.parent_id = t.descendant
),
direct as (
  select project_id, cost_code_id, sum(budget) as budget, sum(committed) as committed, sum(actual) as actual from (
    select project_id, cost_code_id, budget_amount as budget, 0::numeric as committed, 0::numeric as actual
      from public.budget_lines where deleted_at is null
    union all
    select pl.project_id, pl.cost_code_id, 0, pl.qty * pr.unit_price, 0
      from public.po_lines pl join public.po_line_prices pr on pr.po_line_id = pl.id
      join public.purchase_orders po on po.id = pl.po_id
     where pl.deleted_at is null and po.status in ('approved', 'sent', 'partially_received', 'received', 'closed')
    union all
    select project_id, cost_code_id, 0, 0, amount from public.cost_entries
  ) x group by project_id, cost_code_id
),
visible as (
  select p.id as project_id from public.projects p
  where app.can_see_prices() and not app.is_external() and app.is_member(p.id)
)
select v.project_id, cc.id as cost_code_id, cc.code, cc.name, cc.parent_id, cc.level, cc.kind, cc.is_active,
       (cc.project_id is null) as company_code,
       round(coalesce(sum(d.budget), 0), 2) as budget,
       round(coalesce(sum(d.committed), 0), 2) as committed,
       round(coalesce(sum(d.actual), 0), 2) as actual,
       round(coalesce(sum(d.budget), 0) - coalesce(sum(d.actual), 0), 2) as remaining
from visible v
join public.cost_codes cc on cc.project_id is null or cc.project_id = v.project_id
join tree t on t.ancestor = cc.id
left join direct d on d.cost_code_id = t.descendant and d.project_id = v.project_id
group by v.project_id, cc.id
union all
select v.project_id, null, null, 'No cost code', null, null, null, true, false,
       round(coalesce(d.budget, 0), 2), round(coalesce(d.committed, 0), 2), round(coalesce(d.actual, 0), 2),
       round(coalesce(d.budget, 0) - coalesce(d.actual, 0), 2)
from visible v join direct d on d.project_id = v.project_id and d.cost_code_id is null;

-- ---------------------------------------------------------------------------
-- Grants: signed-in users only.
-- ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array['save_fx_rate(jsonb)', 'fx_rate_action(jsonb)', 'set_po_currency(jsonb)', 'set_quotation_currency(jsonb)',
                           'po_fx_check(uuid)', 'save_cost_code(jsonb)', 'remove_cost_code(jsonb)', 'set_cost_code_active(jsonb)',
                           'copy_cost_code_template(jsonb)', 'assign_cost_code(jsonb)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;
revoke all on public.v_po_currency, public.v_cost_code_rollup from anon;
grant select on public.v_po_currency, public.v_cost_code_rollup to authenticated;

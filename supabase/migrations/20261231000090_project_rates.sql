-- Project exchange rates (31 Dec). Safe to run again.
--
-- fx_rates was company-wide only. A project may now carry its own rate (for example a rate fixed in its contract)
-- that overrides the company rate for that project's documents:
--   fx_rates.project_id   null = company-wide rate; set = a rate for that project only.
--   One live rate (pending or approved) per (company or project, base, quote, effective date); rejected rates are history.
--   A project rate is entered and approved exactly like a company rate: someone other than the person who entered it
--   must approve it. Both people must be members of the project (with write access).
--   Read: company rates as before (internal staff); project rates only by members of the project, never by
--   external accounts or the client. Writes go through save_fx_rate / fx_rate_action only.
--   app.fx_rate_for(base, quote, date, project): the latest approved project rate on or before the date, else the
--   latest approved company rate. The 3-argument form now only looks at company rates.
--   set_po_currency, set_quotation_currency, po_fx_check and the supplier-invoice payment rate use the project form,
--   so POs and quotations of a project pick up its rate. A PO still keeps the rate it was approved with.

alter table public.fx_rates add column if not exists project_id uuid references public.projects (id);
create index if not exists fx_rates_project_lookup_idx on public.fx_rates (project_id, base_currency, quote_currency, effective_date desc)
  where status = 'approved' and project_id is not null;

-- One live rate per scope, pair and date. Skipped (with a notice) if older data already has duplicates; the RPC
-- refuses new duplicates either way.
do $$
begin
  if not exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'fx_rates_scope_date_uq') then
    if exists (select 1 from public.fx_rates where status <> 'rejected'
               group by coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), base_currency, quote_currency, effective_date
               having count(*) > 1) then
      raise notice 'fx_rates has more than one live rate for the same date; unique index fx_rates_scope_date_uq not created';
    else
      create unique index fx_rates_scope_date_uq on public.fx_rates
        (coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), base_currency, quote_currency, effective_date)
        where status <> 'rejected';
    end if;
  end if;
end $$;

-- Read: company rates for internal staff; project rates for members of that project only.
drop policy if exists fx_rates_read on public.fx_rates;
create policy fx_rates_read on public.fx_rates for select to authenticated
  using (app.is_active_user() and not app.is_external() and not app.has_role('client')
         and (project_id is null or app.is_member(project_id)));

-- Read-only project members: same restrictive guard as every other project table (writes are RPC-only anyway).
drop policy if exists read_only_guard_insert on public.fx_rates;
drop policy if exists read_only_guard_update on public.fx_rates;
drop policy if exists read_only_guard_delete on public.fx_rates;
create policy read_only_guard_insert on public.fx_rates as restrictive for insert to authenticated with check (app.project_write_ok(project_id));
create policy read_only_guard_update on public.fx_rates as restrictive for update to authenticated using (app.project_write_ok(project_id));
create policy read_only_guard_delete on public.fx_rates as restrictive for delete to authenticated using (app.project_write_ok(project_id));

-- ---------------------------------------------------------------------------
-- Rate lookup
-- ---------------------------------------------------------------------------
-- Company rate only (latest approved on or before the date).
create or replace function app.fx_rate_for(p_base text, p_quote text, p_date date) returns public.fx_rates
language sql stable security definer set search_path = public as $$
  select r.* from public.fx_rates r
  where r.project_id is null
    and r.base_currency = upper(p_base) and r.quote_currency = upper(p_quote) and r.status = 'approved'
    and r.effective_date <= coalesce(p_date, current_date)
  order by r.effective_date desc, r.approved_at desc
  limit 1
$$;
revoke execute on function app.fx_rate_for(text, text, date) from public, anon;
grant execute on function app.fx_rate_for(text, text, date) to authenticated;

-- Project rate first (latest approved on or before the date), else the company rate.
create or replace function app.fx_rate_for(p_base text, p_quote text, p_date date, p_project uuid) returns public.fx_rates
language sql stable security definer set search_path = public as $$
  select r.* from public.fx_rates r
  where (r.project_id is null or (p_project is not null and r.project_id = p_project))
    and r.base_currency = upper(p_base) and r.quote_currency = upper(p_quote) and r.status = 'approved'
    and r.effective_date <= coalesce(p_date, current_date)
  order by (r.project_id is null), r.effective_date desc, r.approved_at desc
  limit 1
$$;
revoke execute on function app.fx_rate_for(text, text, date, uuid) from public, anon;
grant execute on function app.fx_rate_for(text, text, date, uuid) to authenticated;

-- Pick the rate for a document of a project: a stated contract rate, else the project / company rate.
create or replace function app.fx_pick(p_base text, p_currency text, p_date date, p jsonb, p_project uuid,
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
  r := app.fx_rate_for(p_base, p_currency, p_date, p_project);
  if r.id is null then
    raise exception 'No approved % to % rate on or before % — add one in Exchange rates', p_currency, p_base, p_date;
  end if;
  o_rate := r.rate; o_date := r.effective_date; o_id := r.id; o_source := r.source;
end $$;
revoke execute on function app.fx_pick(text, text, date, jsonb, uuid) from public, anon;

-- The 4-argument form (no project) stays for any older caller: company rates only.
create or replace function app.fx_pick(p_base text, p_currency text, p_date date, p jsonb,
  out o_rate numeric, out o_date date, out o_id uuid, out o_source text)
language sql stable security definer set search_path = public as $$
  select * from app.fx_pick(p_base, p_currency, p_date, p, null::uuid)
$$;
revoke execute on function app.fx_pick(text, text, date, jsonb) from public, anon;

-- ---------------------------------------------------------------------------
-- Enter / decide a rate (company or project)
-- ---------------------------------------------------------------------------
create or replace function public.save_fx_rate(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid());
  v_project uuid := nullif(p ->> 'project_id', '')::uuid;
  v_base text;
  v_quote text := upper(trim(p ->> 'quote_currency'));
  v_rate numeric := (p ->> 'rate')::numeric;
  v_date date := coalesce((p ->> 'effective_date')::date, current_date);
  v_source text := coalesce(nullif(p ->> 'source', ''), 'bank');
  r public.fx_rates;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_role('finance', 'procurement', 'coordinator', 'manager', 'admin');
  if v_project is not null then
    if not exists (select 1 from public.projects where id = v_project) then raise exception 'Project not found'; end if;
    perform app.require_member(v_project);
    v_base := upper(trim(coalesce(nullif(p ->> 'base_currency', ''), app.base_currency(v_project))));
    if v_base <> app.base_currency(v_project) then
      raise exception 'A project rate must be in the project currency (%)', app.base_currency(v_project);
    end if;
  else
    v_base := upper(trim(coalesce(nullif(p ->> 'base_currency', ''), 'ETB')));
  end if;
  if v_quote is null or v_quote !~ '^[A-Z]{3}$' then raise exception 'Enter the currency as a 3-letter code, for example USD'; end if;
  if v_base !~ '^[A-Z]{3}$' then raise exception 'Enter the base currency as a 3-letter code, for example ETB'; end if;
  if v_base = v_quote then raise exception 'The two currencies must be different'; end if;
  if v_rate is null or v_rate <= 0 then raise exception 'Enter a rate greater than zero'; end if;
  if v_date > current_date then raise exception 'The rate date cannot be in the future'; end if;
  if v_source not in ('nbe', 'bank', 'contract', 'other') then raise exception 'Unknown rate source %', v_source; end if;
  if exists (select 1 from public.fx_rates x
             where x.id <> v_id and x.status <> 'rejected' and x.project_id is not distinct from v_project
               and x.base_currency = v_base and x.quote_currency = v_quote and x.effective_date = v_date) then
    raise exception 'A % rate dated % already exists for %', v_quote, v_date,
      case when v_project is null then 'the company' else 'this project' end;
  end if;
  select * into r from public.fx_rates where id = v_id for update;
  if found then
    if r.status <> 'pending' then raise exception 'This rate is already %; enter a new rate instead', r.status; end if;
    if r.entered_by <> auth.uid() then raise exception 'Only the person who entered this rate can change it'; end if;
    if r.project_id is not null then perform app.require_member(r.project_id); end if;
    update public.fx_rates set project_id = v_project, base_currency = v_base, quote_currency = v_quote, rate = v_rate, effective_date = v_date,
      source = v_source, source_ref = nullif(trim(p ->> 'source_ref'), ''), note = nullif(trim(p ->> 'note'), '')
     where id = v_id;
  else
    insert into public.fx_rates (id, project_id, base_currency, quote_currency, rate, effective_date, source, source_ref, note)
    values (v_id, v_project, v_base, v_quote, v_rate, v_date, v_source, nullif(trim(p ->> 'source_ref'), ''), nullif(trim(p ->> 'note'), ''));
  end if;
  return app.op_done(p, 'save_fx_rate', jsonb_build_object('ok', true, 'id', v_id, 'status', 'pending', 'project_id', v_project));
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
  if not found or (r.project_id is not null and not app.is_member(r.project_id)) then raise exception 'Exchange rate not found'; end if;
  case v_action
  when 'approve', 'reject' then
    perform app.require_role('finance', 'manager', 'admin');
    if r.project_id is not null then perform app.require_member(r.project_id); end if;
    if r.status <> 'pending' then raise exception 'This rate is already %', r.status; end if;
    if r.entered_by = auth.uid() then raise exception 'Someone other than the person who entered the rate must approve it'; end if;
    if v_action = 'reject' and v_note is null then raise exception 'Give a reason for rejecting the rate'; end if;
    update public.fx_rates set status = case when v_action = 'approve' then 'approved' else 'rejected' end,
      approved_by = auth.uid(), approved_at = now(), decision_note = v_note
     where id = r.id;
  when 'withdraw' then
    if r.status <> 'pending' then raise exception 'Only a pending rate can be withdrawn'; end if;
    if r.entered_by <> auth.uid() then raise exception 'Only the person who entered this rate can withdraw it'; end if;
    if r.project_id is not null then perform app.require_member(r.project_id); end if;
    delete from public.fx_rates where id = r.id;
  else
    raise exception 'Unknown action %', v_action;
  end case;
  return app.op_done(p, 'fx_rate_action', jsonb_build_object('ok', true, 'id', r.id, 'action', v_action));
end $$;

-- ---------------------------------------------------------------------------
-- Callers: same as 20261231000080, now resolving the rate for the document's project.
-- ---------------------------------------------------------------------------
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
    select * into f from app.fx_pick(v_base, v_cur, po.order_date, p, po.project_id);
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
    'fx_rate_date', (select fx_rate_date from public.purchase_orders where id = po.id),
    'fx_rate_id', (select fx_rate_id from public.purchase_orders where id = po.id)));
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
    select * into f from app.fx_pick(v_base, v_cur, q.quote_date, p, q.project_id);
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

create or replace function public.po_fx_check(p_po uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare po public.purchase_orders; v_max int; v_latest public.fx_rates; v_age int;
begin
  select * into po from public.purchase_orders where id = p_po;
  if not found or not app.is_member(po.project_id) then raise exception 'Purchase order not found'; end if;
  if po.currency is null then return jsonb_build_object('currency', app.base_currency(po.project_id), 'foreign', false); end if;
  select fx_max_age_days into v_max from public.app_settings where id = 1;
  v_age := app.local_date(now()) - po.fx_rate_date;
  v_latest := app.fx_rate_for(app.base_currency(po.project_id), po.currency, current_date, po.project_id);
  return jsonb_build_object('currency', po.currency, 'foreign', true, 'base_currency', app.base_currency(po.project_id),
    'fx_rate', po.fx_rate, 'fx_rate_date', po.fx_rate_date, 'fx_source', po.fx_source, 'age_days', v_age, 'max_days', coalesce(v_max, 7),
    'latest_rate', v_latest.rate, 'latest_rate_date', v_latest.effective_date, 'latest_rate_project', v_latest.project_id is not null,
    'warning', case when po.fx_rate is null then format('No %s rate is set on this PO', po.currency)
                    when v_age > coalesce(v_max, 7) then format('The %s rate is %s days old (limit %s days)', po.currency, v_age, coalesce(v_max, 7)) end);
end $$;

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
    r := app.fx_rate_for(app.base_currency(new.project_id), x.currency, coalesce(new.payment_date, app.local_date(now())), new.project_id);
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

-- The rate a project's documents would use today (for the web forms): project rate first, else company rate.
create or replace function public.fx_rate_for_project(p_project uuid, p_quote text, p_date date default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r public.fx_rates; v_base text;
begin
  if p_project is null or not app.is_member(p_project) then raise exception 'You are not assigned to this project' using errcode = '42501'; end if;
  v_base := app.base_currency(p_project);
  r := app.fx_rate_for(v_base, p_quote, coalesce(p_date, current_date), p_project);
  if r.id is null then return null; end if;
  return to_jsonb(r);
end $$;

do $$
declare f text;
begin
  foreach f in array array['save_fx_rate(jsonb)', 'fx_rate_action(jsonb)', 'set_po_currency(jsonb)', 'set_quotation_currency(jsonb)',
                           'po_fx_check(uuid)', 'fx_rate_for_project(uuid, text, date)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

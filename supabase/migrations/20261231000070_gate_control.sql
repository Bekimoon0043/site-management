-- M21 Gate control (31 Dec): today's expected deliveries for the guard (no prices), arrival check-in paired to the
-- purchase order or transfer and handed to the store's GRN, unexpected arrivals flagged; visitor log with host
-- notification and an "on site now" list; exit passes valid for ONE exit inside a time window (a second exit or an
-- expired pass is refused and recorded); security reports (unpaired deliveries, refused exits, after-hours movements,
-- overdue returnables). Extends gate_passes / gate_events / vehicle_movements from 20261029000007. Safe to run again.
--
--   gate_passes.valid_from / valid_until   set on approval (default: approval time + project_settings.gate_pass_valid_hours)
--   gate_arrivals                          check-in at the gate: waiting → received (GRN posted) | turned_away
--   site_visitors                          on_site → left; only gate staff, management and the host read it (ID numbers)
--   project_settings.gate_open_from/to     working hours used by the after-hours report (default 06:00–19:00)

-- ---------------------------------------------------------------------------
-- Settings and gate pass window
-- ---------------------------------------------------------------------------
alter table public.project_settings add column if not exists gate_pass_valid_hours int not null default 24;
alter table public.project_settings add column if not exists gate_open_from time not null default '06:00';
alter table public.project_settings add column if not exists gate_open_to   time not null default '19:00';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'project_settings_gate_pass_hours_chk') then
    alter table public.project_settings add constraint project_settings_gate_pass_hours_chk check (gate_pass_valid_hours between 1 and 168);
  end if;
end $$;

alter table public.gate_passes add column if not exists valid_from  timestamptz;
alter table public.gate_passes add column if not exists valid_until timestamptz;
select app.extend_check_values('public.gate_events', 'event', array['exit_verified','exit_mismatch','return_in','exit_refused']);


-- Is a moment outside the project's gate hours (Addis Ababa time)?
create or replace function app.gate_after_hours(p_project uuid, p_at timestamptz) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare v_from time := '06:00'; v_to time := '19:00'; v_t time := (p_at at time zone 'Africa/Addis_Ababa')::time;
begin
  select coalesce(s.gate_open_from, v_from), coalesce(s.gate_open_to, v_to) into v_from, v_to
    from public.project_settings s where s.project_id = p_project;
  return v_t < coalesce(v_from, '06:00') or v_t > coalesce(v_to, '19:00');
end $$;
revoke execute on function app.gate_after_hours(uuid, timestamptz) from public;

-- On approval the pass gets its exit window (unless one was set beforehand).
create or replace function app.trg_gate_pass_window() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_hours int;
begin
  if new.status = 'approved' and old.status is distinct from 'approved' then
    select coalesce((select gate_pass_valid_hours from public.project_settings where project_id = new.project_id), 24) into v_hours;
    new.valid_from := coalesce(new.valid_from, now());
    if new.valid_until is null or new.valid_until <= new.valid_from then
      new.valid_until := new.valid_from + make_interval(hours => v_hours);
    end if;
  end if;
  return new;
end $$;
drop trigger if exists gate_pass_window on public.gate_passes;
create trigger gate_pass_window before update of status on public.gate_passes
  for each row execute function app.trg_gate_pass_window();

-- Set or change the exit window of a pass that has not left yet (requester or management).
create or replace function public.set_gate_pass_window(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  g public.gate_passes;
  v_from timestamptz := nullif(p ->> 'valid_from', '')::timestamptz;
  v_until timestamptz := nullif(p ->> 'valid_until', '')::timestamptz;
begin
  if v_seen is not null then return v_seen; end if;
  select * into g from public.gate_passes where id = (p ->> 'gate_pass_id')::uuid for update;
  if not found then raise exception 'Gate pass not found'; end if;
  perform app.require_member(g.project_id);
  if g.requested_by <> auth.uid() and not app.has_role_txt('coordinator','manager','admin') then
    raise exception 'Only the requester or management can change when this pass may be used' using errcode = '42501';
  end if;
  if g.status not in ('draft','pending','approved') then
    raise exception 'Gate pass % has already been used or closed (status: %)', g.number, g.status;
  end if;
  if v_until is null then raise exception 'Enter until when the pass may be used'; end if;
  v_from := coalesce(v_from, g.valid_from, now());
  if v_until <= v_from then raise exception 'The pass must be valid until after it starts'; end if;
  if v_until > v_from + interval '7 days' then raise exception 'A gate pass can be valid for at most 7 days'; end if;
  update public.gate_passes set valid_from = v_from, valid_until = v_until where id = g.id;
  return app.op_done(p, 'set_gate_pass_window', jsonb_build_object('ok', true, 'id', g.id, 'valid_from', v_from, 'valid_until', v_until));
end $$;

-- ---------------------------------------------------------------------------
-- Exit check: single use + time window. A refused attempt is recorded (not rolled back) and reported.
-- ---------------------------------------------------------------------------
create or replace function public.verify_gate_pass(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_event uuid := (p ->> 'id')::uuid;
  v_at timestamptz := coalesce((p ->> 'at')::timestamptz, now());
  g public.gate_passes;
  l public.gate_pass_lines;
  v_match boolean;
  v_reason text;
  v_refuse text;
begin
  if v_seen is not null then return v_seen; end if;
  select * into g from public.gate_passes where id = (p ->> 'gate_pass_id')::uuid for update;
  if not found then raise exception 'Gate pass not found'; end if;
  perform app.require_member(g.project_id);
  perform app.require_role_txt('security','store_keeper','coordinator','manager','admin');

  -- single use: once it has left, the same pass can never be used again
  if g.status in ('exited','partially_returned','returned') then
    v_refuse := 'Gate pass ' || g.number || ' was already used on '
      || to_char(coalesce(g.exited_at, v_at) at time zone 'Africa/Addis_Ababa', 'DD Mon YYYY HH24:MI')
      || ' — a pass is valid for one exit only. Do not let the load leave.';
  elsif g.status = 'approved' and g.valid_from is not null and v_at < g.valid_from - interval '5 minutes' then
    v_refuse := 'Gate pass ' || g.number || ' is not valid yet — it can be used from '
      || to_char(g.valid_from at time zone 'Africa/Addis_Ababa', 'DD Mon YYYY HH24:MI') || '.';
  elsif g.status = 'approved' and g.valid_until is not null and v_at > g.valid_until then
    v_refuse := 'Gate pass ' || g.number || ' expired on '
      || to_char(g.valid_until at time zone 'Africa/Addis_Ababa', 'DD Mon YYYY HH24:MI') || ' — ask for a new pass.';
  elsif g.status <> 'approved' then
    raise exception 'Gate pass % is not approved for exit (status: %)', g.number, g.status;
  end if;

  if v_refuse is not null then
    insert into public.gate_events (id, project_id, gate_pass_id, event, plate_seen, matches, note, actor, at, device_id)
    values (v_event, g.project_id, g.id, 'exit_refused', nullif(p ->> 'plate_seen', ''), false, v_refuse, auth.uid(), v_at, app.device_id())
    on conflict (id) do nothing;
    perform app.raise_alert(g.project_id, 'gate_pass_refused', case when g.status = 'approved' then 'warning' else 'critical' end,
      'gate_pass', g.id, v_event::text, 'Exit refused at the gate: ' || g.number,
      jsonb_build_object('summary', v_refuse, 'plate_seen', p ->> 'plate_seen', 'event_id', v_event));
    return app.op_done(p, 'verify_gate_pass', jsonb_build_object('ok', true, 'id', g.id, 'event_id', v_event,
      'matched', false, 'refused', true, 'reason', v_refuse, 'status', g.status));
  end if;

  v_match := coalesce((p ->> 'matches')::boolean, false);
  if v_match and g.vehicle_plate is not null and app.norm_plate(p ->> 'plate_seen') is distinct from app.norm_plate(g.vehicle_plate) then
    v_match := false;
    v_reason := 'Plate seen ' || coalesce(p ->> 'plate_seen', '—') || ' ≠ ' || g.vehicle_plate;
  end if;

  insert into public.gate_events (id, project_id, gate_pass_id, event, plate_seen, matches, note, actor, at, device_id)
  values (v_event, g.project_id, g.id, case when v_match then 'exit_verified' else 'exit_mismatch' end,
    nullif(p ->> 'plate_seen', ''), v_match, coalesce(nullif(p ->> 'note', ''), v_reason), auth.uid(), v_at, app.device_id());

  if v_match then
    for l in select * from public.gate_pass_lines where gate_pass_id = g.id and deleted_at is null and material_spec_id is not null
             order by line_no loop
      perform app.require_stock(g.store_id, l.material_spec_id, l.qty);
      perform app.post_ledger(g.project_id, g.store_id, l.material_spec_id, -l.qty, 'available', 'gate_out',
        'gate_pass', g.id, g.number, l.id, null, null, null, v_at);
      if g.pass_type = 'returnable' then
        perform app.post_ledger(g.project_id, g.store_id, l.material_spec_id, l.qty, 'on_loan', 'gate_out',
          'gate_pass', g.id, g.number, l.id, null, null, null, v_at);
      end if;
    end loop;
    update public.gate_passes set status = 'exited', exited_at = v_at where id = g.id;
    perform app.notify_user(g.requested_by, g.project_id, 'Gate pass ' || g.number || ' left site',
      coalesce(p ->> 'plate_seen', g.vehicle_plate), 'gate_pass', g.id);
  else
    perform app.raise_alert(g.project_id, 'gate_mismatch', 'critical', 'gate_pass', g.id, v_event::text,
      'Gate pass ' || g.number || ': load or vehicle mismatch at gate',
      jsonb_build_object('summary', coalesce(nullif(p ->> 'note', ''), v_reason, 'Guard reported mismatch'),
        'plate_seen', p ->> 'plate_seen', 'event_id', v_event));
  end if;

  return app.op_done(p, 'verify_gate_pass', jsonb_build_object('ok', true, 'id', g.id, 'event_id', v_event,
    'matched', v_match, 'refused', false, 'status', case when v_match then 'exited' else g.status end));
end $$;

-- ---------------------------------------------------------------------------
-- Arrivals at the gate
-- ---------------------------------------------------------------------------
create table if not exists public.gate_arrivals (
  id                uuid primary key,
  project_id        uuid not null references public.projects (id),
  number            text not null,
  kind              text not null check (kind in ('po','transfer','unexpected')),
  po_id             uuid references public.purchase_orders (id),
  transfer_id       uuid references public.transfers (id),
  supplier_id       uuid references public.suppliers (id),
  supplier_name     text,
  vehicle_plate     text,
  driver_name       text,
  driver_phone      text,
  delivery_note_no  text,
  note              text,
  arrived_at        timestamptz not null default now(),
  after_hours       boolean not null default false,
  status            text not null default 'waiting' check (status in ('waiting','received','turned_away')),
  grn_id            uuid references public.grns (id),
  received_at       timestamptz,
  turned_away_reason text,
  closed_by         uuid references public.profiles (id),
  recorded_by       uuid not null references public.profiles (id),
  device_id         uuid,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  check (kind <> 'po' or po_id is not null),
  check (kind <> 'transfer' or transfer_id is not null)
);
create unique index if not exists gate_arrivals_number_uq on public.gate_arrivals (project_id, number);
create index if not exists gate_arrivals_project_idx on public.gate_arrivals (project_id, arrived_at desc);
create index if not exists gate_arrivals_po_idx on public.gate_arrivals (po_id) where status = 'waiting';

alter table public.gate_arrivals enable row level security;
revoke insert, update, delete on public.gate_arrivals from anon, authenticated;
grant select on public.gate_arrivals to authenticated;
drop policy if exists gate_arrivals_read on public.gate_arrivals;
create policy gate_arrivals_read on public.gate_arrivals for select to authenticated
  using (app.is_member(project_id) and not app.is_external() and not app.has_role_txt('client'));

-- Roles that work the gate list (security plus the people who receive and chase deliveries).
create or replace function app.gate_roles_ok() returns boolean
language sql stable as $$
  select app.has_role_txt('security','store_keeper','coordinator','manager','admin','procurement','site_engineer','office_engineer')
$$;
revoke execute on function app.gate_roles_ok() from public;
grant execute on function app.gate_roles_ok() to authenticated;

-- Today's expected deliveries — open purchase orders due by the day (or overdue) and transfers on the way. No prices.
create or replace function public.gate_expected_deliveries(p_project uuid, p_date date default null)
returns table (source text, ref_id uuid, number text, supplier text, store text, expected_date date, overdue boolean,
               delivery_status text, lines jsonb, arrival_id uuid, arrival_status text, arrived_at timestamptz, vehicle_plate text)
language plpgsql stable security definer set search_path = public as $$
declare v_day date := coalesce(p_date, app.local_date(now()));
begin
  perform app.require_member(p_project);
  if not app.gate_roles_ok() then raise exception 'Your role is not allowed to see the gate list' using errcode = '42501'; end if;
  return query
  select 'po'::text, po.id, po.number, s.name, st.name,
         coalesce(po.eta, po.expected_date, (select min(pl.expected_date) from public.po_lines pl where pl.po_id = po.id)) as exp_date,
         coalesce(po.eta, po.expected_date, (select min(pl.expected_date) from public.po_lines pl where pl.po_id = po.id)) < v_day,
         po.delivery_status,
         coalesce((select jsonb_agg(jsonb_build_object('material', app.spec_label(pl.material_spec_id),
                     'qty', round(pl.qty - pl.qty_received, 3), 'uom', coalesce(pl.uom, ms.uom)) order by pl.line_no)
                   from public.po_lines pl join public.material_specs ms on ms.id = pl.material_spec_id
                   where pl.po_id = po.id and not pl.closed and pl.qty - pl.qty_received > 0.0005), '[]'::jsonb),
         a.id, a.status, a.arrived_at, a.vehicle_plate
  from public.purchase_orders po
  join public.suppliers s on s.id = po.supplier_id
  join public.stores st on st.id = po.delivery_store_id
  left join lateral (select x.* from public.gate_arrivals x where x.po_id = po.id and app.local_date(x.arrived_at) = v_day
                     order by x.arrived_at desc limit 1) a on true
  where po.project_id = p_project and po.status in ('approved','sent','partially_received')
    and exists (select 1 from public.po_lines pl where pl.po_id = po.id and not pl.closed and pl.qty - pl.qty_received > 0.0005)
    and coalesce(po.eta, po.expected_date, (select min(pl.expected_date) from public.po_lines pl where pl.po_id = po.id), v_day) <= v_day
  union all
  select 'transfer', t.id, t.number, coalesce(fp.code, '') || ' ' || fs.name, ts.name, app.local_date(t.sent_at), app.local_date(t.sent_at) < v_day,
         'dispatched',
         coalesce((select jsonb_agg(jsonb_build_object('material', app.spec_label(tl.material_spec_id), 'qty', tl.qty, 'uom', ms.uom) order by tl.line_no)
                   from public.transfer_lines tl join public.material_specs ms on ms.id = tl.material_spec_id where tl.transfer_id = t.id), '[]'::jsonb),
         a.id, a.status, a.arrived_at, a.vehicle_plate
  from public.transfers t
  join public.stores fs on fs.id = t.from_store_id
  join public.projects fp on fp.id = t.project_id
  join public.stores ts on ts.id = t.to_store_id
  left join lateral (select x.* from public.gate_arrivals x where x.transfer_id = t.id order by x.arrived_at desc limit 1) a on true
  where t.to_project_id = p_project and t.status = 'in_transit'
  order by 7 desc, 6, 3;
end $$;

-- The guard checks a vehicle in: pairs it to the PO / transfer (or flags it as unexpected) and tells the store.
create or replace function public.gate_check_in(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := (p ->> 'id')::uuid;
  v_project uuid := (p ->> 'project_id')::uuid;
  v_kind text := coalesce(p ->> 'kind', 'po');
  v_at timestamptz := coalesce(nullif(p ->> 'at', '')::timestamptz, now());
  po public.purchase_orders; tr public.transfers;
  v_supplier uuid; v_supplier_name text; v_no text; v_after boolean; v_ref text;
begin
  if v_seen is not null then return v_seen; end if;
  if exists (select 1 from public.gate_arrivals where id = v_id) then
    return (select jsonb_build_object('ok', true, 'id', id, 'number', number, 'status', status) from public.gate_arrivals where id = v_id);
  end if;
  perform app.require_member(v_project);
  perform app.require_role_txt('security','store_keeper','coordinator','manager','admin');
  if v_kind not in ('po','transfer','unexpected') then raise exception 'Unknown arrival type %', v_kind; end if;
  if v_at > now() + interval '10 minutes' then raise exception 'The arrival time is in the future'; end if;

  if v_kind = 'po' then
    select * into po from public.purchase_orders where id = (p ->> 'po_id')::uuid;
    if not found or po.project_id <> v_project then raise exception 'Choose a purchase order of this project'; end if;
    if po.status not in ('approved','sent','partially_received') then
      raise exception 'Purchase order % is not open for delivery (status: %) — call the store before letting it in', po.number, po.status;
    end if;
    v_supplier := po.supplier_id; v_supplier_name := (select name from public.suppliers where id = po.supplier_id); v_ref := po.number;
  elsif v_kind = 'transfer' then
    select * into tr from public.transfers where id = (p ->> 'transfer_id')::uuid;
    if not found or tr.to_project_id <> v_project then raise exception 'Choose a transfer coming to this project'; end if;
    if tr.status <> 'in_transit' then raise exception 'Transfer % has already been received', tr.number; end if;
    v_supplier_name := 'Transfer ' || tr.number; v_ref := tr.number;
  else
    v_supplier_name := nullif(trim(p ->> 'supplier_name'), '');
    if v_supplier_name is null then raise exception 'Write who the delivery is from'; end if;
    if coalesce(trim(p ->> 'note'), '') = '' then raise exception 'Write what the vehicle is bringing'; end if;
  end if;
  if app.norm_plate(p ->> 'vehicle_plate') is null and v_kind <> 'transfer' then raise exception 'Enter the vehicle plate'; end if;

  v_no := app.site_doc_no(v_project, 'ARR', 'gate_arrivals', p ->> 'number');
  v_after := app.gate_after_hours(v_project, v_at);
  insert into public.gate_arrivals (id, project_id, number, kind, po_id, transfer_id, supplier_id, supplier_name, vehicle_plate,
    driver_name, driver_phone, delivery_note_no, note, arrived_at, after_hours, recorded_by, device_id)
  values (v_id, v_project, v_no, v_kind, po.id, tr.id, v_supplier, v_supplier_name, nullif(upper(trim(p ->> 'vehicle_plate')), ''),
    nullif(trim(p ->> 'driver_name'), ''), nullif(trim(p ->> 'driver_phone'), ''), nullif(trim(p ->> 'delivery_note_no'), ''),
    nullif(trim(p ->> 'note'), ''), v_at, v_after, auth.uid(), app.device_id());

  if v_kind = 'unexpected' then
    perform app.raise_alert(v_project, 'unexpected_delivery', 'warning', 'gate_arrival', v_id, v_id::text,
      'Unexpected delivery at the gate: ' || v_supplier_name,
      jsonb_build_object('summary', coalesce(upper(trim(p ->> 'vehicle_plate')), '') || ' — ' || trim(p ->> 'note')));
    perform app.notify_roles_txt(v_project, array['store_keeper','procurement'], 'Unexpected delivery at the gate',
      v_supplier_name || ' · ' || coalesce(upper(trim(p ->> 'vehicle_plate')), '') || ' — ' || trim(p ->> 'note') || '. No order matches it.',
      'gate_arrival', v_id, true);
  else
    perform app.notify_roles_txt(v_project, array['store_keeper'], 'Delivery at the gate: ' || v_ref,
      v_supplier_name || coalesce(' · ' || upper(trim(p ->> 'vehicle_plate')), '') || ' is waiting to be received.', 'gate_arrival', v_id);
  end if;
  return app.op_done(p, 'gate_check_in', jsonb_build_object('ok', true, 'id', v_id, 'number', v_no, 'status', 'waiting',
    'after_hours', v_after, 'unexpected', v_kind = 'unexpected'));
end $$;

-- Turn a vehicle away, or link the store's GRN by hand (the GRN usually links itself — see trigger below).
create or replace function public.gate_arrival_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  a public.gate_arrivals; gr public.grns;
  v_action text := p ->> 'action';
  v_note text := nullif(trim(p ->> 'reason'), '');
begin
  if v_seen is not null then return v_seen; end if;
  select * into a from public.gate_arrivals where id = (p ->> 'arrival_id')::uuid for update;
  if not found then raise exception 'Arrival not found'; end if;
  perform app.require_member(a.project_id);
  if a.status <> 'waiting' then raise exception 'Arrival % is already %', a.number, replace(a.status, '_', ' '); end if;
  case v_action
  when 'turn_away' then
    perform app.require_role_txt('security','store_keeper','coordinator','manager','admin');
    if v_note is null then raise exception 'Write why the vehicle was turned away'; end if;
    update public.gate_arrivals set status = 'turned_away', turned_away_reason = v_note, closed_by = auth.uid(), received_at = now()
      where id = a.id;
    if a.po_id is not null then
      perform app.notify_roles_txt(a.project_id, array['procurement'], 'Delivery turned away: ' || a.number,
        coalesce(a.supplier_name, '') || ' — ' || v_note, 'gate_arrival', a.id);
    end if;
  when 'link_grn' then
    perform app.require_role_txt('store_keeper','coordinator','manager','admin');
    select * into gr from public.grns where id = (p ->> 'grn_id')::uuid;
    if not found or gr.project_id <> a.project_id then raise exception 'Choose a receipt (GRN) of this project'; end if;
    update public.gate_arrivals set status = 'received', grn_id = gr.id, received_at = now(), closed_by = auth.uid() where id = a.id;
  else
    raise exception 'Unknown action %', v_action;
  end case;
  return app.op_done(p, 'gate_arrival_action', jsonb_build_object('ok', true, 'id', a.id,
    'status', (select status from public.gate_arrivals where id = a.id)));
end $$;

-- A GRN posted against the PO (or with the same plate) closes the waiting arrival; a received transfer closes its arrival.
create or replace function app.trg_gate_arrival_grn() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_arr uuid;
begin
  select x.id into v_arr from public.gate_arrivals x
   where x.project_id = new.project_id and x.status = 'waiting'
     and ((new.po_id is not null and x.po_id = new.po_id)
          or (new.vehicle_plate is not null and app.norm_plate(x.vehicle_plate) = app.norm_plate(new.vehicle_plate)))
   order by (x.po_id is not distinct from new.po_id) desc, x.arrived_at
   limit 1;
  if v_arr is not null then
    update public.gate_arrivals set status = 'received', grn_id = new.id, received_at = now() where id = v_arr;
  end if;
  return new;
end $$;
drop trigger if exists gate_arrival_grn on public.grns;
create trigger gate_arrival_grn after insert on public.grns for each row execute function app.trg_gate_arrival_grn();

create or replace function app.trg_gate_arrival_transfer() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'received' and old.status is distinct from 'received' then
    update public.gate_arrivals set status = 'received', received_at = coalesce(new.received_at, now())
     where transfer_id = new.id and status = 'waiting';
  end if;
  return new;
end $$;
drop trigger if exists gate_arrival_transfer on public.transfers;
create trigger gate_arrival_transfer after update of status on public.transfers for each row execute function app.trg_gate_arrival_transfer();

-- ---------------------------------------------------------------------------
-- Visitor log
-- ---------------------------------------------------------------------------
create table if not exists public.site_visitors (
  id              uuid primary key,
  project_id      uuid not null references public.projects (id),
  number          text not null,
  name            text not null,
  company         text,
  host_id         uuid references public.profiles (id),
  host_name       text,
  purpose         text not null,
  id_number       text,
  phone           text,
  vehicle_plate   text,
  badge_no        text,
  induction_done  boolean not null default false,
  briefing_ack    boolean not null default false,
  ppe_issued      text,
  time_in         timestamptz not null default now(),
  time_out        timestamptz,
  status          text not null default 'on_site' check (status in ('on_site','left')),
  after_hours     boolean not null default false,
  signed_in_by    uuid not null references public.profiles (id),
  signed_out_by   uuid references public.profiles (id),
  out_note        text,
  device_id       uuid,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  check (time_out is null or time_out >= time_in)
);
create unique index if not exists site_visitors_number_uq on public.site_visitors (project_id, number);
create index if not exists site_visitors_project_idx on public.site_visitors (project_id, time_in desc);

alter table public.site_visitors enable row level security;
revoke insert, update, delete on public.site_visitors from anon, authenticated;
grant select on public.site_visitors to authenticated;
-- ID numbers and phones: gate staff and management read the log; a host reads their own visitors.
drop policy if exists site_visitors_read on public.site_visitors;
create policy site_visitors_read on public.site_visitors for select to authenticated
  using (app.is_member(project_id) and (app.has_role_txt('security','coordinator','manager','admin') or host_id = auth.uid()));

create or replace function public.visitor_in(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := (p ->> 'id')::uuid;
  v_project uuid := (p ->> 'project_id')::uuid;
  v_at timestamptz := coalesce(nullif(p ->> 'at', '')::timestamptz, now());
  v_host uuid := nullif(p ->> 'host_id', '')::uuid;
  v_no text; v_name text := nullif(trim(p ->> 'name'), '');
begin
  if v_seen is not null then return v_seen; end if;
  if exists (select 1 from public.site_visitors where id = v_id) then
    return (select jsonb_build_object('ok', true, 'id', id, 'number', number, 'status', status) from public.site_visitors where id = v_id);
  end if;
  perform app.require_member(v_project);
  perform app.require_role_txt('security','coordinator','manager','admin');
  if v_name is null then raise exception 'Write the visitor''s name'; end if;
  if coalesce(trim(p ->> 'purpose'), '') = '' then raise exception 'Write why they are visiting'; end if;
  if v_host is null and coalesce(trim(p ->> 'host_name'), '') = '' then raise exception 'Choose who they are visiting'; end if;
  if v_host is not null and not exists (select 1 from public.project_members m where m.project_id = v_project and m.user_id = v_host) then
    raise exception 'The host must be someone on this project';
  end if;
  if not coalesce((p ->> 'briefing_ack')::boolean, false) and not coalesce((p ->> 'induction_done')::boolean, false) then
    raise exception 'Give the visitor the safety briefing (or check their induction) before they enter';
  end if;
  if v_at > now() + interval '10 minutes' then raise exception 'The time in is in the future'; end if;
  v_no := app.site_doc_no(v_project, 'VIS', 'site_visitors', p ->> 'number');
  insert into public.site_visitors (id, project_id, number, name, company, host_id, host_name, purpose, id_number, phone, vehicle_plate,
    badge_no, induction_done, briefing_ack, ppe_issued, time_in, after_hours, signed_in_by, device_id)
  values (v_id, v_project, v_no, v_name, nullif(trim(p ->> 'company'), ''), v_host,
    coalesce(nullif(trim(p ->> 'host_name'), ''), (select full_name from public.profiles where id = v_host)),
    trim(p ->> 'purpose'), nullif(trim(p ->> 'id_number'), ''), nullif(trim(p ->> 'phone'), ''), nullif(upper(trim(p ->> 'vehicle_plate')), ''),
    nullif(trim(p ->> 'badge_no'), ''), coalesce((p ->> 'induction_done')::boolean, false), coalesce((p ->> 'briefing_ack')::boolean, false),
    nullif(trim(p ->> 'ppe_issued'), ''), v_at, app.gate_after_hours(v_project, v_at), auth.uid(), app.device_id());
  if v_host is not null then
    perform app.notify_user(v_host, v_project, 'Visitor at the gate: ' || v_name,
      coalesce(nullif(trim(p ->> 'company'), '') || ' — ', '') || trim(p ->> 'purpose'), 'site_visitor', v_id);
  end if;
  return app.op_done(p, 'visitor_in', jsonb_build_object('ok', true, 'id', v_id, 'number', v_no, 'status', 'on_site'));
end $$;

create or replace function public.visitor_out(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v public.site_visitors;
  v_at timestamptz := coalesce(nullif(p ->> 'at', '')::timestamptz, now());
begin
  if v_seen is not null then return v_seen; end if;
  select * into v from public.site_visitors where id = (p ->> 'visitor_id')::uuid for update;
  if not found then raise exception 'Visitor not found'; end if;
  perform app.require_member(v.project_id);
  perform app.require_role_txt('security','coordinator','manager','admin');
  if v.status = 'left' then
    return jsonb_build_object('ok', true, 'id', v.id, 'status', 'left', 'already', true);
  end if;
  if v_at < v.time_in then v_at := v.time_in; end if;
  update public.site_visitors set status = 'left', time_out = v_at, signed_out_by = auth.uid(),
    out_note = nullif(trim(p ->> 'note'), ''), after_hours = after_hours or app.gate_after_hours(v.project_id, v_at)
   where id = v.id;
  return app.op_done(p, 'visitor_out', jsonb_build_object('ok', true, 'id', v.id, 'status', 'left'));
end $$;

-- ---------------------------------------------------------------------------
-- Security reports for a period
-- ---------------------------------------------------------------------------
create or replace function public.gate_report(p_project uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_from timestamptz; v_to timestamptz; v_today date := app.local_date(now());
begin
  perform app.require_member(p_project);
  if not app.has_role_txt('security','store_keeper','coordinator','manager','admin') then
    raise exception 'Your role is not allowed to see gate reports' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to < p_from then raise exception 'Choose a valid period'; end if;
  v_from := (p_from::timestamp at time zone 'Africa/Addis_Ababa');
  v_to := ((p_to + 1)::timestamp at time zone 'Africa/Addis_Ababa');
  return jsonb_build_object(
    'unpaired', coalesce((
      select jsonb_agg(jsonb_build_object('id', a.id, 'number', a.number, 'kind', a.kind, 'supplier', a.supplier_name,
               'plate', a.vehicle_plate, 'arrived_at', a.arrived_at, 'status', a.status,
               'reason', case when a.kind = 'unexpected' then 'No order matches it'
                              when a.status = 'waiting' then 'No receipt (GRN) yet'
                              else 'Turned away: ' || coalesce(a.turned_away_reason, '') end) order by a.arrived_at)
      from public.gate_arrivals a
      where a.project_id = p_project and a.arrived_at >= v_from and a.arrived_at < v_to
        and (a.kind = 'unexpected' or (a.status = 'waiting' and a.arrived_at < now() - interval '2 hours') or a.status = 'turned_away')), '[]'::jsonb),
    'refused', coalesce((
      select jsonb_agg(jsonb_build_object('id', e.id, 'at', e.at, 'event', e.event, 'pass', g.number, 'plate', e.plate_seen, 'note', e.note) order by e.at)
      from public.gate_events e left join public.gate_passes g on g.id = e.gate_pass_id
      where e.project_id = p_project and e.event in ('exit_refused','exit_mismatch') and e.at >= v_from and e.at < v_to), '[]'::jsonb),
    'after_hours', coalesce((
      select jsonb_agg(x order by x ->> 'at') from (
        select jsonb_build_object('type', 'vehicle', 'at', vm.at, 'what', case vm.direction when 'in' then 'Vehicle in' else 'Vehicle out' end,
                 'who', vm.plate, 'detail', coalesce(vm.purpose, '')) x
        from public.vehicle_movements vm
        where vm.project_id = p_project and vm.at >= v_from and vm.at < v_to and app.gate_after_hours(p_project, vm.at)
        union all
        select jsonb_build_object('type', 'delivery', 'at', a.arrived_at, 'what', 'Delivery', 'who', coalesce(a.vehicle_plate, ''), 'detail', coalesce(a.supplier_name, ''))
        from public.gate_arrivals a where a.project_id = p_project and a.after_hours and a.arrived_at >= v_from and a.arrived_at < v_to
        union all
        select jsonb_build_object('type', 'visitor', 'at', v.time_in, 'what', 'Visitor', 'who', v.name, 'detail', coalesce(v.company, '') || ' · ' || v.purpose)
        from public.site_visitors v where v.project_id = p_project and v.after_hours and v.time_in >= v_from and v.time_in < v_to
        union all
        select jsonb_build_object('type', 'exit', 'at', e.at, 'what', 'Gate pass exit', 'who', coalesce(e.plate_seen, ''), 'detail', coalesce(g.number, ''))
        from public.gate_events e left join public.gate_passes g on g.id = e.gate_pass_id
        where e.project_id = p_project and e.event = 'exit_verified' and e.at >= v_from and e.at < v_to and app.gate_after_hours(p_project, e.at)
      ) s), '[]'::jsonb),
    'overdue_returnables', coalesce((
      select jsonb_agg(jsonb_build_object('id', g.id, 'number', g.number, 'destination', g.destination, 'expected_return', g.expected_return,
               'days_late', v_today - g.expected_return,
               'items_out', (select coalesce(sum(l.qty - l.qty_returned), 0) from public.gate_pass_lines l where l.gate_pass_id = g.id and l.deleted_at is null))
             order by g.expected_return)
      from public.gate_passes g
      where g.project_id = p_project and g.pass_type = 'returnable' and g.status in ('exited','partially_returned')
        and g.expected_return < v_today), '[]'::jsonb),
    'visitors_on_site', (select count(*) from public.site_visitors v where v.project_id = p_project and v.status = 'on_site'),
    'from', p_from, 'to', p_to);
end $$;

-- ---------------------------------------------------------------------------
-- Inbox: deliveries waiting at the gate for the store keeper (kind site_ops)
-- ---------------------------------------------------------------------------
create or replace function app.gate_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
declare v_role text;
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null or v_role not in ('store_keeper','coordinator','manager','admin') then return; end if;
  return query
  select 'site_ops'::text, 'gate_arrival'::text, a.id, a.project_id, a.number,
         case when a.kind = 'unexpected' then 'Unexpected delivery at the gate — ' else 'Delivery waiting at the gate — ' end
           || coalesce(a.supplier_name, '') || coalesce(' · ' || a.vehicle_plate, ''),
         a.status, a.recorded_by, a.arrived_at, a.kind = 'unexpected' or a.arrived_at < now() - interval '1 hour',
         array['receive'], round((extract(epoch from now() - a.arrived_at) / 3600)::numeric, 1)
  from public.gate_arrivals a
  where a.status = 'waiting'
    and a.project_id in (select pm.project_id from public.project_members pm where pm.user_id = p_user
                         union select pj.id from public.projects pj where v_role = 'admin')
    and (v_role = 'store_keeper' or a.kind = 'unexpected');
end $$;
revoke execute on function app.gate_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.gate_approvals_for') on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Grants: signed-in users only
-- ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array['set_gate_pass_window(jsonb)','verify_gate_pass(jsonb)','gate_check_in(jsonb)','gate_arrival_action(jsonb)',
                           'visitor_in(jsonb)','visitor_out(jsonb)','gate_expected_deliveries(uuid, date)','gate_report(uuid, date, date)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

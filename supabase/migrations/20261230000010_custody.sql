-- =============================================================================
-- Site material custody and actual consumption (spec M16).
--
-- A store issue (MIV) no longer ends the trail at the store door. Every issue line becomes a custody line held
-- by the named receiver (foreman / site engineer) at the element's location (block · level · zone):
--
--   dispatched ──accept (all or part)──▶ open custody ──use / return / transfer / damage / waste / loss──▶ count ──▶ close
--
--   custody_lines   one per MIV line: issued, accepted, recalled; the rest is "in transit" (store still accountable)
--   custody_moves   the field ledger, signed qty per holder × material × location:
--                     receive (+)  use (−, reported → verified)  return (−, in transit → confirmed by the store, posts an MRN)
--                     transfer_out (−, in transit → confirmed when the receiver accepts) / transfer_in (+)
--                     damage / waste / loss (−, pending → approved)  count_gain (+, approved surplus)
--                   A submission larger than the free balance is HELD (offline replays never fail and never go negative).
--   custody_counts  witnessed counts: expected (snapshot at the cut-off) vs counted; a difference opens a case
--   custody_cases   shortage / surplus / usage variance / waste over the allowance: owner, due date, resolution
--   custody_closes  closing a holder's custody of one material; blocked while anything is unresolved
--   custody_costs   price roles only: cost recognised on VERIFIED use (and approved loss), once
--
-- Costing (project_settings.custody_costing, default off = unchanged behaviour):
--   off  the issue is the consumption (as before); custody is tracking only, returns credit back as before.
--   on   the issue moves stock to the field at its carrying cost without consumption; verified use, approved
--        damage / waste / loss / write-off and approved surplus post the cost once (custody_costs). Returns from
--        custody restore inventory without touching cost. The switch is only allowed while nothing is in the field.
--
-- Worked example (spec A10): issue 200 → accept 200; verify 135 used; return 12; approve 5 damaged → expected 48;
-- count 45 → shortage case for 3, the expected stays 48 until the case is resolved; cost 135 000 + 5 000 once.
-- Writes only through the RPCs below (idempotent: client id / op_id). Read: project members (external roles excluded
-- by app.is_member). Inbox: app.approval_sources. Re-runnable.
-- =============================================================================

alter table public.project_settings add column if not exists custody_costing boolean not null default false;

create table if not exists public.custody_lines (
  id                uuid primary key,                       -- = miv_lines.id
  project_id        uuid not null references public.projects (id),
  miv_id            uuid not null references public.mivs (id),
  miv_number        text not null,
  store_id          uuid not null references public.stores (id),
  holder_id         uuid not null references public.profiles (id),
  issued_by         uuid not null references public.profiles (id),
  material_spec_id  uuid not null references public.material_specs (id),
  element_id        uuid references public.elements (id),
  block_id          uuid references public.blocks (id),
  level_id          uuid references public.levels (id),
  zone_id           uuid references public.zones (id),
  mr_line_id        uuid references public.mr_lines (id),
  boq_item_id       uuid references public.boq_items (id),
  issued_qty        numeric(16,3) not null check (issued_qty > 0),
  accepted_qty      numeric(16,3) not null default 0,
  recalled_qty      numeric(16,3) not null default 0,
  cost_on_use       boolean not null default false,
  status            text not null default 'in_transit' check (status in ('in_transit','partly_received','received','cancelled')),
  issued_at         timestamptz not null,
  last_accepted_at  timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  check (accepted_qty + recalled_qty <= issued_qty + 0.0005)
);
create index if not exists custody_lines_holder_idx on public.custody_lines (project_id, holder_id);
create index if not exists custody_lines_updated_idx on public.custody_lines (updated_at);

create table if not exists public.custody_moves (
  id                uuid primary key,
  project_id        uuid not null references public.projects (id),
  holder_id         uuid not null references public.profiles (id),
  material_spec_id  uuid not null references public.material_specs (id),
  block_id          uuid references public.blocks (id),
  level_id          uuid references public.levels (id),
  zone_id           uuid references public.zones (id),
  element_id        uuid references public.elements (id),
  task_id           uuid,
  boq_item_id       uuid references public.boq_items (id),
  mr_line_id        uuid references public.mr_lines (id),
  custody_line_id   uuid references public.custody_lines (id),
  kind              text not null check (kind in ('receive','use','return','transfer_out','transfer_in','damage','waste','loss','count_gain')),
  qty               numeric(16,3) not null check (qty <> 0),
  declared_qty      numeric(16,3),                          -- return / transfer: what the holder sent
  status            text not null check (status in ('reported','verified','held','in_transit','pending','confirmed','rejected','reversed')),
  store_id          uuid references public.stores (id),     -- return: receiving store
  peer_move_id      uuid references public.custody_moves (id),
  to_holder_id      uuid references public.profiles (id),   -- transfer_out: receiving holder
  case_id           uuid,
  mrn_id            uuid references public.mrns (id),
  cause             text,
  note              text,
  evidence_path     text,
  event_at          timestamptz not null default now(),     -- when it happened in the field (offline)
  recorded_by       uuid not null references public.profiles (id),
  recorded_at       timestamptz not null default now(),
  decided_by        uuid references public.profiles (id),
  decided_at        timestamptz,
  decision_note     text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists custody_moves_bal_idx on public.custody_moves (project_id, holder_id, material_spec_id);
create index if not exists custody_moves_updated_idx on public.custody_moves (updated_at);
create index if not exists custody_moves_element_idx on public.custody_moves (element_id, material_spec_id) where element_id is not null;

create table if not exists public.custody_counts (
  id                uuid primary key,
  project_id        uuid not null references public.projects (id),
  holder_id         uuid not null references public.profiles (id),
  material_spec_id  uuid not null references public.material_specs (id),
  block_id          uuid references public.blocks (id),
  level_id          uuid references public.levels (id),
  zone_id           uuid references public.zones (id),
  cut_off           timestamptz not null,
  expected          numeric(16,3) not null,
  counted           numeric(16,3) not null check (counted >= 0),
  witness_id        uuid not null references public.profiles (id),
  note              text,
  counted_by        uuid not null references public.profiles (id),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists custody_counts_updated_idx on public.custody_counts (updated_at);

create table if not exists public.custody_cases (
  id                uuid primary key default gen_random_uuid(),
  project_id        uuid not null references public.projects (id),
  kind              text not null check (kind in ('shortage','surplus','usage_variance','waste_over_limit')),
  holder_id         uuid references public.profiles (id),
  material_spec_id  uuid not null references public.material_specs (id),
  block_id          uuid references public.blocks (id),
  level_id          uuid references public.levels (id),
  zone_id           uuid references public.zones (id),
  element_id        uuid references public.elements (id),
  count_id          uuid references public.custody_counts (id),
  qty               numeric(16,3) not null,                 -- shortage / surplus / excess quantity (positive)
  expected          numeric(16,3),
  actual            numeric(16,3),
  threshold_pct     numeric(6,2),
  owner_id          uuid references public.profiles (id),
  due_at            timestamptz,
  status            text not null default 'open' check (status in ('open','resolved')),
  resolution        text check (resolution in ('found','write_off','accepted','explained')),
  resolution_note   text,
  move_id           uuid references public.custody_moves (id),
  raised_at         timestamptz not null default now(),
  resolved_by       uuid references public.profiles (id),
  resolved_at       timestamptz,
  updated_at        timestamptz not null default now()
);
create index if not exists custody_cases_open_idx on public.custody_cases (project_id, status);
create index if not exists custody_cases_updated_idx on public.custody_cases (updated_at);

create table if not exists public.custody_closes (
  id                uuid primary key default gen_random_uuid(),
  project_id        uuid not null references public.projects (id),
  holder_id         uuid not null references public.profiles (id),
  material_spec_id  uuid not null references public.material_specs (id),
  cut_off           timestamptz not null default now(),
  received_qty      numeric(16,3) not null,
  used_qty          numeric(16,3) not null,
  returned_qty      numeric(16,3) not null,
  transferred_qty   numeric(16,3) not null,
  lost_qty          numeric(16,3) not null,
  note              text,
  closed_by         uuid not null references public.profiles (id),
  closed_at         timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

-- Price roles only: the cost each custody movement recognised (signed: + cost, − credit).
create table if not exists public.custody_costs (
  id                uuid primary key default gen_random_uuid(),
  move_id           uuid not null references public.custody_moves (id),
  is_reversal       boolean not null default false,
  project_id        uuid not null references public.projects (id),
  material_spec_id  uuid not null references public.material_specs (id),
  element_id        uuid references public.elements (id),
  boq_item_id       uuid references public.boq_items (id),
  mr_line_id        uuid references public.mr_lines (id),
  kind              text not null check (kind in ('use','damage','waste','loss','count_gain')),
  txn_at            timestamptz not null,
  qty               numeric(16,3) not null,                 -- consumed (+) / credited (−)
  unit_cost         numeric(18,4),
  amount            numeric(18,2) not null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (move_id, is_reversal)
);
create index if not exists custody_costs_project_idx on public.custody_costs (project_id, material_spec_id);

alter table public.custody_lines enable row level security;
alter table public.custody_moves enable row level security;
alter table public.custody_counts enable row level security;
alter table public.custody_cases enable row level security;
alter table public.custody_closes enable row level security;
alter table public.custody_costs enable row level security;
do $$
declare t text;
begin
  foreach t in array array['custody_lines','custody_moves','custody_counts','custody_cases','custody_closes'] loop
    execute format('drop policy if exists member_read on public.%I', t);
    execute format('create policy member_read on public.%I for select to authenticated using (app.is_member(project_id))', t);
    execute format('revoke insert, update, delete on public.%I from authenticated, anon', t);
  end loop;
end $$;
drop policy if exists price_read on public.custody_costs;
create policy price_read on public.custody_costs for select to authenticated using (app.can_see_prices() and app.is_member(project_id));
revoke insert, update, delete on public.custody_costs from authenticated, anon;

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------

-- Moves that count in the expected (book) balance: pending damage / loss and held or rejected submissions do not.
create or replace function app.custody_counts_in(p_status text) returns boolean
language sql immutable as $$ select p_status in ('reported','verified','in_transit','confirmed') $$;

create or replace function app.custody_expected(p_project uuid, p_holder uuid, p_spec uuid,
  p_block uuid, p_level uuid, p_zone uuid, p_until timestamptz default null) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce(sum(m.qty), 0) from public.custody_moves m
  where m.project_id = p_project and m.holder_id = p_holder and m.material_spec_id = p_spec
    and m.block_id is not distinct from p_block and m.level_id is not distinct from p_level
    and m.zone_id is not distinct from p_zone and app.custody_counts_in(m.status)
    and (p_until is null or m.event_at <= p_until)
$$;

-- Free balance for a new outgoing submission: expected less pending damage / waste / loss already reported.
create or replace function app.custody_free(p_project uuid, p_holder uuid, p_spec uuid,
  p_block uuid, p_level uuid, p_zone uuid) returns numeric
language sql stable security definer set search_path = public as $$
  select app.custody_expected(p_project, p_holder, p_spec, p_block, p_level, p_zone)
       + coalesce((select sum(m.qty) from public.custody_moves m
                   where m.project_id = p_project and m.holder_id = p_holder and m.material_spec_id = p_spec
                     and m.block_id is not distinct from p_block and m.level_id is not distinct from p_level
                     and m.zone_id is not distinct from p_zone and m.status = 'pending' and m.qty < 0), 0)
$$;

create or replace function app.custody_lock(p_holder uuid, p_spec uuid) returns void
language sql as $$ select pg_advisory_xact_lock(hashtextextended('custody' || p_holder::text || p_spec::text, 0)) $$;

-- Location of an element, checked against the project.
create or replace function app.custody_element(p_project uuid, p_element uuid) returns public.elements
language plpgsql stable security definer set search_path = public as $$
declare e public.elements;
begin
  select * into e from public.elements where id = p_element and project_id = p_project and deleted_at is null;
  if not found then raise exception 'Choose an element (location) of this project'; end if;
  return e;
end $$;

-- Carrying cost of field stock: average issue cost of cost-on-use custody lines of this material (then the store pool).
create or replace function app.custody_unit_cost(p_project uuid, p_spec uuid) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select round(sum(-c.value) / nullif(sum(-l.qty), 0), 4)
       from public.custody_lines cl
       join public.stock_ledger l on l.doc_type = 'miv' and l.doc_line_id = cl.id and l.txn_type = 'miv'
       join public.stock_ledger_costs c on c.ledger_id = l.id
      where cl.project_id = p_project and cl.material_spec_id = p_spec and cl.cost_on_use and c.unit_cost is not null),
    (select avg_cost from public.stock_cost_pool where project_id = p_project and material_spec_id = p_spec),
    (select unit_price from public.spec_prices where material_spec_id = p_spec))
$$;

create or replace function app.custody_costing_on(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select custody_costing from public.project_settings where project_id = p_project), false)
$$;

-- Post the cost of a movement once (cost-on-use projects only).
create or replace function app.custody_post_cost(p_move uuid, p_reversal boolean default false) returns void
language plpgsql security definer set search_path = public as $$
declare m public.custody_moves; v_unit numeric; v_qty numeric;
begin
  select * into m from public.custody_moves where id = p_move;
  if not found or m.kind not in ('use','damage','waste','loss','count_gain') then return; end if;
  if not app.custody_costing_on(m.project_id) then return; end if;
  if exists (select 1 from public.custody_costs where move_id = p_move and is_reversal = p_reversal) then return; end if;
  if p_reversal then
    select unit_cost into v_unit from public.custody_costs where move_id = p_move and not is_reversal;
    if not found then return; end if;
  else
    v_unit := app.custody_unit_cost(m.project_id, m.material_spec_id);
  end if;
  v_qty := -m.qty;                                   -- use / loss are negative custody moves → positive consumption
  if p_reversal then v_qty := -v_qty; end if;
  insert into public.custody_costs (move_id, is_reversal, project_id, material_spec_id, element_id, boq_item_id, mr_line_id,
    kind, txn_at, qty, unit_cost, amount)
  values (p_move, p_reversal, m.project_id, m.material_spec_id, m.element_id, m.boq_item_id, m.mr_line_id,
    m.kind, case when p_reversal then now() else m.event_at end, v_qty, v_unit, round(v_qty * coalesce(v_unit, 0), 2));
end $$;
revoke execute on function app.custody_post_cost(uuid, boolean) from public;

-- -----------------------------------------------------------------------------
-- Issue → custody line (trigger on miv_lines), acknowledgement = full receipt, reversal guard.
-- -----------------------------------------------------------------------------

create or replace function app.trg_custody_from_miv_line() returns trigger
language plpgsql security definer set search_path = public as $$
declare m public.mivs; e public.elements; v_boq uuid;
begin
  select * into m from public.mivs where id = new.miv_id;
  select * into e from public.elements where id = new.element_id;
  select boq_item_id into v_boq from public.mr_lines where id = new.mr_line_id;
  insert into public.custody_lines (id, project_id, miv_id, miv_number, store_id, holder_id, issued_by, material_spec_id,
    element_id, block_id, level_id, zone_id, mr_line_id, boq_item_id, issued_qty, cost_on_use, issued_at)
  values (new.id, new.project_id, m.id, m.number, m.store_id, m.issued_to, m.issued_by, new.material_spec_id,
    new.element_id, e.block_id, e.level_id, e.zone_id, new.mr_line_id, v_boq, new.qty,
    app.custody_costing_on(new.project_id), m.issued_at)
  on conflict (id) do nothing;
  -- signed for at the counter: the receiver takes the whole line into custody now
  if m.status = 'acknowledged' then perform app.custody_accept_line(new.id, new.qty, m.issued_to, null); end if;
  return null;
end $$;
drop trigger if exists custody_from_miv_line on public.miv_lines;
create trigger custody_from_miv_line after insert on public.miv_lines
  for each row execute function app.trg_custody_from_miv_line();

-- Accept p_qty of a custody line into the holder's field balance (no role checks: callers check).
create or replace function app.custody_accept_line(p_line uuid, p_qty numeric, p_by uuid, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare cl public.custody_lines; v_left numeric;
begin
  select * into cl from public.custody_lines where id = p_line for update;
  v_left := cl.issued_qty - cl.accepted_qty - cl.recalled_qty;
  if p_qty is null or p_qty <= 0 then raise exception 'Enter the quantity received'; end if;
  if p_qty > v_left + 0.0005 then
    raise exception 'Only % is still in transit on %', v_left, cl.miv_number;
  end if;
  insert into public.custody_moves (id, project_id, holder_id, material_spec_id, block_id, level_id, zone_id, element_id,
    boq_item_id, mr_line_id, custody_line_id, kind, qty, status, note, event_at, recorded_by)
  values (gen_random_uuid(), cl.project_id, cl.holder_id, cl.material_spec_id, cl.block_id, cl.level_id, cl.zone_id,
    cl.element_id, cl.boq_item_id, cl.mr_line_id, cl.id, 'receive', p_qty, 'confirmed', p_note, now(), coalesce(p_by, cl.holder_id));
  update public.custody_lines
     set accepted_qty = accepted_qty + p_qty, last_accepted_at = now(),
         status = case when accepted_qty + p_qty + recalled_qty >= issued_qty - 0.0005 then 'received' else 'partly_received' end,
         updated_at = now()
   where id = cl.id;
end $$;
revoke execute on function app.custody_accept_line(uuid, numeric, uuid, text) from public;

create or replace function app.trg_custody_miv_status() returns trigger
language plpgsql security definer set search_path = public as $$
declare cl record;
begin
  if new.status = 'acknowledged' and old.status = 'pending_ack' and coalesce(current_setting('app.custody_skip_ack', true), '') <> '1' then
    for cl in select id, issued_qty - accepted_qty - recalled_qty as left_qty from public.custody_lines
              where miv_id = new.id and accepted_qty = 0 and status = 'in_transit' loop
      if cl.left_qty > 0 then perform app.custody_accept_line(cl.id, cl.left_qty, new.issued_to, 'Acknowledged on the issue voucher'); end if;
    end loop;
  elsif new.status = 'reversed' and old.status <> 'reversed' then
    if exists (select 1 from public.custody_lines where miv_id = new.id and accepted_qty > 0) then
      raise exception 'Materials of % are already in custody on site — return them to the store instead of reversing', new.number;
    end if;
    update public.custody_lines set status = 'cancelled', updated_at = now() where miv_id = new.id;
  end if;
  return new;
end $$;
drop trigger if exists custody_miv_status on public.mivs;
create trigger custody_miv_status after update of status on public.mivs
  for each row execute function app.trg_custody_miv_status();

-- Cost-on-use: the issue (and a return out of custody) is not consumption; custody postings carry the cost instead.
create or replace function app.trg_custody_cost_kind() returns trigger
language plpgsql security definer set search_path = public as $$
declare l public.stock_ledger;
begin
  if not new.is_consumption then return new; end if;
  select * into l from public.stock_ledger where id = new.ledger_id;
  if l.txn_type = 'reversal' then
    select * into l from public.stock_ledger where id = l.reversal_of;
  end if;
  if (l.txn_type = 'miv' and exists (select 1 from public.custody_lines where id = l.doc_line_id and cost_on_use))
     or (l.txn_type = 'mrn' and current_setting('app.custody_mrn', true) = '1' and app.custody_costing_on(l.project_id)) then
    new.is_consumption := false;
  end if;
  return new;
end $$;
drop trigger if exists custody_cost_kind on public.stock_ledger_costs;
create trigger custody_cost_kind before insert on public.stock_ledger_costs
  for each row execute function app.trg_custody_cost_kind();

-- -----------------------------------------------------------------------------
-- RPC: record a field movement (holder or a site engineer on the holder's behalf). Idempotent on id.
--   kind use       element_id (where it was used) + optional task_id; reported → verified by someone independent
--   kind return    store_id; in transit until the store counts it in
--   kind transfer  to_holder_id and/or to_element_id; in transit until the receiver accepts
--   kind damage | waste | loss   cause; photo evidence (required before damage / loss can be approved)
-- -----------------------------------------------------------------------------
create or replace function public.custody_record(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid := (p ->> 'id')::uuid;
  v_project uuid := (p ->> 'project_id')::uuid;
  v_kind text := p ->> 'kind';
  v_holder uuid := coalesce((p ->> 'holder_id')::uuid, auth.uid());
  v_spec uuid := (p ->> 'material_spec_id')::uuid;
  v_qty numeric := (p ->> 'qty')::numeric;
  v_at timestamptz := least(coalesce((p ->> 'event_at')::timestamptz, now()), now());
  v_from public.elements; v_to public.elements; v_use public.elements;
  v_blk uuid; v_lvl uuid; v_zone uuid;
  v_free numeric; v_status text; v_boq uuid; v_mrl uuid;
  v_cur public.custody_moves; v_to_holder uuid;
begin
  select * into v_cur from public.custody_moves where id = v_id;
  if found then return jsonb_build_object('ok', true, 'id', v_id, 'status', v_cur.status, 'replayed', true); end if;
  perform app.require_member(v_project);
  if v_id is null then raise exception 'id is required'; end if;
  if v_kind not in ('use','return','transfer','damage','waste','loss') then raise exception 'Unknown movement %', v_kind; end if;
  if v_qty is null or v_qty <= 0 then raise exception 'Quantity must be greater than zero'; end if;
  if v_holder <> auth.uid() and not app.has_role_txt('site_engineer','coordinator','manager','admin') then
    raise exception 'Only the holder or a site engineer can record movements for this custody' using errcode = '42501';
  end if;
  if not exists (select 1 from public.project_members where project_id = v_project and user_id = v_holder) then
    raise exception 'The holder is not assigned to this project';
  end if;

  -- location of the custody balance: from_element_id (or element_id for use) or explicit block / level / zone
  if p ->> 'from_element_id' is not null then
    v_from := app.custody_element(v_project, (p ->> 'from_element_id')::uuid);
    v_blk := v_from.block_id; v_lvl := v_from.level_id; v_zone := v_from.zone_id;
  elsif v_kind = 'use' and p ->> 'element_id' is not null then
    v_use := app.custody_element(v_project, (p ->> 'element_id')::uuid);
    v_blk := v_use.block_id; v_lvl := v_use.level_id; v_zone := v_use.zone_id;
  else
    v_blk := (p ->> 'block_id')::uuid; v_lvl := (p ->> 'level_id')::uuid; v_zone := (p ->> 'zone_id')::uuid;
    if v_blk is not null and not exists (select 1 from public.blocks where id = v_blk and project_id = v_project) then
      raise exception 'Choose a location of this project';
    end if;
  end if;
  if v_kind = 'use' then
    if p ->> 'element_id' is null then raise exception 'Say which element (work) the material was used on'; end if;
    v_use := app.custody_element(v_project, (p ->> 'element_id')::uuid);
  end if;

  perform app.custody_lock(v_holder, v_spec);
  v_free := app.custody_free(v_project, v_holder, v_spec, v_blk, v_lvl, v_zone);

  -- BOQ / request line of the custody this came from (latest line of this holder, material and location)
  select cl.boq_item_id, cl.mr_line_id into v_boq, v_mrl from public.custody_lines cl
   where cl.project_id = v_project and cl.holder_id = v_holder and cl.material_spec_id = v_spec
     and cl.block_id is not distinct from v_blk and cl.level_id is not distinct from v_lvl and cl.zone_id is not distinct from v_zone
   order by cl.issued_at desc limit 1;
  if v_kind = 'use' then
    select coalesce(et.boq_item_id, v_boq) into v_boq from public.element_takeoffs et
     where et.element_id = v_use.id and et.material_spec_id = v_spec and et.deleted_at is null;
    v_boq := coalesce(v_boq, (select boq_item_id from public.custody_lines where project_id = v_project and holder_id = v_holder
                                and material_spec_id = v_spec order by issued_at desc limit 1));
  end if;

  if v_kind = 'use' then
    v_status := case when v_qty > v_free + 0.0005 then 'held' else 'reported' end;
    insert into public.custody_moves (id, project_id, holder_id, material_spec_id, block_id, level_id, zone_id, element_id, task_id,
      boq_item_id, mr_line_id, kind, qty, status, note, evidence_path, event_at, recorded_by)
    values (v_id, v_project, v_holder, v_spec, v_blk, v_lvl, v_zone, v_use.id, (p ->> 'task_id')::uuid, v_boq, v_mrl,
      'use', -v_qty, v_status, nullif(p ->> 'note', ''), nullif(p ->> 'evidence_path', ''), v_at, auth.uid());
  elsif v_kind = 'return' then
    if not exists (select 1 from public.stores where id = (p ->> 'store_id')::uuid and project_id = v_project and deleted_at is null) then
      raise exception 'Choose the store the material goes back to';
    end if;
    v_status := case when v_qty > v_free + 0.0005 then 'held' else 'in_transit' end;
    insert into public.custody_moves (id, project_id, holder_id, material_spec_id, block_id, level_id, zone_id, boq_item_id, mr_line_id,
      kind, qty, declared_qty, status, store_id, cause, note, event_at, recorded_by)
    values (v_id, v_project, v_holder, v_spec, v_blk, v_lvl, v_zone, v_boq, v_mrl, 'return', -v_qty, v_qty, v_status,
      (p ->> 'store_id')::uuid, nullif(p ->> 'cause', ''), nullif(p ->> 'note', ''), v_at, auth.uid());
    if v_status = 'in_transit' then
      perform app.notify_roles_txt(v_project, '{store_keeper}', 'Material coming back to the store',
        v_qty || ' ' || app.spec_label(v_spec) || ' from ' || coalesce((select full_name from public.profiles where id = v_holder), '?'),
        'custody_move', v_id);
    end if;
  elsif v_kind = 'transfer' then
    v_to_holder := coalesce((p ->> 'to_holder_id')::uuid, v_holder);
    if p ->> 'to_element_id' is not null then v_to := app.custody_element(v_project, (p ->> 'to_element_id')::uuid); end if;
    if v_to_holder = v_holder and v_to.id is null then raise exception 'Choose who receives it or the new location'; end if;
    if not exists (select 1 from public.project_members where project_id = v_project and user_id = v_to_holder) then
      raise exception 'The receiver is not assigned to this project';
    end if;
    v_status := case when v_qty > v_free + 0.0005 then 'held' else 'in_transit' end;
    insert into public.custody_moves (id, project_id, holder_id, material_spec_id, block_id, level_id, zone_id, element_id, boq_item_id,
      mr_line_id, kind, qty, declared_qty, status, to_holder_id, note, event_at, recorded_by)
    values (v_id, v_project, v_holder, v_spec, v_blk, v_lvl, v_zone, v_to.id, v_boq, v_mrl, 'transfer_out', -v_qty, v_qty, v_status,
      v_to_holder, nullif(p ->> 'note', ''), v_at, auth.uid());
    -- moving within one holder's custody needs no acceptance
    if v_status = 'in_transit' and v_to_holder = v_holder then
      perform app.custody_finish_transfer(v_id, v_holder);
      v_status := 'confirmed';
    elsif v_status = 'in_transit' then
      perform app.notify_user(v_to_holder, v_project, 'Material handed over to you',
        v_qty || ' ' || app.spec_label(v_spec) || ' — accept it when you have it', 'custody_move', v_id);
    end if;
  else
    if coalesce(trim(p ->> 'cause'), '') = '' then raise exception 'Say what happened (cause)'; end if;
    insert into public.custody_moves (id, project_id, holder_id, material_spec_id, block_id, level_id, zone_id, element_id, boq_item_id,
      mr_line_id, kind, qty, status, cause, note, evidence_path, event_at, recorded_by)
    values (v_id, v_project, v_holder, v_spec, v_blk, v_lvl, v_zone, (p ->> 'element_id')::uuid, v_boq, v_mrl, v_kind, -v_qty,
      case when v_qty > v_free + 0.0005 then 'held' else 'pending' end,
      p ->> 'cause', nullif(p ->> 'note', ''), nullif(p ->> 'evidence_path', ''), v_at, auth.uid());
    v_status := (select status from public.custody_moves where id = v_id);
    if v_status = 'pending' then
      perform app.notify_roles_txt(v_project, '{coordinator,manager}', initcap(v_kind) || ' reported on site',
        v_qty || ' ' || app.spec_label(v_spec) || ': ' || (p ->> 'cause'), 'custody_move', v_id);
    end if;
  end if;
  if v_status = 'held' then
    perform app.notify_user(v_holder, v_project, 'Custody entry held',
      v_qty || ' ' || app.spec_label(v_spec) || ' is more than the ' || greatest(v_free, 0) || ' you hold there — check and resubmit',
      'custody_move', v_id);
  end if;
  return jsonb_build_object('ok', true, 'id', v_id, 'status', v_status, 'free', v_free);
end $$;

-- Complete a transfer: the sending row is confirmed and the receiving row is created once.
create or replace function app.custody_finish_transfer(p_move uuid, p_by uuid) returns void
language plpgsql security definer set search_path = public as $$
declare m public.custody_moves; v_to public.elements; v_in uuid := gen_random_uuid();
begin
  select * into m from public.custody_moves where id = p_move for update;
  if m.peer_move_id is not null then return; end if;
  if m.element_id is not null then select * into v_to from public.elements where id = m.element_id; end if;
  insert into public.custody_moves (id, project_id, holder_id, material_spec_id, block_id, level_id, zone_id, element_id, boq_item_id,
    mr_line_id, kind, qty, status, peer_move_id, note, event_at, recorded_by)
  values (v_in, m.project_id, m.to_holder_id, m.material_spec_id,
    case when v_to.id is not null then v_to.block_id else m.block_id end,
    case when v_to.id is not null then v_to.level_id else m.level_id end,
    case when v_to.id is not null then v_to.zone_id else m.zone_id end,
    v_to.id, m.boq_item_id, m.mr_line_id, 'transfer_in', -m.qty, 'confirmed', m.id, m.note, now(), p_by);
  update public.custody_moves set status = 'confirmed', peer_move_id = v_in, decided_by = p_by, decided_at = now(), updated_at = now()
   where id = m.id;
end $$;
revoke execute on function app.custody_finish_transfer(uuid, uuid) from public;

-- Usage allowance vs verified use per element × material (theoretical vs actual consumption).
create or replace view public.v_custody_usage as
with used as (
  select m.project_id, m.element_id, m.material_spec_id,
         sum(case when m.kind = 'use' and m.status = 'verified' then -m.qty else 0 end) as verified_use,
         sum(case when m.kind = 'use' and m.status = 'reported' then -m.qty else 0 end) as pending_use,
         sum(case when m.kind in ('damage','waste','loss') and m.status = 'confirmed' then -m.qty else 0 end) as losses
  from public.custody_moves m
  where m.element_id is not null and m.kind in ('use','damage','waste','loss')
  group by m.project_id, m.element_id, m.material_spec_id)
select u.project_id, u.element_id, e.code as element_code, e.block_id, e.level_id, e.zone_id, u.material_spec_id,
       coalesce(t.planned_qty, 0) as planned_qty, e.progress_pct,
       round(coalesce(t.planned_qty, 0) * coalesce(e.progress_pct, 0) / 100, 3) as allowance,
       round(u.verified_use, 3) as verified_use, round(u.pending_use, 3) as pending_use, round(u.losses, 3) as losses,
       round(u.verified_use - coalesce(t.planned_qty, 0) * coalesce(e.progress_pct, 0) / 100, 3) as excess,
       case when coalesce(t.planned_qty, 0) * coalesce(e.progress_pct, 0) > 0
            then round(100 * (u.verified_use - t.planned_qty * e.progress_pct / 100) / (t.planned_qty * e.progress_pct / 100), 1) end as excess_pct,
       coalesce(ms.wastage_pct, 3) as threshold_pct
from used u
join public.elements e on e.id = u.element_id
join public.material_specs ms on ms.id = u.material_spec_id
left join public.element_takeoffs t on t.element_id = u.element_id and t.material_spec_id = u.material_spec_id and t.deleted_at is null
where app.is_member(u.project_id);
grant select on public.v_custody_usage to authenticated;

-- Raise one open usage-variance case when verified use exceeds the allowance by more than the material's tolerance.
create or replace function app.custody_check_variance(p_project uuid, p_element uuid, p_spec uuid, p_owner uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v record;
begin
  select * into v from public.v_custody_usage where project_id = p_project and element_id = p_element and material_spec_id = p_spec;
  if not found or v.allowance <= 0 or v.excess_pct is null or v.excess_pct <= v.threshold_pct then return; end if;
  if exists (select 1 from public.custody_cases where project_id = p_project and kind = 'usage_variance' and element_id = p_element
             and material_spec_id = p_spec and status = 'open') then
    update public.custody_cases set qty = v.excess, actual = v.verified_use, expected = v.allowance, updated_at = now()
     where project_id = p_project and kind = 'usage_variance' and element_id = p_element and material_spec_id = p_spec and status = 'open';
    return;
  end if;
  insert into public.custody_cases (project_id, kind, material_spec_id, element_id, block_id, level_id, zone_id, qty, expected, actual,
    threshold_pct, owner_id, due_at)
  values (p_project, 'usage_variance', p_spec, p_element, v.block_id, v.level_id, v.zone_id, v.excess, v.allowance, v.verified_use,
    v.threshold_pct, p_owner, now() + interval '7 days');
  perform app.notify_roles_txt(p_project, '{coordinator,manager}', 'Material use over allowance on ' || v.element_code,
    app.spec_label(p_spec) || ': used ' || v.verified_use || ' against ' || v.allowance || ' allowed (' || v.excess_pct || '%)',
    'custody_case', null);
end $$;
revoke execute on function app.custody_check_variance(uuid, uuid, uuid, uuid) from public;

-- -----------------------------------------------------------------------------
-- RPC: decisions on custody (idempotent through op_id).
--   accept           line_id, qty            receiver takes (part of) a dispatch into custody
--   recall           line_id, qty            store takes back what never reached site (still in transit)
--   verify | reject  move_id                 independent check of a reported use
--   reverse_use      move_id, reason         undo a verified use (restores custody, reverses the cost)
--   confirm_return   move_id, good_qty, damaged_qty   store counts a return in (posts an MRN)
--   reject_return    move_id, reason
--   accept_transfer | reject_transfer  move_id     receiving holder
--   approve | reject_loss  move_id           damage / waste / loss
--   resubmit | cancel     move_id            a held entry
--   resolve_case     case_id, resolution, note   found / write_off / accepted / explained
-- -----------------------------------------------------------------------------
create or replace function public.custody_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  a text := p ->> 'action';
  v_note text := nullif(trim(coalesce(p ->> 'note', p ->> 'reason', '')), '');
  cl public.custody_lines; m public.custody_moves; c public.custody_cases;
  v_qty numeric; v_good numeric; v_bad numeric; v_free numeric; v_mrn uuid; v_num text; v_prefix text; v_n int;
  v_res jsonb; v_move uuid;
begin
  if v_seen is not null then return v_seen; end if;

  if a in ('accept','recall') then
    select * into cl from public.custody_lines where id = (p ->> 'line_id')::uuid for update;
    if not found then raise exception 'Dispatch line not found'; end if;
    perform app.require_member(cl.project_id);
    if cl.status = 'cancelled' then raise exception '% was reversed', cl.miv_number; end if;
    v_qty := (p ->> 'qty')::numeric;
    if a = 'accept' then
      if auth.uid() <> cl.holder_id then raise exception 'Only % can accept this material', (select full_name from public.profiles where id = cl.holder_id) using errcode = '42501'; end if;
      if auth.uid() = cl.issued_by then raise exception 'The person who issued the material cannot also receive it' using errcode = '42501'; end if;
      perform app.custody_lock(cl.holder_id, cl.material_spec_id);
      perform app.custody_accept_line(cl.id, v_qty, auth.uid(), v_note);
      perform set_config('app.custody_skip_ack', '1', true);   -- part-accepting one line must not accept the others
      update public.mivs set status = 'acknowledged', acknowledged_at = now() where id = cl.miv_id and status = 'pending_ack';
      perform set_config('app.custody_skip_ack', '', true);
    else
      perform app.require_role_txt('store_keeper','coordinator','manager','admin');
      if v_qty is null or v_qty <= 0 or v_qty > cl.issued_qty - cl.accepted_qty - cl.recalled_qty + 0.0005 then
        raise exception 'Only % is still in transit on %', cl.issued_qty - cl.accepted_qty - cl.recalled_qty, cl.miv_number;
      end if;
      v_mrn := app.custody_post_mrn(cl.project_id, cl.store_id, cl.miv_id, cl.holder_id, cl.material_spec_id, cl.element_id,
        cl.mr_line_id, v_qty, 0, coalesce(v_note, 'Not received on site'));
      update public.custody_lines
         set recalled_qty = recalled_qty + v_qty,
             status = case when accepted_qty + recalled_qty + v_qty >= issued_qty - 0.0005
                           then case when accepted_qty > 0 then 'received' else 'cancelled' end else status end,
             updated_at = now()
       where id = cl.id;
    end if;
    v_res := jsonb_build_object('ok', true, 'id', cl.id);

  elsif a = 'resolve_case' then
    select * into c from public.custody_cases where id = (p ->> 'case_id')::uuid for update;
    if not found then raise exception 'Case not found'; end if;
    perform app.require_member(c.project_id);
    perform app.require_role_txt('coordinator','manager','admin');
    if c.status <> 'open' then raise exception 'This case is already resolved'; end if;
    if c.holder_id = auth.uid() then raise exception 'The holder cannot resolve their own discrepancy' using errcode = '42501'; end if;
    if v_note is null then raise exception 'Explain the resolution'; end if;
    if (p ->> 'resolution') not in ('found','write_off','accepted','explained') then raise exception 'Unknown resolution'; end if;
    if c.kind = 'shortage' and (p ->> 'resolution') not in ('found','write_off') then raise exception 'A shortage is either found or written off'; end if;
    if c.kind = 'surplus' and (p ->> 'resolution') not in ('found','accepted') then raise exception 'A surplus is either accepted into custody or found to be an error'; end if;
    if c.kind in ('usage_variance','waste_over_limit') and (p ->> 'resolution') <> 'explained' then raise exception 'Record the explanation of the variance'; end if;
    if (p ->> 'resolution') in ('write_off','accepted') then
      v_move := gen_random_uuid();
      insert into public.custody_moves (id, project_id, holder_id, material_spec_id, block_id, level_id, zone_id, kind, qty, status,
        case_id, cause, note, event_at, recorded_by, decided_by, decided_at, decision_note)
      values (v_move, c.project_id, c.holder_id, c.material_spec_id, c.block_id, c.level_id, c.zone_id,
        case when c.kind = 'shortage' then 'loss' else 'count_gain' end,
        case when c.kind = 'shortage' then -c.qty else c.qty end, 'confirmed', c.id,
        case when c.kind = 'shortage' then 'Count shortage written off' else 'Count surplus accepted' end, v_note,
        now(), auth.uid(), auth.uid(), now(), v_note);
      perform app.custody_post_cost(v_move);
    end if;
    update public.custody_cases set status = 'resolved', resolution = p ->> 'resolution', resolution_note = v_note,
      move_id = v_move, resolved_by = auth.uid(), resolved_at = now(), updated_at = now()
     where id = c.id;
    v_res := jsonb_build_object('ok', true, 'id', c.id);

  else
    select * into m from public.custody_moves where id = (p ->> 'move_id')::uuid for update;
    if not found then raise exception 'Custody entry not found'; end if;
    perform app.require_member(m.project_id);

    if a in ('verify','reject') and m.kind = 'use' then
      perform app.require_role_txt('site_engineer','office_engineer','coordinator','manager','admin');
      if auth.uid() in (m.recorded_by, m.holder_id) then
        raise exception 'Use must be verified by someone other than the person who reported it' using errcode = '42501';
      end if;
      if m.status <> 'reported' then raise exception 'Only reported use can be verified or rejected (now %)', m.status; end if;
      if a = 'reject' and v_note is null then raise exception 'Give the reason for rejecting'; end if;
      update public.custody_moves set status = case when a = 'verify' then 'verified' else 'rejected' end,
        decided_by = auth.uid(), decided_at = now(), decision_note = v_note, updated_at = now() where id = m.id;
      if a = 'verify' then
        perform app.custody_post_cost(m.id);
        perform app.custody_check_variance(m.project_id, m.element_id, m.material_spec_id, m.holder_id);
      else
        perform app.notify_user(m.recorded_by, m.project_id, 'Material use rejected', v_note, 'custody_move', m.id);
      end if;

    elsif a = 'reverse_use' then
      perform app.require_role_txt('site_engineer','office_engineer','coordinator','manager','admin');
      if m.kind <> 'use' or m.status <> 'verified' then raise exception 'Only verified use can be reversed'; end if;
      if v_note is null then raise exception 'Give the reason for the correction'; end if;
      update public.custody_moves set status = 'reversed', decision_note = v_note, decided_by = auth.uid(), decided_at = now(), updated_at = now()
       where id = m.id;
      perform app.custody_post_cost(m.id, true);

    elsif a in ('confirm_return','reject_return') then
      perform app.require_role_txt('store_keeper','coordinator','manager','admin');
      if m.kind <> 'return' or m.status <> 'in_transit' then raise exception 'This return is not waiting for the store'; end if;
      if a = 'reject_return' then
        if v_note is null then raise exception 'Give the reason'; end if;
        update public.custody_moves set status = 'rejected', decided_by = auth.uid(), decided_at = now(), decision_note = v_note, updated_at = now()
         where id = m.id;
        perform app.notify_user(m.holder_id, m.project_id, 'Return not accepted by the store', v_note, 'custody_move', m.id);
      else
        v_good := coalesce((p ->> 'good_qty')::numeric, 0); v_bad := coalesce((p ->> 'damaged_qty')::numeric, 0);
        if v_good < 0 or v_bad < 0 or v_good + v_bad <= 0 then raise exception 'Enter what the store counted in'; end if;
        if v_good + v_bad > m.declared_qty + 0.0005 then raise exception 'More than the % declared', m.declared_qty; end if;
        v_mrn := app.custody_post_mrn(m.project_id, m.store_id, null, m.holder_id, m.material_spec_id, null, m.mr_line_id,
          v_good, v_bad, coalesce(v_note, m.note), m.id);
        update public.custody_moves set status = 'confirmed', qty = -(v_good + v_bad), mrn_id = v_mrn, decided_by = auth.uid(),
          decided_at = now(), decision_note = concat_ws(' · ', case when v_bad > 0 then v_bad || ' damaged to quarantine' end,
            case when v_good + v_bad < m.declared_qty then (m.declared_qty - v_good - v_bad) || ' not received — stays with the holder' end, v_note),
          updated_at = now()
         where id = m.id;
      end if;

    elsif a in ('accept_transfer','reject_transfer') then
      if m.kind <> 'transfer_out' or m.status <> 'in_transit' then raise exception 'This handover is not waiting for acceptance'; end if;
      if auth.uid() <> m.to_holder_id then raise exception 'Only the receiver can accept this handover' using errcode = '42501'; end if;
      if a = 'accept_transfer' then
        perform app.custody_lock(m.to_holder_id, m.material_spec_id);
        perform app.custody_finish_transfer(m.id, auth.uid());
      else
        update public.custody_moves set status = 'rejected', decided_by = auth.uid(), decided_at = now(), decision_note = v_note, updated_at = now()
         where id = m.id;
        perform app.notify_user(m.holder_id, m.project_id, 'Handover refused', coalesce(v_note, 'The receiver did not accept it'), 'custody_move', m.id);
      end if;

    elsif a in ('approve','reject_loss') then
      perform app.require_role_txt('coordinator','manager','admin');
      if m.kind not in ('damage','waste','loss') or m.status <> 'pending' then raise exception 'Nothing to approve here'; end if;
      if auth.uid() in (m.recorded_by, m.holder_id) then raise exception 'Someone else must approve this' using errcode = '42501'; end if;
      if a = 'approve' then
        if m.kind in ('damage','loss') and m.evidence_path is null and not exists (
             select 1 from public.attachments x where x.entity_type = 'custody_move' and x.entity_id = m.id and x.deleted_at is null) then
          raise exception 'Attach the photo of the % before approving it', m.kind;
        end if;
        v_free := app.custody_free(m.project_id, m.holder_id, m.material_spec_id, m.block_id, m.level_id, m.zone_id) - m.qty;  -- excl. itself
        if -m.qty > v_free + 0.0005 then raise exception 'Only % is in custody there', v_free; end if;
        if m.kind = 'waste' and v_note is null and exists (
             select 1 from public.material_specs ms where ms.id = m.material_spec_id
              and (select coalesce(sum(-x.qty), 0) from public.custody_moves x where x.project_id = m.project_id and x.material_spec_id = m.material_spec_id
                    and x.kind = 'waste' and (x.status = 'confirmed' or x.id = m.id))
                  > coalesce(ms.wastage_pct, 3) / 100 * (select coalesce(sum(x.qty), 0) from public.custody_moves x where x.project_id = m.project_id
                    and x.material_spec_id = m.material_spec_id and x.kind = 'receive')) then
          raise exception 'Waste is above the allowed % — record the reason for the exception', (select coalesce(wastage_pct, 3) from public.material_specs where id = m.material_spec_id) || '%';
        end if;
        update public.custody_moves set status = 'confirmed', decided_by = auth.uid(), decided_at = now(), decision_note = v_note, updated_at = now()
         where id = m.id;
        perform app.custody_post_cost(m.id);
      else
        if v_note is null then raise exception 'Give the reason'; end if;
        update public.custody_moves set status = 'rejected', decided_by = auth.uid(), decided_at = now(), decision_note = v_note, updated_at = now()
         where id = m.id;
      end if;

    elsif a in ('resubmit','cancel') then
      if m.status <> 'held' then raise exception 'Only a held entry can be resubmitted or cancelled'; end if;
      if auth.uid() not in (m.recorded_by, m.holder_id) and not app.has_role_txt('site_engineer','coordinator','manager','admin') then
        raise exception 'Not allowed' using errcode = '42501';
      end if;
      if a = 'cancel' then
        update public.custody_moves set status = 'rejected', decision_note = coalesce(v_note, 'Cancelled'), decided_by = auth.uid(), decided_at = now(), updated_at = now()
         where id = m.id;
      else
        perform app.custody_lock(m.holder_id, m.material_spec_id);
        v_free := app.custody_free(m.project_id, m.holder_id, m.material_spec_id, m.block_id, m.level_id, m.zone_id);
        v_qty := coalesce((p ->> 'qty')::numeric, -m.qty);
        if v_qty <= 0 then raise exception 'Quantity must be greater than zero'; end if;
        if v_qty > v_free + 0.0005 then raise exception 'Still more than the % in custody there', v_free; end if;
        update public.custody_moves
           set qty = -v_qty, declared_qty = case when kind in ('return','transfer_out') then v_qty else declared_qty end,
               status = case kind when 'use' then 'reported' when 'return' then 'in_transit' when 'transfer_out' then 'in_transit' else 'pending' end,
               updated_at = now()
         where id = m.id;
        if m.kind = 'transfer_out' and m.to_holder_id = m.holder_id then perform app.custody_finish_transfer(m.id, auth.uid()); end if;
      end if;
    else
      raise exception 'Unknown action %', a;
    end if;
    v_res := jsonb_build_object('ok', true, 'id', m.id, 'status', (select status from public.custody_moves where id = m.id));
  end if;

  return app.op_done(p, 'custody_action', v_res);
end $$;

-- Post a store return (MRN) for material coming back from custody / never delivered. Returns the MRN id.
create or replace function app.custody_post_mrn(p_project uuid, p_store uuid, p_miv uuid, p_holder uuid, p_spec uuid,
  p_element uuid, p_mr_line uuid, p_good numeric, p_bad numeric, p_note text, p_move uuid default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid := gen_random_uuid(); v_prefix text; v_n int; v_num text;
begin
  v_prefix := (select code from public.projects where id = p_project) || '-RTN-';
  select coalesce(max(substring(number from length(v_prefix) + 1)::int), 0) + 1 into v_n
    from public.mrns where number like v_prefix || '%' and substring(number from length(v_prefix) + 1) ~ '^\d+$';
  v_num := v_prefix || lpad(v_n::text, 4, '0');
  perform set_config('app.custody_mrn', '1', true);   -- returns out of custody: not a consumption credit when cost is on use
  insert into public.mrns (id, project_id, number, store_id, miv_id, returned_by, received_by, returned_at, remarks)
  values (v_id, p_project, v_num, p_store, p_miv, p_holder, auth.uid(), now(), p_note);
  if p_move is not null then update public.custody_moves set mrn_id = v_id where id = p_move; end if;
  if p_good > 0 then
    insert into public.mrn_lines (id, mrn_id, project_id, line_no, material_spec_id, element_id, mr_line_id, qty, condition)
    values (gen_random_uuid(), v_id, p_project, 1, p_spec, p_element, p_mr_line, p_good, 'good');
    perform app.post_ledger(p_project, p_store, p_spec, p_good, 'available', 'mrn', 'mrn', v_id, v_num, null, p_element, p_mr_line, null, now());
  end if;
  if p_bad > 0 then
    insert into public.mrn_lines (id, mrn_id, project_id, line_no, material_spec_id, element_id, mr_line_id, qty, condition)
    values (gen_random_uuid(), v_id, p_project, 2, p_spec, p_element, p_mr_line, p_bad, 'damaged');
    perform app.post_ledger(p_project, p_store, p_spec, p_bad, 'quarantine', 'mrn', 'mrn', v_id, v_num, null, p_element, p_mr_line, null, now());
  end if;
  perform set_config('app.custody_mrn', '', true);
  return v_id;
end $$;
revoke execute on function app.custody_post_mrn(uuid, uuid, uuid, uuid, uuid, uuid, uuid, numeric, numeric, text, uuid) from public;

-- -----------------------------------------------------------------------------
-- RPC: witnessed count of one holder's material at one location. Idempotent on id.
-- The expected balance is snapshotted at the cut-off; a difference opens a case (the expected is NOT adjusted).
-- -----------------------------------------------------------------------------
create or replace function public.custody_count(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid := (p ->> 'id')::uuid;
  v_project uuid := (p ->> 'project_id')::uuid;
  v_holder uuid := coalesce((p ->> 'holder_id')::uuid, auth.uid());
  v_spec uuid := (p ->> 'material_spec_id')::uuid;
  v_counted numeric := (p ->> 'counted')::numeric;
  v_cut timestamptz := least(coalesce((p ->> 'cut_off')::timestamptz, now()), now());
  v_witness uuid := (p ->> 'witness_id')::uuid;
  v_el public.elements; v_blk uuid; v_lvl uuid; v_zone uuid; v_exp numeric; v_diff numeric; v_case uuid;
begin
  if exists (select 1 from public.custody_counts where id = v_id) then
    return jsonb_build_object('ok', true, 'id', v_id, 'replayed', true);
  end if;
  perform app.require_member(v_project);
  if v_holder <> auth.uid() and not app.has_role_txt('site_engineer','store_keeper','coordinator','manager','admin') then
    raise exception 'Not allowed to count this custody' using errcode = '42501';
  end if;
  if v_counted is null or v_counted < 0 then raise exception 'Enter the counted quantity'; end if;
  if v_witness is null then raise exception 'A witness is required'; end if;
  if v_witness = v_holder then raise exception 'The witness must be someone other than the holder'; end if;
  if not exists (select 1 from public.project_members where project_id = v_project and user_id = v_witness)
     and not exists (select 1 from public.profiles where id = v_witness and role = 'admin') then
    raise exception 'The witness is not assigned to this project';
  end if;
  if p ->> 'element_id' is not null then
    v_el := app.custody_element(v_project, (p ->> 'element_id')::uuid);
    v_blk := v_el.block_id; v_lvl := v_el.level_id; v_zone := v_el.zone_id;
  else
    v_blk := (p ->> 'block_id')::uuid; v_lvl := (p ->> 'level_id')::uuid; v_zone := (p ->> 'zone_id')::uuid;
  end if;
  perform app.custody_lock(v_holder, v_spec);
  v_exp := app.custody_expected(v_project, v_holder, v_spec, v_blk, v_lvl, v_zone, v_cut);
  insert into public.custody_counts (id, project_id, holder_id, material_spec_id, block_id, level_id, zone_id, cut_off, expected, counted,
    witness_id, note, counted_by)
  values (v_id, v_project, v_holder, v_spec, v_blk, v_lvl, v_zone, v_cut, v_exp, v_counted, v_witness, nullif(p ->> 'note', ''), auth.uid());
  v_diff := v_counted - v_exp;
  if abs(v_diff) > 0.0005 then
    insert into public.custody_cases (project_id, kind, holder_id, material_spec_id, block_id, level_id, zone_id, count_id, qty, expected, actual,
      owner_id, due_at)
    values (v_project, case when v_diff < 0 then 'shortage' else 'surplus' end, v_holder, v_spec, v_blk, v_lvl, v_zone, v_id,
      abs(v_diff), v_exp, v_counted, v_holder, now() + interval '3 days')
    returning id into v_case;
    perform app.notify_roles_txt(v_project, '{coordinator,manager}',
      case when v_diff < 0 then 'Shortage found in a site count' else 'Surplus found in a site count' end,
      abs(v_diff) || ' ' || app.spec_label(v_spec) || ' with ' || coalesce((select full_name from public.profiles where id = v_holder), '?')
        || ' (expected ' || v_exp || ', counted ' || v_counted || ')', 'custody_case', v_case, v_diff < 0);
  end if;
  return jsonb_build_object('ok', true, 'id', v_id, 'expected', v_exp, 'counted', v_counted, 'difference', v_diff, 'case_id', v_case);
end $$;

-- -----------------------------------------------------------------------------
-- RPC: close a holder's custody of a material (all locations). Blocked while anything is unresolved.
-- -----------------------------------------------------------------------------
create or replace function public.custody_close(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_project uuid := (p ->> 'project_id')::uuid;
  v_holder uuid := (p ->> 'holder_id')::uuid;
  v_spec uuid := (p ->> 'material_spec_id')::uuid;
  v_exp numeric; v_transit numeric; v_blockers text[] := '{}'; v_id uuid := gen_random_uuid();
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_member(v_project);
  perform app.require_role_txt('site_engineer','store_keeper','coordinator','manager','admin');
  select coalesce(sum(qty), 0) into v_exp from public.custody_moves
   where project_id = v_project and holder_id = v_holder and material_spec_id = v_spec and app.custody_counts_in(status);
  select coalesce(sum(issued_qty - accepted_qty - recalled_qty), 0) into v_transit from public.custody_lines
   where project_id = v_project and holder_id = v_holder and material_spec_id = v_spec and status <> 'cancelled';
  if abs(v_exp) > 0.0005 then v_blockers := v_blockers || (v_exp || ' still in custody — return, transfer or record its use'); end if;
  if v_transit > 0.0005 then v_blockers := v_blockers || (v_transit || ' still in transit from the store'); end if;
  if exists (select 1 from public.custody_moves where project_id = v_project and holder_id = v_holder and material_spec_id = v_spec
             and status in ('reported','held','in_transit','pending')) then
    v_blockers := v_blockers || 'entries waiting for verification, acceptance or approval'::text;
  end if;
  if exists (select 1 from public.custody_cases where project_id = v_project and holder_id = v_holder and material_spec_id = v_spec and status = 'open') then
    v_blockers := v_blockers || 'open discrepancies'::text;
  end if;
  if cardinality(v_blockers) > 0 then raise exception 'Cannot close yet: %', array_to_string(v_blockers, '; '); end if;
  insert into public.custody_closes (id, project_id, holder_id, material_spec_id, received_qty, used_qty, returned_qty, transferred_qty, lost_qty, note, closed_by)
  select v_id, v_project, v_holder, v_spec,
         coalesce(sum(qty) filter (where kind in ('receive','transfer_in','count_gain')), 0),
         coalesce(-sum(qty) filter (where kind = 'use'), 0),
         coalesce(-sum(qty) filter (where kind = 'return'), 0),
         coalesce(-sum(qty) filter (where kind = 'transfer_out'), 0),
         coalesce(-sum(qty) filter (where kind in ('damage','waste','loss')), 0),
         nullif(p ->> 'note', ''), auth.uid()
  from public.custody_moves where project_id = v_project and holder_id = v_holder and material_spec_id = v_spec and app.custody_counts_in(status);
  return app.op_done(p, 'custody_close', jsonb_build_object('ok', true, 'id', v_id));
end $$;

-- -----------------------------------------------------------------------------
-- RPC: switch cost-on-use for a project (manager / admin). Only while nothing is in the field.
-- -----------------------------------------------------------------------------
create or replace function public.set_custody_costing(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; v_on boolean := coalesce((p ->> 'on')::boolean, false);
begin
  perform app.require_member(v_project);
  perform app.require_role_txt('manager','admin');
  if app.custody_costing_on(v_project) = v_on then return jsonb_build_object('ok', true, 'on', v_on); end if;
  if exists (select 1 from public.custody_moves where project_id = v_project and app.custody_counts_in(status)
             group by holder_id, material_spec_id having abs(sum(qty)) > 0.0005)
     or exists (select 1 from public.custody_lines where project_id = v_project and status in ('in_transit','partly_received')) then
    raise exception 'Material is still in custody or in transit on site — reconcile and close it before changing how cost is recognised';
  end if;
  insert into public.project_settings (project_id, custody_costing) values (v_project, v_on)
  on conflict (project_id) do update set custody_costing = v_on, updated_at = now();
  return jsonb_build_object('ok', true, 'on', v_on);
end $$;

-- -----------------------------------------------------------------------------
-- Balances per holder × material × location (book = expected; with in-transit, pending and disputed shown apart).
-- -----------------------------------------------------------------------------
create or replace view public.v_custody_balance as
with u as (
  select m.project_id, m.holder_id, m.material_spec_id, m.block_id, m.level_id, m.zone_id,
         case when app.custody_counts_in(m.status) then m.qty end as expected,
         case when m.kind in ('receive','transfer_in','count_gain') and app.custody_counts_in(m.status) then m.qty end as received,
         case when m.kind = 'use' and m.status = 'verified' then -m.qty end as used_verified,
         case when m.kind = 'use' and m.status = 'reported' then -m.qty end as used_pending,
         case when m.status = 'held' then -m.qty end as held,
         case when m.kind in ('return','transfer_out') and m.status = 'in_transit' then -m.qty end as leaving,
         case when m.kind in ('damage','waste','loss') and m.status = 'pending' then -m.qty end as loss_pending,
         case when m.kind in ('damage','waste','loss') and m.status = 'confirmed' then -m.qty end as lost,
         case when m.kind = 'return' and m.status = 'confirmed' then -m.qty end as returned,
         null::numeric as incoming, null::numeric as disputed, m.updated_at as last_move_at
  from public.custody_moves m
  union all
  select l.project_id, l.holder_id, l.material_spec_id, l.block_id, l.level_id, l.zone_id,
         null, null, null, null, null, null, null, null, null, l.issued_qty - l.accepted_qty - l.recalled_qty, null, l.updated_at
  from public.custody_lines l where l.status in ('in_transit','partly_received')
  union all
  select c.project_id, c.holder_id, c.material_spec_id, c.block_id, c.level_id, c.zone_id,
         null, null, null, null, null, null, null, null, null, null, c.qty, null
  from public.custody_cases c where c.status = 'open' and c.kind = 'shortage' and c.holder_id is not null),
g as (
  select project_id, holder_id, material_spec_id, block_id, level_id, zone_id,
         round(coalesce(sum(expected), 0), 3) as expected, round(coalesce(sum(incoming), 0), 3) as incoming,
         round(coalesce(sum(received), 0), 3) as received, round(coalesce(sum(used_verified), 0), 3) as used_verified,
         round(coalesce(sum(used_pending), 0), 3) as used_pending, round(coalesce(sum(held), 0), 3) as held,
         round(coalesce(sum(leaving), 0), 3) as leaving, round(coalesce(sum(loss_pending), 0), 3) as loss_pending,
         round(coalesce(sum(lost), 0), 3) as lost, round(coalesce(sum(returned), 0), 3) as returned,
         round(coalesce(sum(disputed), 0), 3) as disputed, max(last_move_at) as last_move_at
  from u group by project_id, holder_id, material_spec_id, block_id, level_id, zone_id)
select g.*, k.counted as last_counted, k.cut_off as last_count_at
from g
left join lateral (
  select c.counted, c.cut_off from public.custody_counts c
  where c.project_id = g.project_id and c.holder_id = g.holder_id and c.material_spec_id = g.material_spec_id
    and c.block_id is not distinct from g.block_id and c.level_id is not distinct from g.level_id and c.zone_id is not distinct from g.zone_id
  order by c.cut_off desc limit 1) k on true
where app.is_member(g.project_id);
grant select on public.v_custody_balance to authenticated;

-- Price roles: custody values (productive use vs losses), per project × material.
create or replace view public.v_custody_value as
select c.project_id, c.material_spec_id,
       round(sum(c.qty) filter (where c.kind = 'use'), 3) as used_qty, round(sum(c.amount) filter (where c.kind = 'use'), 2) as used_value,
       round(sum(c.qty) filter (where c.kind in ('damage','waste','loss')), 3) as loss_qty,
       round(sum(c.amount) filter (where c.kind in ('damage','waste','loss')), 2) as loss_value,
       round(sum(c.amount) filter (where c.kind = 'count_gain'), 2) as gain_value,
       round(sum(c.amount), 2) as total_value
from public.custody_costs c
where app.can_see_prices() and app.is_member(c.project_id)
group by c.project_id, c.material_spec_id;
grant select on public.v_custody_value to authenticated;

-- -----------------------------------------------------------------------------
-- Material actual cost now includes custody postings (cost-on-use projects): same columns as before.
-- -----------------------------------------------------------------------------
create or replace function app.material_alloc(p_project uuid)
returns table (project_id uuid, ledger_id uuid, txn_date date, element_id uuid, material_spec_id uuid,
               boq_item_id uuid, task_id uuid, share numeric, qty numeric, amount numeric)
language sql stable security definer set search_path = public as $$
  with led as (
    select l.id, l.project_id, app.eat_date(l.txn_at) as txn_date, l.element_id, l.material_spec_id,
           coalesce(ml.boq_item_id, et.boq_item_id) as boq_item_id, -l.qty as qty, -c.value as amount
    from public.stock_ledger l
    join public.stock_ledger_costs c on c.ledger_id = l.id and c.is_consumption
    left join public.mr_lines ml on ml.id = l.mr_line_id
    left join public.element_takeoffs et on et.element_id = l.element_id and et.material_spec_id = l.material_spec_id
      and et.deleted_at is null
    where l.project_id = p_project
    union all
    select k.id, k.project_id, app.eat_date(k.txn_at), k.element_id, k.material_spec_id,
           coalesce(k.boq_item_id, ml.boq_item_id, et.boq_item_id), k.qty, k.amount
    from public.custody_costs k
    left join public.mr_lines ml on ml.id = k.mr_line_id
    left join public.element_takeoffs et on et.element_id = k.element_id and et.material_spec_id = k.material_spec_id
      and et.deleted_at is null
    where k.project_id = p_project),
  tk as (
    select t.id from public.schedule_tasks t join public.schedules s on s.id = t.schedule_id and s.status = 'active'
    where t.project_id = p_project and t.deleted_at is null and not t.is_summary),
  el as (select x.task_id, x.element_id, coalesce(x.weight, 1) as w from public.task_element_links x
         join tk on tk.id = x.task_id where x.deleted_at is null),
  bl as (select x.task_id, x.boq_item_id, coalesce(nullif(x.qty_share, 0), 1) as w from public.task_boq_links x
         join tk on tk.id = x.task_id where x.deleted_at is null),
  cand as (
    select led.id as ledger_id, 1 as lvl, el.task_id, bl.w from led
      join el on el.element_id = led.element_id
      join bl on bl.task_id = el.task_id and bl.boq_item_id = led.boq_item_id
    union all
    select led.id, 2, el.task_id, el.w from led join el on el.element_id = led.element_id
    union all
    select led.id, 3, bl.task_id, bl.w from led join bl on bl.boq_item_id = led.boq_item_id),
  best as (select ledger_id, min(lvl) as lvl from cand group by ledger_id),
  pick as (
    select c.ledger_id, c.task_id, c.w / sum(c.w) over (partition by c.ledger_id) as share
    from cand c join best b on b.ledger_id = c.ledger_id and b.lvl = c.lvl)
  select led.project_id, led.id, led.txn_date, led.element_id, led.material_spec_id, led.boq_item_id,
         pick.task_id, coalesce(pick.share, 1), round(led.qty * coalesce(pick.share, 1), 3),
         round(led.amount * coalesce(pick.share, 1), 2)
  from led left join pick on pick.ledger_id = led.id
$$;

create or replace view public.v_cost_control with (security_invoker = true) as
with facts as (
  select c.project_id, c.material_spec_id, c.boq_item_id, c.committed_value as committed, 0::numeric as received, 0::numeric as used
  from public.v_committed_cost c
  union all
  select l.project_id, l.material_spec_id, ml.boq_item_id, 0, c.value, 0
  from public.stock_ledger l join public.stock_ledger_costs c on c.ledger_id = l.id and c.cost_kind = 'receipt'
  left join public.mr_lines ml on ml.id = l.mr_line_id
  union all
  select l.project_id, l.material_spec_id, coalesce(ml.boq_item_id, et.boq_item_id), 0, 0, -c.value
  from public.stock_ledger l join public.stock_ledger_costs c on c.ledger_id = l.id and c.is_consumption
  left join public.mr_lines ml on ml.id = l.mr_line_id
  left join public.element_takeoffs et on et.element_id = l.element_id and et.material_spec_id = l.material_spec_id and et.deleted_at is null
  union all
  select k.project_id, k.material_spec_id, coalesce(k.boq_item_id, ml.boq_item_id, et.boq_item_id), 0, 0, k.amount
  from public.custody_costs k
  left join public.mr_lines ml on ml.id = k.mr_line_id
  left join public.element_takeoffs et on et.element_id = k.element_id and et.material_spec_id = k.material_spec_id and et.deleted_at is null
),
f as (select facts.*, sp.category from facts join public.v_specs sp on sp.id = facts.material_spec_id),
g as (
  select b.id as budget_line_id, b.project_id,
         case when b.boq_item_id is not null then 'boq_item' when b.material_spec_id is not null then 'material' else 'category' end as scope,
         b.boq_item_id, bi.item_no as boq_item_no, b.material_spec_id, sp.label, coalesce(b.category, sp.category) as category,
         coalesce(b.description, bi.description, sp.label, b.category) as description,
         b.budget_qty, b.budget_rate, b.budget_amount,
         coalesce(sum(f.committed), 0) as committed, coalesce(sum(f.received), 0) as received, coalesce(sum(f.used), 0) as used
  from public.budget_lines b
  left join public.boq_items bi on bi.id = b.boq_item_id
  left join public.v_specs sp on sp.id = b.material_spec_id
  left join f on f.project_id = b.project_id and (
         (b.boq_item_id is not null and f.boq_item_id = b.boq_item_id
            and (b.material_spec_id is null or f.material_spec_id = b.material_spec_id))
      or (b.boq_item_id is null and b.material_spec_id is not null and f.material_spec_id = b.material_spec_id)
      or (b.boq_item_id is null and b.material_spec_id is null and f.category = b.category))
  where b.deleted_at is null
  group by b.id, bi.item_no, bi.description, sp.label, sp.category)
select budget_line_id, project_id, scope, boq_item_id, boq_item_no, material_spec_id, label, category, description,
       budget_qty, budget_rate, budget_amount,
       round(committed, 2) as committed, round(received, 2) as received, round(used, 2) as issued,
       round(budget_amount - used, 2) as remaining,
       round(100 * used / nullif(budget_amount, 0), 1) as pct_used,
       round(used, 2) as used,
       round(budget_amount - greatest(received, used) - committed, 2) as remaining_uncommitted
from g;

create or replace view public.v_material_cost with (security_invoker = true) as
with x as (
  select c.project_id, c.material_spec_id, c.boq_item_id, c.committed_value as committed,
         0::numeric as received_qty, 0::numeric as received_value, 0::numeric as issued_qty, 0::numeric as used_value,
         0::numeric as wastage_qty, 0::numeric as wastage_value
  from public.v_committed_cost c
  union all
  select l.project_id, l.material_spec_id,
         case when k.cost_kind = 'receipt' then ml.boq_item_id else coalesce(ml.boq_item_id, et.boq_item_id) end,
         0,
         case when k.cost_kind = 'receipt' then l.qty else 0 end,
         case when k.cost_kind = 'receipt' then k.value else 0 end,
         case when k.cost_kind in ('issue','return') then -l.qty else 0 end,
         case when k.is_consumption then -k.value else 0 end,
         case when k.cost_kind in ('wastage','loss') then -l.qty else 0 end,
         case when k.cost_kind in ('wastage','loss') then -k.value else 0 end
  from public.stock_ledger l
  join public.stock_ledger_costs k on k.ledger_id = l.id and (k.cost_kind = 'receipt' or k.is_consumption)
  left join public.mr_lines ml on ml.id = l.mr_line_id
  left join public.element_takeoffs et on et.element_id = l.element_id and et.material_spec_id = l.material_spec_id and et.deleted_at is null
  union all
  select k.project_id, k.material_spec_id, coalesce(k.boq_item_id, ml.boq_item_id, et.boq_item_id), 0, 0, 0,
         case when k.kind = 'use' then k.qty else 0 end, k.amount,
         case when k.kind in ('damage','waste','loss') then k.qty else 0 end,
         case when k.kind in ('damage','waste','loss') then k.amount else 0 end
  from public.custody_costs k
  left join public.mr_lines ml on ml.id = k.mr_line_id
  left join public.element_takeoffs et on et.element_id = k.element_id and et.material_spec_id = k.material_spec_id and et.deleted_at is null
)
select x.project_id, x.material_spec_id, sp.label, sp.category, sp.uom, x.boq_item_id, bi.item_no as boq_item_no,
       bi.description as boq_description, ms.wastage_pct as allowance_pct,
       round(sum(x.committed), 2) as committed, round(sum(x.received_qty), 3) as received_qty, round(sum(x.received_value), 2) as received_value,
       round(sum(x.issued_qty), 3) as issued_qty, round(sum(x.used_value), 2) as used_value,
       round(sum(x.wastage_qty), 3) as wastage_qty, round(sum(x.wastage_value), 2) as wastage_value
from x
join public.v_specs sp on sp.id = x.material_spec_id
join public.material_specs ms on ms.id = x.material_spec_id
left join public.boq_items bi on bi.id = x.boq_item_id
where app.can_see_prices() and app.is_member(x.project_id)
group by x.project_id, x.material_spec_id, sp.label, sp.category, sp.uom, x.boq_item_id, bi.item_no, bi.description, ms.wastage_pct;

grant select on public.v_cost_control, public.v_material_cost to authenticated;

-- -----------------------------------------------------------------------------
-- Inbox (kind 'custody'): uses to verify, returns to count in, handovers to accept, damage / loss to approve,
-- held entries to fix, open discrepancies. Every item names exactly what to do.
-- -----------------------------------------------------------------------------
create or replace function app.custody_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
#variable_conflict use_column
declare v_role text;
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null or v_role in ('client','architect','consultant','supervisor') then return; end if;
  return query
  with mem as (select pm.project_id as pid from public.project_members pm where pm.user_id = p_user
               union select pj.id from public.projects pj where v_role = 'admin'),
  items as (
    -- use reported by someone else → verify
    select 'custody_use'::text as et, m.id, m.project_id, m.status, m.recorded_by as by_user, m.recorded_at as at_ts, array['verify','reject'] as acts,
           'Verify use: ' || (-m.qty)::text || ' ' || app.spec_label(m.material_spec_id) || ' on ' || coalesce(e.code, '?')
             || ' by ' || coalesce(pr.full_name, '?') as ttl, false as urgent
    from public.custody_moves m left join public.elements e on e.id = m.element_id left join public.profiles pr on pr.id = m.holder_id
    where m.kind = 'use' and m.status = 'reported' and p_user not in (m.recorded_by, m.holder_id)
      and v_role in ('site_engineer','office_engineer','coordinator','manager','admin')
    union all
    select 'custody_return', m.id, m.project_id, m.status, m.recorded_by, m.recorded_at, array['confirm_return','reject_return'],
           'Count in a return: ' || m.declared_qty::text || ' ' || app.spec_label(m.material_spec_id) || ' from ' || coalesce(pr.full_name, '?'), false
    from public.custody_moves m left join public.profiles pr on pr.id = m.holder_id
    where m.kind = 'return' and m.status = 'in_transit' and v_role in ('store_keeper','admin')
    union all
    select 'custody_transfer', m.id, m.project_id, m.status, m.recorded_by, m.recorded_at, array['accept_transfer','reject_transfer'],
           'Accept handover: ' || m.declared_qty::text || ' ' || app.spec_label(m.material_spec_id) || ' from ' || coalesce(pr.full_name, '?'), false
    from public.custody_moves m left join public.profiles pr on pr.id = m.holder_id
    where m.kind = 'transfer_out' and m.status = 'in_transit' and m.to_holder_id = p_user
    union all
    select 'custody_loss', m.id, m.project_id, m.status, m.recorded_by, m.recorded_at, array['approve','reject_loss'],
           'Approve ' || m.kind || ': ' || (-m.qty)::text || ' ' || app.spec_label(m.material_spec_id) || ' — ' || coalesce(m.cause, ''),
           m.kind <> 'waste' and m.evidence_path is null and not exists (select 1 from public.attachments x
             where x.entity_type = 'custody_move' and x.entity_id = m.id and x.deleted_at is null)
    from public.custody_moves m
    where m.kind in ('damage','waste','loss') and m.status = 'pending' and p_user not in (m.recorded_by, m.holder_id)
      and v_role in ('coordinator','manager','admin')
    union all
    select 'custody_held', m.id, m.project_id, m.status, m.recorded_by, m.recorded_at, array['resubmit','cancel'],
           'Held (more than in custody): ' || (-m.qty)::text || ' ' || app.spec_label(m.material_spec_id) || ' ' || m.kind, true
    from public.custody_moves m
    where m.status = 'held' and p_user in (m.recorded_by, m.holder_id)
    union all
    select 'custody_line', l.id, l.project_id, l.status, l.issued_by, l.issued_at, array['accept'],
           'Accept from the store: ' || (l.issued_qty - l.accepted_qty - l.recalled_qty)::text || ' ' || app.spec_label(l.material_spec_id) || ' (' || l.miv_number || ')',
           l.issued_at < now() - interval '24 hours'
    from public.custody_lines l
    where l.status = 'partly_received' and l.holder_id = p_user
    union all
    select 'custody_case', c.id, c.project_id, c.status, c.holder_id, c.raised_at, array['resolve_case'],
           initcap(replace(c.kind, '_', ' ')) || ': ' || c.qty::text || ' ' || app.spec_label(c.material_spec_id)
             || coalesce(' with ' || pr.full_name, ''), c.due_at < now()
    from public.custody_cases c left join public.profiles pr on pr.id = c.holder_id
    where c.status = 'open' and v_role in ('coordinator','manager','admin') and p_user is distinct from c.holder_id)
  select 'custody'::text, i.et, i.id, i.project_id, upper(replace(i.et, 'custody_', '')), i.ttl, i.status, i.by_user, i.at_ts,
         i.urgent, i.acts, round((extract(epoch from now() - i.at_ts) / 3600)::numeric, 1)
  from items i where i.project_id in (select pid from mem);
end $$;
revoke execute on function app.custody_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.custody_approvals_for') on conflict do nothing;

do $$
declare f text;
begin
  foreach f in array array['custody_record(jsonb)','custody_action(jsonb)','custody_count(jsonb)','custody_close(jsonb)','set_custody_costing(jsonb)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

notify pgrst, 'reload schema';

-- Block stages (spec M03, per block). Each block (building / wing) of a project can have its own stage,
-- separate from the project stage in 20261231000050_project_stages.sql. Safe to run again.
--
--   blocks.stage              null = no stage of its own (the block simply follows the project);
--                             otherwise planning → execution → suspended (on hold) → handover → defects → closed.
--   block_stage_events        every change is a recorded decision, same fields as project_stage_events plus the
--                             handover pack it links to.
--   set_block_stage(p)        manager / admin only; same reasons, readiness note, restart authority and
--                             admin-only reopening as set_project_stage. A block cannot be "ahead" of its project:
--                               · no block changes while the project is closed or cancelled (reopen the project first);
--                               · a block cannot start or restart work (planning / execution) while the project is
--                                 on hold, in the defects period, closed or cancelled — the project hold overrides;
--                               · a block cannot be in execution, handover, defects or closed while the project is
--                                 still in planning.
--                             Handover links the block to its handover pack (handover_packs.block_id); moving the
--                             block on to the defects period needs that pack handed over, and takes its DLP end date.
--   block hold                a block that is on hold, in handover, in the defects period or closed refuses new
--                             commitments tagged to it: material requests for the block (and moving them forward),
--                             store issue lines for elements in the block, RFQ and PO lines raised from the block's
--                             requests (and submitting / approving / sending such POs).
--                             Receipts, returns, counts and payments are never blocked.
--   project closing           a project can only move to closed when every block with a stage is closed.
--   project_block_stages(id)  the blocks with their own and effective stage, for the Project stage page.

-- ---------------------------------------------------------------------------
-- Stage on the block, and its history
-- ---------------------------------------------------------------------------
alter table public.blocks add column if not exists stage text;
alter table public.blocks add column if not exists stage_since date;
alter table public.blocks add column if not exists stage_reason text;
alter table public.blocks add column if not exists resume_stage text;
alter table public.blocks add column if not exists restart_by uuid references public.profiles (id);
alter table public.blocks add column if not exists defects_ends_on date;
alter table public.blocks add column if not exists handover_pack_id uuid references public.handover_packs (id);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'blocks_stage_chk') then
    alter table public.blocks add constraint blocks_stage_chk check (stage is null or stage in
      ('planning','execution','suspended','handover','defects','closed'));
  end if;
end $$;

create table if not exists public.block_stage_events (
  id                uuid primary key default gen_random_uuid(),
  project_id        uuid not null references public.projects (id),
  block_id          uuid not null references public.blocks (id) on delete cascade,
  from_stage        text,
  to_stage          text not null,
  reason            text not null,
  effective_date    date not null,
  readiness_note    text,
  restart_by        uuid references public.profiles (id),
  handover_pack_id  uuid references public.handover_packs (id),
  project_stage     text,                                       -- the project's stage at the time
  decided_by        uuid references public.profiles (id),
  decided_at        timestamptz not null default now()
);
create index if not exists block_stage_events_block_idx on public.block_stage_events (block_id, decided_at desc);
create index if not exists block_stage_events_project_idx on public.block_stage_events (project_id, decided_at desc);

alter table public.block_stage_events enable row level security;
revoke insert, update, delete on public.block_stage_events from anon, authenticated;
grant select on public.block_stage_events to authenticated;
drop policy if exists block_stage_events_read on public.block_stage_events;
create policy block_stage_events_read on public.block_stage_events for select to authenticated
  using (app.is_member(project_id) and not app.is_external());
-- read-only members: same restrictive guard as every other project table (20261230000060)
drop policy if exists read_only_guard_insert on public.block_stage_events;
drop policy if exists read_only_guard_update on public.block_stage_events;
drop policy if exists read_only_guard_delete on public.block_stage_events;
create policy read_only_guard_insert on public.block_stage_events as restrictive for insert to authenticated with check (app.project_write_ok(project_id));
create policy read_only_guard_update on public.block_stage_events as restrictive for update to authenticated using (app.project_write_ok(project_id));
create policy read_only_guard_delete on public.block_stage_events as restrictive for delete to authenticated using (app.project_write_ok(project_id));

-- The block stage only changes through set_block_stage.
create or replace function app.trg_block_stage_lock() returns trigger
language plpgsql set search_path = public as $$
begin
  if coalesce(current_setting('app.block_stage_change', true), '') = 'on' then return new; end if;
  if tg_op = 'INSERT' then
    if new.stage is not null or new.handover_pack_id is not null then
      raise exception 'Set the block stage from Project stage → Blocks';
    end if;
    return new;
  end if;
  if new.stage is distinct from old.stage or new.stage_since is distinct from old.stage_since
     or new.resume_stage is distinct from old.resume_stage or new.restart_by is distinct from old.restart_by
     or new.defects_ends_on is distinct from old.defects_ends_on or new.handover_pack_id is distinct from old.handover_pack_id then
    raise exception 'Change the block stage from Project stage → Blocks';
  end if;
  return new;
end $$;
drop trigger if exists block_stage_lock on public.blocks;
create trigger block_stage_lock before insert or update on public.blocks
  for each row execute function app.trg_block_stage_lock();

-- ---------------------------------------------------------------------------
-- Effective stage and the block hold check
-- ---------------------------------------------------------------------------
-- What the block is really in: a project on hold, closed or cancelled overrides the block; otherwise the block's
-- own stage, or the project's when the block has none.
create or replace function app.block_effective_stage(p_block uuid) returns text
language sql stable security definer set search_path = public as $$
  select case when pj.stage in ('suspended','closed','cancelled') then pj.stage else coalesce(b.stage, pj.stage) end
  from public.blocks b join public.projects pj on pj.id = b.project_id where b.id = p_block
$$;
revoke execute on function app.block_effective_stage(uuid) from public, anon;
grant execute on function app.block_effective_stage(uuid) to authenticated;

-- New commitments (requests, issues, RFQ / order lines) tagged to the block.
create or replace function app.block_open_for(p_block uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select case when p_block is null then true
    else coalesce((select b.stage is null or b.stage not in ('suspended','handover','defects','closed')
                   from public.blocks b where b.id = p_block), true) end
$$;
revoke execute on function app.block_open_for(uuid) from public, anon;
grant execute on function app.block_open_for(uuid) to authenticated;

create or replace function app.require_block_open(p_block uuid, p_what text) returns void
language plpgsql stable security definer set search_path = public as $$
declare b record;
begin
  if app.block_open_for(p_block) then return; end if;
  select bl.code, bl.name, bl.stage, bl.stage_since, bl.stage_reason, pj.code as project_code
    into b from public.blocks bl join public.projects pj on pj.id = bl.project_id where bl.id = p_block;
  raise exception '% block % (%) is % % — % cannot be started or moved forward for it%',
    b.project_code, b.code, b.name, lower(app.stage_label(b.stage)),
    coalesce('since ' || to_char(b.stage_since, 'DD Mon YYYY'), ''),
    p_what,
    case when b.stage = 'suspended' then ' until the block restarts' else '' end
    using errcode = 'P0001', hint = coalesce(b.stage_reason, '');
end $$;
revoke execute on function app.require_block_open(uuid, text) from public, anon;
grant execute on function app.require_block_open(uuid, text) to authenticated;

-- Block of a material request line (through its request).
create or replace function app.mr_line_block(p_mr_line uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select mr.block_id from public.mr_lines l join public.material_requests mr on mr.id = l.mr_id where l.id = p_mr_line
$$;
revoke execute on function app.mr_line_block(uuid) from public, anon;
grant execute on function app.mr_line_block(uuid) to authenticated;

-- material_requests: new request for the block, a move to another block, or moving it forward.
create or replace function app.trg_block_guard_mr() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.block_id is null then return new; end if;
  if tg_op = 'INSERT' or new.block_id is distinct from old.block_id
     or (new.status::text is distinct from old.status::text and new.status::text in ('submitted','reviewed','approved')) then
    perform app.require_block_open(new.block_id, 'new material requests');
  end if;
  return new;
end $$;

-- miv_lines: an issue line for an element in the block.
create or replace function app.trg_block_guard_miv_line() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform app.require_block_open((select e.block_id from public.elements e where e.id = new.element_id), 'new store issues');
  return new;
end $$;

-- rfq_lines / po_lines: a line raised from a request of the block. tg_argv[0] = what to call it.
create or replace function app.trg_block_guard_mr_line_ref() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.mr_line_id is not null and (tg_op = 'INSERT' or new.mr_line_id is distinct from old.mr_line_id) then
    perform app.require_block_open(app.mr_line_block(new.mr_line_id), tg_argv[0]);
  end if;
  return new;
end $$;

-- purchase_orders: submitting, approving or sending an order with lines for a closed-off block.
create or replace function app.trg_block_guard_po() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_block uuid;
begin
  if new.status is distinct from old.status and new.status in ('submitted','approved','sent') then
    select mr.block_id into v_block
      from public.po_lines l join public.mr_lines ml on ml.id = l.mr_line_id join public.material_requests mr on mr.id = ml.mr_id
     where l.po_id = new.id and mr.block_id is not null and not app.block_open_for(mr.block_id)
     limit 1;
    if v_block is not null then perform app.require_block_open(v_block, 'new purchase orders'); end if;
  end if;
  return new;
end $$;

drop trigger if exists block_stage_guard on public.material_requests;
create trigger block_stage_guard before insert or update of status, block_id on public.material_requests
  for each row execute function app.trg_block_guard_mr();
drop trigger if exists block_stage_guard on public.miv_lines;
create trigger block_stage_guard before insert on public.miv_lines
  for each row execute function app.trg_block_guard_miv_line();
drop trigger if exists block_stage_guard on public.rfq_lines;
create trigger block_stage_guard before insert or update of mr_line_id on public.rfq_lines
  for each row execute function app.trg_block_guard_mr_line_ref('new requests for quotation');
drop trigger if exists block_stage_guard on public.po_lines;
create trigger block_stage_guard before insert or update of mr_line_id on public.po_lines
  for each row execute function app.trg_block_guard_mr_line_ref('new purchase orders');
drop trigger if exists block_stage_guard on public.purchase_orders;
create trigger block_stage_guard before update of status on public.purchase_orders
  for each row execute function app.trg_block_guard_po();

-- ---------------------------------------------------------------------------
-- A project closes only when every block with a stage is closed
-- ---------------------------------------------------------------------------
create or replace function app.trg_project_blocks_closed() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_open text; n int;
begin
  if new.stage = 'closed' and old.stage is distinct from 'closed' then
    select count(*), string_agg(b.code || ' (' || lower(app.stage_label(b.stage)) || ')', ', ' order by b.code)
      into n, v_open
      from public.blocks b where b.project_id = new.id and b.deleted_at is null and b.stage is not null and b.stage <> 'closed';
    if n > 0 then
      raise exception '% block(s) are not closed yet: % — close each block first (Project stage → Blocks)', n, v_open
        using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists project_blocks_closed on public.projects;
create trigger project_blocks_closed before update of stage on public.projects
  for each row execute function app.trg_project_blocks_closed();

-- ---------------------------------------------------------------------------
-- Changing a block's stage
-- ---------------------------------------------------------------------------
create or replace function app.block_stage_next(p_from text) returns text[]
language sql immutable as $$
  select case coalesce(p_from, 'none')
    when 'none'      then array['planning','execution','suspended','handover']
    when 'planning'  then array['execution','suspended']
    when 'execution' then array['suspended','handover']
    when 'suspended' then array['planning','execution','handover','defects']
    when 'handover'  then array['defects','execution','suspended']
    when 'defects'   then array['closed','handover']
    when 'closed'    then array['defects']
    else array[]::text[] end
$$;
revoke execute on function app.block_stage_next(text) from public, anon;
grant execute on function app.block_stage_next(text) to authenticated;

-- {op_id?, block_id, stage, reason, effective_date?, readiness_note? (restart), restart_by? (suspend),
--  handover_pack_id? (handover; defaults to the block's open or handed-over pack), defects_ends_on? (defects)}
create or replace function public.set_block_stage(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_block uuid := nullif(p ->> 'block_id', '')::uuid;
  v_to text := p ->> 'stage';
  v_reason text := nullif(trim(p ->> 'reason'), '');
  v_ready text := nullif(trim(p ->> 'readiness_note'), '');
  v_eff date := coalesce(nullif(p ->> 'effective_date', '')::date, app.local_date(now()));
  v_restart uuid := nullif(p ->> 'restart_by', '')::uuid;
  v_pack_id uuid := nullif(p ->> 'handover_pack_id', '')::uuid;
  v_dlp date := nullif(p ->> 'defects_ends_on', '')::date;
  b record; pj record; h record; v_pack_dlp date; v_id uuid := gen_random_uuid(); r jsonb;
begin
  if p ->> 'op_id' is not null then
    select result into r from app.processed_ops where op_id = (p ->> 'op_id')::uuid;
    if found then return r; end if;
  end if;
  select * into b from public.blocks where id = v_block for update;
  if not found or b.deleted_at is not null then raise exception 'Block not found'; end if;
  perform app.require_member(b.project_id);
  perform app.require_role_txt('manager','admin');
  select * into pj from public.projects where id = b.project_id;

  if v_to is null or v_to is not distinct from b.stage then raise exception 'Choose a different stage'; end if;
  if not (v_to = any (app.block_stage_next(b.stage))) then
    raise exception 'Block % in % cannot move to %', b.code,
      coalesce(lower(app.stage_label(b.stage)), 'no stage'), lower(coalesce(app.stage_label(v_to), v_to));
  end if;
  if v_reason is null or length(v_reason) < 5 then raise exception 'Give the reason for the change'; end if;
  if v_eff > app.local_date(now()) + 30 then raise exception 'The effective date is too far ahead'; end if;

  -- The project comes first.
  if pj.stage in ('closed','cancelled') then
    raise exception '% is % — reopen the project before changing block %', pj.code, lower(app.stage_label(pj.stage)), b.code;
  end if;
  if v_to in ('planning','execution') and pj.stage in ('suspended','defects') then
    raise exception '% is % — block % cannot start or restart work until the project does', pj.code, lower(app.stage_label(pj.stage)), b.code;
  end if;
  if v_to <> 'planning' and v_to <> 'suspended' and pj.stage = 'planning' then
    raise exception '% is still in planning — block % cannot be % before the project starts', pj.code, b.code, lower(app.stage_label(v_to));
  end if;

  -- Restart from suspension: readiness note and, if one was named, the restart authority.
  if b.stage = 'suspended' then
    if v_ready is null or length(v_ready) < 10 then
      raise exception 'Describe why the block is ready to restart (people, safety, materials, funding)';
    end if;
    if b.restart_by is not null and b.restart_by <> auth.uid() and not app.has_role_txt('admin') then
      raise exception 'Only % may restart this block', (select full_name from public.profiles where id = b.restart_by);
    end if;
  end if;
  -- Reopening a closed block is for an admin.
  if b.stage = 'closed' and not app.has_role_txt('admin') then
    raise exception 'Only an admin can reopen a closed block';
  end if;

  -- Handover links the block to its handover pack.
  if v_to = 'handover' then
    if v_pack_id is not null then
      select * into h from public.handover_packs where id = v_pack_id;
      if not found or h.project_id <> b.project_id or h.block_id is distinct from b.id then
        raise exception 'Choose a handover pack for block %', b.code;
      end if;
      if h.status = 'cancelled' then raise exception '% was cancelled — choose another handover pack', h.number; end if;
    else
      select id into v_pack_id from public.handover_packs
       where project_id = b.project_id and block_id = b.id and status <> 'cancelled'
       order by (status = 'open') desc, created_at desc limit 1;
    end if;
  else
    v_pack_id := case when v_to in ('defects','closed') then b.handover_pack_id end;
  end if;
  if v_to = 'defects' then
    if v_pack_id is null then
      select id into v_pack_id from public.handover_packs
       where project_id = b.project_id and block_id = b.id and status = 'handed_over' order by handed_over_on desc limit 1;
    end if;
    if v_pack_id is not null then
      select * into h from public.handover_packs where id = v_pack_id;
      if h.status <> 'handed_over' then
        raise exception 'Hand over % (%) first — the defects period starts when the block is handed over', h.number, h.title;
      end if;
      v_pack_dlp := h.dlp_ends_on;
    end if;
    v_dlp := coalesce(v_dlp, v_pack_dlp, b.defects_ends_on,
                      pj.defects_ends_on, (v_eff + interval '12 months')::date);
  end if;

  insert into public.block_stage_events (id, project_id, block_id, from_stage, to_stage, reason, effective_date,
    readiness_note, restart_by, handover_pack_id, project_stage, decided_by)
  values (v_id, b.project_id, b.id, b.stage, v_to, v_reason, v_eff,
    case when b.stage = 'suspended' then v_ready end,
    case when v_to = 'suspended' then v_restart end,
    v_pack_id, pj.stage, auth.uid());

  perform set_config('app.block_stage_change', 'on', true);
  update public.blocks set stage = v_to, stage_since = v_eff, stage_reason = v_reason,
    resume_stage = case when v_to = 'suspended' then b.stage else null end,
    restart_by = case when v_to = 'suspended' then v_restart else null end,
    handover_pack_id = v_pack_id,
    defects_ends_on = case when v_to = 'defects' then v_dlp when v_to in ('planning','execution') then null else defects_ends_on end,
    updated_at = now()
  where id = b.id;
  perform set_config('app.block_stage_change', '', true);

  perform app.notify_roles_txt(b.project_id,
    array['manager','coordinator','office_engineer','site_engineer','store_keeper','procurement'],
    pj.code || ' block ' || b.code || ' is now ' || lower(app.stage_label(v_to)),
    v_reason || case when v_to in ('suspended','handover','defects','closed')
                     then ' — new requests, orders and store issues for this block are refused.' else '' end,
    'block_stage', v_id, v_to = 'suspended');

  r := jsonb_build_object('ok', true, 'id', v_id, 'block_id', b.id, 'stage', v_to,
    'handover_pack_id', v_pack_id, 'defects_ends_on', v_dlp);
  return app.op_done(p, 'set_block_stage', r);
end $$;
revoke execute on function public.set_block_stage(jsonb) from public, anon;
grant execute on function public.set_block_stage(jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- Blocks with their stages, for the Project stage page (internal members only; no amounts)
-- ---------------------------------------------------------------------------
create or replace function public.project_block_stages(p_project uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v jsonb;
begin
  perform app.require_member(p_project);
  if app.is_external() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', b.id, 'code', b.code, 'name', b.name, 'stage', b.stage,
      'effective_stage', app.block_effective_stage(b.id),
      'stage_since', b.stage_since, 'stage_reason', b.stage_reason, 'resume_stage', b.resume_stage,
      'restart_by', b.restart_by, 'defects_ends_on', b.defects_ends_on,
      'open_for_commitments', app.block_open_for(b.id) and app.project_open_for(b.project_id, 'commitment'),
      'next', to_jsonb(app.block_stage_next(b.stage)),
      'handover_pack', (select jsonb_build_object('id', h.id, 'number', h.number, 'title', h.title, 'status', h.status,
                                                  'handed_over_on', h.handed_over_on, 'dlp_ends_on', h.dlp_ends_on)
                          from public.handover_packs h where h.id = b.handover_pack_id),
      'packs', (select coalesce(jsonb_agg(jsonb_build_object('id', h.id, 'number', h.number, 'title', h.title, 'status', h.status)
                                          order by h.created_at), '[]'::jsonb)
                  from public.handover_packs h where h.block_id = b.id and h.status <> 'cancelled')
    ) order by b.code), '[]'::jsonb)
    into v
    from public.blocks b where b.project_id = p_project and b.deleted_at is null;
  return v;
end $$;
revoke execute on function public.project_block_stages(uuid) from public, anon;
grant execute on function public.project_block_stages(uuid) to authenticated;

-- =============================================================================
-- Drawings with pins (benchmark gap #2: Fieldwire / PlanRadar / Dalux style).
--
-- * Sheets are the document register's revisions (project_documents / document_revisions, 20261105000040).
--   The sheet file (PDF or image) is an attachment on entity_type 'document_revision', kind 'drawing'.
-- * drawing_pins: a point (page, x, y as 0–1 of the sheet) on a revision, linked to a snag, RFI / site
--   instruction, inspection, schedule task or element — or a 'note' pin that carries its own photos
--   (attachments on entity_type 'drawing_pin', entity_id = the pin's origin_id).
-- * A new revision of a drawing copies the live pins of the previous revision with needs_check = true, keeping
--   origin_id so photos follow; moving or confirming a pin clears the flag. Superseded revisions are read-only.
-- * Everyone on the project sees pins (not clients); site engineer + office roles place pins; only the office
--   roles upload sheet files.
-- Re-runnable.
-- =============================================================================

create table if not exists public.drawing_pins (
  id            uuid primary key,
  origin_id     uuid not null,                       -- first pin of the chain across revisions (photos hang off it)
  project_id    uuid not null references public.projects (id),
  document_id   uuid not null references public.project_documents (id) on delete cascade,
  revision_id   uuid not null references public.document_revisions (id) on delete cascade,
  page          int not null default 1 check (page between 1 and 500),
  x             numeric(7,6) not null check (x between 0 and 1),
  y             numeric(7,6) not null check (y between 0 and 1),
  entity_type   text not null default 'note' check (entity_type in ('note','snag','rfi','inspection','task','element')),
  entity_id     uuid,
  note          text check (note is null or length(note) <= 1000),
  needs_check   boolean not null default false,      -- carried from an earlier revision: confirm the position
  carried_from  uuid references public.drawing_pins (id) on delete set null,
  created_by    uuid not null references public.profiles (id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  deleted_at    timestamptz,
  deleted_by    uuid references public.profiles (id),
  constraint drawing_pins_entity_chk check ((entity_type = 'note') = (entity_id is null))
);
create index if not exists drawing_pins_revision_idx on public.drawing_pins (revision_id) where deleted_at is null;
create index if not exists drawing_pins_entity_idx on public.drawing_pins (entity_type, entity_id) where deleted_at is null;
create unique index if not exists drawing_pins_entity_once on public.drawing_pins (revision_id, entity_type, entity_id)
  where entity_id is not null and deleted_at is null;

alter table public.drawing_pins enable row level security;
drop trigger if exists touch_updated_at on public.drawing_pins;
create trigger touch_updated_at before update on public.drawing_pins for each row execute function app.touch_updated_at();
drop trigger if exists audit on public.drawing_pins;
create trigger audit after insert or update or delete on public.drawing_pins for each row execute function app.audit();
drop policy if exists member_read on public.drawing_pins;
create policy member_read on public.drawing_pins for select to authenticated using (app.is_member(project_id));
-- Same guard the client portal (20261106000001) put on every table that existed then.
drop policy if exists client_portal_read_guard on public.drawing_pins;
create policy client_portal_read_guard on public.drawing_pins as restrictive for select to authenticated using (app.my_role()::text <> 'client');
drop policy if exists client_portal_insert_guard on public.drawing_pins;
create policy client_portal_insert_guard on public.drawing_pins as restrictive for insert to authenticated with check (app.my_role()::text <> 'client');
drop policy if exists client_portal_update_guard on public.drawing_pins;
create policy client_portal_update_guard on public.drawing_pins as restrictive for update to authenticated
  using (app.my_role()::text <> 'client') with check (app.my_role()::text <> 'client');
drop policy if exists client_portal_delete_guard on public.drawing_pins;
create policy client_portal_delete_guard on public.drawing_pins as restrictive for delete to authenticated using (app.my_role()::text <> 'client');

-- ---------------------------------------------------------------------------
-- Who may upload sheet files and pin photos (reading follows app.attachment_visible as before).
-- ---------------------------------------------------------------------------
create or replace function app.attachment_insert_allowed(p_entity_type text) returns boolean
language sql stable security definer set search_path = public as $$
  select case p_entity_type
    when 'document_revision' then app.has_role_txt('office_engineer', 'coordinator', 'manager', 'admin')
    when 'drawing_pin' then app.has_role_txt('site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin')
    else true
  end
$$;
revoke execute on function app.attachment_insert_allowed(text) from public;
grant execute on function app.attachment_insert_allowed(text) to authenticated;

drop policy if exists drawing_attach_insert on public.attachments;
create policy drawing_attach_insert on public.attachments as restrictive for insert to authenticated
  with check (app.attachment_insert_allowed(entity_type));
drop policy if exists drawing_attach_storage_insert on storage.objects;
create policy drawing_attach_storage_insert on storage.objects as restrictive for insert to authenticated
  with check (bucket_id <> 'attachments' or app.attachment_insert_allowed(coalesce((storage.foldername(name))[2], '')));

-- ---------------------------------------------------------------------------
-- helpers
-- ---------------------------------------------------------------------------
create or replace function app.drawing_pin_check_entity(p_project uuid, p_type text, p_entity uuid) returns void
language plpgsql stable security definer set search_path = public as $$
declare v_found boolean;
begin
  if p_type = 'note' then
    if p_entity is not null then raise exception 'A note pin has no linked record'; end if;
    return;
  end if;
  if p_entity is null then raise exception 'Choose the % to pin', replace(p_type, '_', ' '); end if;
  v_found := case p_type
      when 'snag' then exists (select 1 from public.snags where id = p_entity and project_id = p_project)
      when 'rfi' then exists (select 1 from public.rfis where id = p_entity and project_id = p_project)
      when 'inspection' then exists (select 1 from public.inspections where id = p_entity and project_id = p_project)
      when 'task' then exists (select 1 from public.schedule_tasks where id = p_entity and project_id = p_project and deleted_at is null)
      when 'element' then exists (select 1 from public.elements where id = p_entity and project_id = p_project and deleted_at is null)
      else false end;
  if not v_found then raise exception 'The linked % is not in this project', p_type; end if;
end $$;
revoke execute on function app.drawing_pin_check_entity(uuid, text, uuid) from public;

-- Copy the live pins of the previous revision onto a new one (positions to be confirmed).
create or replace function app.drawing_pins_carry_forward() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_prev uuid;
begin
  select id into v_prev from public.document_revisions
   where document_id = new.document_id and id <> new.id
   order by created_at desc, rev desc limit 1;
  if v_prev is null then return null; end if;
  insert into public.drawing_pins (id, origin_id, project_id, document_id, revision_id, page, x, y, entity_type, entity_id, note,
                                   needs_check, carried_from, created_by)
  select gen_random_uuid(), p.origin_id, p.project_id, p.document_id, new.id, p.page, p.x, p.y, p.entity_type, p.entity_id, p.note,
         true, p.id, p.created_by
    from public.drawing_pins p
   where p.revision_id = v_prev and p.deleted_at is null
  on conflict do nothing;
  return null;
end $$;
revoke execute on function app.drawing_pins_carry_forward() from public;
drop trigger if exists carry_pins on public.document_revisions;
create trigger carry_pins after insert on public.document_revisions for each row execute function app.drawing_pins_carry_forward();

-- ---------------------------------------------------------------------------
-- RPCs
-- ---------------------------------------------------------------------------
-- New pin: {id, revision_id, page?, x, y, entity_type?, entity_id?, note?, new_snag?: {id?, number, title, severity?, ...}}
-- Existing pin (same id): move / re-note / confirm position: {id, x, y, page?, note?}
create or replace function public.save_drawing_pin(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid());
  pin public.drawing_pins; r public.document_revisions;
  v_x numeric := (p ->> 'x')::numeric; v_y numeric := (p ->> 'y')::numeric; v_page int := coalesce((p ->> 'page')::int, 1);
  v_type text; v_entity uuid; v_snag jsonb := p -> 'new_snag'; v_doc text;
begin
  if v_seen is not null then return v_seen; end if;
  select * into pin from public.drawing_pins where id = v_id for update;
  if found then
    select * into r from public.document_revisions where id = pin.revision_id;
  else
    select * into r from public.document_revisions where id = (p ->> 'revision_id')::uuid;
    if not found then raise exception 'Drawing revision not found'; end if;
  end if;
  perform app.require_member(r.project_id);
  perform app.require_role_txt('site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  if r.superseded_at is not null then
    raise exception 'Revision % is superseded — pin on the current revision', r.rev;
  end if;
  if v_x is null or v_y is null or v_x < 0 or v_x > 1 or v_y < 0 or v_y > 1 then raise exception 'Put the pin on the sheet'; end if;
  if v_page < 1 then raise exception 'Page must be 1 or more'; end if;
  if pin.id is not null then
    if pin.deleted_at is not null then raise exception 'This pin was removed'; end if;
    if pin.created_by <> auth.uid() and not app.has_role_txt('office_engineer', 'coordinator', 'manager', 'admin') then
      raise exception 'Only the person who placed the pin or the office can move it' using errcode = '42501';
    end if;
    update public.drawing_pins set x = v_x, y = v_y, page = v_page, needs_check = false,
      note = case when p ? 'note' then nullif(trim(p ->> 'note'), '') else note end
    where id = v_id;
  else
    v_type := coalesce(nullif(p ->> 'entity_type', ''), 'note');
    v_entity := nullif(p ->> 'entity_id', '')::uuid;
    if v_snag is not null then
      select doc_no into v_doc from public.project_documents where id = r.document_id;
      v_type := 'snag';
      v_snag := v_snag || jsonb_build_object('id', coalesce(nullif(v_snag ->> 'id', ''), gen_random_uuid()::text), 'source_type', 'walk',
        'location_text', coalesce(nullif(v_snag ->> 'location_text', ''), v_doc || ' rev ' || r.rev));
      v_entity := app.create_snag(v_snag, r.project_id);
    end if;
    perform app.drawing_pin_check_entity(r.project_id, v_type, v_entity);
    if v_entity is not null and exists (select 1 from public.drawing_pins where revision_id = r.id and entity_type = v_type
                                          and entity_id = v_entity and deleted_at is null) then
      raise exception 'This % is already pinned on this sheet — move that pin instead', v_type;
    end if;
    if v_type = 'note' and nullif(trim(p ->> 'note'), '') is null then raise exception 'Write what the pin is about'; end if;
    insert into public.drawing_pins (id, origin_id, project_id, document_id, revision_id, page, x, y, entity_type, entity_id, note, created_by)
    values (v_id, v_id, r.project_id, r.document_id, r.id, v_page, v_x, v_y, v_type, v_entity, nullif(trim(p ->> 'note'), ''), auth.uid());
  end if;
  select * into pin from public.drawing_pins where id = v_id;
  return app.op_done(p, 'save_drawing_pin', jsonb_build_object('ok', true, 'id', pin.id, 'origin_id', pin.origin_id,
    'entity_type', pin.entity_type, 'entity_id', pin.entity_id));
end $$;

-- {id}
create or replace function public.delete_drawing_pin(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); pin public.drawing_pins; r public.document_revisions;
begin
  if v_seen is not null then return v_seen; end if;
  select * into pin from public.drawing_pins where id = (p ->> 'id')::uuid for update;
  if not found or pin.deleted_at is not null then raise exception 'Pin not found'; end if;
  perform app.require_member(pin.project_id);
  perform app.require_role_txt('site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  select * into r from public.document_revisions where id = pin.revision_id;
  if r.superseded_at is not null then raise exception 'Revision % is superseded and read-only', r.rev; end if;
  if pin.created_by <> auth.uid() and not app.has_role_txt('office_engineer', 'coordinator', 'manager', 'admin') then
    raise exception 'Only the person who placed the pin or the office can remove it' using errcode = '42501';
  end if;
  update public.drawing_pins set deleted_at = now(), deleted_by = auth.uid() where id = pin.id;
  return app.op_done(p, 'delete_drawing_pin', jsonb_build_object('ok', true, 'id', pin.id));
end $$;

-- ---------------------------------------------------------------------------
-- Pins with the linked record's label and status. security_invoker: the reader's own RLS applies to the joins.
-- ---------------------------------------------------------------------------
create or replace view public.v_drawing_pins with (security_invoker = true) as
select p.id, p.origin_id, p.project_id, p.document_id, p.revision_id, p.page, p.x, p.y, p.entity_type, p.entity_id, p.note,
       p.needs_check, p.carried_from, p.created_by, p.created_at, p.updated_at,
       case p.entity_type
         when 'snag' then s.number || ' · ' || s.title
         when 'rfi' then f.number || ' · ' || f.subject
         when 'inspection' then i.number
         when 'task' then t.name
         when 'element' then e.code
         else p.note
       end as label,
       case p.entity_type
         when 'snag' then s.status
         when 'rfi' then f.status
         when 'inspection' then coalesce(i.result, i.status)
         when 'task' then case when coalesce(t.pct_complete, 0) >= 100 then 'complete' when coalesce(t.pct_complete, 0) > 0 then 'in_progress' else 'not_started' end
         when 'element' then e.status
         else 'note'
       end as status,
       case p.entity_type
         when 'snag' then s.status not in ('closed', 'cancelled')
         when 'rfi' then f.status in ('open', 'answered')
         when 'inspection' then i.status = 'requested' or i.result in ('fail', 'conditional')
         when 'task' then coalesce(t.pct_complete, 0) < 100
         when 'element' then e.status <> 'completed'
         else true
       end as is_open,
       case p.entity_type when 'snag' then s.severity end as severity
from public.drawing_pins p
left join public.snags s on p.entity_type = 'snag' and s.id = p.entity_id
left join public.rfis f on p.entity_type = 'rfi' and f.id = p.entity_id
left join public.inspections i on p.entity_type = 'inspection' and i.id = p.entity_id
left join public.schedule_tasks t on p.entity_type = 'task' and t.id = p.entity_id
left join public.elements e on p.entity_type = 'element' and e.id = p.entity_id
where p.deleted_at is null;
grant select on public.v_drawing_pins to authenticated;

-- =============================================================================
-- Drawings & schedule control (M06 + M12), 31 Dec. Safe to run again.
--
--   drawing_links              explicit drawing ↔ task / element / location links (besides elements.drawing_ref
--                              and pins on the sheet)
--   drawing_revision_impacts   what a new revision touches: tasks, elements, open inspections, material requests,
--                              purchase orders, look-ahead items, permits — with the owner who is told
--   drawing_acknowledgements   who on site confirmed they have the current revision
--   superseded-drawing guard   inspections, permits and progress that cite a drawing revision must cite the current
--                              one (project setting superseded_drawing_rule: 'warn' (default) flags it, 'block'
--                              refuses it — and in 'block' mode work on an element whose drawing changed waits until
--                              the person acknowledges the new revision)
--   weekly release gate        each commitment of a look-ahead week is checked (stop-work, open constraints, current
--                              and acknowledged drawing, permits, booked machines, responsible engineer) and only
--                              ready work is released to the site engineer; blocked work stays visible with reasons
--   schedule_versions.source   also accepts 'p6' (Primavera XER import)
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Settings and the P6 source
-- ---------------------------------------------------------------------------
alter table public.project_settings
  add column if not exists superseded_drawing_rule text not null default 'warn';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'project_settings_superseded_drawing_rule_chk') then
    alter table public.project_settings add constraint project_settings_superseded_drawing_rule_chk
      check (superseded_drawing_rule in ('warn','block'));
  end if;
end $$;

do $$
declare c record;
begin
  for c in select conname from pg_constraint where conrelid = 'public.schedule_versions'::regclass and contype = 'c'
             and pg_get_constraintdef(oid) like '%mspdi%' and pg_get_constraintdef(oid) not like '%p6%' loop
    execute format('alter table public.schedule_versions drop constraint %I', c.conname);
  end loop;
  if not exists (select 1 from pg_constraint where conname = 'schedule_versions_source_chk') then
    alter table public.schedule_versions add constraint schedule_versions_source_chk check (source in ('mspdi','excel','manual','p6'));
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table if not exists public.drawing_links (
  id           uuid primary key default gen_random_uuid(),
  project_id   uuid not null references public.projects (id),
  document_id  uuid not null references public.project_documents (id) on delete cascade,
  task_id      uuid references public.schedule_tasks (id),
  element_id   uuid references public.elements (id),
  block_id     uuid references public.blocks (id),
  level_id     uuid references public.levels (id),
  zone_id      uuid references public.zones (id),
  created_by   uuid references public.profiles (id) default auth.uid(),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check (num_nonnulls(task_id, element_id, block_id, level_id, zone_id) >= 1)
);
create unique index if not exists drawing_links_uq on public.drawing_links
  (document_id, coalesce(task_id, '00000000-0000-0000-0000-000000000000'::uuid), coalesce(element_id, '00000000-0000-0000-0000-000000000000'::uuid),
   coalesce(block_id, '00000000-0000-0000-0000-000000000000'::uuid), coalesce(level_id, '00000000-0000-0000-0000-000000000000'::uuid),
   coalesce(zone_id, '00000000-0000-0000-0000-000000000000'::uuid));
create index if not exists drawing_links_task_idx on public.drawing_links (task_id) where task_id is not null;
create index if not exists drawing_links_element_idx on public.drawing_links (element_id) where element_id is not null;

create table if not exists public.drawing_revision_impacts (
  id           uuid primary key default gen_random_uuid(),
  project_id   uuid not null references public.projects (id),
  revision_id  uuid not null references public.document_revisions (id) on delete cascade,
  document_id  uuid not null references public.project_documents (id) on delete cascade,
  entity_type  text not null check (entity_type in ('task','element','inspection','material_request','purchase_order','lookahead_item','permit')),
  entity_id    uuid not null,
  label        text not null,
  via          text not null default 'link',            -- link / drawing_ref / pin / location / derived
  owner_id     uuid references public.profiles (id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (revision_id, entity_type, entity_id)
);
create index if not exists drawing_revision_impacts_rev_idx on public.drawing_revision_impacts (revision_id);
create index if not exists drawing_revision_impacts_entity_idx on public.drawing_revision_impacts (entity_type, entity_id);

create table if not exists public.drawing_acknowledgements (
  id           uuid primary key default gen_random_uuid(),
  project_id   uuid not null references public.projects (id),
  revision_id  uuid not null references public.document_revisions (id) on delete cascade,
  user_id      uuid not null references public.profiles (id),
  acked_at     timestamptz not null default now(),
  note         text,
  device_id    uuid,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (revision_id, user_id)
);

alter table public.drawing_links enable row level security;
alter table public.drawing_revision_impacts enable row level security;
alter table public.drawing_acknowledgements enable row level security;
revoke insert, update, delete on public.drawing_links, public.drawing_revision_impacts, public.drawing_acknowledgements from anon, authenticated;
grant select on public.drawing_links, public.drawing_revision_impacts, public.drawing_acknowledgements to authenticated;

-- Internal project staff only (no client, architect, consultant or supervisor accounts): the impact list names
-- orders and requests.
drop policy if exists drawing_links_read on public.drawing_links;
create policy drawing_links_read on public.drawing_links for select to authenticated
  using (app.is_member(project_id) and not app.is_external() and not app.has_role_txt('client'));
drop policy if exists drawing_revision_impacts_read on public.drawing_revision_impacts;
create policy drawing_revision_impacts_read on public.drawing_revision_impacts for select to authenticated
  using (app.is_member(project_id) and not app.is_external() and not app.has_role_txt('client'));
drop policy if exists drawing_acknowledgements_read on public.drawing_acknowledgements;
create policy drawing_acknowledgements_read on public.drawing_acknowledgements for select to authenticated
  using (app.is_member(project_id) and not app.is_external() and not app.has_role_txt('client'));

-- Citations of a drawing revision on site records.
alter table public.inspections      add column if not exists drawing_revision_id uuid references public.document_revisions (id);
alter table public.work_permits     add column if not exists drawing_revision_id uuid references public.document_revisions (id);
alter table public.progress_updates add column if not exists drawing_revision_id uuid references public.document_revisions (id);
alter table public.task_progress    add column if not exists drawing_revision_id uuid references public.document_revisions (id);
alter table public.inspections      add column if not exists drawing_superseded boolean not null default false;
alter table public.work_permits     add column if not exists drawing_superseded boolean not null default false;
alter table public.progress_updates add column if not exists drawing_superseded boolean not null default false;
alter table public.task_progress    add column if not exists drawing_superseded boolean not null default false;

-- Release gate on weekly commitments.
alter table public.weekly_commitments
  add column if not exists release_status text not null default 'draft',
  add column if not exists released_at timestamptz,
  add column if not exists released_by uuid references public.profiles (id),
  add column if not exists release_blockers jsonb not null default '[]'::jsonb,
  add column if not exists release_checked_at timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'weekly_commitments_release_status_chk') then
    alter table public.weekly_commitments add constraint weekly_commitments_release_status_chk
      check (release_status in ('draft','released','blocked'));
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Which drawings govern an element / a task
-- ---------------------------------------------------------------------------
-- Documents linked to an element: explicit link, its location, or its drawing reference text (e.g. "S-101, S-102").
create or replace function app.element_drawings(p_element uuid) returns setof uuid
language sql stable security definer set search_path = public as $$
  select distinct d.id
  from public.elements e
  join public.project_documents d on d.project_id = e.project_id and d.deleted_at is null and d.doc_type = 'drawing'
  where e.id = p_element and (
       exists (select 1 from public.drawing_links l where l.document_id = d.id and (
                 l.element_id = e.id
              or (l.element_id is null and l.task_id is null and (l.zone_id = e.zone_id or (l.zone_id is null and
                   (l.level_id = e.level_id or (l.level_id is null and l.block_id = e.block_id)))))))
    or (e.drawing_ref is not null and upper(d.doc_no) = any (
          select upper(trim(x)) from regexp_split_to_table(e.drawing_ref, '[,;/ ]+') x where trim(x) <> '')))
$$;
revoke execute on function app.element_drawings(uuid) from public;

create or replace function app.task_drawings(p_task uuid) returns setof uuid
language sql stable security definer set search_path = public as $$
  select l.document_id from public.drawing_links l where l.task_id = p_task
  union
  select app.element_drawings(tel.element_id) from public.task_element_links tel where tel.task_id = p_task and tel.deleted_at is null
$$;
revoke execute on function app.task_drawings(uuid) from public;

create or replace function app.current_revision(p_document uuid) returns public.document_revisions
language sql stable security definer set search_path = public as $$
  select r.* from public.document_revisions r where r.document_id = p_document and r.superseded_at is null
  order by r.created_at desc limit 1
$$;
revoke execute on function app.current_revision(uuid) from public;

-- ---------------------------------------------------------------------------
-- Impact of a revision
-- ---------------------------------------------------------------------------
create or replace function app.drawing_impact_compute(p_revision uuid) returns int
language plpgsql security definer set search_path = public as $$
declare r public.document_revisions; d public.project_documents; v_prev uuid; v_n int;
begin
  select * into r from public.document_revisions where id = p_revision;
  if not found then return 0; end if;
  select * into d from public.project_documents where id = r.document_id;
  select id into v_prev from public.document_revisions
    where document_id = r.document_id and id <> r.id and created_at <= r.created_at order by created_at desc limit 1;
  delete from public.drawing_revision_impacts where revision_id = r.id;

  -- Elements: explicit link / location / drawing reference, plus element pins on the previous revision.
  insert into public.drawing_revision_impacts (project_id, revision_id, document_id, entity_type, entity_id, label, via)
  select r.project_id, r.id, d.id, 'element', e.id, e.code || ' (' || e.element_type || ')',
         case when exists (select 1 from public.drawing_links l where l.document_id = d.id and l.element_id = e.id) then 'link'
              when e.drawing_ref is not null and upper(e.drawing_ref) like '%' || upper(d.doc_no) || '%' then 'drawing_ref'
              else 'location' end
  from public.elements e
  where e.project_id = r.project_id and e.deleted_at is null and d.id in (select app.element_drawings(e.id))
  on conflict (revision_id, entity_type, entity_id) do nothing;
  if v_prev is not null and to_regclass('public.drawing_pins') is not null then
    insert into public.drawing_revision_impacts (project_id, revision_id, document_id, entity_type, entity_id, label, via)
    select r.project_id, r.id, d.id, 'element', e.id, e.code || ' (' || e.element_type || ')', 'pin'
    from public.drawing_pins pn join public.elements e on e.id = pn.entity_id
    where pn.revision_id = v_prev and pn.entity_type = 'element'
    on conflict (revision_id, entity_type, entity_id) do nothing;
  end if;

  -- Tasks: explicit link, task pins, and tasks of the affected elements.
  insert into public.drawing_revision_impacts (project_id, revision_id, document_id, entity_type, entity_id, label, via, owner_id)
  select r.project_id, r.id, d.id, 'task', t.id, coalesce(t.wbs || ' ', '') || t.name, x.via,
         (select li.responsible_id from public.lookahead_items li join public.lookahead_plans lp on lp.id = li.plan_id
           where li.schedule_task_id = t.id and li.status = 'active' and lp.status <> 'closed' and li.responsible_id is not null
           order by lp.period_start desc limit 1)
  from (
    select l.task_id as id, 'link' as via from public.drawing_links l where l.document_id = d.id and l.task_id is not null
    union
    select tel.task_id, 'derived' from public.task_element_links tel
      join public.drawing_revision_impacts i on i.revision_id = r.id and i.entity_type = 'element' and i.entity_id = tel.element_id
      where tel.deleted_at is null
    union
    select pn.entity_id, 'pin' from public.drawing_pins pn where v_prev is not null and pn.revision_id = v_prev and pn.entity_type = 'task'
  ) x join public.schedule_tasks t on t.id = x.id and not t.is_summary
  on conflict (revision_id, entity_type, entity_id) do nothing;

  -- Open inspections on the affected elements.
  insert into public.drawing_revision_impacts (project_id, revision_id, document_id, entity_type, entity_id, label, via, owner_id)
  select r.project_id, r.id, d.id, 'inspection', ins.id, ins.number || ' — ' || e.code, 'derived', ins.requested_by
  from public.inspections ins join public.elements e on e.id = ins.element_id
  join public.drawing_revision_impacts i on i.revision_id = r.id and i.entity_type = 'element' and i.entity_id = ins.element_id
  where ins.status = 'requested'
  on conflict (revision_id, entity_type, entity_id) do nothing;

  -- Look-ahead items of the affected tasks (open plans).
  insert into public.drawing_revision_impacts (project_id, revision_id, document_id, entity_type, entity_id, label, via, owner_id)
  select r.project_id, r.id, d.id, 'lookahead_item', li.id, li.name || ' · ' || lp.period_label, 'derived', li.responsible_id
  from public.lookahead_items li join public.lookahead_plans lp on lp.id = li.plan_id
  join public.drawing_revision_impacts i on i.revision_id = r.id and i.entity_type = 'task' and i.entity_id = li.schedule_task_id
  where li.status = 'active' and lp.status <> 'closed'
  on conflict (revision_id, entity_type, entity_id) do nothing;

  -- Open material requests for the affected work (look-ahead lines or BoQ items of the affected tasks).
  insert into public.drawing_revision_impacts (project_id, revision_id, document_id, entity_type, entity_id, label, via, owner_id)
  select distinct on (mr.id) r.project_id, r.id, d.id, 'material_request', mr.id, mr.number, 'derived', mr.requested_by
  from public.material_requests mr join public.mr_lines ml on ml.mr_id = mr.id and ml.deleted_at is null
  where mr.project_id = r.project_id and mr.status::text in ('draft','submitted','reviewed','returned','approved','sourced','ordered','partially_issued')
    and (exists (select 1 from public.drawing_revision_impacts i where i.revision_id = r.id and i.entity_type = 'lookahead_item' and i.entity_id = ml.lookahead_item_id)
      or exists (select 1 from public.task_boq_links tb join public.drawing_revision_impacts i on i.revision_id = r.id and i.entity_type = 'task' and i.entity_id = tb.task_id
                 where tb.boq_item_id = ml.boq_item_id))
  on conflict (revision_id, entity_type, entity_id) do nothing;

  -- Purchase orders still open for those requests.
  insert into public.drawing_revision_impacts (project_id, revision_id, document_id, entity_type, entity_id, label, via, owner_id)
  select distinct on (po.id) r.project_id, r.id, d.id, 'purchase_order', po.id, po.number, 'derived', po.created_by
  from public.purchase_orders po join public.po_lines pl on pl.po_id = po.id
  join public.mr_lines ml on ml.id = pl.mr_line_id
  join public.drawing_revision_impacts i on i.revision_id = r.id and i.entity_type = 'material_request' and i.entity_id = ml.mr_id
  where po.status in ('draft','submitted','approved','sent','partially_received')
  on conflict (revision_id, entity_type, entity_id) do nothing;

  -- Permits requested or live on the affected elements.
  insert into public.drawing_revision_impacts (project_id, revision_id, document_id, entity_type, entity_id, label, via, owner_id)
  select r.project_id, r.id, d.id, 'permit', wp.id, wp.number || ' — ' || left(wp.description, 60), 'derived', wp.requested_by
  from public.work_permits wp
  join public.drawing_revision_impacts i on i.revision_id = r.id and i.entity_type = 'element' and i.entity_id = wp.element_id
  where wp.status in ('requested','approved') and wp.valid_to > now()
  on conflict (revision_id, entity_type, entity_id) do nothing;

  select count(*) into v_n from public.drawing_revision_impacts where revision_id = r.id;
  return v_n;
end $$;
revoke execute on function app.drawing_impact_compute(uuid) from public;

-- A new revision of an existing drawing: work out the impact and tell the owners.
create or replace function app.trg_drawing_revision_impact() returns trigger
language plpgsql security definer set search_path = public as $$
declare d public.project_documents; v_n int; o record; v_body text;
begin
  if not exists (select 1 from public.document_revisions where document_id = new.document_id and id <> new.id) then return new; end if;
  select * into d from public.project_documents where id = new.document_id;
  if d.doc_type <> 'drawing' then return new; end if;
  v_n := app.drawing_impact_compute(new.id);
  if v_n = 0 then return new; end if;
  select string_agg(n || ' ' || t, ', ') into v_body from (
    select count(*) n, case entity_type when 'task' then 'task(s)' when 'element' then 'element(s)' when 'inspection' then 'open inspection(s)'
             when 'material_request' then 'material request(s)' when 'purchase_order' then 'order(s)' when 'lookahead_item' then 'look-ahead item(s)'
             else 'permit(s)' end t
    from public.drawing_revision_impacts where revision_id = new.id group by entity_type order by entity_type) s;
  for o in select distinct owner_id from public.drawing_revision_impacts where revision_id = new.id and owner_id is not null loop
    perform app.notify_user(o.owner_id, new.project_id, d.doc_no || ' rev ' || new.rev || ' changes your work',
      'Affects ' || v_body || '. Open the drawing to see what changed and acknowledge it.', 'document_revision', new.id);
  end loop;
  return new;
end $$;
drop trigger if exists drawing_revision_impact on public.document_revisions;
create trigger drawing_revision_impact after insert on public.document_revisions
  for each row execute function app.trg_drawing_revision_impact();

-- ---------------------------------------------------------------------------
-- RPCs: links, impact, acknowledgement
-- ---------------------------------------------------------------------------
-- {op_id, id?, project_id, document_id, task_id?, element_id?, block_id?, level_id?, zone_id?}  /  {op_id, id, remove: true}
create or replace function public.save_drawing_link(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid()); l public.drawing_links; v_project uuid; d public.project_documents;
begin
  if v_seen is not null then return v_seen; end if;
  if coalesce((p ->> 'remove')::boolean, false) then
    select * into l from public.drawing_links where id = v_id;
    if not found then raise exception 'Link not found'; end if;
    perform app.ca_guard(l.project_id, 'office_engineer', 'coordinator', 'manager', 'admin');
    delete from public.drawing_links where id = v_id;
    return app.op_done(p, 'save_drawing_link', jsonb_build_object('ok', true, 'removed', v_id));
  end if;
  select * into d from public.project_documents where id = (p ->> 'document_id')::uuid and deleted_at is null;
  if not found then raise exception 'Drawing not found'; end if;
  v_project := d.project_id;
  if (p ->> 'project_id') is not null and (p ->> 'project_id')::uuid <> v_project then raise exception 'Drawing belongs to another project'; end if;
  perform app.ca_guard(v_project, 'office_engineer', 'coordinator', 'manager', 'admin');
  if num_nonnulls(nullif(p ->> 'task_id', ''), nullif(p ->> 'element_id', ''), nullif(p ->> 'block_id', ''), nullif(p ->> 'level_id', ''), nullif(p ->> 'zone_id', '')) = 0 then
    raise exception 'Choose a task, an element or a location to link the drawing to';
  end if;
  if nullif(p ->> 'task_id', '') is not null and not exists (select 1 from public.schedule_tasks where id = (p ->> 'task_id')::uuid and project_id = v_project) then
    raise exception 'Task not found in this project'; end if;
  if nullif(p ->> 'element_id', '') is not null and not exists (select 1 from public.elements where id = (p ->> 'element_id')::uuid and project_id = v_project) then
    raise exception 'Element not found in this project'; end if;
  if nullif(p ->> 'block_id', '') is not null and not exists (select 1 from public.blocks where id = (p ->> 'block_id')::uuid and project_id = v_project) then
    raise exception 'Block not found in this project'; end if;
  insert into public.drawing_links (id, project_id, document_id, task_id, element_id, block_id, level_id, zone_id)
  values (v_id, v_project, d.id, nullif(p ->> 'task_id', '')::uuid, nullif(p ->> 'element_id', '')::uuid,
          nullif(p ->> 'block_id', '')::uuid, nullif(p ->> 'level_id', '')::uuid, nullif(p ->> 'zone_id', '')::uuid)
  on conflict do nothing;
  return app.op_done(p, 'save_drawing_link', jsonb_build_object('ok', true, 'id', v_id));
end $$;

-- Impact list, links and acknowledgement state of one revision.
create or replace function public.get_drawing_impact(p_revision uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r public.document_revisions; d public.project_documents; v_site jsonb;
begin
  select * into r from public.document_revisions where id = p_revision;
  if not found then raise exception 'Revision not found'; end if;
  perform app.require_member(r.project_id);
  if app.is_external() or app.has_role_txt('client') then raise exception 'Not available for your account' using errcode = '42501'; end if;
  select * into d from public.project_documents where id = r.document_id;
  -- Site people who should acknowledge: owners in the impact list + site engineers on the project.
  select coalesce(jsonb_agg(jsonb_build_object('user_id', u.id, 'name', u.full_name, 'role', u.role,
           'acked_at', a.acked_at) order by (a.acked_at is null) desc, u.full_name), '[]'::jsonb)
    into v_site
  from public.profiles u
  left join public.drawing_acknowledgements a on a.revision_id = r.id and a.user_id = u.id
  where u.is_active and (u.id in (select owner_id from public.drawing_revision_impacts where revision_id = r.id)
     or (u.role::text = 'site_engineer' and exists (select 1 from public.project_members m where m.project_id = r.project_id and m.user_id = u.id)));
  return jsonb_build_object(
    'revision_id', r.id, 'document_id', d.id, 'doc_no', d.doc_no, 'rev', r.rev, 'current', r.superseded_at is null,
    'previous_rev', (select pr.rev from public.document_revisions pr where pr.document_id = d.id and pr.id <> r.id and pr.created_at <= r.created_at order by pr.created_at desc limit 1),
    'impacts', coalesce((select jsonb_agg(jsonb_build_object('entity_type', i.entity_type, 'entity_id', i.entity_id, 'label', i.label, 'via', i.via,
                 'owner_id', i.owner_id, 'owner_name', o.full_name) order by i.entity_type, i.label)
               from public.drawing_revision_impacts i left join public.profiles o on o.id = i.owner_id where i.revision_id = r.id), '[]'::jsonb),
    'links', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'task_id', l.task_id, 'element_id', l.element_id, 'block_id', l.block_id,
                 'level_id', l.level_id, 'zone_id', l.zone_id,
                 'label', coalesce((select coalesce(t.wbs || ' ', '') || t.name from public.schedule_tasks t where t.id = l.task_id),
                                   (select e.code from public.elements e where e.id = l.element_id),
                                   concat_ws(' / ', (select b.name from public.blocks b where b.id = l.block_id),
                                             (select lv.name from public.levels lv where lv.id = l.level_id),
                                             (select z.name from public.zones z where z.id = l.zone_id)))) order by l.created_at)
               from public.drawing_links l where l.document_id = d.id), '[]'::jsonb),
    'acknowledgements', v_site,
    'my_ack', (select a.acked_at from public.drawing_acknowledgements a where a.revision_id = r.id and a.user_id = auth.uid()));
end $$;

-- Recalculate (after links were added). Office roles.
create or replace function public.refresh_drawing_impact(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r public.document_revisions; v_n int;
begin
  select * into r from public.document_revisions where id = (p ->> 'revision_id')::uuid;
  if not found then raise exception 'Revision not found'; end if;
  perform app.ca_guard(r.project_id, 'office_engineer', 'coordinator', 'manager', 'admin');
  v_n := app.drawing_impact_compute(r.id);
  return jsonb_build_object('ok', true, 'impacts', v_n);
end $$;

-- {op_id, revision_id, note?}  — "I have the current revision on site."
create or replace function public.acknowledge_drawing(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); r public.document_revisions; d public.project_documents;
begin
  if v_seen is not null then return v_seen; end if;
  select * into r from public.document_revisions where id = (p ->> 'revision_id')::uuid;
  if not found then raise exception 'Revision not found'; end if;
  perform app.require_member(r.project_id);
  if app.is_external() or app.has_role_txt('client') then raise exception 'Not available for your account' using errcode = '42501'; end if;
  select * into d from public.project_documents where id = r.document_id;
  if r.superseded_at is not null then
    raise exception '% rev % is superseded — acknowledge rev % instead', d.doc_no, r.rev, coalesce(d.current_rev, 'the current revision');
  end if;
  insert into public.drawing_acknowledgements (project_id, revision_id, user_id, note, device_id)
  values (r.project_id, r.id, auth.uid(), nullif(trim(p ->> 'note'), ''), app.device_id())
  on conflict (revision_id, user_id) do update set acked_at = now(), note = coalesce(excluded.note, public.drawing_acknowledgements.note);
  return app.op_done(p, 'acknowledge_drawing', jsonb_build_object('ok', true, 'revision_id', r.id, 'doc_no', d.doc_no, 'rev', r.rev));
end $$;

-- Drawings I still need to acknowledge (current revisions that replaced an earlier one and touch my work, or any
-- current revision for a site engineer). For My day and the phone.
create or replace function public.my_drawings_to_acknowledge(p_project uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform app.require_member(p_project);
  if app.is_external() or app.has_role_txt('client') then return '[]'::jsonb; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('revision_id', r.id, 'document_id', d.id, 'doc_no', d.doc_no, 'title', d.title, 'rev', r.rev,
             'received_on', r.received_on,
             'impacts', (select count(*) from public.drawing_revision_impacts i where i.revision_id = r.id and i.owner_id = auth.uid()))
           order by r.received_on desc)
    from public.document_revisions r join public.project_documents d on d.id = r.document_id
    where r.project_id = p_project and r.superseded_at is null and d.deleted_at is null and d.doc_type = 'drawing'
      and r.status in ('for_construction','as_built')
      and exists (select 1 from public.document_revisions pr where pr.document_id = d.id and pr.id <> r.id)
      and not exists (select 1 from public.drawing_acknowledgements a where a.revision_id = r.id and a.user_id = auth.uid())
      and (exists (select 1 from public.drawing_revision_impacts i where i.revision_id = r.id and i.owner_id = auth.uid())
           or app.has_role_txt('site_engineer'))), '[]'::jsonb);
end $$;

-- ---------------------------------------------------------------------------
-- Superseded-drawing guard
-- ---------------------------------------------------------------------------
create or replace function app.drawing_rule(p_project uuid) returns text
language sql stable security definer set search_path = public as $$
  select coalesce((select superseded_drawing_rule from public.project_settings where project_id = p_project), 'warn')
$$;
revoke execute on function app.drawing_rule(uuid) from public;

-- In block mode: a drawing of this element was reissued and the person has not acknowledged the new revision.
create or replace function app.unacked_drawing(p_project uuid, p_element uuid, p_task uuid) returns text
language sql stable security definer set search_path = public as $$
  select d.doc_no || ' rev ' || r.rev
  from public.project_documents d
  join public.document_revisions r on r.document_id = d.id and r.superseded_at is null
  where d.project_id = p_project and d.deleted_at is null and d.doc_type = 'drawing'
    and d.id in (select app.element_drawings(p_element) where p_element is not null
                 union select app.task_drawings(p_task) where p_task is not null)
    and exists (select 1 from public.document_revisions pr where pr.document_id = d.id and pr.id <> r.id)
    and auth.uid() is not null
    and not exists (select 1 from public.drawing_acknowledgements a where a.revision_id = r.id and a.user_id = auth.uid())
  order by r.received_on desc limit 1
$$;
revoke execute on function app.unacked_drawing(uuid, uuid, uuid) from public;

create or replace function app.superseded_drawing_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare r public.document_revisions; d public.project_documents; v_rule text; v_what text; v_unacked text; v_element uuid; v_task uuid;
begin
  v_what := case tg_table_name when 'inspections' then 'an inspection' when 'work_permits' then 'a permit to work'
                               else 'progress' end;
  if tg_table_name = 'task_progress' then
    if new.source = 'import' then return new; end if;
  end if;
  v_rule := app.drawing_rule(new.project_id);
  if new.drawing_revision_id is not null then
    select * into r from public.document_revisions where id = new.drawing_revision_id;
    if not found or r.project_id <> new.project_id then raise exception 'The cited drawing revision is not in this project'; end if;
    if r.superseded_at is not null then
      select * into d from public.project_documents where id = r.document_id;
      if v_rule = 'block' then
        raise exception '% rev % is superseded by rev % — % must refer to the current drawing', d.doc_no, r.rev, coalesce(d.current_rev, '?'), v_what;
      end if;
      new.drawing_superseded := true;
    else
      new.drawing_superseded := false;
    end if;
  end if;
  if v_rule = 'block' and tg_op = 'INSERT' then
    case tg_table_name
      when 'inspections' then v_element := new.element_id;
      when 'work_permits' then v_element := new.element_id;
      when 'progress_updates' then v_element := new.element_id;
      when 'task_progress' then v_task := new.task_id;
      else null;
    end case;
    v_unacked := app.unacked_drawing(new.project_id, v_element, v_task);
    if v_unacked is not null then
      raise exception 'Drawing % was reissued — acknowledge it (Drawings › Acknowledge) before recording %', v_unacked, v_what;
    end if;
  end if;
  return new;
end $$;

drop trigger if exists superseded_drawing_guard on public.inspections;
create trigger superseded_drawing_guard before insert or update of drawing_revision_id on public.inspections
  for each row execute function app.superseded_drawing_guard();
drop trigger if exists superseded_drawing_guard on public.work_permits;
create trigger superseded_drawing_guard before insert or update of drawing_revision_id on public.work_permits
  for each row execute function app.superseded_drawing_guard();
drop trigger if exists superseded_drawing_guard on public.progress_updates;
create trigger superseded_drawing_guard before insert or update of drawing_revision_id on public.progress_updates
  for each row execute function app.superseded_drawing_guard();
drop trigger if exists superseded_drawing_guard on public.task_progress;
create trigger superseded_drawing_guard before insert or update of drawing_revision_id on public.task_progress
  for each row execute function app.superseded_drawing_guard();

-- Cite the drawing a record was built / inspected from. {op_id, entity_type: inspection|permit|progress, entity_id, revision_id}
create or replace function public.cite_drawing(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_type text := p ->> 'entity_type'; v_id uuid := (p ->> 'entity_id')::uuid;
        v_rev uuid := nullif(p ->> 'revision_id', '')::uuid; v_project uuid; v_flag boolean;
begin
  if v_seen is not null then return v_seen; end if;
  case v_type
    when 'inspection' then select project_id into v_project from public.inspections where id = v_id;
    when 'permit' then select project_id into v_project from public.work_permits where id = v_id;
    when 'progress' then select project_id into v_project from public.progress_updates where id = v_id;
    else raise exception 'Unknown record type %', v_type;
  end case;
  if v_project is null then raise exception 'Record not found'; end if;
  perform app.require_member(v_project);
  perform app.require_role_txt('site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  case v_type
    when 'inspection' then update public.inspections set drawing_revision_id = v_rev where id = v_id returning drawing_superseded into v_flag;
    when 'permit' then update public.work_permits set drawing_revision_id = v_rev where id = v_id returning drawing_superseded into v_flag;
    else update public.progress_updates set drawing_revision_id = v_rev where id = v_id returning drawing_superseded into v_flag;
  end case;
  return app.op_done(p, 'cite_drawing', jsonb_build_object('ok', true, 'superseded', coalesce(v_flag, false)));
end $$;

-- {op_id, project_id, rule: warn|block}  managers / admins.
create or replace function public.set_drawing_rule(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; v_rule text := p ->> 'rule';
begin
  perform app.require_member(v_project);
  perform app.require_role_txt('manager', 'admin');
  if v_rule not in ('warn','block') then raise exception 'Choose warn or block'; end if;
  insert into public.project_settings (project_id, superseded_drawing_rule) values (v_project, v_rule)
  on conflict (project_id) do update set superseded_drawing_rule = v_rule, updated_at = now();
  return jsonb_build_object('ok', true, 'rule', v_rule);
end $$;

-- ---------------------------------------------------------------------------
-- Weekly release gate
-- ---------------------------------------------------------------------------
-- Reasons a commitment cannot be released for its week: [{check, label}]
create or replace function app.release_blockers(p_commitment uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.weekly_commitments; i public.lookahead_items; w public.lookahead_weeks; v jsonb := '[]'::jsonb;
        v_stop text; x record; v_elements uuid[];
begin
  select * into c from public.weekly_commitments where id = p_commitment;
  if not found then return v; end if;
  select * into i from public.lookahead_items where id = c.item_id;
  select * into w from public.lookahead_weeks where id = c.week_id;
  select coalesce(array_agg(distinct s.el), '{}') into v_elements from (
    select i.element_id as el where i.element_id is not null
    union select tel.element_id from public.task_element_links tel where tel.task_id = i.schedule_task_id and tel.deleted_at is null) s;

  if i.responsible_id is null then
    v := v || jsonb_build_array(jsonb_build_object('check', 'responsible', 'label', 'No site engineer is responsible for this task'));
  end if;

  v_stop := app.active_stop(i.project_id, null, i.schedule_task_id);
  if v_stop is null and i.element_id is not null then v_stop := app.active_stop(i.project_id, i.element_id, null); end if;
  if v_stop is not null then
    v := v || jsonb_build_array(jsonb_build_object('check', 'stop_work', 'label', 'Work stopped: ' || v_stop));
  end if;

  for x in select lc.ctype, lc.description from public.lookahead_constraints lc
           where lc.item_id = i.id and not lc.advisory and lc.status in ('open','in_progress','blocked') order by lc.ctype loop
    v := v || jsonb_build_array(jsonb_build_object('check', x.ctype,
      'label', initcap(replace(x.ctype, '_', ' ')) || ': ' || x.description));
  end loop;

  -- Drawings: current revision must be issued for construction, and a reissued drawing must be acknowledged by the
  -- responsible engineer.
  for x in select d.doc_no, r.id rev_id, r.rev, r.status,
                  exists (select 1 from public.document_revisions pr where pr.document_id = d.id and pr.id <> r.id) reissued
           from public.project_documents d join public.document_revisions r on r.document_id = d.id and r.superseded_at is null
           where d.deleted_at is null and d.doc_type = 'drawing'
             and d.id in (select app.task_drawings(i.schedule_task_id) where i.schedule_task_id is not null
                          union select app.element_drawings(e) from unnest(v_elements) e) loop
    if x.status not in ('for_construction','as_built') then
      v := v || jsonb_build_array(jsonb_build_object('check', 'drawing', 'label', x.doc_no || ' rev ' || x.rev || ' is not issued for construction'));
    elsif x.reissued and i.responsible_id is not null
          and not exists (select 1 from public.drawing_acknowledgements a where a.revision_id = x.rev_id and a.user_id = i.responsible_id) then
      v := v || jsonb_build_array(jsonb_build_object('check', 'drawing', 'label', x.doc_no || ' rev ' || x.rev || ' not yet acknowledged on site'));
    end if;
  end loop;

  -- Permits waiting for approval on the task's elements.
  for x in select wp.number from public.work_permits wp
           where wp.project_id = i.project_id and wp.status = 'requested' and wp.element_id = any (v_elements)
             and wp.valid_from::date <= w.week_end and wp.valid_to::date >= w.week_start loop
    v := v || jsonb_build_array(jsonb_build_object('check', 'permit', 'label', 'Permit ' || x.number || ' is waiting for approval'));
  end loop;

  -- Machines booked for the task that are not available.
  if to_regclass('public.plant_bookings') is not null then
    for x in select pi.code, pi.status from public.plant_bookings b join public.plant_items pi on pi.id = b.plant_id
             where b.task_id = i.schedule_task_id and b.status = 'booked' and b.date_from <= w.week_end and b.date_to >= w.week_start
               and pi.status in ('under_repair','service_hold','off_hire') loop
      v := v || jsonb_build_array(jsonb_build_object('check', 'equipment', 'label', x.code || ' is ' || replace(x.status, '_', ' ')));
    end loop;
  end if;

  -- Open inspections on the task's elements that hold the work.
  for x in select ins.number from public.inspections ins
           where ins.project_id = i.project_id and ins.status = 'requested' and ins.element_id = any (v_elements)
             and coalesce(ins.requested_for::date, w.week_start) <= w.week_end loop
    v := v || jsonb_build_array(jsonb_build_object('check', 'inspection', 'label', 'Inspection ' || x.number || ' is still open'));
  end loop;
  return v;
end $$;
revoke execute on function app.release_blockers(uuid) from public;

-- Preview of a week: every commitment with its blockers. Coordinator, manager, admin, site engineer.
create or replace function public.release_check(p_week uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare w public.lookahead_weeks;
begin
  select * into w from public.lookahead_weeks where id = p_week;
  if not found then raise exception 'Week not found'; end if;
  perform app.require_member(w.project_id);
  perform app.require_role_txt('site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  return jsonb_build_object('week_id', w.id, 'week_no', w.week_no, 'week_start', w.week_start, 'week_end', w.week_end, 'status', w.status,
    'ppc', w.ppc, 'committed_count', w.committed_count, 'completed_count', w.completed_count,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object('commitment_id', c.id, 'description', c.description, 'task', i.name, 'wbs', i.wbs,
               'responsible_id', i.responsible_id, 'responsible_name', pr.full_name, 'target_pct', c.target_pct,
               'release_status', c.release_status, 'released_at', c.released_at, 'outcome', c.outcome,
               'rnc_code', c.rnc_code, 'blockers', app.release_blockers(c.id)) order by i.sort_key nulls last, i.name)
      from public.weekly_commitments c join public.lookahead_items i on i.id = c.item_id
      left join public.profiles pr on pr.id = i.responsible_id
      where c.week_id = w.id and c.kind = 'commitment'), '[]'::jsonb));
end $$;

-- Release the week's ready work to the site. {op_id, week_id, commitment_ids?: uuid[]}
-- Ready commitments → released (the responsible engineer is told); others → blocked with the reasons.
create or replace function public.release_week(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); w public.lookahead_weeks; c record; v_b jsonb; v_rel int := 0; v_blk int := 0;
        v_ids uuid[] := (select array_agg(x::uuid) from jsonb_array_elements_text(coalesce(p -> 'commitment_ids', '[]'::jsonb)) x);
begin
  if v_seen is not null then return v_seen; end if;
  select * into w from public.lookahead_weeks where id = (p ->> 'week_id')::uuid;
  if not found then raise exception 'Week not found'; end if;
  perform app.require_member(w.project_id);
  perform app.require_role_txt('coordinator', 'manager', 'admin');
  if w.status = 'closed' then raise exception 'Week % is closed', w.week_no; end if;
  for c in select wc.id, wc.release_status, wc.description, i.responsible_id from public.weekly_commitments wc
           join public.lookahead_items i on i.id = wc.item_id
           where wc.week_id = w.id and wc.kind = 'commitment' and wc.outcome = 'pending'
             and (v_ids is null or wc.id = any (v_ids)) for update of wc loop
    v_b := app.release_blockers(c.id);
    if jsonb_array_length(v_b) = 0 then
      update public.weekly_commitments set release_status = 'released', released_at = coalesce(released_at, now()),
        released_by = coalesce(released_by, auth.uid()), release_blockers = '[]'::jsonb, release_checked_at = now() where id = c.id;
      if c.release_status <> 'released' then
        v_rel := v_rel + 1;
        perform app.notify_user(c.responsible_id, w.project_id, 'Released for week ' || w.week_no || ': ' || left(c.description, 80),
          'Ready to start ' || to_char(w.week_start, 'DD Mon') || '. It is on your My day list.', 'lookahead_week', w.id);
      end if;
    else
      update public.weekly_commitments set release_status = 'blocked', released_at = null, released_by = null,
        release_blockers = v_b, release_checked_at = now() where id = c.id;
      v_blk := v_blk + 1;
    end if;
  end loop;
  return app.op_done(p, 'release_week', jsonb_build_object('ok', true, 'released', v_rel, 'blocked', v_blk,
    'total_released', (select count(*) from public.weekly_commitments where week_id = w.id and kind = 'commitment' and release_status = 'released')));
end $$;

-- Work released to me (site engineer / foreman view): this week and next.
create or replace function public.my_released_work(p_project uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform app.require_member(p_project);
  return coalesce((
    select jsonb_agg(jsonb_build_object('commitment_id', c.id, 'description', c.description, 'task', i.name, 'wbs', i.wbs,
             'week_id', w.id, 'week_no', w.week_no, 'week_start', w.week_start, 'week_end', w.week_end,
             'target_pct', c.target_pct, 'target_qty', c.target_qty, 'target_uom', c.target_uom, 'outcome', c.outcome,
             'schedule_task_id', i.schedule_task_id) order by w.week_start, i.name)
    from public.weekly_commitments c join public.lookahead_items i on i.id = c.item_id
    join public.lookahead_weeks w on w.id = c.week_id
    where c.project_id = p_project and c.kind = 'commitment' and c.release_status = 'released' and c.outcome = 'pending'
      and w.week_end >= app.la_today() and w.week_start <= app.la_today() + 7
      and (i.responsible_id = auth.uid() or c.committed_by = auth.uid())), '[]'::jsonb);
end $$;

-- PPC history with the reasons for missed work. {weeks: [...], reasons: [{code,label,count}]}
create or replace function public.ppc_history(p_project uuid, p_weeks int default 12) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform app.require_member(p_project);
  perform app.require_role_txt('site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  return jsonb_build_object(
    'weeks', coalesce((select jsonb_agg(x order by x ->> 'week_start') from (
      select jsonb_build_object('week_id', w.id, 'week_no', w.week_no, 'week_start', w.week_start, 'period', pl.period_label,
               'committed', w.committed_count, 'completed', w.completed_count, 'ppc', w.ppc,
               'released', (select count(*) from public.weekly_commitments c where c.week_id = w.id and c.kind = 'commitment' and c.release_status = 'released')) x
      from public.lookahead_weeks w join public.lookahead_plans pl on pl.id = w.plan_id
      where w.project_id = p_project and w.status = 'closed'
      order by w.week_start desc limit greatest(1, least(p_weeks, 52))) s), '[]'::jsonb),
    'reasons', coalesce((select jsonb_agg(jsonb_build_object('code', r.code, 'label', r.label, 'count', n) order by n desc) from (
      select c.rnc_code, count(*) n from public.weekly_commitments c join public.lookahead_weeks w on w.id = c.week_id
      where c.project_id = p_project and c.outcome = 'not_completed' and c.rnc_code is not null
        and w.week_start >= app.la_today() - 7 * greatest(1, least(p_weeks, 52))
      group by c.rnc_code) s join public.rnc_reasons r on r.code = s.rnc_code), '[]'::jsonb));
end $$;

-- ---------------------------------------------------------------------------
-- Grants: signed-in users only
-- ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array['save_drawing_link(jsonb)', 'get_drawing_impact(uuid)', 'refresh_drawing_impact(jsonb)', 'acknowledge_drawing(jsonb)',
                           'my_drawings_to_acknowledge(uuid)', 'cite_drawing(jsonb)', 'set_drawing_rule(jsonb)', 'release_check(uuid)',
                           'release_week(jsonb)', 'my_released_work(uuid)', 'ppc_history(uuid, int)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

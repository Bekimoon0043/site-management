-- =============================================================================
-- Safety (M20 — health, safety and environment), on top of the HSE register in 20261105000030_site_ops.sql:
--
-- * project_safety_officers  Named safety officers per project (no new role): with coordinator / manager / admin they
--                            are the "HSE authority" who may lift a stop, verify actions and see injury details.
-- * stop_work_orders         Stop-work / work-hold: anyone on the project (including consultants and supervisors) can
--                            stop a project, block, level, zone, element or schedule task. It takes effect at once
--                            (A09.3): new progress reports, daily output, material issues and permit approvals on
--                            that scope are refused while it is in force. Anyone may ask for it to be lifted with
--                            what was fixed; only the HSE authority lifts it, with the restart checks recorded.
-- * hse_actions              Corrective-action register (from incidents, observations, safety walks, stop-work or
--                            anything else): owner, due date → done (owner, with evidence) → verified by someone else.
--                            Overdue actions go to the owner's inbox (urgent) and get a daily reminder.
-- * safety_observations      Quick report of an unsafe act / condition or good practice, with photo (2 taps on the
--                            phone). High risk alerts the HSE authority; they close it or turn it into an action.
-- * safety_walks             Site safety walk checklist (ok / issue / n.a. per item); each issue opens an action.
-- * hse_incident_private     Injured person's name, trade, employer and body part are moved out of hse_incidents into
--                            this table, readable only by the HSE authority and the reporter (masked elsewhere,
--                            never synced to phones).
--
-- Worker inductions already live in the workforce register (20261223000040, worker_inductions).
-- Writes only through the RPCs below (idempotent op_id). Inbox: app.approval_sources (kind 'site_ops').
-- Photos: public.attachments, entity_type 'stop_work' | 'hse_action' | 'safety_observation' | 'safety_walk'.
-- Re-runnable.
-- =============================================================================

create table if not exists public.project_safety_officers (
  id           uuid primary key default gen_random_uuid(),
  project_id   uuid not null references public.projects (id) on delete cascade,
  user_id      uuid not null references public.profiles (id),
  appointed_by uuid references public.profiles (id),
  appointed_at timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (project_id, user_id)
);

create table if not exists public.stop_work_orders (
  id                 uuid primary key,
  project_id         uuid not null references public.projects (id),
  number             text not null,
  scope              text not null check (scope in ('project','block','level','zone','element','task')),
  block_id           uuid references public.blocks (id),
  level_id           uuid references public.levels (id),
  zone_id            uuid references public.zones (id),
  element_id         uuid references public.elements (id),
  task_id            uuid references public.schedule_tasks (id),
  location_text      text,
  category           text not null default 'unsafe_condition' check (category in ('unsafe_condition','unsafe_act','quality','environmental','permit','other')),
  reason             text not null,
  restart_conditions text,
  status             text not null default 'active' check (status in ('active','lift_requested','lifted','cancelled')),
  raised_by          uuid not null references public.profiles (id),
  raised_at          timestamptz not null default now(),
  lift_requested_by  uuid references public.profiles (id),
  lift_requested_at  timestamptz,
  lift_request_note  text,
  decided_note       text,
  lifted_by          uuid references public.profiles (id),
  lifted_at          timestamptz,
  lift_note          text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (project_id, number)
);

create table if not exists public.hse_actions (
  id               uuid primary key,
  project_id       uuid not null references public.projects (id),
  number           text not null,
  source_type      text not null default 'other' check (source_type in ('incident','observation','walk','stop_work','inspection','other')),
  source_id        uuid,
  title            text not null,
  description      text,
  priority         text not null default 'medium' check (priority in ('low','medium','high')),
  owner            uuid references public.profiles (id),
  due_date         date,
  status           text not null default 'open' check (status in ('open','done','verified','cancelled')),
  done_note        text,
  done_by          uuid references public.profiles (id),
  done_at          timestamptz,
  verify_note      text,
  verified_by      uuid references public.profiles (id),
  verified_at      timestamptz,
  last_reminded_on date,
  created_by       uuid not null references public.profiles (id),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (project_id, number)
);

create table if not exists public.safety_observations (
  id               uuid primary key,
  project_id       uuid not null references public.projects (id),
  number           text not null,
  kind             text not null check (kind in ('unsafe_act','unsafe_condition','good_practice','environmental')),
  risk             text not null default 'medium' check (risk in ('low','medium','high')),
  description      text not null,
  location_text    text,
  element_id       uuid references public.elements (id),
  immediate_action text,
  status           text not null default 'open' check (status in ('open','action','closed')),
  action_id        uuid references public.hse_actions (id),
  close_note       text,
  closed_by        uuid references public.profiles (id),
  closed_at        timestamptz,
  observed_at      timestamptz not null default now(),
  reported_by      uuid not null references public.profiles (id),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (project_id, number)
);

create table if not exists public.safety_walks (
  id           uuid primary key,
  project_id   uuid not null references public.projects (id),
  number       text not null,
  walk_date    date not null,
  area         text,
  items        jsonb not null default '[]'::jsonb,     -- [{text, result: ok|issue|na, note?}]
  ok_count     int not null default 0,
  issue_count  int not null default 0,
  score_pct    numeric(5,1),
  notes        text,
  created_by   uuid not null references public.profiles (id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (project_id, number)
);

create table if not exists public.hse_incident_private (
  incident_id    uuid primary key references public.hse_incidents (id) on delete cascade,
  project_id     uuid not null references public.projects (id),
  injured_name   text,
  injured_trade  text,
  injured_party  text check (injured_party in ('own','subcontractor','visitor','public')),
  body_part      text,
  updated_at     timestamptz not null default now()
);

create index if not exists stop_work_project_idx on public.stop_work_orders (project_id, status);
create index if not exists hse_actions_project_idx on public.hse_actions (project_id, status);
create index if not exists hse_actions_owner_idx on public.hse_actions (owner, status);
create index if not exists safety_obs_project_idx on public.safety_observations (project_id, status);
create index if not exists safety_walks_project_idx on public.safety_walks (project_id, walk_date);

-- ---------------------------------------------------------------------------
-- Who is who
-- ---------------------------------------------------------------------------
create or replace function app.is_safety_officer(p_project uuid, p_user uuid default null) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.project_safety_officers s where s.project_id = p_project and s.user_id = coalesce(p_user, auth.uid()))
$$;
revoke execute on function app.is_safety_officer(uuid, uuid) from public;
grant execute on function app.is_safety_officer(uuid, uuid) to authenticated;

-- HSE authority: lifts stops, verifies actions, sees injury details.
create or replace function app.is_hse_authority(p_project uuid, p_user uuid default null) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles pr
    where pr.id = coalesce(p_user, auth.uid()) and pr.is_active
      and (pr.role = 'admin'
        or (exists (select 1 from public.project_members m where m.project_id = p_project and m.user_id = pr.id)
            and (pr.role::text in ('coordinator','manager') or app.is_safety_officer(p_project, pr.id)))))
$$;
revoke execute on function app.is_hse_authority(uuid, uuid) from public;
grant execute on function app.is_hse_authority(uuid, uuid) to authenticated;

create or replace function app.notify_hse_authority(p_project uuid, p_title text, p_body text, p_entity_type text, p_entity uuid,
  p_critical boolean default false) returns void
language plpgsql security definer set search_path = public as $$
declare u uuid;
begin
  perform app.notify_roles_txt(p_project, '{coordinator,manager}', p_title, p_body, p_entity_type, p_entity, p_critical);
  for u in select s.user_id from public.project_safety_officers s join public.profiles pr on pr.id = s.user_id
           where s.project_id = p_project and pr.is_active and pr.role::text not in ('coordinator','manager') loop
    perform app.notify_user(u, p_project, p_title, p_body, p_entity_type, p_entity, p_critical);
  end loop;
end $$;
revoke execute on function app.notify_hse_authority(uuid, text, text, text, uuid, boolean) from public;

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['project_safety_officers','stop_work_orders','hse_actions','safety_observations','safety_walks','hse_incident_private'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop trigger if exists touch_updated_at on public.%I', t);
    execute format('create trigger touch_updated_at before update on public.%I for each row execute function app.touch_updated_at()', t);
  end loop;
  -- injury details are kept out of the audit log on purpose (they stay in hse_incident_private only)
  foreach t in array array['project_safety_officers','stop_work_orders','hse_actions','safety_observations','safety_walks'] loop
    execute format('drop trigger if exists audit on public.%I', t);
    execute format('create trigger audit after insert or update or delete on public.%I for each row execute function app.audit()', t);
  end loop;
  foreach t in array array['project_safety_officers','hse_actions','safety_walks'] loop
    execute format('drop policy if exists member_read on public.%I', t);
    execute format('create policy member_read on public.%I for select to authenticated using (app.is_member(project_id))', t);
  end loop;
end $$;

-- A stop and an observation concern everyone on site, consultants and supervisors included (they may raise them).
drop policy if exists member_read on public.stop_work_orders;
create policy member_read on public.stop_work_orders for select to authenticated using (app.is_participant(project_id));
drop policy if exists member_read on public.safety_observations;
create policy member_read on public.safety_observations for select to authenticated
  using (app.is_member(project_id) or (app.is_participant(project_id) and reported_by = auth.uid()));
drop policy if exists hse_private_read on public.hse_incident_private;
create policy hse_private_read on public.hse_incident_private for select to authenticated
  using (exists (select 1 from public.hse_incidents i where i.id = incident_id
                 and app.is_member(i.project_id) and (app.is_hse_authority(i.project_id) or i.reported_by = auth.uid())));

-- ---------------------------------------------------------------------------
-- Injury details: moved out of hse_incidents on every write (report_incident keeps working unchanged)
-- ---------------------------------------------------------------------------
-- BEFORE triggers run before the FK target exists on INSERT, so park the details and write them AFTER.
-- On INSERT the private row cannot be written in a BEFORE trigger (its foreign key needs the incident), so the details
-- are parked in a transaction-local setting and written by the AFTER trigger. report_incident upserts: the INSERT
-- attempt parks the payload and the AFTER UPDATE of the conflict path writes it.
create or replace function app.hse_incident_privacy_park() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.injured_name is not null or new.injured_trade is not null or new.injured_party is not null or new.body_part is not null or tg_op = 'INSERT' then
    perform set_config('sm.hse_private_' || replace(new.id::text, '-', '_'),
      jsonb_build_object('n', new.injured_name, 't', new.injured_trade, 'p', new.injured_party, 'b', new.body_part)::text, true);
  end if;
  new.injured_name := null; new.injured_trade := null; new.injured_party := null; new.body_part := null;
  return new;
end $$;

create or replace function app.hse_incident_privacy_write() returns trigger
language plpgsql security definer set search_path = public as $$
declare v text := nullif(current_setting('sm.hse_private_' || replace(new.id::text, '-', '_'), true), ''); j jsonb;
begin
  if v is null then return null; end if;
  j := v::jsonb;
  perform set_config('sm.hse_private_' || replace(new.id::text, '-', '_'), '', true);
  if j ->> 'n' is null and j ->> 't' is null and j ->> 'p' is null and j ->> 'b' is null then
    delete from public.hse_incident_private where incident_id = new.id;
  else
    insert into public.hse_incident_private (incident_id, project_id, injured_name, injured_trade, injured_party, body_part)
    values (new.id, new.project_id, j ->> 'n', j ->> 't', j ->> 'p', j ->> 'b')
    on conflict (incident_id) do update set injured_name = excluded.injured_name, injured_trade = excluded.injured_trade,
      injured_party = excluded.injured_party, body_part = excluded.body_part, updated_at = now();
  end if;
  return null;
end $$;

drop trigger if exists hse_privacy_park on public.hse_incidents;
create trigger hse_privacy_park before insert or update on public.hse_incidents for each row execute function app.hse_incident_privacy_park();
drop trigger if exists hse_privacy_write on public.hse_incidents;
create trigger hse_privacy_write after insert or update on public.hse_incidents for each row execute function app.hse_incident_privacy_write();

-- Existing reports: move the details once.
insert into public.hse_incident_private (incident_id, project_id, injured_name, injured_trade, injured_party, body_part)
select id, project_id, injured_name, injured_trade, injured_party, body_part from public.hse_incidents
where injured_name is not null or injured_trade is not null or injured_party is not null or body_part is not null
on conflict (incident_id) do nothing;
update public.hse_incidents set injured_name = null, injured_trade = null, injured_party = null, body_part = null
where injured_name is not null or injured_trade is not null or injured_party is not null or body_part is not null;

-- ---------------------------------------------------------------------------
-- Stop-work: is this element / task stopped?
-- ---------------------------------------------------------------------------
create or replace function app.active_stop(p_project uuid, p_element uuid, p_task uuid) returns text
language sql stable security definer set search_path = public as $$
  select s.number || ' (' || left(s.reason, 80) || ')'
  from public.stop_work_orders s
  left join public.elements e on e.id = p_element
  where s.project_id = p_project and s.status in ('active','lift_requested')
    and (s.scope = 'project'
      or (p_element is not null and (
            (s.scope = 'element' and s.element_id = p_element)
         or (s.scope = 'zone' and s.zone_id = e.zone_id)
         or (s.scope = 'level' and s.level_id = e.level_id)
         or (s.scope = 'block' and s.block_id = e.block_id)
         or (s.scope = 'task' and exists (select 1 from public.task_element_links l where l.task_id = s.task_id and l.element_id = p_element))))
      or (p_task is not null and (
            (s.scope = 'task' and s.task_id = p_task)
         or exists (select 1 from public.task_element_links l join public.elements e2 on e2.id = l.element_id
                    where l.task_id = p_task and (
                         (s.scope = 'element' and s.element_id = e2.id) or (s.scope = 'zone' and s.zone_id = e2.zone_id)
                      or (s.scope = 'level' and s.level_id = e2.level_id) or (s.scope = 'block' and s.block_id = e2.block_id))))))
  order by s.raised_at
  limit 1
$$;
revoke execute on function app.active_stop(uuid, uuid, uuid) from public;
grant execute on function app.active_stop(uuid, uuid, uuid) to authenticated;

create or replace function app.stop_work_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_stop text; v_what text;
begin
  if not exists (select 1 from public.stop_work_orders s where s.project_id = new.project_id and s.status in ('active','lift_requested')) then
    return new;
  end if;
  case tg_table_name
    when 'progress_updates' then v_stop := app.active_stop(new.project_id, new.element_id, null); v_what := 'progress cannot be reported';
    when 'miv_lines' then v_stop := app.active_stop(new.project_id, new.element_id, null); v_what := 'materials cannot be issued to it';
    when 'task_progress' then
      if new.source = 'import' then return new; end if;
      v_stop := app.active_stop(new.project_id, null, new.task_id); v_what := 'progress cannot be reported';
    when 'diary_activities' then v_stop := app.active_stop(new.project_id, null, new.task_id); v_what := 'output cannot be recorded';
    when 'work_permits' then
      if new.status <> 'approved' or old.status = 'approved' then return new; end if;
      v_stop := app.active_stop(new.project_id, new.element_id, null); v_what := 'a permit to work cannot be approved';
    else return new;
  end case;
  if v_stop is not null then
    raise exception 'Work is stopped here by stop-work order % — % until it is lifted', v_stop, v_what;
  end if;
  return new;
end $$;

drop trigger if exists stop_work_guard on public.progress_updates;
create trigger stop_work_guard before insert on public.progress_updates for each row execute function app.stop_work_guard();
drop trigger if exists stop_work_guard on public.miv_lines;
create trigger stop_work_guard before insert on public.miv_lines for each row execute function app.stop_work_guard();
drop trigger if exists stop_work_guard on public.task_progress;
create trigger stop_work_guard before insert on public.task_progress for each row execute function app.stop_work_guard();
drop trigger if exists stop_work_guard on public.diary_activities;
create trigger stop_work_guard before insert on public.diary_activities for each row execute function app.stop_work_guard();
drop trigger if exists stop_work_guard on public.work_permits;
create trigger stop_work_guard before update on public.work_permits for each row execute function app.stop_work_guard();

-- ---------------------------------------------------------------------------
-- RPCs: stop-work
-- ---------------------------------------------------------------------------
-- {id, project_id, number?, scope, block_id?, level_id?, zone_id?, element_id?, task_id?, location_text?, category?, reason,
--  restart_conditions?}
create or replace function public.raise_stop_work(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid;
  v_scope text := coalesce(nullif(p ->> 'scope', ''), 'project'); s public.stop_work_orders; v_no text; v_where text;
begin
  if v_seen is not null then return v_seen; end if;
  if not app.is_participant(v_project) then raise exception 'You are not assigned to this project' using errcode = '42501'; end if;
  if nullif(trim(p ->> 'reason'), '') is null then raise exception 'Say why work must stop'; end if;
  select * into s from public.stop_work_orders where id = v_id;
  if found then
    return app.op_done(p, 'raise_stop_work', jsonb_build_object('ok', true, 'id', s.id, 'number', s.number, 'status', s.status));
  end if;
  if v_scope = 'block' and not exists (select 1 from public.blocks where id = (p ->> 'block_id')::uuid and project_id = v_project) then raise exception 'Choose the block to stop'; end if;
  if v_scope = 'level' and not exists (select 1 from public.levels where id = (p ->> 'level_id')::uuid and project_id = v_project) then raise exception 'Choose the level to stop'; end if;
  if v_scope = 'zone' and not exists (select 1 from public.zones where id = (p ->> 'zone_id')::uuid and project_id = v_project) then raise exception 'Choose the zone to stop'; end if;
  if v_scope = 'element' and not exists (select 1 from public.elements where id = (p ->> 'element_id')::uuid and project_id = v_project) then raise exception 'Choose the element to stop'; end if;
  if v_scope = 'task' and not exists (select 1 from public.schedule_tasks where id = (p ->> 'task_id')::uuid and project_id = v_project) then raise exception 'Choose the task to stop'; end if;
  v_no := app.site_doc_no(v_project, 'STOP', 'stop_work_orders', p ->> 'number');
  insert into public.stop_work_orders (id, project_id, number, scope, block_id, level_id, zone_id, element_id, task_id, location_text, category,
    reason, restart_conditions, raised_by)
  values (v_id, v_project, v_no, v_scope,
    case when v_scope = 'block' then (p ->> 'block_id')::uuid end, case when v_scope = 'level' then (p ->> 'level_id')::uuid end,
    case when v_scope = 'zone' then (p ->> 'zone_id')::uuid end, case when v_scope = 'element' then (p ->> 'element_id')::uuid end,
    case when v_scope = 'task' then (p ->> 'task_id')::uuid end, nullif(trim(p ->> 'location_text'), ''),
    coalesce(nullif(p ->> 'category', ''), 'unsafe_condition'), trim(p ->> 'reason'), nullif(trim(p ->> 'restart_conditions'), ''), auth.uid())
  returning * into s;
  v_where := coalesce(s.location_text, case s.scope when 'project' then 'whole site' else s.scope end);
  perform app.notify_hse_authority(v_project, 'STOP WORK ' || s.number || ' — ' || v_where, left(s.reason, 200), 'stop_work', s.id, true);
  perform app.notify_roles_txt(v_project, '{site_engineer,office_engineer}', 'STOP WORK ' || s.number || ' — ' || v_where,
    'Work is stopped: ' || left(s.reason, 180), 'stop_work', s.id, true);
  return app.op_done(p, 'raise_stop_work', jsonb_build_object('ok', true, 'id', s.id, 'number', s.number, 'status', s.status));
end $$;

-- {stop_id, action: request_lift | lift | decline | cancel, note}
create or replace function public.stop_work_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); s public.stop_work_orders; a text := p ->> 'action'; v_note text := nullif(trim(p ->> 'note'), '');
begin
  if v_seen is not null then return v_seen; end if;
  select * into s from public.stop_work_orders where id = (p ->> 'stop_id')::uuid for update;
  if not found then raise exception 'Stop-work order not found'; end if;
  if not app.is_participant(s.project_id) then raise exception 'You are not assigned to this project' using errcode = '42501'; end if;
  if s.status in ('lifted','cancelled') then raise exception 'Stop-work % is already %', s.number, s.status; end if;
  if v_note is null then raise exception 'Add a note: what was checked or fixed'; end if;
  if a = 'request_lift' then
    if s.status = 'lift_requested' then raise exception 'Lifting % is already requested', s.number; end if;
    update public.stop_work_orders set status = 'lift_requested', lift_requested_by = auth.uid(), lift_requested_at = now(), lift_request_note = v_note
    where id = s.id;
    perform app.notify_hse_authority(s.project_id, 'Lift stop-work ' || s.number || '?', v_note, 'stop_work', s.id, false);
  elsif a in ('lift', 'decline', 'cancel') then
    if not app.is_hse_authority(s.project_id) then
      raise exception 'Only a safety officer, the coordinator or the manager may % a stop-work order', case a when 'lift' then 'lift' when 'cancel' then 'cancel' else 'decline lifting' end
        using errcode = '42501';
    end if;
    if a = 'lift' then
      update public.stop_work_orders set status = 'lifted', lifted_by = auth.uid(), lifted_at = now(), lift_note = v_note where id = s.id;
      perform app.notify_user(s.raised_by, s.project_id, 'Stop-work ' || s.number || ' lifted — work may restart', v_note, 'stop_work', s.id);
      perform app.notify_roles_txt(s.project_id, '{site_engineer,office_engineer}', 'Stop-work ' || s.number || ' lifted — work may restart', v_note, 'stop_work', s.id);
    elsif a = 'decline' then
      if s.status <> 'lift_requested' then raise exception 'Nobody has asked to lift %', s.number; end if;
      update public.stop_work_orders set status = 'active', decided_note = v_note where id = s.id;
      if s.lift_requested_by is not null then
        perform app.notify_user(s.lift_requested_by, s.project_id, 'Stop-work ' || s.number || ' stays in force', v_note, 'stop_work', s.id);
      end if;
    else
      update public.stop_work_orders set status = 'cancelled', lifted_by = auth.uid(), lifted_at = now(), lift_note = v_note where id = s.id;
      perform app.notify_user(s.raised_by, s.project_id, 'Stop-work ' || s.number || ' cancelled', v_note, 'stop_work', s.id);
    end if;
  else
    raise exception 'Unknown action %', a;
  end if;
  select * into s from public.stop_work_orders where id = s.id;
  return app.op_done(p, 'stop_work_action', jsonb_build_object('ok', true, 'id', s.id, 'number', s.number, 'status', s.status));
end $$;

-- ---------------------------------------------------------------------------
-- RPCs: corrective actions
-- ---------------------------------------------------------------------------
create or replace function app.hse_writer(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_member(p_project) and (app.is_hse_authority(p_project)
    or app.has_role_txt('site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin'))
$$;
revoke execute on function app.hse_writer(uuid) from public;

-- {id, project_id, number?, title, description?, source_type?, source_id?, priority?, owner?, due_date?}
create or replace function public.save_hse_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid;
  x public.hse_actions; v_owner uuid := nullif(p ->> 'owner', '')::uuid; v_new boolean; v_prev uuid;
begin
  if v_seen is not null then return v_seen; end if;
  if not app.hse_writer(v_project) then raise exception 'Only site engineers, the coordinator, the manager or a safety officer record corrective actions' using errcode = '42501'; end if;
  if nullif(trim(p ->> 'title'), '') is null then raise exception 'Say what must be done'; end if;
  if v_owner is not null and not exists (select 1 from public.project_members m where m.project_id = v_project and m.user_id = v_owner)
     and not exists (select 1 from public.profiles pr where pr.id = v_owner and pr.role = 'admin') then
    raise exception 'The owner must be on this project';
  end if;
  select * into x from public.hse_actions where id = v_id for update;
  v_new := not found; v_prev := x.owner;
  if not v_new then
    if x.project_id <> v_project then raise exception 'Action belongs to another project'; end if;
    if x.status <> 'open' then raise exception 'Action % is % — reopen it first', x.number, x.status; end if;
    if x.created_by <> auth.uid() and not app.is_hse_authority(v_project) then raise exception 'Only whoever raised it or the HSE lead can edit this action' using errcode = '42501'; end if;
    update public.hse_actions set title = trim(p ->> 'title'), description = nullif(trim(p ->> 'description'), ''),
      priority = coalesce(nullif(p ->> 'priority', ''), priority), owner = v_owner, due_date = nullif(p ->> 'due_date', '')::date
    where id = v_id returning * into x;
  else
    insert into public.hse_actions (id, project_id, number, source_type, source_id, title, description, priority, owner, due_date, created_by)
    values (v_id, v_project, app.site_doc_no(v_project, 'CA', 'hse_actions', p ->> 'number'), coalesce(nullif(p ->> 'source_type', ''), 'other'),
      nullif(p ->> 'source_id', '')::uuid, trim(p ->> 'title'), nullif(trim(p ->> 'description'), ''), coalesce(nullif(p ->> 'priority', ''), 'medium'),
      v_owner, nullif(p ->> 'due_date', '')::date, auth.uid())
    returning * into x;
  end if;
  if v_owner is not null and v_owner <> auth.uid() and (v_new or v_prev is distinct from v_owner) then
    perform app.notify_user(v_owner, v_project, 'Corrective action ' || x.number || coalesce(' — due ' || to_char(x.due_date, 'DD Mon'), ''), x.title, 'hse_action', x.id, x.priority = 'high');
  end if;
  return app.op_done(p, 'save_hse_action', jsonb_build_object('ok', true, 'id', x.id, 'number', x.number, 'status', x.status));
end $$;

-- {action_id, action: done | verify | reopen | cancel, note}
create or replace function public.hse_action_update(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); x public.hse_actions; a text := p ->> 'action'; v_note text := nullif(trim(p ->> 'note'), '');
  v_auth boolean;
begin
  if v_seen is not null then return v_seen; end if;
  select * into x from public.hse_actions where id = (p ->> 'action_id')::uuid for update;
  if not found then raise exception 'Corrective action not found'; end if;
  perform app.require_member(x.project_id);
  v_auth := app.is_hse_authority(x.project_id);
  if a = 'done' then
    if x.status <> 'open' then raise exception 'Action % is %', x.number, x.status; end if;
    if x.owner is distinct from auth.uid() and not v_auth then raise exception 'Only the action owner reports it done' using errcode = '42501'; end if;
    if v_note is null then raise exception 'Say what was done'; end if;
    update public.hse_actions set status = 'done', done_note = v_note, done_by = auth.uid(), done_at = now() where id = x.id;
    if x.created_by <> auth.uid() then
      perform app.notify_user(x.created_by, x.project_id, 'Check corrective action ' || x.number, v_note, 'hse_action', x.id);
    else
      perform app.notify_hse_authority(x.project_id, 'Check corrective action ' || x.number, v_note, 'hse_action', x.id, false);
    end if;
  elsif a in ('verify', 'reopen') then
    if x.status <> 'done' then raise exception 'Action % is not reported done yet', x.number; end if;
    if not (v_auth or x.created_by = auth.uid()) then raise exception 'Only whoever raised it or the HSE lead verifies it' using errcode = '42501'; end if;
    if coalesce(x.done_by, x.owner) = auth.uid() and not app.has_role_txt('admin') then raise exception 'Someone other than the person who did the work must verify it' using errcode = '42501'; end if;
    if a = 'reopen' and v_note is null then raise exception 'Say what is still missing'; end if;
    if a = 'verify' then
      update public.hse_actions set status = 'verified', verify_note = v_note, verified_by = auth.uid(), verified_at = now() where id = x.id;
      update public.safety_observations set status = 'closed', closed_by = auth.uid(), closed_at = now(), close_note = coalesce(v_note, 'Corrective action verified')
      where action_id = x.id and status = 'action';
    else
      update public.hse_actions set status = 'open', verify_note = v_note, done_at = null where id = x.id;
      if x.owner is not null then perform app.notify_user(x.owner, x.project_id, 'Corrective action ' || x.number || ' reopened', v_note, 'hse_action', x.id); end if;
    end if;
  elsif a = 'cancel' then
    if not v_auth then raise exception 'Only the HSE lead cancels a corrective action' using errcode = '42501'; end if;
    if x.status in ('verified','cancelled') then raise exception 'Action % is %', x.number, x.status; end if;
    if v_note is null then raise exception 'Say why it is cancelled'; end if;
    update public.hse_actions set status = 'cancelled', verify_note = v_note, verified_by = auth.uid(), verified_at = now() where id = x.id;
  else
    raise exception 'Unknown action %', a;
  end if;
  select * into x from public.hse_actions where id = x.id;
  return app.op_done(p, 'hse_action_update', jsonb_build_object('ok', true, 'id', x.id, 'number', x.number, 'status', x.status));
end $$;

-- ---------------------------------------------------------------------------
-- RPCs: observations and safety walks
-- ---------------------------------------------------------------------------
-- {id, project_id, number?, kind, risk?, description, location_text?, element_id?, immediate_action?, observed_at?}
create or replace function public.report_observation(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid; o public.safety_observations;
begin
  if v_seen is not null then return v_seen; end if;
  if not app.is_participant(v_project) then raise exception 'You are not assigned to this project' using errcode = '42501'; end if;
  if nullif(trim(p ->> 'description'), '') is null then raise exception 'Describe what you saw'; end if;
  select * into o from public.safety_observations where id = v_id;
  if found then
    return app.op_done(p, 'report_observation', jsonb_build_object('ok', true, 'id', o.id, 'number', o.number, 'status', o.status));
  end if;
  insert into public.safety_observations (id, project_id, number, kind, risk, description, location_text, element_id, immediate_action, observed_at, reported_by,
    status)
  values (v_id, v_project, app.site_doc_no(v_project, 'OBS', 'safety_observations', p ->> 'number'), p ->> 'kind', coalesce(nullif(p ->> 'risk', ''), 'medium'),
    trim(p ->> 'description'), nullif(trim(p ->> 'location_text'), ''), nullif(p ->> 'element_id', '')::uuid, nullif(trim(p ->> 'immediate_action'), ''),
    least(coalesce(nullif(p ->> 'observed_at', '')::timestamptz, now()), now()), auth.uid(),
    case when p ->> 'kind' = 'good_practice' then 'closed' else 'open' end)
  returning * into o;
  if o.kind <> 'good_practice' then
    perform app.notify_hse_authority(v_project, case o.risk when 'high' then 'High-risk ' else '' end || replace(o.kind, '_', ' ') || ' reported — ' || o.number,
      left(o.description, 200), 'safety_observation', o.id, o.risk = 'high');
  end if;
  return app.op_done(p, 'report_observation', jsonb_build_object('ok', true, 'id', o.id, 'number', o.number, 'status', o.status));
end $$;

-- {observation_id, action: close | to_action, note?, title?, owner?, due_date?, action_id?}
create or replace function public.observation_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); o public.safety_observations; a text := p ->> 'action'; v_aid uuid := coalesce(nullif(p ->> 'action_id', '')::uuid, gen_random_uuid());
  r jsonb;
begin
  if v_seen is not null then return v_seen; end if;
  select * into o from public.safety_observations where id = (p ->> 'observation_id')::uuid for update;
  if not found then raise exception 'Observation not found'; end if;
  if not app.is_hse_authority(o.project_id) then raise exception 'Only a safety officer, the coordinator or the manager follows up observations' using errcode = '42501'; end if;
  if o.status <> 'open' then raise exception 'Observation % is %', o.number, o.status; end if;
  if a = 'close' then
    if nullif(trim(p ->> 'note'), '') is null then raise exception 'Say how it was dealt with'; end if;
    update public.safety_observations set status = 'closed', close_note = trim(p ->> 'note'), closed_by = auth.uid(), closed_at = now() where id = o.id;
  elsif a = 'to_action' then
    r := public.save_hse_action(jsonb_build_object('id', v_aid, 'project_id', o.project_id, 'title', coalesce(nullif(trim(p ->> 'title'), ''), left(o.description, 120)),
      'description', o.description || coalesce(E'\nWhere: ' || o.location_text, ''), 'source_type', 'observation', 'source_id', o.id,
      'priority', case o.risk when 'high' then 'high' when 'low' then 'low' else 'medium' end, 'owner', p ->> 'owner', 'due_date', p ->> 'due_date'));
    update public.safety_observations set status = 'action', action_id = v_aid where id = o.id;
  else
    raise exception 'Unknown action %', a;
  end if;
  select * into o from public.safety_observations where id = o.id;
  return app.op_done(p, 'observation_action', jsonb_build_object('ok', true, 'id', o.id, 'number', o.number, 'status', o.status, 'action_id', o.action_id));
end $$;

-- {id, project_id, number?, walk_date, area?, items: [{text, result, note?}], notes?}
create or replace function public.save_safety_walk(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid; w public.safety_walks;
  it jsonb; v_ok int := 0; v_issue int := 0; v_items jsonb := coalesce(p -> 'items', '[]'::jsonb); v_new boolean; v_n int := 0;
begin
  if v_seen is not null then return v_seen; end if;
  if not app.hse_writer(v_project) then raise exception 'Only site engineers, the coordinator, the manager or a safety officer record safety walks' using errcode = '42501'; end if;
  if (p ->> 'walk_date') is null then raise exception 'Enter the date of the walk'; end if;
  if (p ->> 'walk_date')::date > app.local_date(now()) then raise exception 'The walk date is in the future'; end if;
  if jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 then raise exception 'Check at least one item'; end if;
  for it in select * from jsonb_array_elements(v_items) loop
    if coalesce(it ->> 'result', '') not in ('ok','issue','na') then raise exception 'Mark each item ok, issue or n/a'; end if;
    if it ->> 'result' = 'ok' then v_ok := v_ok + 1; elsif it ->> 'result' = 'issue' then v_issue := v_issue + 1; end if;
  end loop;
  select * into w from public.safety_walks where id = v_id for update;
  v_new := not found;
  if not v_new and w.created_by <> auth.uid() and not app.is_hse_authority(v_project) then raise exception 'Only whoever walked can edit this record' using errcode = '42501'; end if;
  insert into public.safety_walks (id, project_id, number, walk_date, area, items, ok_count, issue_count, score_pct, notes, created_by)
  values (v_id, v_project, coalesce(w.number, app.site_doc_no(v_project, 'SW', 'safety_walks', p ->> 'number')), (p ->> 'walk_date')::date,
    nullif(trim(p ->> 'area'), ''), v_items, v_ok, v_issue, case when v_ok + v_issue > 0 then round(100.0 * v_ok / (v_ok + v_issue), 1) end,
    nullif(trim(p ->> 'notes'), ''), auth.uid())
  on conflict (id) do update set walk_date = excluded.walk_date, area = excluded.area, items = excluded.items, ok_count = excluded.ok_count,
    issue_count = excluded.issue_count, score_pct = excluded.score_pct, notes = excluded.notes
  returning * into w;
  -- each issue found on the first save opens a corrective action (one per item)
  if v_new then
    for it in select * from jsonb_array_elements(v_items) loop
      v_n := v_n + 1;
      if it ->> 'result' = 'issue' then
        perform public.save_hse_action(jsonb_build_object('id', gen_random_uuid(), 'project_id', v_project, 'title', left(it ->> 'text', 120),
          'description', coalesce(nullif(trim(it ->> 'note'), ''), 'Found on safety walk ' || w.number) || coalesce(E'\nArea: ' || w.area, ''),
          'source_type', 'walk', 'source_id', w.id, 'due_date', (w.walk_date + 7)::text));
      end if;
    end loop;
    if v_issue > 0 then
      perform app.notify_hse_authority(v_project, 'Safety walk ' || w.number || ': ' || v_issue || ' issue(s) found', coalesce(w.area, ''), 'safety_walk', w.id, false);
    end if;
  end if;
  return app.op_done(p, 'save_safety_walk', jsonb_build_object('ok', true, 'id', w.id, 'number', w.number, 'issues', v_issue, 'score_pct', w.score_pct));
end $$;

-- {project_id, user_id, remove?}
create or replace function public.set_safety_officer(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; v_user uuid := (p ->> 'user_id')::uuid;
begin
  perform app.site_guard(v_project, 'manager', 'admin');
  if coalesce((p ->> 'remove')::boolean, false) then
    delete from public.project_safety_officers where project_id = v_project and user_id = v_user;
    return jsonb_build_object('ok', true, 'removed', true);
  end if;
  if not exists (select 1 from public.project_members m join public.profiles pr on pr.id = m.user_id
                 where m.project_id = v_project and m.user_id = v_user and pr.is_active and not app.is_external_role(pr.role::text)) then
    raise exception 'The safety officer must be an active internal member of this project';
  end if;
  insert into public.project_safety_officers (project_id, user_id, appointed_by) values (v_project, v_user, auth.uid())
  on conflict (project_id, user_id) do nothing;
  perform app.notify_user(v_user, v_project, 'You are a safety officer on this project',
    'You may lift stop-work orders, verify corrective actions and follow up safety observations.', 'project', v_project);
  return jsonb_build_object('ok', true);
end $$;

do $$
declare f text;
begin
  foreach f in array array['raise_stop_work','stop_work_action','save_hse_action','hse_action_update','report_observation','observation_action',
                           'save_safety_walk','set_safety_officer'] loop
    execute format('revoke execute on function public.%I(jsonb) from public', f);
    execute format('grant execute on function public.%I(jsonb) to authenticated', f);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Daily reminder for overdue corrective actions (also runs when the register opens: public.hse_reminders_now)
-- ---------------------------------------------------------------------------
create or replace function app.hse_overdue_reminders() returns int
language plpgsql security definer set search_path = public as $$
declare x record; n int := 0; v_today date := app.local_date(now());
begin
  for x in select * from public.hse_actions where status = 'open' and due_date < v_today and (last_reminded_on is null or last_reminded_on < v_today) for update skip locked loop
    if x.owner is not null then
      perform app.notify_user(x.owner, x.project_id, 'Overdue corrective action ' || x.number, x.title, 'hse_action', x.id, x.priority = 'high');
    else
      perform app.notify_hse_authority(x.project_id, 'Overdue corrective action ' || x.number || ' has no owner', x.title, 'hse_action', x.id, false);
    end if;
    update public.hse_actions set last_reminded_on = v_today where id = x.id;
    n := n + 1;
  end loop;
  return n;
end $$;
revoke execute on function app.hse_overdue_reminders() from public;

create or replace function public.hse_reminders_now(p_project uuid) returns int
language plpgsql security definer set search_path = public as $$
begin
  perform app.require_member(p_project);
  return app.hse_overdue_reminders();
end $$;
revoke execute on function public.hse_reminders_now(uuid) from public;
grant execute on function public.hse_reminders_now(uuid) to authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $c$select cron.schedule('sm-hse-reminders', '30 4 * * *', 'select app.hse_overdue_reminders()')$c$;
  end if;
exception when others then
  raise notice 'HSE reminders not scheduled (%): they still run when the safety register opens', sqlerrm;
end $$;

-- ---------------------------------------------------------------------------
-- Approvals inbox (kind 'site_ops', shown with the safety register)
-- ---------------------------------------------------------------------------
create or replace function app.safety_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
declare v_role text; v_today date := app.local_date(now());
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null or app.is_external_role(v_role) then return; end if;
  return query
  with mem as (
    select pm.project_id as pid from public.project_members pm where pm.user_id = p_user
    union select pj.id from public.projects pj where v_role = 'admin'),
  auth_p as (select m.pid from mem m where app.is_hse_authority(m.pid, p_user))
  -- stop-work in force: the HSE authority decides on lifting
  select 'site_ops'::text, 'stop_work'::text, s.id, s.project_id, s.number,
         case when s.status = 'lift_requested' then 'Lift stop-work? ' else 'Stop-work in force — ' end
           || coalesce(s.location_text, case s.scope when 'project' then 'whole site' else s.scope end) || ': ' || left(s.reason, 70),
         s.status, coalesce(s.lift_requested_by, s.raised_by), coalesce(s.lift_requested_at, s.raised_at), true,
         array['lift'], round((extract(epoch from now() - coalesce(s.lift_requested_at, s.raised_at)) / 3600)::numeric, 1)
  from public.stop_work_orders s
  where s.project_id in (select pid from auth_p) and s.status in ('active','lift_requested')
  union all
  -- corrective actions: the owner does them (unowned ones go to the HSE authority)
  select 'site_ops', 'hse_action', x.id, x.project_id, x.number,
         case when x.due_date < v_today then 'Overdue corrective action — ' else 'Corrective action — ' end || left(x.title, 90),
         x.status, x.created_by, x.created_at, x.due_date < v_today or x.priority = 'high', array['done'],
         round((extract(epoch from now() - x.created_at) / 3600)::numeric, 1)
  from public.hse_actions x
  where x.project_id in (select pid from mem) and x.status = 'open'
    and (x.owner = p_user or (x.owner is null and x.project_id in (select pid from auth_p)))
  union all
  -- done → verify (not by whoever did it)
  select 'site_ops', 'hse_action', x.id, x.project_id, x.number, 'Verify corrective action — ' || left(x.title, 90),
         x.status, x.done_by, x.done_at, false, array['verify'], round((extract(epoch from now() - x.done_at) / 3600)::numeric, 1)
  from public.hse_actions x
  where x.project_id in (select pid from mem) and x.status = 'done' and coalesce(x.done_by, x.owner) is distinct from p_user
    and (x.created_by = p_user or x.project_id in (select pid from auth_p))
  union all
  -- open unsafe observations: follow up
  select 'site_ops', 'safety_observation', o.id, o.project_id, o.number,
         'Follow up ' || replace(o.kind, '_', ' ') || ' — ' || left(o.description, 80), o.status, o.reported_by, o.created_at,
         o.risk = 'high', array['review'], round((extract(epoch from now() - o.created_at) / 3600)::numeric, 1)
  from public.safety_observations o
  where o.project_id in (select pid from auth_p) and o.status = 'open';
end $$;
revoke execute on function app.safety_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.safety_approvals_for') on conflict do nothing;

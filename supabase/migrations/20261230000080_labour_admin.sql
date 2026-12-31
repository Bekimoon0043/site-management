-- Labour administration (spec M17): leave & absence, planned crew roster vs actual attendance, payroll corrections
-- after payment, and site administration requests (transport, accommodation, welfare, PPE).
--
-- * Approved leave makes the worker unavailable: app.worker_site_status reports them as not active for those days,
--   so the gate check refuses them and time cards / rosters cannot book them (a trigger on time_card_lines is the
--   backstop). Time cards already recorded on those days are flagged when the leave is approved.
-- * A roster says who each crew expects on a day; get_roster_compare sets it against time cards and gate checks
--   (absent, unplanned, overtime not on the roster, not checked at the gate, on leave).
-- * A paid payroll is never edited: supplementary pay or a recovery is a separate correction linked to the original
--   payroll, approved by another person, then settled by finance. Approval posts the labour cost (+ / −).
-- * Pay data stays with the payment roles (app.can_see_payments): site engineers do not see corrections.
-- Idempotent; text + check constraints only (no enum changes).

-- ---------------------------------------------------------------------------
-- A. Leave & absence register
-- ---------------------------------------------------------------------------
create table if not exists public.worker_leave (
  id                uuid primary key,
  project_id        uuid not null references public.projects (id),
  number            text not null,
  worker_id         uuid not null references public.labour_workers (id),
  leave_type        text not null check (leave_type in ('annual','sick','unpaid','other')),
  from_date         date not null,
  to_date           date not null,
  days              int not null default 1,
  reason            text,
  status            text not null default 'requested' check (status in ('requested','approved','rejected','cancelled')),
  requested_by      uuid not null references public.profiles (id) default auth.uid(),
  decided_by        uuid references public.profiles (id),
  decided_at        timestamptz,
  decision_comment  text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  check (to_date >= from_date and to_date - from_date <= 366)
);
create unique index if not exists worker_leave_number_idx on public.worker_leave (project_id, number);
create index if not exists worker_leave_worker_idx on public.worker_leave (worker_id, from_date, to_date) where status in ('requested','approved');
create index if not exists worker_leave_project_idx on public.worker_leave (project_id, status, from_date);

-- ---------------------------------------------------------------------------
-- B. Planned crew roster (who is expected per crew and day)
-- ---------------------------------------------------------------------------
create table if not exists public.crew_rosters (
  id          uuid primary key,
  project_id  uuid not null references public.projects (id),
  crew_id     uuid not null references public.crews (id),
  work_date   date not null,
  task_id     uuid references public.schedule_tasks (id),
  note        text,
  workers     int not null default 0,
  planned_by  uuid references public.profiles (id) default auth.uid(),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create unique index if not exists crew_rosters_crew_day_idx on public.crew_rosters (crew_id, work_date);
create index if not exists crew_rosters_project_idx on public.crew_rosters (project_id, work_date);

create table if not exists public.crew_roster_lines (
  id                uuid primary key default gen_random_uuid(),
  roster_id         uuid not null references public.crew_rosters (id) on delete cascade,
  project_id        uuid not null references public.projects (id),
  worker_id         uuid not null references public.labour_workers (id),
  work_date         date not null,
  planned_ot_hours  numeric(4,1) not null default 0 check (planned_ot_hours between 0 and 12),
  updated_at        timestamptz not null default now()
);
create unique index if not exists crew_roster_lines_worker_day_idx on public.crew_roster_lines (worker_id, work_date);
create index if not exists crew_roster_lines_roster_idx on public.crew_roster_lines (roster_id);

-- ---------------------------------------------------------------------------
-- C. Payroll corrections after payment (never edits the paid payroll)
-- ---------------------------------------------------------------------------
create table if not exists public.payroll_corrections (
  id                uuid primary key,
  project_id        uuid not null references public.projects (id),
  number            text not null,
  payroll_id        uuid not null references public.labour_payrolls (id),
  worker_id         uuid not null references public.labour_workers (id),
  kind              text not null check (kind in ('supplementary','recovery')),
  work_date         date,
  days              numeric(5,2) not null default 0 check (days between 0 and 31),
  ot_hours          numeric(5,1) not null default 0 check (ot_hours between 0 and 200),
  amount            numeric(18,2) not null check (amount > 0),     -- gross added (supplementary) or taken back (recovery)
  tax_pct           numeric(5,2) not null default 0 check (tax_pct between 0 and 35),
  tax               numeric(18,2) not null default 0,
  net               numeric(18,2) not null default 0,
  reason            text not null,
  status            text not null default 'submitted' check (status in ('submitted','approved','settled','rejected','cancelled')),
  prepared_by       uuid not null references public.profiles (id) default auth.uid(),
  approved_by       uuid references public.profiles (id),
  approved_at       timestamptz,
  settled_by        uuid references public.profiles (id),
  settled_at        timestamptz,
  settle_method     text check (settle_method in ('bank_transfer','cheque','cash','next_payroll')),
  settle_ref        text,
  settle_date       date,
  decision_comment  text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create unique index if not exists payroll_corrections_number_idx on public.payroll_corrections (project_id, number);
create index if not exists payroll_corrections_payroll_idx on public.payroll_corrections (payroll_id, worker_id);

-- ---------------------------------------------------------------------------
-- D. Site administration requests
-- ---------------------------------------------------------------------------
create table if not exists public.site_admin_requests (
  id                uuid primary key,
  project_id        uuid not null references public.projects (id),
  number            text not null,
  category          text not null check (category in ('transport','accommodation','welfare','ppe','other')),
  title             text not null,
  details           text,
  qty               numeric(12,2) check (qty is null or qty > 0),
  needed_by         date,
  priority          text not null default 'normal' check (priority in ('normal','urgent')),
  owner_id          uuid references public.profiles (id),
  status            text not null default 'open' check (status in ('open','approved','in_progress','done','rejected','cancelled')),
  requested_by      uuid not null references public.profiles (id) default auth.uid(),
  decided_by        uuid references public.profiles (id),
  decided_at        timestamptz,
  decision_comment  text,
  done_note         text,
  done_at           timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create unique index if not exists site_admin_requests_number_idx on public.site_admin_requests (project_id, number);
create index if not exists site_admin_requests_project_idx on public.site_admin_requests (project_id, status, needed_by);

-- ---------------------------------------------------------------------------
-- RLS: leave & roster → workforce roles; corrections → payment roles; site requests → internal members (not clients)
-- Writes go through the RPCs below only.
-- ---------------------------------------------------------------------------
create or replace function app.can_see_site_requests(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_member(p_project) and not app.has_role_txt('client')
$$;
revoke execute on function app.can_see_site_requests(uuid) from public;
grant execute on function app.can_see_site_requests(uuid) to authenticated;

do $$
declare t text; f text;
begin
  foreach t in array array['worker_leave','crew_rosters','crew_roster_lines','payroll_corrections','site_admin_requests'] loop
    f := case t when 'payroll_corrections' then 'app.can_see_payments(project_id)'
                when 'site_admin_requests' then 'app.can_see_site_requests(project_id)'
                else 'app.can_see_workforce(project_id)' end;
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists labour_admin_read on public.%I', t);
    execute format('create policy labour_admin_read on public.%I for select to authenticated using (%s)', t, f);
    execute format('drop trigger if exists touch_updated_at on public.%I', t);
    execute format('create trigger touch_updated_at before update on public.%I for each row execute function app.touch_updated_at()', t);
  end loop;
  foreach t in array array['worker_leave','crew_rosters','payroll_corrections','site_admin_requests'] loop
    execute format('drop trigger if exists audit on public.%I', t);
    execute format('create trigger audit after insert or update or delete on public.%I for each row execute function app.audit()', t);
  end loop;
end $$;

-- Approved leave covering a day (null = none)
create or replace function app.worker_leave_on(p_worker uuid, p_on date) returns public.worker_leave
language sql stable security definer set search_path = public as $$
  select * from public.worker_leave where worker_id = p_worker and status = 'approved' and p_on between from_date and to_date
  order by from_date limit 1
$$;
revoke execute on function app.worker_leave_on(uuid, date) from public;

create or replace function app.leave_label(p_type text) returns text language sql immutable as $$
  select case p_type when 'annual' then 'annual leave' when 'sick' then 'sick leave' when 'unpaid' then 'unpaid leave' else 'leave' end
$$;

-- ---------------------------------------------------------------------------
-- Site status now also knows approved leave (same result shape as 20261223000040; leave → 'inactive' with a reason)
-- ---------------------------------------------------------------------------
create or replace function app.worker_site_status(p_worker uuid, p_on date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  w public.labour_workers; v_reasons text[] := '{}'; v_warn text[] := '{}'; v_status text; v_req text[]; c text;
  v_ind public.worker_inductions; v_valid public.worker_certificates; v_any boolean; v_leave public.worker_leave;
begin
  select * into w from public.labour_workers where id = p_worker;
  if not found then return jsonb_build_object('status', 'unknown', 'reasons', jsonb_build_array('Worker not found')); end if;
  if w.status <> 'active' then
    v_status := 'inactive';
    v_reasons := v_reasons || (case w.status when 'suspended' then 'Suspended' else 'Left the project' end
      || coalesce(': ' || w.status_reason, ''));
  end if;
  v_leave := app.worker_leave_on(p_worker, p_on);
  if v_leave.id is not null then
    v_status := coalesce(v_status, 'inactive');
    v_reasons := v_reasons || ('On approved ' || app.leave_label(v_leave.leave_type) || ' until ' || to_char(v_leave.to_date, 'DD Mon YYYY'));
  end if;
  select * into v_ind from public.worker_inductions
   where worker_id = p_worker and inducted_on <= p_on and (valid_until is null or valid_until >= p_on)
   order by coalesce(valid_until, 'infinity'::date) desc limit 1;
  if v_ind.id is null then
    v_status := coalesce(v_status, 'not_inducted');
    v_reasons := v_reasons || 'No site induction'::text;
  elsif v_ind.valid_until is not null and v_ind.valid_until <= p_on + 14 then
    v_warn := v_warn || ('Induction expires ' || to_char(v_ind.valid_until, 'DD Mon YYYY'));
  end if;
  v_req := app.worker_required_certs(p_worker);
  foreach c in array v_req loop
    select * into v_valid from public.worker_certificates
     where worker_id = p_worker and cert_type = c and deleted_at is null and coalesce(issued_on, p_on) <= p_on
       and (expires_on is null or expires_on >= p_on)
     order by coalesce(expires_on, 'infinity'::date) desc limit 1;
    if v_valid.id is null then
      v_any := exists (select 1 from public.worker_certificates where worker_id = p_worker and cert_type = c and deleted_at is null);
      v_status := coalesce(v_status, case when v_any then 'cert_expired' else 'cert_missing' end);
      v_reasons := v_reasons || (replace(c, '_', ' ') || case when v_any then ' certificate expired' else ' certificate missing' end);
    elsif v_valid.expires_on is not null and v_valid.expires_on <= p_on + 30 then
      v_warn := v_warn || (replace(c, '_', ' ') || ' certificate expires ' || to_char(v_valid.expires_on, 'DD Mon YYYY'));
    end if;
  end loop;
  select v_warn || coalesce(array_agg(replace(x.cert_type, '_', ' ') || ' certificate expires ' || to_char(x.expires_on, 'DD Mon YYYY')), '{}')
    into v_warn from public.worker_certificates x
   where x.worker_id = p_worker and x.deleted_at is null and not (x.cert_type = any (v_req))
     and x.expires_on between p_on and p_on + 30;
  return jsonb_build_object('status', coalesce(v_status, 'allowed'), 'reasons', to_jsonb(v_reasons), 'warnings', to_jsonb(v_warn),
    'inducted_until', case when v_ind.id is null then null else coalesce(v_ind.valid_until::text, 'project') end,
    'required_certs', to_jsonb(v_req));
end $$;
revoke execute on function app.worker_site_status(uuid, date) from public;

-- Backstop: no time-card day while on approved leave
create or replace function app.trg_time_card_line_leave() returns trigger
language plpgsql security definer set search_path = public as $$
declare v public.worker_leave; w public.labour_workers;
begin
  v := app.worker_leave_on(new.worker_id, new.work_date);
  if v.id is not null then
    select * into w from public.labour_workers where id = new.worker_id;
    raise exception '% (%) is on approved % (%) on % — cancel the leave first', w.full_name, w.badge_no, app.leave_label(v.leave_type), v.number,
      to_char(new.work_date, 'DD Mon YYYY');
  end if;
  return new;
end $$;
drop trigger if exists leave_check on public.time_card_lines;
create trigger leave_check before insert or update of worker_id, work_date on public.time_card_lines
  for each row execute function app.trg_time_card_line_leave();

-- ---------------------------------------------------------------------------
-- Leave RPCs
-- ---------------------------------------------------------------------------
-- {id, project_id, worker_id, leave_type, from_date, to_date, reason?} → requested (re-saving a requested leave edits it)
create or replace function public.save_leave(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid;
  v_from date := nullif(p ->> 'from_date', '')::date; v_to date := coalesce(nullif(p ->> 'to_date', '')::date, nullif(p ->> 'from_date', '')::date);
  v_type text := p ->> 'leave_type'; v_today date := app.local_date(now()); lv public.worker_leave; w public.labour_workers; v_clash text;
  v_cards text;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.workforce_guard(v_project, 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  if v_id is null then raise exception 'Leave id is required'; end if;
  if v_type is null or v_type not in ('annual','sick','unpaid','other') then raise exception 'Choose the kind of leave'; end if;
  if v_from is null then raise exception 'Enter the first day of leave'; end if;
  if v_to < v_from then raise exception 'The last day is before the first day'; end if;
  if v_to - v_from > 366 then raise exception 'Leave cannot be longer than a year'; end if;
  if v_from < v_today - 30 then raise exception 'Leave more than 30 days back goes through the office (payroll correction)'; end if;
  if v_type = 'other' and nullif(trim(p ->> 'reason'), '') is null then raise exception 'Say what the leave is for'; end if;
  select * into w from public.labour_workers where id = (p ->> 'worker_id')::uuid and project_id = v_project;
  if not found then raise exception 'Worker not registered on this project'; end if;
  select * into lv from public.worker_leave where id = v_id for update;
  if found then
    if lv.project_id <> v_project then raise exception 'Leave belongs to another project'; end if;
    if lv.status <> 'requested' then raise exception 'Leave % is % and cannot be changed', lv.number, lv.status; end if;
    if lv.requested_by <> auth.uid() and not app.has_role_txt('office_engineer', 'coordinator', 'manager', 'admin') then
      raise exception 'Only the person who asked for leave % can change it', lv.number;
    end if;
  end if;
  select number into v_clash from public.worker_leave
   where worker_id = w.id and id <> v_id and status in ('requested','approved') and from_date <= v_to and to_date >= v_from limit 1;
  if v_clash is not null then raise exception '% (%) already has leave % on those days', w.full_name, w.badge_no, v_clash; end if;

  insert into public.worker_leave (id, project_id, number, worker_id, leave_type, from_date, to_date, days, reason, requested_by)
  values (v_id, v_project, app.site_doc_no(v_project, 'LV', 'worker_leave', null), w.id, v_type, v_from, v_to, v_to - v_from + 1,
    nullif(trim(p ->> 'reason'), ''), auth.uid())
  on conflict (id) do update set worker_id = excluded.worker_id, leave_type = excluded.leave_type, from_date = excluded.from_date,
    to_date = excluded.to_date, days = excluded.days, reason = excluded.reason;
  select * into lv from public.worker_leave where id = v_id;
  select string_agg(distinct tc.number, ', ') into v_cards from public.time_card_lines l join public.time_cards tc on tc.id = l.time_card_id
   where l.worker_id = w.id and l.work_date between v_from and v_to;
  perform app.notify_roles_txt(v_project, '{office_engineer}', 'Leave to approve — ' || w.full_name,
    initcap(app.leave_label(v_type)) || ', ' || to_char(v_from, 'DD Mon') || ' – ' || to_char(v_to, 'DD Mon'), 'worker_leave', v_id);
  return app.op_done(p, 'save_leave', jsonb_build_object('ok', true, 'id', v_id, 'number', lv.number, 'status', lv.status, 'days', lv.days,
    'time_cards', v_cards));
end $$;

-- {leave_id, action: approve | reject | cancel, comment?}
create or replace function public.leave_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); lv public.worker_leave; a text := p ->> 'action'; c text := nullif(trim(p ->> 'comment'), '');
  w public.labour_workers; v_cards text; v_rost text;
begin
  if v_seen is not null then return v_seen; end if;
  select * into lv from public.worker_leave where id = (p ->> 'leave_id')::uuid for update;
  if not found then raise exception 'Leave not found'; end if;
  select * into w from public.labour_workers where id = lv.worker_id;
  if a not in ('approve', 'reject', 'cancel') then raise exception 'Unknown action %', a; end if;
  if a = 'cancel' then
    perform app.workforce_guard(lv.project_id, 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
    if lv.status not in ('requested', 'approved') then raise exception 'Leave % is % already', lv.number, lv.status; end if;
    if lv.status = 'approved' and not app.has_role_txt('office_engineer', 'coordinator', 'manager', 'admin') then
      raise exception 'Approved leave is cancelled by the office';
    end if;
    if lv.status = 'requested' and lv.requested_by <> auth.uid() and not app.has_role_txt('office_engineer', 'coordinator', 'manager', 'admin') then
      raise exception 'Only the person who asked for leave % can cancel it', lv.number;
    end if;
    if lv.status = 'approved' and c is null then raise exception 'Say why the approved leave is cancelled'; end if;
    update public.worker_leave set status = 'cancelled', decision_comment = coalesce(c, decision_comment) where id = lv.id;
  else
    perform app.workforce_guard(lv.project_id, 'office_engineer', 'coordinator', 'manager', 'admin');
    if lv.status <> 'requested' then raise exception 'Leave % is % — only requested leave can be decided', lv.number, lv.status; end if;
    if lv.requested_by = auth.uid() and not app.has_role_txt('admin') then
      raise exception 'You asked for leave % — another person must decide it', lv.number using errcode = '42501';
    end if;
    if a = 'reject' and c is null then raise exception 'Say why the leave is rejected'; end if;
    -- a planned roster on leave days loses the worker (they cannot be expected)
    if a = 'approve' then
      select string_agg(distinct cr.work_date::text, ', ') into v_rost from public.crew_roster_lines rl join public.crew_rosters cr on cr.id = rl.roster_id
       where rl.worker_id = lv.worker_id and rl.work_date between lv.from_date and lv.to_date;
      delete from public.crew_roster_lines where worker_id = lv.worker_id and work_date between lv.from_date and lv.to_date;
      update public.crew_rosters r set workers = (select count(*) from public.crew_roster_lines where roster_id = r.id)
       where r.project_id = lv.project_id and r.work_date between lv.from_date and lv.to_date;
    end if;
    update public.worker_leave set status = case a when 'approve' then 'approved' else 'rejected' end, decided_by = auth.uid(), decided_at = now(),
      decision_comment = c where id = lv.id;
    perform app.notify_user(lv.requested_by, lv.project_id, 'Leave ' || lv.number || ' ' || case a when 'approve' then 'approved' else 'rejected' end
      || ' — ' || w.full_name, coalesce(c, initcap(app.leave_label(lv.leave_type))), 'worker_leave', lv.id);
  end if;
  -- time cards already recorded on leave days are flagged for the office
  select string_agg(distinct tc.number, ', ') into v_cards from public.time_card_lines l join public.time_cards tc on tc.id = l.time_card_id
   where l.worker_id = lv.worker_id and l.work_date between lv.from_date and lv.to_date;
  return app.op_done(p, 'leave_action', jsonb_build_object('ok', true, 'id', lv.id,
    'status', (select status from public.worker_leave where id = lv.id), 'time_cards', v_cards, 'roster_days_removed', v_rost));
end $$;

-- ---------------------------------------------------------------------------
-- Roster RPCs
-- ---------------------------------------------------------------------------
-- {id, project_id, crew_id, work_date, task_id?, note?, lines: [{worker_id, planned_ot_hours?}]}  (empty lines = clear the day)
create or replace function public.save_roster(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid;
  v_crew uuid := (p ->> 'crew_id')::uuid; v_date date := nullif(p ->> 'work_date', '')::date; v_today date := app.local_date(now());
  r public.crew_rosters; l jsonb; w public.labour_workers; v_st jsonb; v_clash text; v_task uuid := (p ->> 'task_id')::uuid; n int := 0;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.workforce_guard(v_project, 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  if v_id is null then raise exception 'Roster id is required'; end if;
  if v_date is null then raise exception 'Enter the day'; end if;
  if v_date < v_today - 7 or v_date > v_today + 14 then raise exception 'A roster can be planned from 7 days back to 14 days ahead'; end if;
  if not exists (select 1 from public.crews where id = v_crew and project_id = v_project) then raise exception 'Choose a crew of this project'; end if;
  if v_task is not null and not exists (select 1 from public.schedule_tasks where id = v_task and project_id = v_project) then raise exception 'Task not in this project'; end if;
  select * into r from public.crew_rosters where id = v_id for update;
  if found and (r.project_id <> v_project) then raise exception 'Roster belongs to another project'; end if;
  -- one roster per crew and day: re-saving with a new id updates the existing one (two phones planning offline)
  if not found then
    select * into r from public.crew_rosters where crew_id = v_crew and work_date = v_date for update;
    if found then v_id := r.id; end if;
  end if;

  insert into public.crew_rosters (id, project_id, crew_id, work_date, task_id, note, planned_by)
  values (v_id, v_project, v_crew, v_date, v_task, nullif(trim(p ->> 'note'), ''), auth.uid())
  on conflict (id) do update set crew_id = excluded.crew_id, work_date = excluded.work_date, task_id = excluded.task_id, note = excluded.note,
    planned_by = auth.uid();
  delete from public.crew_roster_lines where roster_id = v_id;
  for l in select x from jsonb_array_elements(coalesce(p -> 'lines', '[]')) x loop
    select * into w from public.labour_workers where id = (l ->> 'worker_id')::uuid and project_id = v_project;
    if not found then raise exception 'Worker not registered on this project'; end if;
    if coalesce((l ->> 'planned_ot_hours')::numeric, 0) not between 0 and 12 then raise exception '%: overtime must be 0–12 hours', w.full_name; end if;
    v_st := app.worker_site_status(w.id, v_date);
    if v_st ->> 'status' = 'inactive' then
      raise exception '% (%) cannot be planned: %', w.full_name, w.badge_no, (select string_agg(x, '; ') from jsonb_array_elements_text(v_st -> 'reasons') x);
    end if;
    select c.name into v_clash from public.crew_roster_lines ol join public.crew_rosters o on o.id = ol.roster_id join public.crews c on c.id = o.crew_id
     where ol.worker_id = w.id and ol.work_date = v_date and ol.roster_id <> v_id;
    if v_clash is not null then raise exception '% (%) is already planned with % that day', w.full_name, w.badge_no, v_clash; end if;
    insert into public.crew_roster_lines (roster_id, project_id, worker_id, work_date, planned_ot_hours)
    values (v_id, v_project, w.id, v_date, coalesce((l ->> 'planned_ot_hours')::numeric, 0));
    n := n + 1;
  end loop;
  update public.crew_rosters set workers = n where id = v_id;
  return app.op_done(p, 'save_roster', jsonb_build_object('ok', true, 'id', v_id, 'workers', n));
end $$;

-- Plan vs actual for a day. {project_id, work_date} → {date, rosters, gate_in_use, rows: [...], counts: {...}}
-- Row: {worker_id, badge_no, full_name, trade_name, planned_crew, planned_ot, worked_crew, time_card, card_status, day_value,
--       ot_hours, gate_at, leave, exceptions: [absent|unplanned|overtime|no_gate|on_leave]}
create or replace function public.get_roster_compare(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_project uuid := (p ->> 'project_id')::uuid; v_date date := coalesce(nullif(p ->> 'work_date', '')::date, app.local_date(now()));
  v_rosters int; v_gate boolean; v_rows jsonb;
begin
  if not app.can_see_workforce(v_project) then raise exception 'Not allowed' using errcode = '42501'; end if;
  select count(*) into v_rosters from public.crew_rosters where project_id = v_project and work_date = v_date and workers > 0;
  v_gate := exists (select 1 from public.worker_gate_scans where project_id = v_project and app.local_date(scanned_at) = v_date);
  with plan as (
    select rl.worker_id, c.name as crew, rl.planned_ot_hours as ot from public.crew_roster_lines rl
      join public.crew_rosters r on r.id = rl.roster_id join public.crews c on c.id = r.crew_id
     where rl.project_id = v_project and rl.work_date = v_date),
  act as (
    select l.worker_id, coalesce(c.name, 'No crew') as crew, tc.number, tc.status, l.day_value, l.ot_hours from public.time_card_lines l
      join public.time_cards tc on tc.id = l.time_card_id left join public.crews c on c.id = tc.crew_id
     where l.project_id = v_project and l.work_date = v_date),
  gate as (
    select worker_id, min(scanned_at) as at from public.worker_gate_scans where project_id = v_project and app.local_date(scanned_at) = v_date
     group by worker_id),
  lv as (
    select worker_id, leave_type, number from public.worker_leave where project_id = v_project and status = 'approved' and v_date between from_date and to_date),
  ids as (select worker_id from plan union select worker_id from act union select worker_id from lv),
  rows as (
    select w.id, w.badge_no, w.full_name, coalesce(t.name, w.trade_name) as trade_name, plan.crew as planned_crew, plan.ot as planned_ot,
           act.crew as worked_crew, act.number as time_card, act.status as card_status, act.day_value, act.ot_hours, gate.at as gate_at,
           lv.leave_type, lv.number as leave_no,
           array_remove(array[
             case when plan.worker_id is not null and act.worker_id is null and lv.worker_id is null then 'absent' end,
             case when act.worker_id is not null and plan.worker_id is null and v_rosters > 0 then 'unplanned' end,
             case when act.worker_id is not null and coalesce(act.ot_hours, 0) > coalesce(plan.ot, 0) and (plan.worker_id is not null or v_rosters > 0) then 'overtime' end,
             case when act.worker_id is not null and gate.worker_id is null and v_gate then 'no_gate' end,
             case when lv.worker_id is not null and (act.worker_id is not null or plan.worker_id is not null) then 'on_leave' end], null) as exceptions
    from ids join public.labour_workers w on w.id = ids.worker_id
    left join public.labour_trades t on t.id = w.trade_id
    left join plan on plan.worker_id = w.id left join act on act.worker_id = w.id left join gate on gate.worker_id = w.id left join lv on lv.worker_id = w.id)
  select coalesce(jsonb_agg(jsonb_build_object('worker_id', id, 'badge_no', badge_no, 'full_name', full_name, 'trade_name', trade_name,
      'planned_crew', planned_crew, 'planned_ot', planned_ot, 'worked_crew', worked_crew, 'time_card', time_card, 'card_status', card_status,
      'day_value', day_value, 'ot_hours', ot_hours, 'gate_at', gate_at,
      'leave', case when leave_type is null then null else jsonb_build_object('type', leave_type, 'number', leave_no) end,
      'exceptions', to_jsonb(exceptions)) order by cardinality(exceptions) desc, badge_no), '[]'::jsonb)
    into v_rows from rows;
  return jsonb_build_object('date', v_date, 'rosters', v_rosters, 'gate_in_use', v_gate, 'rows', v_rows,
    'counts', jsonb_build_object(
      'planned', (select count(*) from jsonb_array_elements(v_rows) x where x ->> 'planned_crew' is not null),
      'worked', (select count(*) from jsonb_array_elements(v_rows) x where x ->> 'time_card' is not null),
      'absent', (select count(*) from jsonb_array_elements(v_rows) x where x -> 'exceptions' ? 'absent'),
      'unplanned', (select count(*) from jsonb_array_elements(v_rows) x where x -> 'exceptions' ? 'unplanned'),
      'overtime', (select count(*) from jsonb_array_elements(v_rows) x where x -> 'exceptions' ? 'overtime'),
      'no_gate', (select count(*) from jsonb_array_elements(v_rows) x where x -> 'exceptions' ? 'no_gate'),
      'on_leave', (select count(*) from jsonb_array_elements(v_rows) x where x -> 'exceptions' ? 'on_leave')));
end $$;
revoke execute on function public.get_roster_compare(jsonb) from public;
grant execute on function public.get_roster_compare(jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- Payroll correction RPCs
-- ---------------------------------------------------------------------------
-- {id, project_id, payroll_id, worker_id, kind, work_date?, days?, ot_hours?, amount?, reason}
-- amount defaults to days × daily rate + overtime hours × hourly rate × the payroll's overtime multiplier.
create or replace function public.save_payroll_correction(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid;
  pr public.labour_payrolls; w public.labour_workers; ln public.labour_payroll_lines; cr public.payroll_corrections;
  v_kind text := p ->> 'kind'; v_date date := nullif(p ->> 'work_date', '')::date; v_days numeric := coalesce(nullif(p ->> 'days', '')::numeric, 0);
  v_ot numeric := coalesce(nullif(p ->> 'ot_hours', '')::numeric, 0); v_amount numeric := nullif(p ->> 'amount', '')::numeric;
  v_rate numeric; v_tax_pct numeric; v_tax numeric; v_taken numeric; v_already numeric; v_lv public.worker_leave; v_reason text := nullif(trim(p ->> 'reason'), '');
begin
  if v_seen is not null then return v_seen; end if;
  perform app.workforce_guard(v_project, 'office_engineer', 'coordinator', 'admin');
  if v_id is null then raise exception 'Correction id is required'; end if;
  if v_kind is null or v_kind not in ('supplementary','recovery') then raise exception 'Choose supplementary pay or a recovery'; end if;
  if v_reason is null then raise exception 'Say why the paid payroll needs a correction'; end if;
  select * into pr from public.labour_payrolls where id = (p ->> 'payroll_id')::uuid;
  if not found or pr.project_id <> v_project then raise exception 'Payroll not found on this project'; end if;
  if pr.status <> 'paid' then
    raise exception 'Payroll % is % — correct it directly (return it) until it is paid; corrections are for paid payrolls', pr.number, pr.status;
  end if;
  select * into w from public.labour_workers where id = (p ->> 'worker_id')::uuid and project_id = v_project;
  if not found then raise exception 'Worker not registered on this project'; end if;
  select * into ln from public.labour_payroll_lines where payroll_id = pr.id and worker_id = w.id;
  select * into cr from public.payroll_corrections where id = v_id for update;
  if found then
    if cr.project_id <> v_project then raise exception 'Correction belongs to another project'; end if;
    if cr.status <> 'submitted' then raise exception 'Correction % is % and cannot be changed', cr.number, cr.status; end if;
  end if;
  if v_date is not null and v_date not between pr.period_from and pr.period_to then
    raise exception 'The day must be inside the payroll period (% – %)', to_char(pr.period_from, 'DD Mon'), to_char(pr.period_to, 'DD Mon');
  end if;
  if v_days < 0 or v_ot < 0 then raise exception 'Days and hours cannot be negative'; end if;
  v_rate := coalesce(ln.daily_rate, w.daily_rate, 0);
  if v_amount is null then
    v_amount := round(v_days * v_rate + v_ot * (v_rate / 8) * pr.ot_multiplier, 2);
  end if;
  if coalesce(v_amount, 0) <= 0 then raise exception 'Enter the amount (or the days / overtime hours to pay)'; end if;

  if v_kind = 'recovery' then
    if ln.id is null then raise exception '% (%) was not paid on payroll % — nothing to recover', w.full_name, w.badge_no, pr.number; end if;
    select coalesce(sum(amount), 0) into v_taken from public.payroll_corrections
     where payroll_id = pr.id and worker_id = w.id and kind = 'recovery' and status in ('submitted','approved','settled') and id <> v_id;
    if v_amount + v_taken > ln.gross then
      raise exception 'Recovery of % is more than the % still recoverable from % on payroll %', v_amount, ln.gross - v_taken, w.full_name, pr.number;
    end if;
  else
    if v_date is not null then
      if v_days > 1 then raise exception 'One day can add at most one day of pay'; end if;
      v_lv := app.worker_leave_on(w.id, v_date);
      if v_lv.id is not null then raise exception '% was on approved % (%) that day', w.full_name, app.leave_label(v_lv.leave_type), v_lv.number; end if;
      select coalesce(sum(a.day_value), 0) into v_already from public.labour_attendance a join public.labour_payrolls y on y.id = a.payroll_id and y.status <> 'rejected'
       where a.worker_id = w.id and a.work_date = v_date;
      v_already := v_already + coalesce((select sum(days) from public.payroll_corrections where worker_id = w.id and work_date = v_date and kind = 'supplementary'
                                          and status in ('submitted','approved','settled') and id <> v_id), 0);
      if v_already + v_days > 1 then
        raise exception '% is already paid % day(s) for % — at most one day', w.full_name, v_already, to_char(v_date, 'DD Mon YYYY');
      end if;
    end if;
  end if;
  v_tax_pct := coalesce(ln.tax_pct, w.tax_pct, pr.tax_pct, 0);
  v_tax := round(v_amount * v_tax_pct / 100, 2);

  insert into public.payroll_corrections (id, project_id, number, payroll_id, worker_id, kind, work_date, days, ot_hours, amount, tax_pct, tax, net, reason, prepared_by)
  values (v_id, v_project, app.pay_next_no(v_project, 'PCR', 'payroll_corrections'), pr.id, w.id, v_kind, v_date, v_days, v_ot, v_amount,
    v_tax_pct, v_tax, v_amount - v_tax, v_reason, auth.uid())
  on conflict (id) do update set payroll_id = excluded.payroll_id, worker_id = excluded.worker_id, kind = excluded.kind, work_date = excluded.work_date,
    days = excluded.days, ot_hours = excluded.ot_hours, amount = excluded.amount, tax_pct = excluded.tax_pct, tax = excluded.tax, net = excluded.net,
    reason = excluded.reason;
  select * into cr from public.payroll_corrections where id = v_id;
  perform app.notify_roles_txt(v_project, '{coordinator,manager}', 'Payroll correction to approve — ' || cr.number,
    initcap(v_kind) || ' ' || to_char(v_amount, 'FM999,999,990.00') || ' for ' || w.full_name || ' on ' || pr.number, 'payroll_correction', v_id);
  return app.op_done(p, 'save_payroll_correction', jsonb_build_object('ok', true, 'id', v_id, 'number', cr.number, 'status', cr.status,
    'amount', cr.amount, 'tax', cr.tax, 'net', cr.net));
end $$;

-- {correction_id, action: approve | reject | cancel | settle, comment?, settle_method?, settle_ref?, settle_date?}
create or replace function public.payroll_correction_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); cr public.payroll_corrections; a text := p ->> 'action'; c text := nullif(trim(p ->> 'comment'), '');
  pr public.labour_payrolls; w public.labour_workers; v_m text := p ->> 'settle_method'; v_d date := nullif(p ->> 'settle_date', '')::date;
begin
  if v_seen is not null then return v_seen; end if;
  select * into cr from public.payroll_corrections where id = (p ->> 'correction_id')::uuid for update;
  if not found then raise exception 'Correction not found'; end if;
  select * into pr from public.labour_payrolls where id = cr.payroll_id;
  select * into w from public.labour_workers where id = cr.worker_id;
  if a = 'approve' or a = 'reject' then
    perform app.workforce_guard(cr.project_id, 'coordinator', 'manager', 'admin');
    if cr.status <> 'submitted' then raise exception 'Correction % is % — only a submitted correction can be decided', cr.number, cr.status; end if;
    if cr.prepared_by = auth.uid() then
      raise exception 'You prepared correction % — another person must approve it', cr.number using errcode = '42501';
    end if;
    if a = 'reject' and c is null then raise exception 'Say why the correction is rejected'; end if;
    update public.payroll_corrections set status = case a when 'approve' then 'approved' else 'rejected' end, approved_by = auth.uid(),
      approved_at = now(), decision_comment = c where id = cr.id;
    if a = 'approve' then
      perform app.pay_cost(cr.project_id, cr.number || '-CE', coalesce(cr.work_date, pr.period_to), 'labour', null, null,
        initcap(cr.kind) || ' pay — ' || w.full_name || ' (' || pr.number || '): ' || cr.reason, null, null, null, null,
        case cr.kind when 'recovery' then -cr.amount else cr.amount end, 'payroll', cr.number);
      perform app.notify_roles_txt(cr.project_id, '{finance}', 'Payroll correction to ' || case cr.kind when 'recovery' then 'recover' else 'pay' end
        || ' — ' || cr.number, w.full_name || ': ' || to_char(cr.net, 'FM999,999,990.00') || ' net', 'payroll_correction', cr.id);
    end if;
    perform app.notify_user(cr.prepared_by, cr.project_id, 'Correction ' || cr.number || ' ' || case a when 'approve' then 'approved' else 'rejected' end,
      coalesce(c, w.full_name), 'payroll_correction', cr.id);
  elsif a = 'cancel' then
    perform app.workforce_guard(cr.project_id, 'office_engineer', 'coordinator', 'admin');
    if cr.status <> 'submitted' then raise exception 'Correction % is % — only a submitted correction can be cancelled', cr.number, cr.status; end if;
    update public.payroll_corrections set status = 'cancelled', decision_comment = c where id = cr.id;
  elsif a = 'settle' then
    perform app.workforce_guard(cr.project_id, 'finance', 'admin');
    if cr.status <> 'approved' then raise exception 'Correction % is % — it must be approved before it is settled', cr.number, cr.status; end if;
    if v_m is null or v_m not in ('bank_transfer','cheque','cash','next_payroll') then raise exception 'Choose how it was settled'; end if;
    if v_m = 'next_payroll' and cr.kind <> 'recovery' then raise exception 'Only a recovery can be taken from the next payroll'; end if;
    if v_d is null or v_d > app.eat_date(now()) then raise exception 'Enter the settlement date (not in the future)'; end if;
    if v_m in ('bank_transfer','cheque') and nullif(trim(p ->> 'settle_ref'), '') is null then raise exception 'Enter the transfer / cheque reference'; end if;
    update public.payroll_corrections set status = 'settled', settled_by = auth.uid(), settled_at = now(), settle_method = v_m,
      settle_ref = nullif(trim(p ->> 'settle_ref'), ''), settle_date = v_d where id = cr.id;
    perform app.notify_user(cr.prepared_by, cr.project_id, 'Correction ' || cr.number || ' settled', coalesce(p ->> 'settle_ref', v_m), 'payroll_correction', cr.id);
  else
    raise exception 'Unknown action %', a;
  end if;
  return app.op_done(p, 'payroll_correction_action', jsonb_build_object('ok', true, 'id', cr.id,
    'status', (select status from public.payroll_corrections where id = cr.id)));
end $$;

-- ---------------------------------------------------------------------------
-- Site administration request RPCs
-- ---------------------------------------------------------------------------
-- {id, project_id, category, title, details?, qty?, needed_by?, priority?}  (re-saving an open request edits it)
create or replace function public.save_site_request(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid; sr public.site_admin_requests;
  v_cat text := p ->> 'category'; v_title text := nullif(trim(p ->> 'title'), ''); v_need date := nullif(p ->> 'needed_by', '')::date;
  v_pri text := coalesce(nullif(p ->> 'priority', ''), 'normal');
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_member(v_project);
  if not app.can_see_site_requests(v_project) then raise exception 'Not allowed' using errcode = '42501'; end if;
  if v_id is null then raise exception 'Request id is required'; end if;
  if v_cat is null or v_cat not in ('transport','accommodation','welfare','ppe','other') then raise exception 'Choose what the request is for'; end if;
  if v_title is null then raise exception 'Say what is needed'; end if;
  if v_pri not in ('normal','urgent') then raise exception 'Unknown priority %', v_pri; end if;
  if v_need is not null and v_need < app.local_date(now()) - 1 then raise exception 'The needed-by date is in the past'; end if;
  if nullif(p ->> 'qty', '')::numeric <= 0 then raise exception 'Quantity must be more than zero'; end if;
  select * into sr from public.site_admin_requests where id = v_id for update;
  if found then
    if sr.project_id <> v_project then raise exception 'Request belongs to another project'; end if;
    if sr.status <> 'open' then raise exception 'Request % is % and cannot be changed', sr.number, replace(sr.status, '_', ' '); end if;
    if sr.requested_by <> auth.uid() and not app.has_role_txt('coordinator', 'manager', 'admin') then raise exception 'Only the person who asked can change request %', sr.number; end if;
  end if;
  insert into public.site_admin_requests (id, project_id, number, category, title, details, qty, needed_by, priority, requested_by)
  values (v_id, v_project, app.site_doc_no(v_project, 'SR', 'site_admin_requests', null), v_cat, v_title, nullif(trim(p ->> 'details'), ''),
    nullif(p ->> 'qty', '')::numeric, v_need, v_pri, auth.uid())
  on conflict (id) do update set category = excluded.category, title = excluded.title, details = excluded.details, qty = excluded.qty,
    needed_by = excluded.needed_by, priority = excluded.priority;
  select * into sr from public.site_admin_requests where id = v_id;
  perform app.notify_roles_txt(v_project, '{coordinator}', 'Site request ' || sr.number || case when v_pri = 'urgent' then ' (urgent)' else '' end,
    v_title, 'site_admin_request', v_id, v_pri = 'urgent');
  return app.op_done(p, 'save_site_request', jsonb_build_object('ok', true, 'id', v_id, 'number', sr.number, 'status', sr.status));
end $$;

-- {request_id, action: approve | reject | start | done | cancel | assign, owner_id?, comment?}
create or replace function public.site_request_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); sr public.site_admin_requests; a text := p ->> 'action'; c text := nullif(trim(p ->> 'comment'), '');
  v_owner uuid := nullif(p ->> 'owner_id', '')::uuid; v_mgr boolean;
begin
  if v_seen is not null then return v_seen; end if;
  select * into sr from public.site_admin_requests where id = (p ->> 'request_id')::uuid for update;
  if not found then raise exception 'Request not found'; end if;
  perform app.require_member(sr.project_id);
  if not app.can_see_site_requests(sr.project_id) then raise exception 'Not allowed' using errcode = '42501'; end if;
  v_mgr := app.has_role_txt('coordinator', 'manager', 'admin');
  if v_owner is not null and not exists (select 1 from public.profiles pr where pr.id = v_owner and pr.is_active and not app.is_external_role(pr.role::text)
       and (pr.role = 'admin' or exists (select 1 from public.project_members m where m.project_id = sr.project_id and m.user_id = pr.id))) then
    raise exception 'The owner must be a member of this project';
  end if;
  if a in ('approve', 'reject', 'assign') then
    if not v_mgr then raise exception 'Only the coordinator or manager decides site requests' using errcode = '42501'; end if;
    if a = 'assign' then
      if sr.status not in ('approved', 'in_progress') then raise exception 'Request % is % — approve it first', sr.number, replace(sr.status, '_', ' '); end if;
      if v_owner is null then raise exception 'Choose who handles it'; end if;
      update public.site_admin_requests set owner_id = v_owner where id = sr.id;
    else
      if sr.status <> 'open' then raise exception 'Request % is % — only an open request can be decided', sr.number, replace(sr.status, '_', ' '); end if;
      if sr.requested_by = auth.uid() and not app.has_role_txt('admin') then
        raise exception 'You asked for request % — another person must decide it', sr.number using errcode = '42501';
      end if;
      if a = 'reject' and c is null then raise exception 'Say why the request is rejected'; end if;
      update public.site_admin_requests set status = case a when 'approve' then 'approved' else 'rejected' end, decided_by = auth.uid(), decided_at = now(),
        decision_comment = c, owner_id = case a when 'approve' then coalesce(v_owner, auth.uid()) else owner_id end where id = sr.id;
      perform app.notify_user(sr.requested_by, sr.project_id, 'Site request ' || sr.number || ' ' || case a when 'approve' then 'approved' else 'rejected' end,
        coalesce(c, sr.title), 'site_admin_request', sr.id);
    end if;
    if v_owner is not null then
      perform app.notify_user(v_owner, sr.project_id, 'Site request ' || sr.number || ' is yours to handle', sr.title, 'site_admin_request', sr.id);
    end if;
  elsif a in ('start', 'done') then
    if sr.owner_id is distinct from auth.uid() and not v_mgr then raise exception 'Only the person handling request % can update it', sr.number; end if;
    if a = 'start' and sr.status <> 'approved' then raise exception 'Request % is %', sr.number, replace(sr.status, '_', ' '); end if;
    if a = 'done' and sr.status not in ('approved', 'in_progress') then raise exception 'Request % is %', sr.number, replace(sr.status, '_', ' '); end if;
    update public.site_admin_requests set status = case a when 'start' then 'in_progress' else 'done' end,
      done_note = case a when 'done' then c else done_note end, done_at = case a when 'done' then now() else done_at end where id = sr.id;
    if a = 'done' then
      perform app.notify_user(sr.requested_by, sr.project_id, 'Site request ' || sr.number || ' done', coalesce(c, sr.title), 'site_admin_request', sr.id);
    end if;
  elsif a = 'cancel' then
    if sr.status <> 'open' then raise exception 'Request % is % — only an open request can be cancelled', sr.number, replace(sr.status, '_', ' '); end if;
    if sr.requested_by <> auth.uid() and not v_mgr then raise exception 'Only the person who asked can cancel request %', sr.number; end if;
    update public.site_admin_requests set status = 'cancelled', decision_comment = c where id = sr.id;
  else
    raise exception 'Unknown action %', a;
  end if;
  return app.op_done(p, 'site_request_action', jsonb_build_object('ok', true, 'id', sr.id,
    'status', (select status from public.site_admin_requests where id = sr.id)));
end $$;

-- ---------------------------------------------------------------------------
-- Approvals inbox (kind 'workforce'): leave to decide, corrections to approve / settle, site requests to decide / handle
-- ---------------------------------------------------------------------------
create or replace function app.labour_admin_approvals_for(p_user uuid)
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
    union select pj.id from public.projects pj where v_role = 'admin')
  select 'workforce'::text, 'worker_leave'::text, l.id, l.project_id, l.number,
         'Decide leave — ' || w.full_name || ', ' || app.leave_label(l.leave_type) || ' ' || to_char(l.from_date, 'DD Mon')
           || case when l.to_date > l.from_date then ' – ' || to_char(l.to_date, 'DD Mon') else '' end,
         l.status, l.requested_by, l.updated_at, l.from_date <= v_today + 1, array['approve', 'reject'],
         round((extract(epoch from now() - l.updated_at) / 3600)::numeric, 1)
  from public.worker_leave l join public.labour_workers w on w.id = l.worker_id
  where l.project_id in (select pid from mem) and l.status = 'requested'
    and v_role in ('office_engineer','coordinator','manager','admin') and (l.requested_by <> p_user or v_role = 'admin')
  union all
  select 'workforce', 'payroll_correction', c.id, c.project_id, c.number,
         case c.status when 'submitted' then 'Approve payroll correction — ' else 'Settle payroll correction — ' end
           || w.full_name || ', ' || c.kind || ' ' || to_char(c.net, 'FM999,999,990.00') || ' net (' || y.number || ')',
         c.status, c.prepared_by, c.updated_at, false,
         case c.status when 'submitted' then array['approve', 'reject'] else array['settle'] end,
         round((extract(epoch from now() - c.updated_at) / 3600)::numeric, 1)
  from public.payroll_corrections c join public.labour_workers w on w.id = c.worker_id join public.labour_payrolls y on y.id = c.payroll_id
  where c.project_id in (select pid from mem)
    and ((c.status = 'submitted' and v_role in ('coordinator','manager','admin') and c.prepared_by <> p_user)
      or (c.status = 'approved' and v_role in ('finance','admin')))
  union all
  select 'workforce', 'site_admin_request', s.id, s.project_id, s.number,
         case when s.status = 'open' then 'Decide site request — ' else 'Handle site request — ' end || s.title
           || case when s.needed_by is not null then ' (by ' || to_char(s.needed_by, 'DD Mon') || ')' else '' end,
         s.status, s.requested_by, s.updated_at, s.priority = 'urgent' or coalesce(s.needed_by < v_today, false),
         case when s.status = 'open' then array['approve', 'reject'] when s.status = 'approved' then array['start', 'done'] else array['done'] end,
         round((extract(epoch from now() - s.updated_at) / 3600)::numeric, 1)
  from public.site_admin_requests s
  where s.project_id in (select pid from mem)
    and ((s.status = 'open' and v_role in ('coordinator','manager','admin') and (s.requested_by <> p_user or v_role = 'admin'))
      or (s.status in ('approved','in_progress') and s.owner_id = p_user));
end $$;
revoke execute on function app.labour_admin_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.labour_admin_approvals_for') on conflict do nothing;

notify pgrst, 'reload schema';

-- Signed-in users only: none of the labour admin actions may run for anonymous callers.
revoke execute on function public.save_leave(jsonb), public.leave_action(jsonb), public.save_roster(jsonb),
  public.save_payroll_correction(jsonb), public.payroll_correction_action(jsonb),
  public.save_site_request(jsonb), public.site_request_action(jsonb) from public, anon;
grant execute on function public.save_leave(jsonb), public.leave_action(jsonb), public.save_roster(jsonb),
  public.save_payroll_correction(jsonb), public.payroll_correction_action(jsonb),
  public.save_site_request(jsonb), public.site_request_action(jsonb) to authenticated;

-- =============================================================================
-- WORKFORCE: worker register (induction, certificates, site access) and crew time cards.
--
-- A. Worker register — extends labour_workers (20261103000010) with a badge number, emergency contact and status
--    (active / suspended / left); induction records; certificates & competencies with expiry. A trade may require
--    certificates (labour_trades.required_certs, e.g. welders → welding). Site status of a worker on a day:
--      inactive → not_inducted → cert_missing / cert_expired → allowed   (app.worker_site_status)
--    Security checks a worker at the gate by the signed QR on the ID card (SM1:labour_worker:…) or the badge number
--    (worker_gate_check) and sees only name, trade, photo and the status — no pay or personal data.
-- B. Crew time cards — the site engineer (foreman's shared phone, offline) records who worked today, half / full day,
--    overtime and task, with a crew photo and GPS (flagged when outside the project geofence). The office engineer /
--    coordinator approves. Approved cards feed the payroll attendance (get_time_card_attendance) so nobody types the
--    muster roll twice, and productivity per task (v_task_crew_days).
--    Ghost-worker controls: one card line per worker per day (unique), worker must be active, inducted and
--    certified; a day already on a live payroll cannot be changed; the approver sees gate scans and GPS.
--
-- Personal data (Proclamation 1321/2024): ID number, phone, emergency contact, bank account stay in labour_workers
-- (payment roles; site engineer per 20261103000010). Phones and recorders get v_worker_roster: name, trade, status,
-- induction / certificate validity only. Writes only through the RPCs below (idempotent op_id). Re-runnable.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- A. Worker register
-- ---------------------------------------------------------------------------
alter table public.labour_workers add column if not exists badge_no text;
alter table public.labour_workers add column if not exists status text not null default 'active';
alter table public.labour_workers add column if not exists status_reason text;
alter table public.labour_workers add column if not exists joined_on date;
alter table public.labour_workers add column if not exists emergency_name text;
alter table public.labour_workers add column if not exists emergency_phone text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'labour_workers_status_check') then
    alter table public.labour_workers add constraint labour_workers_status_check check (status in ('active','suspended','left'));
  end if;
end $$;
create unique index if not exists labour_workers_badge_idx on public.labour_workers (project_id, badge_no) where badge_no is not null;

-- badge W-0001 per project; status and is_active kept in step (older screens write is_active)
create or replace function app.trg_worker_register() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if not new.is_active and new.status = 'active' then new.status := 'left'; end if;
    if new.badge_no is null then
      new.badge_no := 'W-' || lpad((coalesce((select max(nullif(regexp_replace(badge_no, '\D', '', 'g'), '')::int)
        from public.labour_workers where project_id = new.project_id and badge_no ~ '^W-\d+$'), 0) + 1)::text, 4, '0');
    end if;
  elsif new.status is distinct from old.status then
    null;
  elsif new.is_active is distinct from old.is_active then
    new.status := case when new.is_active then 'active' else 'left' end;
  end if;
  new.is_active := new.status = 'active';
  return new;
end $$;
drop trigger if exists worker_register on public.labour_workers;
create trigger worker_register before insert or update on public.labour_workers for each row execute function app.trg_worker_register();

-- existing workers get badges in registration order
with n as (
  select id, 'W-' || lpad((row_number() over (partition by project_id order by created_at, id))::text, 4, '0') as b
  from public.labour_workers where badge_no is null)
update public.labour_workers w set badge_no = n.b from n
 where w.id = n.id and not exists (select 1 from public.labour_workers x where x.project_id = w.project_id and x.badge_no = n.b);

-- certificate types (keep in step with CERT_TYPES in shared/contract-workforce.ts)
create or replace function app.cert_types() returns text[] language sql immutable as $$
  select array['welding','electrical','equipment_operator','crane_operator','rigging','scaffolding','working_at_height',
               'first_aid','driving_licence','confined_space','other']
$$;

alter table public.labour_trades add column if not exists required_certs text[] not null default '{}';
update public.labour_trades set required_certs = '{welding}' where name = 'Welder' and required_certs = '{}';
update public.labour_trades set required_certs = '{electrical}' where name = 'Electrician' and required_certs = '{}';
update public.labour_trades set required_certs = '{equipment_operator}' where name = 'Equipment operator' and required_certs = '{}';

create table if not exists public.worker_inductions (
  id              uuid primary key,
  project_id      uuid not null references public.projects (id),
  worker_id       uuid not null references public.labour_workers (id),
  inducted_on     date not null,
  valid_until     date,                         -- null = valid for the project
  presenter_name  text,
  topics          text[] not null default '{}',
  notes           text,
  recorded_by     uuid references public.profiles (id) default auth.uid(),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  check (valid_until is null or valid_until >= inducted_on)
);
create index if not exists worker_inductions_worker_idx on public.worker_inductions (worker_id, inducted_on);

create table if not exists public.worker_certificates (
  id           uuid primary key,
  project_id   uuid not null references public.projects (id),
  worker_id    uuid not null references public.labour_workers (id),
  cert_type    text not null,
  title        text,
  cert_no      text,
  issuer       text,
  issued_on    date,
  expires_on   date,                            -- null = does not expire
  notes        text,
  recorded_by  uuid references public.profiles (id) default auth.uid(),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  deleted_at   timestamptz,
  check (expires_on is null or issued_on is null or expires_on >= issued_on)
);
create index if not exists worker_certificates_worker_idx on public.worker_certificates (worker_id);
create index if not exists worker_certificates_expiry_idx on public.worker_certificates (project_id, expires_on) where deleted_at is null;

-- gate check log: who was checked, by whom, with what result (cross-check for time cards)
create table if not exists public.worker_gate_scans (
  id          uuid primary key default gen_random_uuid(),
  project_id  uuid not null references public.projects (id),
  worker_id   uuid not null references public.labour_workers (id),
  scanned_at  timestamptz not null default now(),
  scanned_by  uuid references public.profiles (id) default auth.uid(),
  how         text not null default 'qr' check (how in ('qr','badge')),
  result      text not null,
  updated_at  timestamptz not null default now()
);
create index if not exists worker_gate_scans_idx on public.worker_gate_scans (project_id, worker_id, scanned_at);

-- ---------------------------------------------------------------------------
-- B. Crews & time cards
-- ---------------------------------------------------------------------------
create table if not exists public.crews (
  id               uuid primary key,
  project_id       uuid not null references public.projects (id),
  name             text not null,
  leader_worker_id uuid references public.labour_workers (id),
  default_task_id  uuid references public.schedule_tasks (id),
  is_active        boolean not null default true,
  created_by       uuid references public.profiles (id) default auth.uid(),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create unique index if not exists crews_name_idx on public.crews (project_id, lower(name));

create table if not exists public.crew_members (
  crew_id     uuid not null references public.crews (id) on delete cascade,
  worker_id   uuid not null references public.labour_workers (id),
  project_id  uuid not null references public.projects (id),
  updated_at  timestamptz not null default now(),
  primary key (crew_id, worker_id)
);

create table if not exists public.time_cards (
  id              uuid primary key,
  project_id      uuid not null references public.projects (id),
  number          text not null,
  crew_id         uuid references public.crews (id),
  work_date       date not null,
  task_id         uuid references public.schedule_tasks (id),
  status          text not null default 'submitted' check (status in ('submitted','approved','returned')),
  workers         int not null default 0,
  man_days        numeric(8,2) not null default 0,
  ot_hours        numeric(8,1) not null default 0,
  gps_lat         double precision check (gps_lat between -90 and 90),
  gps_lng         double precision check (gps_lng between -180 and 180),
  gps_accuracy_m  numeric(8,1),
  gps_outside     boolean,                      -- null = no GPS or no project geofence
  captured_at     timestamptz,
  note            text,
  recorded_by     uuid not null references public.profiles (id) default auth.uid(),
  approved_by     uuid references public.profiles (id),
  approved_at     timestamptz,
  return_comment  text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists time_cards_project_idx on public.time_cards (project_id, work_date, status);
create unique index if not exists time_cards_crew_day_idx on public.time_cards (crew_id, work_date) where crew_id is not null;

create table if not exists public.time_card_lines (
  id            uuid primary key default gen_random_uuid(),
  time_card_id  uuid not null references public.time_cards (id) on delete cascade,
  project_id    uuid not null references public.projects (id),
  worker_id     uuid not null references public.labour_workers (id),
  work_date     date not null,
  day_value     numeric(3,2) not null check (day_value in (0.5, 1)),
  ot_hours      numeric(4,1) not null default 0 check (ot_hours between 0 and 12),
  task_id       uuid references public.schedule_tasks (id),
  updated_at    timestamptz not null default now()
);
create unique index if not exists time_card_lines_worker_day_idx on public.time_card_lines (worker_id, work_date);
create index if not exists time_card_lines_card_idx on public.time_card_lines (time_card_id);

-- ---------------------------------------------------------------------------
-- RLS: site & office roles read; security only through worker_gate_check; writes through RPCs
-- ---------------------------------------------------------------------------
create or replace function app.can_see_workforce(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_member(p_project) and app.has_role_txt('site_engineer', 'office_engineer', 'coordinator', 'manager', 'finance', 'admin')
$$;
revoke execute on function app.can_see_workforce(uuid) from public;
grant execute on function app.can_see_workforce(uuid) to authenticated;

do $$
declare t text;
begin
  foreach t in array array['worker_inductions','worker_certificates','worker_gate_scans','crews','crew_members','time_cards','time_card_lines'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists workforce_read on public.%I', t);
    execute format('create policy workforce_read on public.%I for select to authenticated using (app.can_see_workforce(project_id))', t);
    execute format('drop trigger if exists touch_updated_at on public.%I', t);
    execute format('create trigger touch_updated_at before update on public.%I for each row execute function app.touch_updated_at()', t);
  end loop;
  foreach t in array array['worker_inductions','worker_certificates','crews','time_cards'] loop
    execute format('drop trigger if exists audit on public.%I', t);
    execute format('create trigger audit after insert or update or delete on public.%I for each row execute function app.audit()', t);
  end loop;
end $$;
drop policy if exists security_read on public.worker_gate_scans;
create policy security_read on public.worker_gate_scans for select to authenticated
  using (app.has_role_txt('security') and app.is_member(project_id) and scanned_by = auth.uid());

-- ---------------------------------------------------------------------------
-- Site status of a worker on a day
-- ---------------------------------------------------------------------------
create or replace function app.worker_required_certs(p_worker uuid) returns text[]
language sql stable security definer set search_path = public as $$
  select coalesce((select t.required_certs from public.labour_trades t
                    where t.deleted_at is null and (t.id = w.trade_id or (w.trade_id is null and lower(t.name) = lower(trim(w.trade_name))))
                    order by (t.id = w.trade_id) desc limit 1), '{}')
  from public.labour_workers w where w.id = p_worker
$$;
revoke execute on function app.worker_required_certs(uuid) from public;
-- called by v_worker_roster with the reader's privileges; reveals only a trade's certificate list
grant execute on function app.worker_required_certs(uuid) to authenticated;

-- {status: allowed|inactive|not_inducted|cert_missing|cert_expired, reasons: [text], warnings: [text], inducted_until, required_certs}
create or replace function app.worker_site_status(p_worker uuid, p_on date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  w public.labour_workers; v_reasons text[] := '{}'; v_warn text[] := '{}'; v_status text; v_req text[]; c text;
  v_ind public.worker_inductions; v_valid public.worker_certificates; v_any boolean;
begin
  select * into w from public.labour_workers where id = p_worker;
  if not found then return jsonb_build_object('status', 'unknown', 'reasons', jsonb_build_array('Worker not found')); end if;
  if w.status <> 'active' then
    v_status := 'inactive';
    v_reasons := v_reasons || (case w.status when 'suspended' then 'Suspended' else 'Left the project' end
      || coalesce(': ' || w.status_reason, ''));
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
  -- other (not required) certificates expiring soon are warnings too
  select v_warn || coalesce(array_agg(replace(x.cert_type, '_', ' ') || ' certificate expires ' || to_char(x.expires_on, 'DD Mon YYYY')), '{}')
    into v_warn from public.worker_certificates x
   where x.worker_id = p_worker and x.deleted_at is null and not (x.cert_type = any (v_req))
     and x.expires_on between p_on and p_on + 30;
  return jsonb_build_object('status', coalesce(v_status, 'allowed'), 'reasons', to_jsonb(v_reasons), 'warnings', to_jsonb(v_warn),
    'inducted_until', case when v_ind.id is null then null else coalesce(v_ind.valid_until::text, 'project') end,
    'required_certs', to_jsonb(v_req));
end $$;
revoke execute on function app.worker_site_status(uuid, date) from public;

-- Roster for pickers and phones: no pay or personal data. Rows only for workforce roles of the project.
-- (Definer view on purpose: labour_workers itself is limited to payment roles + site engineers.)
create or replace view public.v_worker_roster with (security_barrier = true) as
select w.id, w.project_id, w.badge_no, w.full_name, w.trade_id, coalesce(t.name, w.trade_name) as trade_name, w.status, w.is_active,
       ind.inducted_until, (ind.inducted_until is not null) as inducted,
       app.worker_required_certs(w.id) as required_certs,
       -- per required type the best certificate (latest expiry, none = never), then the earliest across types
       (select min(x.best) from unnest(app.worker_required_certs(w.id)) r
          cross join lateral (select case when bool_or(c.expires_on is null) then null else max(c.expires_on) end as best
                                from public.worker_certificates c where c.worker_id = w.id and c.cert_type = r and c.deleted_at is null) x) as cert_expires_on,
       array(select r from unnest(app.worker_required_certs(w.id)) r
              where not exists (select 1 from public.worker_certificates c where c.worker_id = w.id and c.cert_type = r and c.deleted_at is null)) as certs_missing,
       w.updated_at
from public.labour_workers w
left join public.labour_trades t on t.id = w.trade_id
left join lateral (select max(coalesce(i.valid_until, '9999-12-31'::date)) as inducted_until
                   from public.worker_inductions i where i.worker_id = w.id) ind on true
where app.can_see_workforce(w.project_id);
grant select on public.v_worker_roster to authenticated;

-- ---------------------------------------------------------------------------
-- Register RPCs
-- ---------------------------------------------------------------------------
create or replace function app.workforce_guard(p_project uuid, variadic p_roles text[]) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  perform app.require_member(p_project);
  perform app.require_role_txt(variadic p_roles);
end $$;
revoke execute on function app.workforce_guard(uuid, text[]) from public;

-- Non-pay profile fields: {worker_id, badge_no?, joined_on?, emergency_name?, emergency_phone?, status?, status_reason?}
create or replace function public.save_worker_profile(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); w public.labour_workers; v_status text := nullif(p ->> 'status', ''); v_badge text := nullif(trim(p ->> 'badge_no'), '');
begin
  if v_seen is not null then return v_seen; end if;
  select * into w from public.labour_workers where id = (p ->> 'worker_id')::uuid for update;
  if not found then raise exception 'Worker not found'; end if;
  perform app.workforce_guard(w.project_id, 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  if v_status is not null and v_status not in ('active','suspended','left') then raise exception 'Unknown status %', v_status; end if;
  if v_status in ('suspended','left') and nullif(trim(p ->> 'status_reason'), '') is null and v_status <> w.status then
    raise exception 'Give the reason the worker is %', case v_status when 'suspended' then 'suspended' else 'leaving' end;
  end if;
  if v_badge is not null and exists (select 1 from public.labour_workers where project_id = w.project_id and badge_no = v_badge and id <> w.id) then
    raise exception 'Badge % is already used', v_badge;
  end if;
  update public.labour_workers set
    badge_no = coalesce(v_badge, badge_no),
    joined_on = case when p ? 'joined_on' then nullif(p ->> 'joined_on', '')::date else joined_on end,
    emergency_name = case when p ? 'emergency_name' then nullif(trim(p ->> 'emergency_name'), '') else emergency_name end,
    emergency_phone = case when p ? 'emergency_phone' then nullif(trim(p ->> 'emergency_phone'), '') else emergency_phone end,
    status = coalesce(v_status, status),
    status_reason = case when v_status = 'active' then null when p ? 'status_reason' then nullif(trim(p ->> 'status_reason'), '') else status_reason end
  where id = w.id;
  return app.op_done(p, 'save_worker_profile', jsonb_build_object('ok', true, 'id', w.id,
    'badge_no', (select badge_no from public.labour_workers where id = w.id), 'status', (select status from public.labour_workers where id = w.id)));
end $$;

-- {id, worker_id, inducted_on, valid_until?, presenter_name?, topics: [text], notes?}
create or replace function public.record_induction(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); w public.labour_workers; v_on date := nullif(p ->> 'inducted_on', '')::date; v_topics text[];
begin
  if v_seen is not null then return v_seen; end if;
  select * into w from public.labour_workers where id = (p ->> 'worker_id')::uuid;
  if not found then raise exception 'Worker not found'; end if;
  perform app.workforce_guard(w.project_id, 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  if v_on is null then raise exception 'Enter the induction date'; end if;
  if v_on > app.local_date(now()) then raise exception 'The induction date cannot be in the future'; end if;
  select coalesce(array_agg(trim(x)) filter (where trim(x) <> ''), '{}') into v_topics from jsonb_array_elements_text(coalesce(p -> 'topics', '[]')) x;
  if cardinality(v_topics) = 0 then raise exception 'Tick the induction topics covered'; end if;
  if exists (select 1 from public.worker_inductions where id = (p ->> 'id')::uuid and worker_id <> w.id) then raise exception 'Induction belongs to another worker'; end if;
  insert into public.worker_inductions (id, project_id, worker_id, inducted_on, valid_until, presenter_name, topics, notes)
  values ((p ->> 'id')::uuid, w.project_id, w.id, v_on, nullif(p ->> 'valid_until', '')::date, nullif(trim(p ->> 'presenter_name'), ''), v_topics,
    nullif(trim(p ->> 'notes'), ''))
  on conflict (id) do update set inducted_on = excluded.inducted_on, valid_until = excluded.valid_until, presenter_name = excluded.presenter_name,
    topics = excluded.topics, notes = excluded.notes;
  update public.labour_workers set updated_at = now() where id = w.id;
  return app.op_done(p, 'record_induction', jsonb_build_object('ok', true, 'id', (p ->> 'id')::uuid,
    'site_status', app.worker_site_status(w.id, app.local_date(now()))));
end $$;

-- {id, worker_id, cert_type, title?, cert_no?, issuer?, issued_on?, expires_on?, notes?, remove?: bool}
create or replace function public.save_worker_certificate(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); w public.labour_workers; c public.worker_certificates; v_id uuid := (p ->> 'id')::uuid;
begin
  if v_seen is not null then return v_seen; end if;
  select * into w from public.labour_workers where id = (p ->> 'worker_id')::uuid;
  if not found then raise exception 'Worker not found'; end if;
  perform app.workforce_guard(w.project_id, 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  select * into c from public.worker_certificates where id = v_id;
  if found and c.worker_id <> w.id then raise exception 'Certificate belongs to another worker'; end if;
  if coalesce((p ->> 'remove')::boolean, false) then
    update public.worker_certificates set deleted_at = now() where id = v_id;
  else
    if not (coalesce(p ->> 'cert_type', '') = any (app.cert_types())) then raise exception 'Choose the certificate type'; end if;
    if p ->> 'cert_type' = 'other' and nullif(trim(p ->> 'title'), '') is null then raise exception 'Name the certificate'; end if;
    if nullif(p ->> 'issued_on', '')::date > app.local_date(now()) then raise exception 'The issue date cannot be in the future'; end if;
    if nullif(p ->> 'expires_on', '')::date < nullif(p ->> 'issued_on', '')::date then raise exception 'The certificate expires before it was issued'; end if;
    insert into public.worker_certificates (id, project_id, worker_id, cert_type, title, cert_no, issuer, issued_on, expires_on, notes)
    values (v_id, w.project_id, w.id, p ->> 'cert_type', nullif(trim(p ->> 'title'), ''), nullif(trim(p ->> 'cert_no'), ''),
      nullif(trim(p ->> 'issuer'), ''), nullif(p ->> 'issued_on', '')::date, nullif(p ->> 'expires_on', '')::date, nullif(trim(p ->> 'notes'), ''))
    on conflict (id) do update set cert_type = excluded.cert_type, title = excluded.title, cert_no = excluded.cert_no, issuer = excluded.issuer,
      issued_on = excluded.issued_on, expires_on = excluded.expires_on, notes = excluded.notes, deleted_at = null;
  end if;
  update public.labour_workers set updated_at = now() where id = w.id;
  return app.op_done(p, 'save_worker_certificate', jsonb_build_object('ok', true, 'id', v_id,
    'site_status', app.worker_site_status(w.id, app.local_date(now()))));
end $$;

-- Which certificates a trade needs: {trade_id, required_certs: [text]} — management only
create or replace function public.set_trade_certs(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_req text[];
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_role_txt('coordinator', 'manager', 'admin');
  select coalesce(array_agg(distinct x), '{}') into v_req from jsonb_array_elements_text(coalesce(p -> 'required_certs', '[]')) x;
  if exists (select 1 from unnest(v_req) r where not (r = any (app.cert_types()))) then raise exception 'Unknown certificate type'; end if;
  update public.labour_trades set required_certs = v_req where id = (p ->> 'trade_id')::uuid;
  if not found then raise exception 'Trade not found'; end if;
  update public.labour_workers set updated_at = now() where trade_id = (p ->> 'trade_id')::uuid;
  return app.op_done(p, 'set_trade_certs', jsonb_build_object('ok', true));
end $$;

-- Gate check by QR (ID card) or badge: {project_id, code? | badge_no?} → status only, logged.
create or replace function public.worker_gate_check(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_project uuid := (p ->> 'project_id')::uuid; q record; w public.labour_workers; v_how text; v_st jsonb; v_today date := app.local_date(now());
  v_photo text; v_card text;
begin
  perform app.workforce_guard(v_project, 'security', 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  if nullif(p ->> 'code', '') is not null then
    select * into q from app.qr_verify(p ->> 'code');
    if not coalesce(q.valid, false) then return jsonb_build_object('ok', false, 'reason', 'This QR code is not genuine'); end if;
    if q.entity_type <> 'labour_worker' then return jsonb_build_object('ok', false, 'reason', 'This QR code is not a worker ID card'); end if;
    if q.project_id <> v_project then return jsonb_build_object('ok', false, 'reason', 'This ID card belongs to another project'); end if;
    select * into w from public.labour_workers where id = q.entity_id and project_id = v_project;
    v_how := 'qr';
  elsif nullif(trim(p ->> 'badge_no'), '') is not null then
    select * into w from public.labour_workers where project_id = v_project and upper(badge_no) = upper(trim(p ->> 'badge_no'));
    v_how := 'badge';
  else
    raise exception 'Scan the ID card or type the badge number';
  end if;
  if w.id is null then return jsonb_build_object('ok', false, 'reason', 'No worker with that ID on this project'); end if;
  v_st := app.worker_site_status(w.id, v_today);
  insert into public.worker_gate_scans (project_id, worker_id, how, result) values (v_project, w.id, v_how, v_st ->> 'status');
  select a.storage_path into v_photo from public.attachments a
   where a.entity_type = 'labour_worker' and a.entity_id = w.id and a.kind = 'photo' and a.deleted_at is null
   order by a.created_at desc limit 1;
  select coalesce(c.name, 'Time card ' || tc.number) into v_card from public.time_card_lines l join public.time_cards tc on tc.id = l.time_card_id
   left join public.crews c on c.id = tc.crew_id where l.worker_id = w.id and l.work_date = v_today;
  return jsonb_build_object('ok', true, 'worker', jsonb_build_object('id', w.id, 'full_name', w.full_name, 'badge_no', w.badge_no,
      'trade', coalesce((select name from public.labour_trades where id = w.trade_id), w.trade_name), 'photo_path', v_photo),
    'status', v_st ->> 'status', 'reasons', v_st -> 'reasons', 'warnings', v_st -> 'warnings', 'on_time_card_today', v_card);
end $$;

-- ---------------------------------------------------------------------------
-- Crews & time cards RPCs
-- ---------------------------------------------------------------------------
-- {id, project_id, name, leader_worker_id?, default_task_id?, is_active?, member_ids: [uuid]}
create or replace function public.save_crew(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid; c public.crews; m uuid;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.workforce_guard(v_project, 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  if nullif(trim(p ->> 'name'), '') is null then raise exception 'Name the crew'; end if;
  select * into c from public.crews where id = v_id;
  if found and c.project_id <> v_project then raise exception 'Crew belongs to another project'; end if;
  if exists (select 1 from public.crews where project_id = v_project and lower(name) = lower(trim(p ->> 'name')) and id <> v_id) then
    raise exception 'A crew named % already exists', trim(p ->> 'name');
  end if;
  if (p ->> 'default_task_id') is not null and not exists (select 1 from public.schedule_tasks where id = (p ->> 'default_task_id')::uuid and project_id = v_project) then
    raise exception 'Task not in this project';
  end if;
  insert into public.crews (id, project_id, name, leader_worker_id, default_task_id, is_active)
  values (v_id, v_project, trim(p ->> 'name'), (p ->> 'leader_worker_id')::uuid, (p ->> 'default_task_id')::uuid, coalesce((p ->> 'is_active')::boolean, true))
  on conflict (id) do update set name = excluded.name, leader_worker_id = excluded.leader_worker_id, default_task_id = excluded.default_task_id,
    is_active = excluded.is_active;
  if p ? 'member_ids' then
    delete from public.crew_members where crew_id = v_id and not (worker_id::text in (select jsonb_array_elements_text(p -> 'member_ids')));
    for m in select x::uuid from jsonb_array_elements_text(p -> 'member_ids') x loop
      if not exists (select 1 from public.labour_workers where id = m and project_id = v_project) then raise exception 'Worker not registered on this project'; end if;
      insert into public.crew_members (crew_id, worker_id, project_id) values (v_id, m, v_project) on conflict do nothing;
    end loop;
  end if;
  return app.op_done(p, 'save_crew', jsonb_build_object('ok', true, 'id', v_id));
end $$;

-- {id, project_id, crew_id?, work_date, task_id?, note?, gps_lat?, gps_lng?, gps_accuracy_m?, captured_at?,
--  lines: [{worker_id, day_value (0.5|1), ot_hours?, task_id?}]}  → submitted (re-saving a returned card resubmits it)
create or replace function public.save_time_card(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid;
  v_date date := nullif(p ->> 'work_date', '')::date; v_today date := app.local_date(now());
  tc public.time_cards; l jsonb; w public.labour_workers; v_st jsonb; v_clash text; v_outside boolean; pr record; v_task uuid; n int := 0;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.workforce_guard(v_project, 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  if v_id is null then raise exception 'Time card id is required'; end if;
  if v_date is null then raise exception 'Enter the work date'; end if;
  if v_date > v_today then raise exception 'A time card cannot be for a future day'; end if;
  if v_date < v_today - 7 then raise exception 'Time cards older than 7 days go through the office (payroll attendance)'; end if;
  if jsonb_array_length(coalesce(p -> 'lines', '[]')) = 0 then raise exception 'Tick the workers who worked'; end if;
  select * into tc from public.time_cards where id = v_id for update;
  if found then
    if tc.project_id <> v_project then raise exception 'Time card belongs to another project'; end if;
    if tc.status = 'approved' then raise exception 'Time card % is approved and cannot be changed', tc.number; end if;
    if tc.recorded_by <> auth.uid() and not app.has_role_txt('office_engineer', 'coordinator', 'manager', 'admin') then
      raise exception 'Only the person who recorded time card % can change it', tc.number;
    end if;
  end if;
  if (p ->> 'crew_id') is not null then
    if not exists (select 1 from public.crews where id = (p ->> 'crew_id')::uuid and project_id = v_project) then raise exception 'Crew not in this project'; end if;
    select number into v_clash from public.time_cards where crew_id = (p ->> 'crew_id')::uuid and work_date = v_date and id <> v_id;
    if v_clash is not null then raise exception 'This crew already has time card % for that day — edit that one', v_clash; end if;
  end if;
  v_task := (p ->> 'task_id')::uuid;
  if v_task is not null and not exists (select 1 from public.schedule_tasks where id = v_task and project_id = v_project) then raise exception 'Task not in this project'; end if;

  -- geofence
  select site_lat, site_lng, site_radius_m into pr from public.projects where id = v_project;
  if (p ->> 'gps_lat') is not null and (p ->> 'gps_lng') is not null and pr.site_lat is not null and pr.site_lng is not null then
    v_outside := app.distance_m((p ->> 'gps_lat')::float8, (p ->> 'gps_lng')::float8, pr.site_lat, pr.site_lng)
                 > coalesce(pr.site_radius_m, 300) + least(coalesce((p ->> 'gps_accuracy_m')::numeric, 0), 200);
  end if;

  insert into public.time_cards (id, project_id, number, crew_id, work_date, task_id, status, gps_lat, gps_lng, gps_accuracy_m, gps_outside, captured_at, note, recorded_by)
  values (v_id, v_project, app.site_doc_no(v_project, 'TC', 'time_cards', null), (p ->> 'crew_id')::uuid, v_date, v_task, 'submitted',
    (p ->> 'gps_lat')::float8, (p ->> 'gps_lng')::float8, (p ->> 'gps_accuracy_m')::numeric, v_outside,
    coalesce(nullif(p ->> 'captured_at', '')::timestamptz, now()), nullif(trim(p ->> 'note'), ''), auth.uid())
  on conflict (id) do update set crew_id = excluded.crew_id, work_date = excluded.work_date, task_id = excluded.task_id, status = 'submitted',
    gps_lat = coalesce(excluded.gps_lat, public.time_cards.gps_lat), gps_lng = coalesce(excluded.gps_lng, public.time_cards.gps_lng),
    gps_accuracy_m = coalesce(excluded.gps_accuracy_m, public.time_cards.gps_accuracy_m),
    gps_outside = coalesce(excluded.gps_outside, public.time_cards.gps_outside), note = excluded.note, return_comment = null;

  delete from public.time_card_lines where time_card_id = v_id;
  for l in select x from jsonb_array_elements(p -> 'lines') x loop
    select * into w from public.labour_workers where id = (l ->> 'worker_id')::uuid and project_id = v_project;
    if not found then raise exception 'Worker not registered on this project'; end if;
    if coalesce((l ->> 'day_value')::numeric, 0) not in (0.5, 1) then raise exception '%: mark a half or full day', w.full_name; end if;
    if coalesce((l ->> 'ot_hours')::numeric, 0) not between 0 and 12 then raise exception '%: overtime must be 0–12 hours', w.full_name; end if;
    v_st := app.worker_site_status(w.id, v_date);
    if v_st ->> 'status' <> 'allowed' then
      raise exception '% (%) cannot be on a time card: %', w.full_name, w.badge_no, (select string_agg(x, '; ') from jsonb_array_elements_text(v_st -> 'reasons') x);
    end if;
    select coalesce(c.name, 'time card ' || o.number) into v_clash from public.time_card_lines ol join public.time_cards o on o.id = ol.time_card_id
      left join public.crews c on c.id = o.crew_id
     where ol.worker_id = w.id and ol.work_date = v_date and ol.time_card_id <> v_id;
    if v_clash is not null then raise exception '% (%) is already on % for this day', w.full_name, w.badge_no, v_clash; end if;
    select y.number into v_clash from public.labour_attendance a join public.labour_payrolls y on y.id = a.payroll_id and y.status <> 'rejected'
     where a.worker_id = w.id and a.work_date = v_date limit 1;
    if v_clash is not null then raise exception '% (%) is already paid for this day on payroll %', w.full_name, w.badge_no, v_clash; end if;
    if (l ->> 'task_id') is not null and not exists (select 1 from public.schedule_tasks where id = (l ->> 'task_id')::uuid and project_id = v_project) then
      raise exception 'Task not in this project';
    end if;
    insert into public.time_card_lines (time_card_id, project_id, worker_id, work_date, day_value, ot_hours, task_id)
    values (v_id, v_project, w.id, v_date, (l ->> 'day_value')::numeric, coalesce((l ->> 'ot_hours')::numeric, 0), coalesce((l ->> 'task_id')::uuid, v_task));
    n := n + 1;
  end loop;
  update public.time_cards set workers = n,
    man_days = (select coalesce(sum(day_value), 0) from public.time_card_lines where time_card_id = v_id),
    ot_hours = (select coalesce(sum(ot_hours), 0) from public.time_card_lines where time_card_id = v_id)
  where id = v_id;
  select * into tc from public.time_cards where id = v_id;
  return app.op_done(p, 'save_time_card', jsonb_build_object('ok', true, 'id', v_id, 'number', tc.number, 'status', tc.status,
    'workers', tc.workers, 'man_days', tc.man_days, 'gps_outside', tc.gps_outside));
end $$;

-- {time_card_id, action: approve | return, comment?}
create or replace function public.time_card_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); tc public.time_cards; a text := p ->> 'action'; c text := nullif(trim(p ->> 'comment'), '');
begin
  if v_seen is not null then return v_seen; end if;
  select * into tc from public.time_cards where id = (p ->> 'time_card_id')::uuid for update;
  if not found then raise exception 'Time card not found'; end if;
  perform app.workforce_guard(tc.project_id, 'office_engineer', 'coordinator', 'manager', 'admin');
  if a not in ('approve', 'return') then raise exception 'Unknown action %', a; end if;
  if tc.status <> 'submitted' then raise exception 'Time card % is % — only a submitted card can be %', tc.number, tc.status,
    case a when 'approve' then 'approved' else 'returned' end; end if;
  if tc.recorded_by = auth.uid() and not app.has_role_txt('admin') then
    raise exception 'You recorded time card % — another person must approve it', tc.number using errcode = '42501';
  end if;
  if a = 'return' then
    if c is null then raise exception 'Say what needs correcting'; end if;
    update public.time_cards set status = 'returned', return_comment = c where id = tc.id;
    perform app.notify_user(tc.recorded_by, tc.project_id, 'Time card ' || tc.number || ' returned', c, 'time_card', tc.id);
  else
    update public.time_cards set status = 'approved', approved_by = auth.uid(), approved_at = now(), return_comment = null where id = tc.id;
  end if;
  return app.op_done(p, 'time_card_action', jsonb_build_object('ok', true, 'id', tc.id, 'status', (select status from public.time_cards where id = tc.id)));
end $$;

-- Payroll hand-off: approved time-card days in the period not yet on another live payroll.
-- {project_id, period_from, period_to, payroll_id?} → [{worker_id, work_date, day_value, ot_hours, task_id, time_card}]
create or replace function public.get_time_card_attendance(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid;
begin
  perform app.workforce_guard(v_project, 'office_engineer', 'coordinator', 'admin');
  return coalesce((select jsonb_agg(jsonb_build_object('worker_id', l.worker_id, 'work_date', l.work_date, 'day_value', l.day_value,
      'ot_hours', l.ot_hours, 'task_id', l.task_id, 'time_card', tc.number) order by l.worker_id, l.work_date)
    from public.time_card_lines l join public.time_cards tc on tc.id = l.time_card_id and tc.status = 'approved'
    where l.project_id = v_project and l.work_date between (p ->> 'period_from')::date and (p ->> 'period_to')::date
      and not exists (select 1 from public.labour_attendance a join public.labour_payrolls y on y.id = a.payroll_id and y.status <> 'rejected'
                       where a.worker_id = l.worker_id and a.work_date = l.work_date
                         and a.payroll_id is distinct from nullif(p ->> 'payroll_id', '')::uuid)), '[]'::jsonb);
end $$;

-- Productivity input: crew man-days per task and day (approved and submitted cards).
create or replace view public.v_task_crew_days with (security_invoker = true) as
select l.project_id, l.task_id, l.work_date, count(*)::int as workers, sum(l.day_value) as man_days, sum(l.ot_hours) as ot_hours,
       bool_and(tc.status = 'approved') as all_approved
from public.time_card_lines l join public.time_cards tc on tc.id = l.time_card_id
where l.task_id is not null
group by l.project_id, l.task_id, l.work_date;
grant select on public.v_task_crew_days to authenticated;

-- ---------------------------------------------------------------------------
-- Approvals inbox (kind 'workforce')
-- ---------------------------------------------------------------------------
create or replace function app.workforce_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
declare v_role text; v_today date := app.local_date(now());
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null then return; end if;
  return query
  with mem as (
    select pm.project_id as pid from public.project_members pm where pm.user_id = p_user
    union select pj.id from public.projects pj where v_role = 'admin')
  -- time cards to approve (not your own)
  select 'workforce'::text, 'time_card'::text, tc.id, tc.project_id, tc.number,
         'Approve time card — ' || coalesce(c.name, 'crew') || ', ' || tc.workers || ' worker' || case when tc.workers = 1 then '' else 's' end
           || ', ' || to_char(tc.work_date, 'DD Mon') || case when tc.gps_outside then ' (recorded off site)' else '' end,
         tc.status, tc.recorded_by, tc.updated_at, coalesce(tc.gps_outside, false) or tc.work_date < v_today - 2, array['approve', 'return'],
         round((extract(epoch from now() - tc.updated_at) / 3600)::numeric, 1)
  from public.time_cards tc left join public.crews c on c.id = tc.crew_id
  where tc.project_id in (select pid from mem) and tc.status = 'submitted'
    and v_role in ('office_engineer','coordinator','manager','admin') and (tc.recorded_by <> p_user or v_role = 'admin')
  union all
  -- returned time cards back to the recorder
  select 'workforce', 'time_card', tc.id, tc.project_id, tc.number,
         'Correct time card — ' || coalesce(tc.return_comment, ''), tc.status, tc.recorded_by, tc.updated_at, false, array['edit'],
         round((extract(epoch from now() - tc.updated_at) / 3600)::numeric, 1)
  from public.time_cards tc
  where tc.project_id in (select pid from mem) and tc.status = 'returned' and tc.recorded_by = p_user
  union all
  -- certificates of active workers expired or expiring within 30 days (one item per certificate)
  select 'workforce', 'worker_certificate', x.id, x.project_id, w.badge_no,
         case when x.expires_on < v_today then 'Certificate expired — ' else 'Certificate expires ' || to_char(x.expires_on, 'DD Mon') || ' — ' end
           || w.full_name || ', ' || replace(x.cert_type, '_', ' '),
         case when x.expires_on < v_today then 'expired' else 'expiring' end, x.recorded_by, x.expires_on::timestamptz,
         x.expires_on < v_today and x.cert_type = any (app.worker_required_certs(w.id)), array['renew'],
         round((extract(epoch from now() - x.expires_on::timestamptz) / 3600)::numeric, 1)
  from public.worker_certificates x join public.labour_workers w on w.id = x.worker_id and w.status = 'active'
  where x.project_id in (select pid from mem) and x.deleted_at is null and x.expires_on <= v_today + 30
    and v_role in ('site_engineer','office_engineer','coordinator','admin')
    and not exists (select 1 from public.worker_certificates y where y.worker_id = x.worker_id and y.cert_type = x.cert_type and y.deleted_at is null
                     and y.id <> x.id and (y.expires_on is null or y.expires_on > x.expires_on));
end $$;
revoke execute on function app.workforce_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.workforce_approvals_for') on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Attachment privacy: certificate scans and crew time-card photos only for workforce roles; worker photos
-- also for security (gate check). Added as extra restrictive policies so app.attachment_visible stays shared.
-- ---------------------------------------------------------------------------
create or replace function app.workforce_attachment_ok(p_entity_type text, p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when p_entity_type in ('worker_certificate','time_card') then app.can_see_workforce(p_project)
    when p_entity_type = 'labour_worker' then app.can_see_workforce(p_project) or (app.is_member(p_project) and app.has_role_txt('security'))
    else true
  end
$$;
revoke execute on function app.workforce_attachment_ok(text, uuid) from public;
grant execute on function app.workforce_attachment_ok(text, uuid) to authenticated;

create or replace function app.workforce_storage_ok(p_name text) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare f text[] := storage.foldername(p_name); v_project uuid;
begin
  if coalesce(f[2], '') not in ('worker_certificate','time_card','labour_worker') then return true; end if;
  begin v_project := f[1]::uuid; exception when others then return false; end;
  return app.workforce_attachment_ok(f[2], v_project);
end $$;
revoke execute on function app.workforce_storage_ok(text) from public;
grant execute on function app.workforce_storage_ok(text) to authenticated;

drop policy if exists workforce_attach_read on public.attachments;
create policy workforce_attach_read on public.attachments as restrictive for select to authenticated
  using (app.workforce_attachment_ok(entity_type, project_id));
drop policy if exists workforce_attach_insert on public.attachments;
create policy workforce_attach_insert on public.attachments as restrictive for insert to authenticated
  with check (app.workforce_attachment_ok(entity_type, project_id));
drop policy if exists workforce_objects_read on storage.objects;
create policy workforce_objects_read on storage.objects as restrictive for select to authenticated
  using (bucket_id <> 'attachments' or app.workforce_storage_ok(name));
drop policy if exists workforce_objects_insert on storage.objects;
create policy workforce_objects_insert on storage.objects as restrictive for insert to authenticated
  with check (bucket_id <> 'attachments' or app.workforce_storage_ok(name));

-- Contractual notice register (31 Dec; spec M24 "contract administration and changes").
--
-- Every notice under the contract — sent or received — with its deadline:
--   contract_notices          type (delay, claim, EOT, variation, instruction, suspension, defects, payment, termination, other),
--                             direction (outgoing = we send it, incoming = we received it), event date, date discovered,
--                             notice period → contractual deadline, sender / recipient, reference, signatory,
--                             delivery method + evidence (attachments, entity 'contract_notice'), response due,
--                             status draft → issued → acknowledged → responded → closed (or time_barred), source link
--                             (RFI / site instruction, variation, EOT claim, meeting action).
--   contract_notice_periods   per project and notice type: notice period and response period in days
--                             (defaults: claim / EOT / delay = the contract admin claim notice days, others 28; response 14).
--   EOT claims (20261105000040) appear in the register automatically: one notice per claim, kept in step with the claim.
--   v_contract_notices        register with deadline, days left, late / overdue flags.
--   Reminders: inbox "to do" items (kind 'office') and a daily notification (cron sm-notice-reminders).
-- Internal project members read the register (no cost data in it); externals read nothing. Safe to run again.

create table if not exists public.contract_notice_periods (
  project_id     uuid not null references public.projects (id) on delete cascade,
  notice_type    text not null,
  notice_days    int not null check (notice_days between 1 and 365),
  response_days  int not null default 14 check (response_days between 1 and 365),
  updated_by     uuid references public.profiles (id),
  updated_at     timestamptz not null default now(),
  primary key (project_id, notice_type)
);

create table if not exists public.contract_notices (
  id               uuid primary key,
  project_id       uuid not null references public.projects (id),
  number           text not null,
  notice_type      text not null check (notice_type in ('delay','claim','eot','variation','instruction','suspension','defects',
                     'payment','termination','other')),
  direction        text not null default 'outgoing' check (direction in ('outgoing','incoming')),
  title            text not null,
  description      text,
  event_date       date,
  discovered_on    date,
  notice_days      int check (notice_days between 1 and 365),
  deadline         date,                                   -- latest date to issue (outgoing) / record (incoming)
  sender           text,
  recipient        text,
  reference        text,
  signatory        text,
  delivery_method  text check (delivery_method in ('hand','email','letter','courier','portal','other')),
  issued_on        date,
  issued_late      boolean not null default false,
  acknowledged_on  date,
  response_due     date,
  responded_on     date,
  response_ref     text,
  response_note    text,
  status           text not null default 'draft' check (status in ('draft','issued','acknowledged','responded','closed','time_barred')),
  closed_reason    text,
  source_type      text check (source_type in ('rfi','site_instruction','variation','eot_claim','meeting_action','other')),
  source_id        uuid,
  eot_claim_id     uuid unique references public.eot_claims (id),
  owner_id         uuid references public.profiles (id),
  last_reminded_on date,
  created_by       uuid not null references public.profiles (id),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (project_id, number)
);
create index if not exists contract_notices_project_idx on public.contract_notices (project_id, status);

do $$
declare t text;
begin
  foreach t in array array['contract_notice_periods','contract_notices'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke insert, update, delete on public.%I from anon, authenticated', t);
    execute format('drop trigger if exists touch_updated_at on public.%I', t);
    execute format('create trigger touch_updated_at before update on public.%I for each row execute function app.touch_updated_at()', t);
    execute format('drop policy if exists member_read on public.%I', t);
    execute format('create policy member_read on public.%I for select to authenticated using (app.is_member(project_id) and not app.is_external())', t);
  end loop;
  drop trigger if exists audit on public.contract_notices;
  create trigger audit after insert or update or delete on public.contract_notices for each row execute function app.audit();
end $$;

-- ---------------------------------------------------------------------------
-- helpers
-- ---------------------------------------------------------------------------
create or replace function app.notice_periods(p_project uuid, p_type text, out notice_days int, out response_days int)
language sql stable security definer set search_path = public as $$
  select coalesce(s.notice_days, case when p_type in ('claim','eot','delay') then (app.ca_settings(p_project)).claim_notice_days else 28 end),
         coalesce(s.response_days, 14)
  from (select 1) x left join public.contract_notice_periods s on s.project_id = p_project and s.notice_type = p_type
$$;
revoke execute on function app.notice_periods(uuid, text) from public;

create or replace function app.notice_type_label(p_type text) returns text
language sql immutable as $$
  select case p_type when 'delay' then 'Delay notice' when 'claim' then 'Claim notice' when 'eot' then 'Extension of time'
    when 'variation' then 'Variation notice' when 'instruction' then 'Instruction' when 'suspension' then 'Suspension'
    when 'defects' then 'Defects notice' when 'payment' then 'Payment notice' when 'termination' then 'Termination' else 'Notice' end
$$;

-- Deadline from the event (or the day it was discovered, if later) plus the notice period.
create or replace function app.notice_deadline(p_event date, p_discovered date, p_days int) returns date
language sql immutable as $$
  select case when coalesce(p_discovered, p_event) is null or p_days is null then null
              else greatest(coalesce(p_event, p_discovered), coalesce(p_discovered, p_event)) + p_days end
$$;

-- ---------------------------------------------------------------------------
-- register
-- ---------------------------------------------------------------------------
create or replace view public.v_contract_notices with (security_invoker = true) as
  select n.*, app.notice_type_label(n.notice_type) as type_label,
         pr.full_name as owner_name,
         case when n.status = 'draft' and n.deadline is not null then n.deadline - app.local_date(now()) end as days_left,
         (n.status = 'draft' and n.deadline is not null and n.deadline < app.local_date(now())) as is_overdue,
         (n.status in ('issued','acknowledged') and n.response_due is not null and n.response_due < app.local_date(now())) as response_overdue,
         case n.direction when 'incoming' then 'We must respond' else 'Awaiting their response' end as response_side
  from public.contract_notices n
  left join public.profiles pr on pr.id = n.owner_id;
grant select on public.v_contract_notices to authenticated;

-- {id, project_id, notice_type, direction?, title, description?, event_date?, discovered_on?, sender?, recipient?, reference?,
--  signatory?, delivery_method?, owner_id?, source_type?, source_id?, issued_on? (incoming: date received), response_due?}
-- Creates or edits a draft (incoming notices are recorded as received straight away).
create or replace function public.save_contract_notice(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid());
  v_project uuid := (p ->> 'project_id')::uuid; n public.contract_notices; v_type text := coalesce(p ->> 'notice_type', 'other');
  v_dir text := coalesce(p ->> 'direction', 'outgoing'); per record; v_event date; v_disc date; v_no text; v_received date;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.ca_guard(v_project, 'office_engineer', 'coordinator', 'manager', 'admin');
  if nullif(trim(p ->> 'title'), '') is null then raise exception 'Give the notice a short title'; end if;
  if v_type not in ('delay','claim','eot','variation','instruction','suspension','defects','payment','termination','other') then
    raise exception 'Unknown notice type %', v_type;
  end if;
  if v_dir not in ('outgoing','incoming') then raise exception 'Direction must be outgoing or incoming'; end if;
  select * into n from public.contract_notices where id = v_id for update;
  if found then
    if n.project_id <> v_project then raise exception 'Notice belongs to another project'; end if;
    if n.eot_claim_id is not null then raise exception '% follows EOT claim — change it on the claim', n.number; end if;
    if n.status not in ('draft') and not (n.direction = 'incoming' and n.status = 'issued') then
      raise exception '% is % — it can no longer be edited', n.number, replace(n.status, '_', ' ');
    end if;
  end if;
  v_event := nullif(p ->> 'event_date', '')::date;
  v_disc := nullif(p ->> 'discovered_on', '')::date;
  if v_event is not null and v_event > app.local_date(now()) + 1 then raise exception 'The event date is in the future'; end if;
  if v_disc is not null and v_event is not null and v_disc < v_event then raise exception 'It cannot be discovered before it happened'; end if;
  per := app.notice_periods(v_project, v_type);
  v_received := case when v_dir = 'incoming' then coalesce(nullif(p ->> 'issued_on', '')::date, app.local_date(now())) end;
  v_no := coalesce(n.number, app.ca_next_no(v_project, 'public.contract_notices', 'NTC'));
  insert into public.contract_notices (id, project_id, number, notice_type, direction, title, description, event_date, discovered_on,
    notice_days, deadline, sender, recipient, reference, signatory, delivery_method, owner_id, source_type, source_id,
    status, issued_on, response_due, created_by)
  values (v_id, v_project, v_no, v_type, v_dir, trim(p ->> 'title'), nullif(trim(p ->> 'description'), ''), v_event, v_disc,
    per.notice_days, app.notice_deadline(v_event, v_disc, per.notice_days),
    nullif(trim(p ->> 'sender'), ''), nullif(trim(p ->> 'recipient'), ''), nullif(trim(p ->> 'reference'), ''),
    nullif(trim(p ->> 'signatory'), ''), nullif(p ->> 'delivery_method', ''), coalesce(nullif(p ->> 'owner_id', '')::uuid, auth.uid()),
    nullif(p ->> 'source_type', ''), nullif(p ->> 'source_id', '')::uuid,
    case when v_dir = 'incoming' then 'issued' else 'draft' end, v_received,
    coalesce(nullif(p ->> 'response_due', '')::date, v_received + per.response_days), auth.uid())
  on conflict (id) do update set notice_type = excluded.notice_type, direction = excluded.direction, title = excluded.title,
    description = excluded.description, event_date = excluded.event_date, discovered_on = excluded.discovered_on,
    notice_days = excluded.notice_days, deadline = excluded.deadline, sender = excluded.sender, recipient = excluded.recipient,
    reference = excluded.reference, signatory = excluded.signatory, delivery_method = excluded.delivery_method,
    owner_id = excluded.owner_id, source_type = excluded.source_type, source_id = excluded.source_id,
    issued_on = coalesce(excluded.issued_on, public.contract_notices.issued_on),
    response_due = coalesce(excluded.response_due, public.contract_notices.response_due);
  select * into n from public.contract_notices where id = v_id;
  return app.op_done(p, 'save_contract_notice', jsonb_build_object('ok', true, 'id', v_id, 'number', n.number, 'status', n.status,
    'deadline', n.deadline, 'response_due', n.response_due));
end $$;

-- {notice_id, action: 'issue' (issued_on?, reference?, delivery_method?, signatory?, recipient?)
--   | 'acknowledge' (acknowledged_on?) | 'respond' (responded_on?, response_ref?, note?) | 'close' (reason)
--   | 'time_bar' (reason) | 'reopen' (reason)}
create or replace function public.contract_notice_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); n public.contract_notices; a text := p ->> 'action'; v_date date; per record; v_reason text;
begin
  if v_seen is not null then return v_seen; end if;
  select * into n from public.contract_notices where id = (p ->> 'notice_id')::uuid for update;
  if not found then raise exception 'Notice not found'; end if;
  perform app.ca_guard(n.project_id, 'office_engineer', 'coordinator', 'manager', 'admin');
  v_reason := nullif(trim(p ->> 'reason'), '');
  if n.eot_claim_id is not null and a in ('issue', 'close', 'time_bar', 'reopen') then
    raise exception '% follows EOT claim — send the notice or decide it on the claim', n.number;
  end if;
  if a = 'issue' then
    if n.status <> 'draft' then raise exception '% was already issued', n.number; end if;
    if n.direction <> 'outgoing' then raise exception 'Incoming notices are recorded as received'; end if;
    if app.my_role()::text = 'office_engineer' and n.notice_type in ('claim','eot','suspension','termination') then
      raise exception 'A % is issued by the coordinator or manager', lower(app.notice_type_label(n.notice_type)) using errcode = '42501';
    end if;
    v_date := coalesce(nullif(p ->> 'issued_on', '')::date, app.local_date(now()));
    if v_date > app.local_date(now()) then raise exception 'The issue date is in the future'; end if;
    per := app.notice_periods(n.project_id, n.notice_type);
    update public.contract_notices set status = 'issued', issued_on = v_date,
      issued_late = (deadline is not null and v_date > deadline),
      reference = coalesce(nullif(trim(p ->> 'reference'), ''), reference),
      delivery_method = coalesce(nullif(p ->> 'delivery_method', ''), delivery_method),
      signatory = coalesce(nullif(trim(p ->> 'signatory'), ''), signatory),
      recipient = coalesce(nullif(trim(p ->> 'recipient'), ''), recipient),
      response_due = coalesce(response_due, v_date + per.response_days)
    where id = n.id;
    if n.deadline is not null and v_date > n.deadline then
      perform app.notify_roles_txt(n.project_id, array['coordinator', 'manager'], n.number || ' issued after its deadline',
        n.title || ' — deadline was ' || to_char(n.deadline, 'DD Mon YYYY'), 'contract_notice', n.id, true);
    end if;
  elsif a = 'acknowledge' then
    if n.status <> 'issued' then raise exception 'Only an issued notice can be acknowledged'; end if;
    update public.contract_notices set status = 'acknowledged',
      acknowledged_on = coalesce(nullif(p ->> 'acknowledged_on', '')::date, app.local_date(now())) where id = n.id;
  elsif a = 'respond' then
    if n.status not in ('issued', 'acknowledged') then raise exception 'Only an issued notice can get a response'; end if;
    update public.contract_notices set status = 'responded',
      responded_on = coalesce(nullif(p ->> 'responded_on', '')::date, app.local_date(now())),
      response_ref = coalesce(nullif(trim(p ->> 'response_ref'), ''), response_ref),
      response_note = coalesce(nullif(trim(p ->> 'note'), ''), response_note) where id = n.id;
  elsif a = 'close' then
    if n.status in ('closed', 'time_barred') then raise exception '% is already closed', n.number; end if;
    if v_reason is null then raise exception 'Say why the notice is closed'; end if;
    update public.contract_notices set status = 'closed', closed_reason = v_reason where id = n.id;
  elsif a = 'time_bar' then
    if n.status <> 'draft' then raise exception 'Only a notice not yet issued can be marked time-barred'; end if;
    if v_reason is null then raise exception 'Say why the notice is time-barred'; end if;
    perform app.require_role_txt('coordinator', 'manager', 'admin');
    update public.contract_notices set status = 'time_barred', closed_reason = v_reason where id = n.id;
    perform app.notify_roles_txt(n.project_id, array['manager'], n.number || ' is time-barred', n.title || ' — ' || v_reason,
      'contract_notice', n.id, true);
  elsif a = 'reopen' then
    if n.status not in ('closed', 'time_barred') then raise exception 'Only a closed notice can be reopened'; end if;
    if v_reason is null then raise exception 'Say why the notice is reopened'; end if;
    perform app.require_role_txt('coordinator', 'manager', 'admin');
    update public.contract_notices set
      status = case when issued_on is null then 'draft' when responded_on is not null then 'responded'
                    when acknowledged_on is not null then 'acknowledged' else 'issued' end,
      closed_reason = 'Reopened: ' || v_reason where id = n.id;
  else
    raise exception 'Unknown action %', a;
  end if;
  select * into n from public.contract_notices where id = n.id;
  return app.op_done(p, 'contract_notice_action', jsonb_build_object('ok', true, 'id', n.id, 'number', n.number, 'status', n.status,
    'issued_late', n.issued_late));
end $$;

-- {project_id, periods: [{notice_type, notice_days, response_days?}]}
create or replace function public.save_notice_periods(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_project uuid := (p ->> 'project_id')::uuid; x record;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.ca_guard(v_project, 'coordinator', 'manager', 'admin');
  for x in select * from jsonb_to_recordset(coalesce(p -> 'periods', '[]'::jsonb)) as y(notice_type text, notice_days int, response_days int) loop
    if x.notice_type not in ('delay','claim','eot','variation','instruction','suspension','defects','payment','termination','other') then
      raise exception 'Unknown notice type %', x.notice_type;
    end if;
    if x.notice_days is null or x.notice_days not between 1 and 365 then raise exception 'Notice period must be 1–365 days'; end if;
    insert into public.contract_notice_periods (project_id, notice_type, notice_days, response_days, updated_by)
    values (v_project, x.notice_type, x.notice_days, coalesce(x.response_days, 14), auth.uid())
    on conflict (project_id, notice_type) do update set notice_days = excluded.notice_days, response_days = excluded.response_days,
      updated_by = auth.uid();
    -- Drafts follow the new period.
    update public.contract_notices set notice_days = x.notice_days, deadline = app.notice_deadline(event_date, discovered_on, x.notice_days)
     where project_id = v_project and notice_type = x.notice_type and status = 'draft' and eot_claim_id is null;
  end loop;
  return app.op_done(p, 'save_notice_periods', jsonb_build_object('ok', true));
end $$;

create or replace function public.notice_periods_for(p_project uuid)
returns table (notice_type text, label text, notice_days int, response_days int, is_default boolean)
language sql stable security definer set search_path = public as $$
  select t, app.notice_type_label(t), (app.notice_periods(p_project, t)).notice_days, (app.notice_periods(p_project, t)).response_days,
         not exists (select 1 from public.contract_notice_periods s where s.project_id = p_project and s.notice_type = t)
  from unnest(array['delay','claim','eot','variation','instruction','suspension','defects','payment','termination','other']) t
  where app.is_member(p_project) and not app.is_external()
$$;

do $$
declare f text;
begin
  foreach f in array array['save_contract_notice(jsonb)','contract_notice_action(jsonb)','save_notice_periods(jsonb)','notice_periods_for(uuid)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- EOT claims appear in the register (one notice per claim, kept in step)
-- ---------------------------------------------------------------------------
create or replace function app.eot_notice_sync(p_claim uuid) returns void
language plpgsql security definer set search_path = public as $$
declare e public.eot_claims; v_days int; v_resp int; v_status text; v_no text;
begin
  select * into e from public.eot_claims where id = p_claim;
  if not found then return; end if;
  v_days := (app.ca_settings(e.project_id)).claim_notice_days;
  v_resp := (app.notice_periods(e.project_id, 'eot')).response_days;
  v_status := case e.status when 'draft' then 'draft' when 'notice_sent' then 'issued' when 'submitted' then 'acknowledged'
                when 'withdrawn' then 'closed' else 'responded' end;
  select number into v_no from public.contract_notices where eot_claim_id = e.id;
  if v_no is null then v_no := app.ca_next_no(e.project_id, 'public.contract_notices', 'NTC'); end if;
  insert into public.contract_notices (id, project_id, number, notice_type, direction, title, description, event_date, notice_days,
    deadline, reference, issued_on, issued_late, response_due, responded_on, response_ref, status, closed_reason,
    source_type, source_id, eot_claim_id, owner_id, created_by)
  values (gen_random_uuid(), e.project_id, v_no, 'eot', 'outgoing', e.number || ' — ' || e.title, e.description, e.event_from, v_days,
    e.event_from + v_days, e.notice_ref, e.notice_date, coalesce(e.notice_date > e.event_from + v_days, false),
    case when e.notice_date is not null then coalesce(e.particulars_date, e.notice_date) + v_resp end,
    e.decided_on, e.consultant_ref, v_status, case when e.status = 'withdrawn' then 'Claim withdrawn' end,
    'eot_claim', e.id, e.id, e.created_by, e.created_by)
  on conflict (eot_claim_id) do update set title = excluded.title, description = excluded.description, event_date = excluded.event_date,
    notice_days = excluded.notice_days, deadline = excluded.deadline, reference = excluded.reference, issued_on = excluded.issued_on,
    issued_late = excluded.issued_late, response_due = excluded.response_due, responded_on = excluded.responded_on,
    response_ref = excluded.response_ref, status = excluded.status, closed_reason = excluded.closed_reason;
end $$;
revoke execute on function app.eot_notice_sync(uuid) from public;

create or replace function app.trg_eot_notice_sync() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform app.eot_notice_sync(new.id);
  return new;
end $$;
drop trigger if exists eot_notice_sync on public.eot_claims;
create trigger eot_notice_sync after insert or update on public.eot_claims
  for each row execute function app.trg_eot_notice_sync();

-- Existing claims.
do $$
declare r record;
begin
  for r in select id from public.eot_claims e where not exists (select 1 from public.contract_notices n where n.eot_claim_id = e.id) loop
    perform app.eot_notice_sync(r.id);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Reminders: inbox to-do items and a daily notification
-- ---------------------------------------------------------------------------
create or replace function app.notice_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
declare v_role text; v_today date := app.local_date(now());
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null or v_role not in ('office_engineer','coordinator','manager','admin') then return; end if;
  return query
  with mem as (
    select pm.project_id as pid from public.project_members pm where pm.user_id = p_user
    union select pj.id from public.projects pj where v_role = 'admin')
  select 'office'::text, 'contract_notice'::text, n.id, n.project_id, n.number,
         case when n.status = 'draft' then
                case when n.deadline < v_today then 'Notice overdue — issue ' || n.title || ' (deadline ' || to_char(n.deadline, 'DD Mon') || ')'
                     else 'Issue notice by ' || to_char(n.deadline, 'DD Mon') || ' — ' || n.title end
              else 'Respond to ' || lower(app.notice_type_label(n.notice_type)) || ' by ' || to_char(n.response_due, 'DD Mon') || ' — ' || n.title end,
         n.status, n.created_by, n.updated_at,
         coalesce(case when n.status = 'draft' then n.deadline else n.response_due end <= v_today + 2, false),
         case when n.status = 'draft' then array['issue'] else array['respond'] end,
         round((extract(epoch from now() - n.updated_at) / 3600)::numeric, 1)
  from public.contract_notices n
  where n.project_id in (select pid from mem) and n.eot_claim_id is null
    and (n.owner_id = p_user or (n.owner_id is null and v_role in ('coordinator','manager')) or
         (v_role in ('coordinator','manager') and coalesce(case when n.status = 'draft' then n.deadline else n.response_due end < v_today, false)))
    and ((n.status = 'draft' and n.deadline is not null and n.deadline <= v_today + 7)
      or (n.direction = 'incoming' and n.status in ('issued','acknowledged') and n.response_due is not null and n.response_due <= v_today + 7));
end $$;
revoke execute on function app.notice_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.notice_approvals_for') on conflict do nothing;

create or replace function app.notice_reminders() returns int
language plpgsql security definer set search_path = public as $$
declare x record; n int := 0; v_today date := app.local_date(now()); v_lead int;
begin
  for x in select * from public.contract_notices c
           where c.eot_claim_id is null and (c.last_reminded_on is null or c.last_reminded_on < v_today)
             and ((c.status = 'draft' and c.deadline is not null)
               or (c.direction = 'incoming' and c.status in ('issued','acknowledged') and c.response_due is not null))
           for update skip locked loop
    v_lead := (app.ca_settings(x.project_id)).reminder_days;
    if x.status = 'draft' and x.deadline <= v_today + v_lead then
      perform app.notify_user(x.owner_id, x.project_id,
        case when x.deadline < v_today then 'Notice ' || x.number || ' is past its deadline' else 'Issue notice ' || x.number || ' by ' || to_char(x.deadline, 'DD Mon') end,
        x.title, 'contract_notice', x.id, x.deadline <= v_today);
      if x.deadline < v_today then
        perform app.notify_roles_txt(x.project_id, array['coordinator','manager'], 'Notice ' || x.number || ' is past its deadline', x.title, 'contract_notice', x.id, true);
      end if;
      update public.contract_notices set last_reminded_on = v_today where id = x.id; n := n + 1;
    elsif x.status <> 'draft' and x.response_due <= v_today + v_lead then
      perform app.notify_user(x.owner_id, x.project_id, 'Respond to notice ' || x.number || ' by ' || to_char(x.response_due, 'DD Mon'),
        x.title, 'contract_notice', x.id, x.response_due <= v_today);
      update public.contract_notices set last_reminded_on = v_today where id = x.id; n := n + 1;
    end if;
  end loop;
  return n;
end $$;
revoke execute on function app.notice_reminders() from public;

create or replace function public.notice_reminders_now(p_project uuid) returns int
language plpgsql security definer set search_path = public as $$
begin
  perform app.require_member(p_project);
  return app.notice_reminders();
end $$;
revoke execute on function public.notice_reminders_now(uuid) from public, anon;
grant execute on function public.notice_reminders_now(uuid) to authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $c$select cron.schedule('sm-notice-reminders', '45 4 * * *', 'select app.notice_reminders()')$c$;
  end if;
exception when others then
  raise notice 'Notice reminders not scheduled (%): they still run when the notice register opens', sqlerrm;
end $$;

notify pgrst, 'reload schema';

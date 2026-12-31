-- =============================================================================
-- Bonds, guarantees & insurance register (benchmark gap #6).
--
-- * contract_securities         one row per bond / guarantee / policy: kind, direction (given by us to the client,
--                               or received from a subcontractor), issuer bank / insurer, reference, beneficiary,
--                               linked contract (the project's client contract or a subcontract), validity, status.
--                               No money here — readable by office / management / finance / procurement roles.
-- * contract_security_values    amount, currency, original amount and the change history: price data, readable
--                               only with price access (app.can_see_prices; finance is a price role by default).
-- * contract_security_events    extensions, reductions, release, claims, notes (no amounts).
-- * v_contract_securities       effective status (active past valid_to = expired), days to expiry, and for advance
--                               payment guarantees the advance still outstanding (client contract: advance − certified
--                               recovery; subcontract: advance − recovery on approved / paid certificates), so the
--                               guarantee can be reduced as the advance is repaid. security_invoker: money columns
--                               are null for roles without price access.
-- * Expiry reminders at 60 / 30 / 7 days and on expiry (app.security_expiry_reminders, pg_cron daily when installed,
--   and whenever the register opens via public.security_reminders_run); open items sit in the inbox (kind 'office').
-- Writes only through save_security / security_action (idempotent op_id). Documents: attachments
-- entity_type 'contract_security'. Re-runnable.
-- =============================================================================

create table if not exists public.contract_securities (
  id                    uuid primary key,
  project_id            uuid not null references public.projects (id),
  number                text not null,
  kind                  text not null check (kind in ('performance_bond','advance_payment_guarantee','retention_bond','bid_bond',
                          'car_insurance','third_party_insurance','workmen_compensation','other_insurance','other_guarantee')),
  direction             text not null default 'given' check (direction in ('given','received')),
  issuer                text not null,
  reference_no          text,
  beneficiary           text,
  contract_kind         text not null default 'client' check (contract_kind in ('client','subcontract','none')),
  subcontract_id        uuid references public.subcontracts (id),
  valid_from            date,
  valid_to              date not null,
  status                text not null default 'active' check (status in ('active','extended','released','expired','claimed')),
  reduces_with_advance  boolean not null default false,
  released_on           date,
  notes                 text,
  reminded_days         int[] not null default '{}',
  created_by            uuid references public.profiles (id),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (project_id, number),
  check (valid_from is null or valid_to >= valid_from),
  check ((contract_kind = 'subcontract') = (subcontract_id is not null))
);

create table if not exists public.contract_security_values (
  security_id      uuid primary key references public.contract_securities (id) on delete cascade,
  project_id       uuid not null references public.projects (id),
  amount           numeric(18,2) not null check (amount >= 0),
  currency         text not null default 'ETB' check (currency ~ '^[A-Z]{3}$'),
  original_amount  numeric(18,2) not null check (original_amount >= 0),
  history          jsonb not null default '[]'::jsonb,       -- [{at, by, from, to, reason}]
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create table if not exists public.contract_security_events (
  id           uuid primary key default gen_random_uuid(),
  security_id  uuid not null references public.contract_securities (id) on delete cascade,
  project_id   uuid not null references public.projects (id),
  kind         text not null check (kind in ('created','extended','reduced','released','claimed','note','edited')),
  from_date    date,
  to_date      date,
  note         text,
  created_by   uuid references public.profiles (id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists contract_securities_project_idx on public.contract_securities (project_id, valid_to);
create index if not exists contract_security_events_sec_idx on public.contract_security_events (security_id, created_at);

-- Who may see the register (no amounts): office, management, finance, procurement.
create or replace function app.can_see_securities(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_member(p_project) and app.has_role_txt('office_engineer', 'coordinator', 'manager', 'finance', 'procurement', 'admin')
$$;
revoke execute on function app.can_see_securities(uuid) from public;
grant execute on function app.can_see_securities(uuid) to authenticated;

create or replace function app.can_see_security_values(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.can_see_securities(p_project) and app.can_see_prices()
$$;
revoke execute on function app.can_see_security_values(uuid) from public;
grant execute on function app.can_see_security_values(uuid) to authenticated;

do $$
declare t text;
begin
  foreach t in array array['contract_securities','contract_security_values','contract_security_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop trigger if exists touch_updated_at on public.%I', t);
    execute format('create trigger touch_updated_at before update on public.%I for each row execute function app.touch_updated_at()', t);
    execute format('drop policy if exists client_portal_read_guard on public.%I', t);
    execute format('create policy client_portal_read_guard on public.%I as restrictive for select to authenticated using (app.my_role()::text <> ''client'')', t);
  end loop;
  foreach t in array array['contract_securities','contract_security_values'] loop
    execute format('drop trigger if exists audit on public.%I', t);
    execute format('create trigger audit after insert or update or delete on public.%I for each row execute function app.audit()', t);
  end loop;
end $$;

drop policy if exists register_read on public.contract_securities;
create policy register_read on public.contract_securities for select to authenticated using (app.can_see_securities(project_id));
drop policy if exists register_read on public.contract_security_events;
create policy register_read on public.contract_security_events for select to authenticated using (app.can_see_securities(project_id));
drop policy if exists price_read on public.contract_security_values;
create policy price_read on public.contract_security_values for select to authenticated using (app.can_see_security_values(project_id));

-- Documents (bond copies, policy schedules): same audience as the register.
create or replace function app.attachment_visible(p_entity_type text, p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_member(p_project) and case
    when p_entity_type in ('sc_certificate','subcontract','subcontractor','payment') then app.can_see_payments(p_project)
    when p_entity_type in ('payroll','labour_payroll') then app.can_see_payments(p_project) or app.has_role_txt('site_engineer')
    when p_entity_type in ('client_ipc','variation','quotation','purchase_order','rfq','supplier_invoice') then app.can_see_prices()
    when p_entity_type in ('stock_count','adjustment') then coalesce(app.my_role()::text, '') <> 'security'
    when p_entity_type = 'contract_security' then app.can_see_securities(p_project)
    else true
  end
$$;

-- ---------------------------------------------------------------------------
-- Advance still outstanding for an advance payment guarantee (price data).
-- ---------------------------------------------------------------------------
create or replace function app.security_advance_outstanding(p_security uuid) returns numeric
language plpgsql stable security definer set search_path = public as $$
declare s public.contract_securities; v_adv numeric; v_rec numeric;
begin
  select * into s from public.contract_securities where id = p_security;
  if not found or s.kind <> 'advance_payment_guarantee' or not app.can_see_security_values(s.project_id) then return null; end if;
  if s.contract_kind = 'client' then
    select advance_amount into v_adv from public.client_contracts where project_id = s.project_id;
    select coalesce((coalesce(i.certified, i.claimed) ->> 'advance_recovery_cum')::numeric, 0) into v_rec
      from public.client_ipcs i where i.project_id = s.project_id and i.status in ('certified','paid') order by i.ipc_no desc limit 1;
  elsif s.contract_kind = 'subcontract' then
    select advance_amount into v_adv from public.subcontracts where id = s.subcontract_id;
    select coalesce(sum(advance_recovery_this), 0) into v_rec from public.sc_certificates
      where subcontract_id = s.subcontract_id and status in ('approved','paid');
  end if;
  if v_adv is null then return null; end if;
  return greatest(round(v_adv - coalesce(v_rec, 0), 2), 0);
end $$;
revoke execute on function app.security_advance_outstanding(uuid) from public;
grant execute on function app.security_advance_outstanding(uuid) to authenticated;

drop view if exists public.v_contract_securities;
create view public.v_contract_securities with (security_invoker = true) as
select s.*,
       case when s.status in ('active','extended') and s.valid_to < app.local_date(now()) then 'expired' else s.status end as effective_status,
       (s.valid_to - app.local_date(now()))::int as days_to_expiry,
       v.amount, v.currency, v.original_amount,
       case when s.kind = 'advance_payment_guarantee' then app.security_advance_outstanding(s.id) end as advance_outstanding,
       sc.number as subcontract_number, sub.name as subcontractor_name
from public.contract_securities s
left join public.contract_security_values v on v.security_id = s.id
left join public.subcontracts sc on sc.id = s.subcontract_id
left join public.subcontractors sub on sub.id = sc.subcontractor_id;
grant select on public.v_contract_securities to authenticated;

-- ---------------------------------------------------------------------------
-- save_security {id, project_id, number?, kind, direction?, issuer, reference_no?, beneficiary?, contract_kind?,
--   subcontract_id?, valid_from?, valid_to, reduces_with_advance?, notes?, amount?, currency?}
-- Coordinator / manager / finance / admin (office engineer may record, not edit amounts without price access).
-- ---------------------------------------------------------------------------
create or replace function public.save_security(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid;
  s public.contract_securities; v_ck text := coalesce(nullif(p ->> 'contract_kind', ''), 'client');
  v_sub uuid := nullif(p ->> 'subcontract_id', '')::uuid; v_amount numeric := nullif(p ->> 'amount', '')::numeric;
  v_val public.contract_security_values; v_no text; v_new boolean;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_member(v_project);
  perform app.require_role_txt('office_engineer', 'coordinator', 'manager', 'finance', 'admin');
  if v_id is null then raise exception 'Missing id'; end if;
  if nullif(trim(p ->> 'issuer'), '') is null then raise exception 'Enter the issuing bank or insurer'; end if;
  if (p ->> 'valid_to') is null then raise exception 'Enter the expiry date'; end if;
  if v_ck = 'subcontract' then
    if v_sub is null or not exists (select 1 from public.subcontracts where id = v_sub and project_id = v_project) then
      raise exception 'Choose a subcontract of this project';
    end if;
  else
    v_sub := null;
  end if;
  if v_amount is not null and v_amount < 0 then raise exception 'The amount cannot be negative'; end if;
  if v_amount is not null and not app.can_see_security_values(v_project) then
    raise exception 'Amounts need price access — ask the admin to add your role to the price roles' using errcode = '42501';
  end if;
  select * into s from public.contract_securities where id = v_id for update;
  v_new := not found;
  if not v_new then
    if s.project_id <> v_project then raise exception 'This record belongs to another project'; end if;
    if s.status in ('released','claimed') then raise exception '% is % and cannot be edited', s.number, s.status; end if;
  end if;
  v_no := coalesce(s.number, app.site_doc_no(v_project, 'SEC', 'contract_securities', p ->> 'number'));
  insert into public.contract_securities (id, project_id, number, kind, direction, issuer, reference_no, beneficiary, contract_kind,
    subcontract_id, valid_from, valid_to, reduces_with_advance, notes, created_by)
  values (v_id, v_project, v_no, p ->> 'kind', coalesce(nullif(p ->> 'direction', ''), 'given'), trim(p ->> 'issuer'),
    nullif(trim(p ->> 'reference_no'), ''), nullif(trim(p ->> 'beneficiary'), ''), v_ck, v_sub,
    nullif(p ->> 'valid_from', '')::date, (p ->> 'valid_to')::date,
    coalesce((p ->> 'reduces_with_advance')::boolean, (p ->> 'kind') = 'advance_payment_guarantee'), nullif(trim(p ->> 'notes'), ''), auth.uid())
  on conflict (id) do update set kind = excluded.kind, direction = excluded.direction, issuer = excluded.issuer,
    reference_no = excluded.reference_no, beneficiary = excluded.beneficiary, contract_kind = excluded.contract_kind,
    subcontract_id = excluded.subcontract_id, valid_from = excluded.valid_from, valid_to = excluded.valid_to,
    reduces_with_advance = excluded.reduces_with_advance, notes = excluded.notes,
    reminded_days = case when excluded.valid_to <> public.contract_securities.valid_to then '{}'::int[] else public.contract_securities.reminded_days end;
  if v_amount is not null then
    select * into v_val from public.contract_security_values where security_id = v_id;
    if not found then
      insert into public.contract_security_values (security_id, project_id, amount, currency, original_amount)
      values (v_id, v_project, v_amount, coalesce(nullif(upper(p ->> 'currency'), ''), 'ETB'), v_amount);
    elsif v_val.amount <> v_amount or v_val.currency <> coalesce(nullif(upper(p ->> 'currency'), ''), v_val.currency) then
      update public.contract_security_values set amount = v_amount, currency = coalesce(nullif(upper(p ->> 'currency'), ''), currency),
        history = history || jsonb_build_array(jsonb_build_object('at', now(), 'by', auth.uid(), 'from', v_val.amount, 'to', v_amount, 'reason', 'edited'))
      where security_id = v_id;
    end if;
  end if;
  insert into public.contract_security_events (security_id, project_id, kind, to_date, created_by)
  values (v_id, v_project, case when v_new then 'created' else 'edited' end, (p ->> 'valid_to')::date, auth.uid());
  return app.op_done(p, 'save_security', jsonb_build_object('ok', true, 'id', v_id, 'number', v_no));
end $$;

-- security_action {security_id, action: extend | reduce | release | claim | note, valid_to?, amount?, released_on?, note?}
create or replace function public.security_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); s public.contract_securities; a text := p ->> 'action'; v_note text := nullif(trim(p ->> 'note'), '');
  v_val public.contract_security_values; v_amount numeric; v_to date;
begin
  if v_seen is not null then return v_seen; end if;
  select * into s from public.contract_securities where id = (p ->> 'security_id')::uuid for update;
  if not found or not app.can_see_securities(s.project_id) then raise exception 'Record not found'; end if;
  if a = 'note' then
    perform app.require_role_txt('office_engineer', 'coordinator', 'manager', 'finance', 'admin');
    if v_note is null then raise exception 'Write the note'; end if;
  else
    perform app.require_role_txt('coordinator', 'manager', 'finance', 'admin');
    if s.status in ('released','claimed') then raise exception '% is already %', s.number, s.status; end if;
  end if;
  if a = 'extend' then
    v_to := nullif(p ->> 'valid_to', '')::date;
    if v_to is null or v_to <= s.valid_to then raise exception 'The new expiry date must be after %', s.valid_to; end if;
    update public.contract_securities set valid_to = v_to, status = 'extended', reminded_days = '{}' where id = s.id;
    insert into public.contract_security_events (security_id, project_id, kind, from_date, to_date, note, created_by)
    values (s.id, s.project_id, 'extended', s.valid_to, v_to, v_note, auth.uid());
  elsif a = 'reduce' then
    if not app.can_see_security_values(s.project_id) then raise exception 'Amounts need price access — ask the admin to add your role to the price roles' using errcode = '42501'; end if;
    select * into v_val from public.contract_security_values where security_id = s.id for update;
    if not found then raise exception 'Enter the amount of % first', s.number; end if;
    v_amount := coalesce(nullif(p ->> 'amount', '')::numeric, app.security_advance_outstanding(s.id));
    if v_amount is null then raise exception 'Enter the reduced amount'; end if;
    if v_amount < 0 or v_amount >= v_val.amount then raise exception 'The reduced amount must be less than the current % and not negative', v_val.amount; end if;
    update public.contract_security_values set amount = v_amount,
      history = history || jsonb_build_array(jsonb_build_object('at', now(), 'by', auth.uid(), 'from', v_val.amount, 'to', v_amount,
        'reason', coalesce(v_note, case when s.kind = 'advance_payment_guarantee' then 'advance recovered' else 'reduced' end)))
    where security_id = s.id;
    insert into public.contract_security_events (security_id, project_id, kind, note, created_by)
    values (s.id, s.project_id, 'reduced', v_note, auth.uid());
  elsif a = 'release' then
    update public.contract_securities set status = 'released', released_on = coalesce(nullif(p ->> 'released_on', '')::date, app.local_date(now()))
    where id = s.id;
    insert into public.contract_security_events (security_id, project_id, kind, note, created_by)
    values (s.id, s.project_id, 'released', v_note, auth.uid());
  elsif a = 'claim' then
    if v_note is null then raise exception 'Say why the bond / guarantee is called'; end if;
    update public.contract_securities set status = 'claimed' where id = s.id;
    insert into public.contract_security_events (security_id, project_id, kind, note, created_by)
    values (s.id, s.project_id, 'claimed', v_note, auth.uid());
    perform app.notify_roles_txt(s.project_id, '{manager,coordinator,finance}', s.number || ' called', v_note, 'contract_security', s.id, true);
  elsif a = 'note' then
    insert into public.contract_security_events (security_id, project_id, kind, note, created_by)
    values (s.id, s.project_id, 'note', v_note, auth.uid());
  else
    raise exception 'Unknown action %', a;
  end if;
  return app.op_done(p, 'security_action', jsonb_build_object('ok', true, 'id', s.id,
    'status', (select status from public.contract_securities where id = s.id)));
end $$;

revoke execute on function public.save_security(jsonb) from public;
grant execute on function public.save_security(jsonb) to authenticated;
revoke execute on function public.security_action(jsonb) from public;
grant execute on function public.security_action(jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- Expiry reminders: one notification per threshold (60 / 30 / 7 days, expired) to coordinator, manager, finance.
-- ---------------------------------------------------------------------------
create or replace function app.security_expiry_reminders(p_project uuid default null) returns int
language plpgsql security definer set search_path = public as $$
declare r record; v_today date := app.local_date(now()); v_th int; n int := 0; v_label text;
begin
  for r in
    select s.* from public.contract_securities s
    where s.status in ('active','extended') and (p_project is null or s.project_id = p_project)
      and s.valid_to <= v_today + 60
  loop
    v_th := case when r.valid_to < v_today then 0 when r.valid_to <= v_today + 7 then 7 when r.valid_to <= v_today + 30 then 30 else 60 end;
    continue when v_th = any (r.reminded_days);
    v_label := replace(initcap(replace(r.kind, '_', ' ')), 'Car ', 'CAR ');
    perform app.notify_roles_txt(r.project_id, '{coordinator,manager,finance}',
      case when v_th = 0 then v_label || ' ' || r.number || ' has expired' else v_label || ' ' || r.number || ' expires on ' || to_char(r.valid_to, 'DD Mon YYYY') end,
      r.issuer || coalesce(' · ' || r.reference_no, '') || case when v_th = 0 then ' — extend or release it' else ' — arrange the extension with the issuer' end,
      'contract_security', r.id, v_th <= 7);
    update public.contract_securities set reminded_days = reminded_days || v_th where id = r.id;
    n := n + 1;
  end loop;
  return n;
end $$;
revoke execute on function app.security_expiry_reminders(uuid) from public;

create or replace function public.security_reminders_run(p_project uuid) returns int
language plpgsql security definer set search_path = public as $$
begin
  if not app.can_see_securities(p_project) then return 0; end if;
  return app.security_expiry_reminders(p_project);
end $$;
revoke execute on function public.security_reminders_run(uuid) from public;
grant execute on function public.security_reminders_run(uuid) to authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $c$select cron.schedule('sm-security-reminders', '15 4 * * *', 'select app.security_expiry_reminders()')$c$;
  end if;
exception when others then
  raise notice 'Security reminders not scheduled (%): they still run when the register opens', sqlerrm;
end $$;

-- ---------------------------------------------------------------------------
-- Inbox: expiring within 60 days or expired and still open (kind 'office', no amounts in titles).
-- ---------------------------------------------------------------------------
create or replace function app.securities_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
declare v_role text; v_today date := app.local_date(now());
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null or v_role not in ('coordinator','manager','finance','admin') then return; end if;
  return query
  with mem as (
    select pm.project_id as pid from public.project_members pm where pm.user_id = p_user
    union select pj.id from public.projects pj where v_role = 'admin')
  select 'office'::text, 'contract_security'::text, s.id, s.project_id, s.number,
         replace(initcap(replace(s.kind, '_', ' ')), 'Car ', 'CAR ') || ' (' || s.issuer || ') '
           || case when s.valid_to < v_today then 'expired on ' else 'expires on ' end || to_char(s.valid_to, 'DD Mon YYYY'),
         case when s.valid_to < v_today then 'expired' else s.status end,
         s.created_by, greatest(s.created_at, (s.valid_to - 60)::timestamptz),
         s.valid_to <= v_today + 7,
         array[case when s.valid_to < v_today then 'extend or release' else 'extend' end],
         round((extract(epoch from now() - greatest(s.created_at, (s.valid_to - 60)::timestamptz)) / 3600)::numeric, 1)
  from public.contract_securities s
  where s.project_id in (select pid from mem) and s.status in ('active','extended') and s.valid_to <= v_today + 60;
end $$;
revoke execute on function app.securities_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.securities_approvals_for') on conflict do nothing;

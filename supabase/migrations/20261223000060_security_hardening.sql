-- =============================================================================
-- Security hardening (docs/research/security-audit-2026-12.md). Re-runnable.
--
--  M2  RPCs are not executable by anon / PUBLIC (only roles that could already call them keep that right).
--  M4  Two-factor (TOTP) step-up: approving and paying money documents needs an aal2 session when
--      app_settings.mfa_enforced is on. It is switched on automatically on hosted Supabase (auth.mfa_factors
--      exists) and stays off on the local server / tests, where there is no MFA. Roles that must enrol are in
--      app_settings.mfa_roles (the web console makes them set it up at sign-in).
--  M3  Commercial figures: RFI cost estimates move to a price-gated side table; EOT claims and the risk
--      register are readable by office/management roles (and a risk's owner) only.
--  M6  Audit triggers on money line tables and attachments.
--  L2  Site engineers no longer read the worker table (bank account, ID number, TIN); they use v_worker_roster.
--  L4  Approval limits are changed by an administrator only (segregation of duties).
-- =============================================================================

-- ---------------------------------------------------------------------------
-- M2 — no anonymous RPC access
-- ---------------------------------------------------------------------------
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' loop
    -- keep whoever can call it today (often only via PUBLIC) — then drop PUBLIC and anon
    if has_function_privilege('authenticated', f.sig, 'execute') then
      execute format('grant execute on function %s to authenticated', f.sig);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') and has_function_privilege('service_role', f.sig, 'execute') then
      execute format('grant execute on function %s to service_role', f.sig);
    end if;
    execute format('revoke execute on function %s from public', f.sig);
    execute format('revoke execute on function %s from anon', f.sig);
  end loop;
end $$;
-- Functions created later by this role are not granted to anon (hosted Supabase grants it by default).
alter default privileges in schema public revoke execute on functions from anon;

-- ---------------------------------------------------------------------------
-- M4 — two-factor step-up
-- ---------------------------------------------------------------------------
do $$ begin
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'app_settings' and column_name = 'mfa_enforced') then
    alter table public.app_settings add column mfa_enforced boolean not null default false;
    -- On by default where MFA exists (hosted Supabase Auth); the local server and tests have no MFA.
    if to_regclass('auth.mfa_factors') is not null then
      update public.app_settings set mfa_enforced = true;
    end if;
  end if;
end $$;
alter table public.app_settings add column if not exists mfa_roles public.app_role[] not null default '{admin,manager,finance}';

-- Authenticator assurance level of the caller's JWT ('aal1' password only, 'aal2' with a second factor).
create or replace function app.jwt_aal() returns text
language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.aal', true), ''),
                  nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'aal')
$$;

create or replace function app.require_mfa() returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null then return; end if;                -- service role / scheduled jobs
  if not coalesce((select s.mfa_enforced from public.app_settings s where s.id = 1), false) then return; end if;
  if app.jwt_aal() is distinct from 'aal2' then
    raise exception 'Two-factor verification required: confirm with your authenticator code and try again'
      using errcode = '42501', hint = 'mfa_required';
  end if;
end $$;
revoke execute on function app.require_mfa() from public;

-- Trigger: TG_ARGV = statuses that need the step-up; a change of paid_amount does too (client receipts).
create or replace function app.mfa_step_up() returns trigger
language plpgsql security definer set search_path = public as $$
declare n jsonb := to_jsonb(new); o jsonb := to_jsonb(old);
begin
  if ((n ->> 'status') is distinct from (o ->> 'status') and (n ->> 'status') = any (tg_argv))
     or ((n ->> 'paid_amount') is distinct from (o ->> 'paid_amount')) then
    perform app.require_mfa();
  end if;
  return new;
end $$;

do $$
declare t record;
begin
  for t in select * from (values
      ('sc_certificates',   '''approved'', ''paid'''),
      ('labour_payrolls',   '''approved'', ''paid'''),
      ('supplier_invoices', '''approved'', ''paid'''),
      ('petty_cash_claims', '''approved'', ''paid'''),
      ('client_ipcs',       '''submitted'', ''paid''')) v(tbl, statuses) loop
    if to_regclass('public.' || t.tbl) is not null then
      execute format('drop trigger if exists mfa_step_up on public.%I', t.tbl);
      execute format('create trigger mfa_step_up before update on public.%I for each row execute function app.mfa_step_up(%s)', t.tbl, t.statuses);
    end if;
  end loop;
end $$;

-- Only an administrator changes the MFA rule; switching it off needs a verified (aal2) session.
create or replace function app.guard_mfa_settings() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.mfa_enforced is distinct from old.mfa_enforced or new.mfa_roles is distinct from old.mfa_roles then
    if auth.uid() is not null and not app.has_role('admin') then
      raise exception 'Only an administrator can change the two-factor rule' using errcode = '42501';
    end if;
    if old.mfa_enforced then perform app.require_mfa(); end if;
  end if;
  return new;
end $$;
drop trigger if exists guard_mfa_settings on public.app_settings;
create trigger guard_mfa_settings before update on public.app_settings for each row execute function app.guard_mfa_settings();

-- ---------------------------------------------------------------------------
-- M3 — commercial figures
-- ---------------------------------------------------------------------------
create or replace function app.can_see_commercial(p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.is_member(p_project)
     and (app.can_see_prices() or app.has_role_txt('office_engineer', 'coordinator', 'manager', 'finance', 'admin'))
$$;
revoke execute on function app.can_see_commercial(uuid) from public;
grant execute on function app.can_see_commercial(uuid) to authenticated;

-- RFI / site-instruction cost estimate: kept beside the RFI, readable only with commercial access.
create table if not exists public.rfi_costs (
  rfi_id      uuid primary key references public.rfis (id) on delete cascade deferrable initially deferred,
  project_id  uuid not null references public.projects (id),
  cost_amount numeric(18,2) not null,
  updated_at  timestamptz not null default now()
);
alter table public.rfi_costs enable row level security;
drop policy if exists commercial_read on public.rfi_costs;
create policy commercial_read on public.rfi_costs for select to authenticated using (app.can_see_commercial(project_id));
drop trigger if exists audit on public.rfi_costs;
create trigger audit after insert or update or delete on public.rfi_costs for each row execute function app.audit();

-- The RFI row never keeps the amount: it is moved to rfi_costs. Impact "none"/"to be determined" clears it;
-- impact "yes" without a new amount keeps the stored one.
create or replace function app.rfi_cost_split() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.cost_amount is not null then
    insert into public.rfi_costs (rfi_id, project_id, cost_amount) values (new.id, new.project_id, new.cost_amount)
    on conflict (rfi_id) do update set cost_amount = excluded.cost_amount, updated_at = now();
    new.cost_amount := null;
  elsif new.cost_impact <> 'yes' then
    delete from public.rfi_costs where rfi_id = new.id;
  end if;
  return new;
end $$;
drop trigger if exists rfi_cost_split on public.rfis;
create trigger rfi_cost_split before insert or update on public.rfis for each row execute function app.rfi_cost_split();
update public.rfis set cost_amount = cost_amount where cost_amount is not null;   -- moves existing amounts

-- save_rfi as in 20261105000040, with the "amount required" check reading rfi_costs.
create or replace function public.save_rfi(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid()); v_project uuid := (p ->> 'project_id')::uuid;
  r public.rfis; v_kind text := coalesce(nullif(p ->> 'kind', ''), 'rfi'); v_raised date; s public.contract_admin_settings; di public.diary_instructions;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.ca_guard(v_project, 'site_engineer', 'office_engineer', 'coordinator', 'manager', 'admin');
  if nullif(trim(p ->> 'subject'), '') is null then raise exception 'Give it a subject'; end if;
  if nullif(trim(p ->> 'description'), '') is null then
    raise exception '%', case v_kind when 'si' then 'Write the instruction as given' else 'Write the question' end;
  end if;
  s := app.ca_settings(v_project);
  v_raised := coalesce(nullif(p ->> 'raised_on', '')::date, app.eat_date(now()));
  select * into r from public.rfis where id = v_id for update;
  if found then
    if r.project_id <> v_project then raise exception 'Belongs to another project'; end if;
    if r.status in ('closed','void') then raise exception '% is % and cannot be edited', r.number, r.status; end if;
    if r.created_by <> auth.uid() and not app.has_role_txt('office_engineer', 'coordinator', 'manager', 'admin') then
      raise exception 'Only the author or the office can edit %', r.number using errcode = '42501';
    end if;
    update public.rfis set subject = trim(p ->> 'subject'), description = trim(p ->> 'description'),
      discipline = nullif(p ->> 'discipline', ''), location = nullif(p ->> 'location', ''), drawing_refs = nullif(p ->> 'drawing_refs', ''),
      priority = coalesce(nullif(p ->> 'priority', ''), priority), addressed_to = nullif(p ->> 'addressed_to', ''), issued_by = nullif(p ->> 'issued_by', ''),
      raised_on = v_raised, due_date = coalesce(nullif(p ->> 'due_date', '')::date, due_date),
      cost_impact = coalesce(nullif(p ->> 'cost_impact', ''), cost_impact), cost_amount = nullif(p ->> 'cost_amount', '')::numeric,
      time_impact = coalesce(nullif(p ->> 'time_impact', ''), time_impact), time_days = nullif(p ->> 'time_days', '')::numeric
    where id = v_id;
  else
    if v_kind not in ('rfi','si') then raise exception 'Unknown kind %', v_kind; end if;
    if (p ->> 'diary_instruction_id') is not null then
      select * into di from public.diary_instructions where id = (p ->> 'diary_instruction_id')::uuid and project_id = v_project and deleted_at is null;
      if not found then raise exception 'Diary instruction not found in this project'; end if;
    end if;
    insert into public.rfis (id, project_id, kind, number, subject, description, discipline, location, drawing_refs, priority, addressed_to, issued_by,
      raised_on, due_date, ball_in_court, cost_impact, cost_amount, time_impact, time_days, diary_instruction_id, created_by)
    values (v_id, v_project, v_kind, app.ca_next_no(v_project, 'public.rfis', upper(v_kind)), trim(p ->> 'subject'), trim(p ->> 'description'),
      nullif(p ->> 'discipline', ''), nullif(p ->> 'location', ''), nullif(p ->> 'drawing_refs', ''), coalesce(nullif(p ->> 'priority', ''), 'normal'),
      nullif(p ->> 'addressed_to', ''), coalesce(nullif(p ->> 'issued_by', ''), di.given_by), v_raised,
      coalesce(nullif(p ->> 'due_date', '')::date, v_raised + case v_kind when 'si' then s.si_response_days else s.rfi_response_days end),
      case v_kind when 'si' then 'contractor' else 'consultant' end,
      coalesce(nullif(p ->> 'cost_impact', ''), 'none'), nullif(p ->> 'cost_amount', '')::numeric,
      coalesce(nullif(p ->> 'time_impact', ''), 'none'), nullif(p ->> 'time_days', '')::numeric, di.id, auth.uid());
    select * into r from public.rfis where id = v_id;
    if v_kind = 'si' then
      perform app.notify_roles_txt(v_project, '{coordinator,office_engineer,site_engineer}', 'Site instruction ' || r.number || ' received',
        r.subject || coalesce(' — comply by ' || to_char(r.due_date, 'DD Mon'), ''), 'rfi', v_id, r.priority = 'urgent');
    else
      perform app.notify_roles_txt(v_project, '{office_engineer,coordinator}', r.number || ' raised: ' || r.subject,
        'Answer due ' || to_char(r.due_date, 'DD Mon YYYY'), 'rfi', v_id, r.priority = 'urgent');
    end if;
  end if;
  if (select (x.cost_impact = 'yes' and not exists (select 1 from public.rfi_costs c where c.rfi_id = x.id))
             or (x.time_impact = 'yes' and x.time_days is null) from public.rfis x where x.id = v_id) then
    raise exception 'Enter the cost amount / days when the impact is "yes" (use "to be determined" if not known yet)';
  end if;
  select * into r from public.rfis where id = v_id;
  return app.op_done(p, 'save_rfi', jsonb_build_object('ok', true, 'id', v_id, 'number', r.number, 'status', r.status, 'due_date', r.due_date));
end $$;

-- The register keeps its original shape (re-running 20261105000040 must still work): rfis.cost_amount is now always
-- null, and the amount is read from rfi_costs, which only commercial roles can see. Undo an earlier draft of this
-- migration that added a cost_estimate column to the view.
do $$ begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'v_rfi_register'
             and column_name = 'cost_estimate') then
    drop view public.v_rfi_register;
    create view public.v_rfi_register with (security_invoker = true) as
    select r.*, case when r.status = 'open' and r.due_date < app.eat_date(now()) then app.eat_date(now()) - r.due_date else 0 end as days_overdue,
           coalesce(r.answered_on, app.eat_date(now())) - r.raised_on as days_open,
           v.number as variation_number, e.number as eot_number
    from public.rfis r left join public.variations v on v.id = r.variation_id left join public.eot_claims e on e.id = r.eot_claim_id;
    grant select on public.v_rfi_register to authenticated;
  end if;
end $$;

-- EOT claims: office / management (and price roles) only.
drop policy if exists member_read on public.eot_claims;
drop policy if exists commercial_read on public.eot_claims;
create policy commercial_read on public.eot_claims for select to authenticated using (app.can_see_commercial(project_id));

-- Risk register: office / management, plus the risk's owner.
drop policy if exists member_read on public.risks;
drop policy if exists commercial_read on public.risks;
create policy commercial_read on public.risks for select to authenticated
  using (app.can_see_commercial(project_id) or (owner_id = auth.uid() and app.is_member(project_id)));

-- Completion dates stay visible to every member (days only, no amounts).
create or replace view public.v_completion_dates with (security_invoker = false) as
select pj.id as project_id, pj.start_date, pj.end_date as original_completion,
       coalesce(sum(e.days_granted) filter (where e.status in ('granted','partly_granted')), 0) as days_granted,
       coalesce(sum(e.days_claimed) filter (where e.status in ('notice_sent','submitted')), 0) as days_pending,
       pj.end_date + coalesce(sum(e.days_granted) filter (where e.status in ('granted','partly_granted')), 0)::int as revised_completion
from public.projects pj left join public.eot_claims e on e.project_id = pj.id
where app.is_member(pj.id)
group by pj.id;
grant select on public.v_completion_dates to authenticated;

-- ---------------------------------------------------------------------------
-- M6 — audit money detail and attachments
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['sc_certificate_lines','labour_payroll_lines','labour_attendance','labour_piecework','supplier_invoice_lines',
                           'client_ipc_lines','variation_lines','quotation_line_prices','po_line_prices','attachments',
                           'petty_cash_entries','time_card_lines','contract_security_values','subcontract_items'] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop trigger if exists audit on public.%I', t);
      execute format('create trigger audit after insert or update or delete on public.%I for each row execute function app.audit()', t);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- L2 — worker personal data (bank account, ID number, TIN) only for payment roles
-- ---------------------------------------------------------------------------
drop policy if exists site_verify_read on public.labour_workers;

-- ---------------------------------------------------------------------------
-- L4 — approval limits: administrator only
-- ---------------------------------------------------------------------------
drop policy if exists mgmt_write on public.approval_limits;
drop policy if exists admin_write on public.approval_limits;
create policy admin_write on public.approval_limits for all to authenticated
  using (app.has_role('admin')) with check (app.has_role('admin'));

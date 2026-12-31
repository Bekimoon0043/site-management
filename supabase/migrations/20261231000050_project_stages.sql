-- Project stages (spec M03): planning → mobilization → execution → suspended (on hold) → handover →
-- defects liability → closed, plus cancelled. Safe to run again.
--
--   projects.stage            current stage; existing projects start in 'execution' so nothing changes for them.
--   project_stage_events      every change is a recorded decision: from/to, reason, effective date, who decided,
--                             readiness note on restart, who may restart a suspended project, closure override.
--   set_project_stage(p)      manager / admin only; allowed transitions are enforced.
--   app.project_open_for(...) central hold check. While a project is suspended, cancelled or closed:
--                               new material requests, RFQs, awards, purchase orders and store issues are refused,
--                               and so is moving them forward (submit / approve / send).
--                             Closed or cancelled projects also refuse new payrolls, subcontract certificates and
--                             petty-cash claims; on a suspended project these still settle work already done.
--                             Receipts against existing orders, returns, counts, reversals and paying documents
--                             that were already approved are never blocked.
--   project_closure_checklist everything that still blocks closing (counts only, no amounts). Closing needs it all
--                             clear or a manager override with a reason.

-- ---------------------------------------------------------------------------
-- Stage on the project
-- ---------------------------------------------------------------------------
alter table public.projects add column if not exists stage text not null default 'execution';
alter table public.projects add column if not exists stage_since date;
alter table public.projects add column if not exists stage_reason text;
alter table public.projects add column if not exists resume_stage text;          -- where a suspended project returns to
alter table public.projects add column if not exists restart_by uuid references public.profiles (id); -- optional named restart authority
alter table public.projects add column if not exists defects_ends_on date;       -- end of the defects liability period

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'projects_stage_chk') then
    alter table public.projects add constraint projects_stage_chk check (stage in
      ('planning','mobilization','execution','suspended','handover','defects','closed','cancelled'));
  end if;
end $$;

create table if not exists public.project_stage_events (
  id               uuid primary key default gen_random_uuid(),
  project_id       uuid not null references public.projects (id),
  from_stage       text,
  to_stage         text not null,
  reason           text not null,
  effective_date   date not null,
  readiness_note   text,
  restart_by       uuid references public.profiles (id),
  override_reason  text,
  checklist        jsonb,
  decided_by       uuid references public.profiles (id),
  decided_at       timestamptz not null default now()
);
create index if not exists project_stage_events_project_idx on public.project_stage_events (project_id, decided_at desc);

alter table public.project_stage_events enable row level security;
revoke insert, update, delete on public.project_stage_events from anon, authenticated;
grant select on public.project_stage_events to authenticated;
drop policy if exists project_stage_events_read on public.project_stage_events;
create policy project_stage_events_read on public.project_stage_events for select to authenticated
  using (app.is_member(project_id) and not app.is_external());

-- The stage only changes through set_project_stage.
create or replace function app.trg_project_stage_lock() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.stage not in ('planning','mobilization','execution') then
      raise exception 'A new project starts in planning, mobilization or execution';
    end if;
    new.stage_since := coalesce(new.stage_since, app.local_date(now()));
    return new;
  end if;
  if (new.stage is distinct from old.stage or new.resume_stage is distinct from old.resume_stage
      or new.restart_by is distinct from old.restart_by or new.defects_ends_on is distinct from old.defects_ends_on)
     and coalesce(current_setting('app.stage_change', true), '') <> 'on' then
    raise exception 'Change the project stage from Project settings → Stage';
  end if;
  return new;
end $$;
drop trigger if exists project_stage_lock on public.projects;
create trigger project_stage_lock before insert or update on public.projects
  for each row execute function app.trg_project_stage_lock();

create or replace function app.stage_label(p_stage text) returns text
language sql immutable as $$
  select case p_stage
    when 'planning' then 'Planning' when 'mobilization' then 'Mobilization' when 'execution' then 'Execution'
    when 'suspended' then 'On hold' when 'handover' then 'Handover' when 'defects' then 'Defects period'
    when 'closed' then 'Closed' when 'cancelled' then 'Cancelled' else p_stage end
$$;

-- ---------------------------------------------------------------------------
-- Central hold check
-- ---------------------------------------------------------------------------
-- p_kind: 'commitment' (requests, RFQs, awards, orders, store issues) or 'settlement' (payrolls, certificates, claims).
create or replace function app.project_open_for(p_project uuid, p_kind text default 'commitment') returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when p_project is null then true
    else coalesce((select case
                     when stage in ('closed','cancelled') then false
                     when stage = 'suspended' then p_kind = 'settlement'
                     else true end
                   from public.projects where id = p_project), true)
  end
$$;

create or replace function app.require_project_open(p_project uuid, p_what text, p_kind text default 'commitment') returns void
language plpgsql stable security definer set search_path = public as $$
declare pj record;
begin
  if app.project_open_for(p_project, p_kind) then return; end if;
  select code, stage, stage_since, stage_reason into pj from public.projects where id = p_project;
  raise exception '% is % % — % cannot be started or moved forward%',
    pj.code, lower(app.stage_label(pj.stage)),
    coalesce('since ' || to_char(pj.stage_since, 'DD Mon YYYY'), ''),
    p_what,
    case when pj.stage = 'suspended' then ' until the project restarts' else '' end
    using errcode = 'P0001', hint = coalesce(pj.stage_reason, '');
end $$;

-- Trigger used on each guarded table: tg_argv[0] = what to call it, tg_argv[1] = kind,
-- tg_argv[2..] = statuses that count as moving the document forward.
create or replace function app.trg_project_stage_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_status text; v_old text; i int; v_forward boolean := false;
begin
  if tg_op = 'INSERT' then
    perform app.require_project_open(new.project_id, tg_argv[0], tg_argv[1]);
    return new;
  end if;
  v_status := to_jsonb(new) ->> 'status';
  v_old := to_jsonb(old) ->> 'status';
  if v_status is distinct from v_old then
    for i in 2 .. coalesce(array_length(tg_argv, 1), 0) - 1 loop
      if v_status = tg_argv[i] then v_forward := true; end if;
    end loop;
    if v_forward then perform app.require_project_open(new.project_id, tg_argv[0], tg_argv[1]); end if;
  end if;
  return new;
end $$;

do $$
declare g record;
begin
  for g in select * from (values
    ('material_requests', 'new material requests', 'commitment', array['submitted','reviewed','approved']),
    ('rfqs',              'new requests for quotation', 'commitment', array['sent','awarded']),
    ('rfq_awards',        'new awards', 'commitment', array[]::text[]),
    ('purchase_orders',   'new purchase orders', 'commitment', array['submitted','approved','sent']),
    ('mivs',              'new store issues', 'commitment', array[]::text[]),
    ('labour_payrolls',   'new payrolls', 'settlement', array['submitted','checked','approved']),
    ('sc_certificates',   'new subcontract certificates', 'settlement', array['submitted','checked','approved']),
    ('petty_cash_claims', 'new petty cash claims', 'settlement', array['checked','approved'])
  ) as t(tbl, what, kind, forward)
  loop
    if to_regclass('public.' || g.tbl) is null then continue; end if;
    execute format('drop trigger if exists project_stage_guard on public.%I', g.tbl);
    execute format('create trigger project_stage_guard before insert%s on public.%I for each row execute function app.trg_project_stage_guard(%L, %L%s)',
      case when exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = g.tbl and column_name = 'status')
           then ' or update of status' else '' end,
      g.tbl, g.what, g.kind,
      (select coalesce(string_agg(', ' || quote_literal(s), ''), '') from unnest(g.forward) s));
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Closure checklist (counts only — no amounts, so any internal member may see it)
-- ---------------------------------------------------------------------------
create or replace function app.closure_count(p_table text, p_where text, p_project uuid) returns int
language plpgsql stable security definer set search_path = public as $$
declare n int;
begin
  if to_regclass('public.' || p_table) is null then return null; end if;
  execute format('select count(*)::int from public.%I where project_id = $1 and (%s)', p_table, p_where) into n using p_project;
  return n;
exception when undefined_column or undefined_table or undefined_function or invalid_text_representation then
  return null;
end $$;
revoke execute on function app.closure_count(text, text, uuid) from public, anon;

create or replace function app.closure_items(p_project uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v jsonb := '[]'::jsonb; r record; n int; pj record;
begin
  select * into pj from public.projects where id = p_project;
  for r in select * from (values
    -- key, group, label, table, where, what to do, page
    ('supplier_invoices', 'Money', 'Supplier invoices not paid', 'supplier_invoices',
       $w$status not in ('paid','rejected')$w$, 'Pay or reject them in Supplier invoices', '/finance/invoices'),
    ('sc_certificates', 'Money', 'Subcontract certificates not paid', 'sc_certificates',
       $w$status not in ('paid','rejected','superseded')$w$, 'Pay, reject or withdraw them in Subcontracts', '/payments/subcontracts'),
    ('payrolls', 'Money', 'Payrolls not paid', 'labour_payrolls',
       $w$status not in ('paid','rejected')$w$, 'Pay or reject them in Payroll', '/payments'),
    ('client_ipcs', 'Money', 'Client payment certificates not paid', 'client_ipcs',
       $w$status not in ('paid','cancelled')$w$, 'Collect or cancel them in Client billing', '/billing'),
    ('retention', 'Money', 'Retention still held by the client', 'v_retention_status',
       $w$still_held > 0.005$w$, 'Request and receive the retention release', '/billing'),
    ('petty_cash_floats', 'Money', 'Petty cash floats still open', 'petty_cash_floats',
       $w$is_active$w$, 'Settle and close each float', '/finance'),
    ('petty_cash_claims', 'Money', 'Petty cash claims not settled', 'petty_cash_claims',
       $w$status in ('submitted','checked','approved','returned')$w$, 'Pay or reject the claims', '/finance'),
    ('advances', 'Money', 'Staff or supplier advances not settled', 'finance_advances',
       $w$status not in ('settled','closed','cancelled','recovered','rejected','written_off')$w$, 'Settle or recover each advance', '/finance'),
    ('advances2', 'Money', 'Staff or supplier advances not settled', 'advances',
       $w$status not in ('settled','closed','cancelled','recovered','rejected','written_off')$w$, 'Settle or recover each advance', '/finance'),
    ('purchase_orders', 'Materials', 'Purchase orders still open', 'purchase_orders',
       $w$status in ('draft','submitted','approved','sent','partially_received')$w$, 'Receive, close or cancel them in Procurement', '/procurement'),
    ('material_requests', 'Materials', 'Material requests still open', 'material_requests',
       $w$status::text in ('draft','submitted','reviewed','returned','approved','sourced','ordered','partially_issued')$w$, 'Issue, close or cancel them', '/requests'),
    ('stock', 'Materials', 'Store items with stock left', 'v_stock_balance',
       $w$qty > 0.0005$w$, 'Transfer, return or dispose of the remaining stock', '/store'),
    ('custody', 'Materials', 'Materials still held on site', 'v_custody_balance',
       $w$expected > 0.0005$w$, 'Use, return or hand them over in Site custody', '/custody'),
    ('custody_transit', 'Materials', 'Store issues still in transit to site', 'custody_lines',
       $w$status in ('in_transit','partly_received')$w$, 'Receive or recall them in Site custody', '/custody'),
    ('custody_cases', 'Materials', 'Material shortages still under investigation', 'custody_cases',
       $w$status = 'open'$w$, 'Resolve each case in Site custody', '/custody'),
    ('tools', 'Equipment', 'Tools still issued to someone', 'tool_items',
       $w$status = 'issued' and deleted_at is null$w$, 'Get them returned in Tools', '/tools'),
    ('plant_on_hire', 'Equipment', 'Hired machines not off hire', 'plant_items',
       $w$ownership = 'hired' and status <> 'off_hire'$w$, 'Off-hire them in Plant & equipment', '/plant'),
    ('ncrs', 'Quality & safety', 'NCRs not closed', 'quality_ncrs',
       $w$status not in ('closed','cancelled')$w$, 'Close or cancel them in Quality', '/quality'),
    ('snags', 'Quality & safety', 'Snags not closed', 'snags',
       $w$status not in ('closed','cancelled')$w$, 'Close them in Quality', '/quality'),
    ('stop_work', 'Quality & safety', 'Stop-work orders still in force', 'stop_work_orders',
       $w$status in ('active','lift_requested')$w$, 'Lift or cancel them in Safety', '/safety'),
    ('hse_actions', 'Quality & safety', 'Safety actions not verified', 'hse_actions',
       $w$status in ('open','done')$w$, 'Finish and verify them in Safety', '/safety'),
    ('securities', 'Contract', 'Bonds and guarantees not returned', 'contract_securities',
       $w$status in ('active','extended')$w$, 'Release or return them in Bonds & guarantees', '/bonds'),
    ('eot_claims', 'Contract', 'Time extension claims not decided', 'eot_claims',
       $w$status in ('draft','notice_sent','submitted')$w$, 'Decide or withdraw them in Contract admin', '/contract'),
    ('variations', 'Contract', 'Variations not decided', 'variations',
       $w$status in ('draft','pending','submitted')$w$, 'Approve, reject or cancel them', '/billing'),
    ('rfis', 'Contract', 'RFIs not answered', 'rfis',
       $w$status = 'open'$w$, 'Answer or void them in Contract admin', '/contract'),
    ('notices', 'Contract', 'Contract notices still open', 'contract_notices',
       $w$status not in ('closed','responded','withdrawn','cancelled','resolved','void')$w$, 'Respond to or close each notice', '/contract')
  ) as t(key, grp, label, tbl, cond, todo, link)
  loop
    n := app.closure_count(r.tbl, r.cond, p_project);
    if n is null then continue; end if;
    v := v || jsonb_build_object('key', r.key, 'group', r.grp, 'label', r.label, 'count', n,
                                 'blocking', n > 0, 'todo', r.todo, 'link', r.link);
  end loop;

  -- Defects liability period still running.
  v := v || jsonb_build_object('key', 'defects_period', 'group', 'Contract', 'label', 'Defects liability period still running',
    'count', case when pj.defects_ends_on is not null and pj.defects_ends_on > app.local_date(now()) then 1 else 0 end,
    'blocking', pj.defects_ends_on is not null and pj.defects_ends_on > app.local_date(now()),
    'todo', coalesce('It ends on ' || to_char(pj.defects_ends_on, 'DD Mon YYYY'), 'No end date set'),
    'detail', pj.defects_ends_on, 'link', null);
  return v;
end $$;
revoke execute on function app.closure_items(uuid) from public, anon;

create or replace function public.project_closure_checklist(p_project uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v jsonb;
begin
  perform app.require_member(p_project);
  if app.is_external() then raise exception 'Not allowed' using errcode = '42501'; end if;
  v := app.closure_items(p_project);
  return jsonb_build_object('project_id', p_project, 'items', v,
    'blocking', (select count(*) from jsonb_array_elements(v) e where (e ->> 'blocking')::boolean),
    'clear', not exists (select 1 from jsonb_array_elements(v) e where (e ->> 'blocking')::boolean));
end $$;
revoke execute on function public.project_closure_checklist(uuid) from public, anon;
grant execute on function public.project_closure_checklist(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Changing the stage
-- ---------------------------------------------------------------------------
create or replace function app.stage_next(p_from text) returns text[]
language sql immutable as $$
  select case p_from
    when 'planning'     then array['mobilization','execution','cancelled']
    when 'mobilization' then array['execution','planning','suspended','cancelled']
    when 'execution'    then array['suspended','handover','cancelled']
    when 'suspended'    then array['mobilization','execution','handover','defects','cancelled']
    when 'handover'     then array['defects','execution','suspended']
    when 'defects'      then array['closed','handover']
    when 'closed'       then array['defects']
    when 'cancelled'    then array['planning']
    else array[]::text[] end
$$;

-- {op_id?, project_id, stage, reason, effective_date?, readiness_note? (restart), restart_by? (suspend),
--  defects_ends_on? (defects), override_reason? (close with open items)}
create or replace function public.set_project_stage(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_project uuid := (p ->> 'project_id')::uuid;
  v_to text := p ->> 'stage';
  v_reason text := nullif(trim(p ->> 'reason'), '');
  v_ready text := nullif(trim(p ->> 'readiness_note'), '');
  v_override text := nullif(trim(p ->> 'override_reason'), '');
  v_eff date := coalesce(nullif(p ->> 'effective_date', '')::date, app.local_date(now()));
  v_restart uuid := nullif(p ->> 'restart_by', '')::uuid;
  v_dlp date := nullif(p ->> 'defects_ends_on', '')::date;
  pj record; v_check jsonb; v_blocking int; v_id uuid := gen_random_uuid(); r jsonb;
begin
  if p ->> 'op_id' is not null then
    select result into r from app.processed_ops where op_id = (p ->> 'op_id')::uuid;
    if found then return r; end if;
  end if;
  perform app.require_member(v_project);
  perform app.require_role_txt('manager','admin');
  select * into pj from public.projects where id = v_project for update;
  if not found then raise exception 'Project not found'; end if;
  if v_to is null or v_to = pj.stage then raise exception 'Choose a different stage'; end if;
  if not (v_to = any (app.stage_next(pj.stage))) then
    raise exception 'A project in % cannot move to %', lower(app.stage_label(pj.stage)), lower(app.stage_label(v_to));
  end if;
  if v_reason is null or length(v_reason) < 5 then raise exception 'Give the reason for the change'; end if;
  if v_eff > app.local_date(now()) + 30 then raise exception 'The effective date is too far ahead'; end if;

  -- Restart from suspension: readiness note and, if one was named, the restart authority.
  if pj.stage = 'suspended' and v_to <> 'cancelled' then
    if v_ready is null or length(v_ready) < 10 then
      raise exception 'Describe why the site is ready to restart (people, safety, materials, funding)';
    end if;
    if pj.restart_by is not null and pj.restart_by <> auth.uid() and not app.has_role_txt('admin') then
      raise exception 'Only % may restart this project', (select full_name from public.profiles where id = pj.restart_by);
    end if;
  end if;
  -- Reopening a closed or cancelled project is for an admin.
  if pj.stage in ('closed','cancelled') and not app.has_role_txt('admin') then
    raise exception 'Only an admin can reopen a % project', lower(app.stage_label(pj.stage));
  end if;
  if v_to = 'defects' then
    v_dlp := coalesce(v_dlp, pj.defects_ends_on,
                      (select dlp_end from public.v_retention_status where project_id = v_project),
                      (v_eff + interval '12 months')::date);
  end if;
  if v_to = 'closed' then
    v_check := app.closure_items(v_project);
    select count(*) into v_blocking from jsonb_array_elements(v_check) e where (e ->> 'blocking')::boolean;
    if v_blocking > 0 then
      if v_override is null or length(v_override) < 10 then
        raise exception '% item(s) still block closing — clear them or give an override reason', v_blocking;
      end if;
    else
      v_override := null;
    end if;
  end if;

  insert into public.project_stage_events (id, project_id, from_stage, to_stage, reason, effective_date, readiness_note,
    restart_by, override_reason, checklist, decided_by)
  values (v_id, v_project, pj.stage, v_to, v_reason, v_eff,
    case when pj.stage = 'suspended' then v_ready end,
    case when v_to = 'suspended' then v_restart end,
    v_override, v_check, auth.uid());

  perform set_config('app.stage_change', 'on', true);
  update public.projects set stage = v_to, stage_since = v_eff, stage_reason = v_reason,
    resume_stage = case when v_to = 'suspended' then pj.stage else null end,
    restart_by = case when v_to = 'suspended' then v_restart else null end,
    defects_ends_on = case when v_to = 'defects' then v_dlp when v_to in ('planning','mobilization','execution') then null else defects_ends_on end,
    updated_at = now()
  where id = v_project;
  perform set_config('app.stage_change', '', true);

  perform app.notify_roles_txt(v_project,
    array['manager','coordinator','office_engineer','site_engineer','store_keeper','procurement','finance','security'],
    pj.code || ' is now ' || lower(app.stage_label(v_to)),
    v_reason || case when v_to = 'suspended' then ' — new requests, orders and store issues are on hold.' else '' end,
    'project_stage', v_id, v_to = 'suspended');

  r := jsonb_build_object('ok', true, 'id', v_id, 'stage', v_to, 'defects_ends_on', v_dlp);
  return app.op_done(p, 'set_project_stage', r);
end $$;
revoke execute on function public.set_project_stage(jsonb) from public, anon;
grant execute on function public.set_project_stage(jsonb) to authenticated;

revoke execute on function app.project_open_for(uuid, text) from public, anon;
grant execute on function app.project_open_for(uuid, text) to authenticated;
revoke execute on function app.require_project_open(uuid, text, text) from public, anon;
grant execute on function app.require_project_open(uuid, text, text) to authenticated;

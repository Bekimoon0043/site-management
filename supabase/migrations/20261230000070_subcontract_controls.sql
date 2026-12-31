-- =============================================================================
-- Subcontract controls (spec M25): amendments, scope overlap, inspection eligibility, certificate revisions,
-- disputes and the subcontractor statement of account. Builds on 20261103000010_payments.sql.
--
--   * Once a subcontract has an approved / paid certificate, its quantities, rates and lines change only through an
--     approved amendment (versioned: SUB-0001-AM01 …). An amendment can raise a quantity (never below what was
--     certified), change an uncertified rate or add new lines; the manager approves it.
--   * Verified quantity above the subcontract quantity is refused (project setting sc_over_qty_rule = 'block',
--     the default) unless an amendment raised it; 'remark' keeps the old behaviour (a remark is enough).
--   * Each certificate line records the quantity that passed inspection (accepted_qty) and an eligibility flag.
--     Project setting sc_inspection_rule: 'warn' (default: shown, not enforced), 'block' (cannot certify more than
--     accepted) or 'off'. Accepted quantity comes from public.v_accepted_quantities when that view exists (partial
--     acceptance, spec M19), otherwise from passed inspections on the elements linked to the item's task.
--   * The same BoQ item or task let to two live subcontracts is listed in v_subcontract_overlaps (a warning).
--   * An approved (unpaid) certificate can be revised: the original is kept as 'superseded', its cost is reversed and
--     a linked draft revision (…-IPC01-R1) goes through the normal check / approve chain.
--   * A certificate can be disputed (reason, owner); a disputed certificate cannot be approved or paid until resolved.
--   * v_subcontract_statement: original / amended value, certified, retention, advance, deductions, paid and due.
-- Idempotent. Cost data stays with the payment roles (app.can_see_payments); external roles see none of it.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Project rules
-- ---------------------------------------------------------------------------
alter table public.project_settings add column if not exists sc_over_qty_rule text not null default 'block';
alter table public.project_settings add column if not exists sc_inspection_rule text not null default 'warn';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'project_settings_sc_over_qty_rule_check') then
    alter table public.project_settings add constraint project_settings_sc_over_qty_rule_check check (sc_over_qty_rule in ('remark','block'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'project_settings_sc_inspection_rule_check') then
    alter table public.project_settings add constraint project_settings_sc_inspection_rule_check check (sc_inspection_rule in ('off','warn','block'));
  end if;
end $$;

create or replace function public.set_subcontract_rules(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; v_over text := p ->> 'sc_over_qty_rule'; v_insp text := p ->> 'sc_inspection_rule';
begin
  perform app.require_member(v_project);
  perform app.require_role_txt('manager', 'admin');
  if v_over is not null and v_over not in ('remark','block') then raise exception 'Over-quantity rule must be remark or block'; end if;
  if v_insp is not null and v_insp not in ('off','warn','block') then raise exception 'Inspection rule must be off, warn or block'; end if;
  insert into public.project_settings (project_id) values (v_project) on conflict (project_id) do nothing;
  update public.project_settings set sc_over_qty_rule = coalesce(v_over, sc_over_qty_rule),
    sc_inspection_rule = coalesce(v_insp, sc_inspection_rule), updated_at = now()
  where project_id = v_project;
  return (select jsonb_build_object('ok', true, 'sc_over_qty_rule', sc_over_qty_rule, 'sc_inspection_rule', sc_inspection_rule)
          from public.project_settings where project_id = v_project);
end $$;

create or replace function app.sc_rules(p_project uuid, out over_rule text, out insp_rule text)
language sql stable security definer set search_path = public as $$
  select coalesce((select sc_over_qty_rule from public.project_settings where project_id = p_project), 'block'),
         coalesce((select sc_inspection_rule from public.project_settings where project_id = p_project), 'warn')
$$;
revoke execute on function app.sc_rules(uuid) from public;

-- ---------------------------------------------------------------------------
-- Columns on existing tables
-- ---------------------------------------------------------------------------
alter table public.subcontracts add column if not exists amendment_no int not null default 0;
alter table public.subcontract_items add column if not exists amendment_id uuid;   -- line added by this amendment

alter table public.sc_certificate_lines add column if not exists accepted_qty numeric(16,3);   -- passed inspection, to date
alter table public.sc_certificate_lines add column if not exists eligibility text;             -- ok | over_accepted | not_inspected | not_linked

alter table public.sc_certificates add column if not exists revision_no int not null default 0;
alter table public.sc_certificates add column if not exists amends_id uuid references public.sc_certificates (id);
alter table public.sc_certificates add column if not exists superseded_by uuid references public.sc_certificates (id);
alter table public.sc_certificates add column if not exists revision_reason text;
alter table public.sc_certificates add column if not exists dispute_status text;
alter table public.sc_certificates add column if not exists dispute_reason text;
alter table public.sc_certificates add column if not exists dispute_owner uuid references public.profiles (id);
alter table public.sc_certificates add column if not exists dispute_raised_by uuid references public.profiles (id);
alter table public.sc_certificates add column if not exists dispute_raised_at timestamptz;
alter table public.sc_certificates add column if not exists dispute_resolution text;
alter table public.sc_certificates add column if not exists dispute_resolved_by uuid references public.profiles (id);
alter table public.sc_certificates add column if not exists dispute_resolved_at timestamptz;

do $$
begin
  -- 'superseded' = replaced by a linked revision (kept for the record)
  alter table public.sc_certificates drop constraint if exists sc_certificates_status_check;
  alter table public.sc_certificates add constraint sc_certificates_status_check
    check (status in ('draft','submitted','checked','approved','paid','returned','rejected','superseded'));
  if not exists (select 1 from pg_constraint where conname = 'sc_certificates_dispute_status_check') then
    alter table public.sc_certificates add constraint sc_certificates_dispute_status_check check (dispute_status in ('open','resolved'));
  end if;
  -- a revision reuses the certificate number slot of the one it replaces
  alter table public.sc_certificates drop constraint if exists sc_certificates_subcontract_id_cert_no_key;
end $$;
create unique index if not exists sc_certificates_live_cert_no on public.sc_certificates (subcontract_id, cert_no) where status <> 'superseded';

-- ---------------------------------------------------------------------------
-- Amendments
-- ---------------------------------------------------------------------------
create table if not exists public.subcontract_amendments (
  id                uuid primary key,
  project_id        uuid not null references public.projects (id),
  subcontract_id    uuid not null references public.subcontracts (id),
  number            text not null unique,
  amendment_no      int not null,
  title             text not null,
  reason            text not null,
  instruction_ref   text,                -- site instruction / variation order / letter reference
  new_end_date      date,
  status            text not null default 'draft' check (status in ('draft','submitted','approved','rejected','cancelled')),
  value_change      numeric(18,2) not null default 0,
  prepared_by       uuid references public.profiles (id) default auth.uid(),
  submitted_at      timestamptz,
  decided_by        uuid references public.profiles (id),
  decided_at        timestamptz,
  decision_comment  text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (subcontract_id, amendment_no)
);
create index if not exists subcontract_amendments_project_idx on public.subcontract_amendments (project_id, status);

create table if not exists public.subcontract_amendment_lines (
  id                   uuid primary key default gen_random_uuid(),
  amendment_id         uuid not null references public.subcontract_amendments (id) on delete cascade,
  project_id           uuid not null references public.projects (id),
  line_no              int not null,
  change               text not null check (change in ('add','qty','rate')),
  subcontract_item_id  uuid references public.subcontract_items (id),   -- the line changed (or created, for 'add')
  boq_item_id          uuid references public.boq_items (id),
  task_id              uuid references public.schedule_tasks (id),
  description          text,
  unit                 text,
  old_qty              numeric(16,3),
  new_qty              numeric(16,3),
  old_rate             numeric(18,4),
  new_rate             numeric(18,4),
  value_change         numeric(18,2) not null default 0
);
create index if not exists subcontract_amendment_lines_idx on public.subcontract_amendment_lines (amendment_id);

do $$
declare t text;
begin
  foreach t in array array['subcontract_amendments','subcontract_amendment_lines'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists payment_read on public.%I', t);
    execute format('create policy payment_read on public.%I for select to authenticated using (app.can_see_payments(project_id))', t);
  end loop;
  drop trigger if exists touch_updated_at on public.subcontract_amendments;
  create trigger touch_updated_at before update on public.subcontract_amendments for each row execute function app.touch_updated_at();
  drop trigger if exists audit on public.subcontract_amendments;
  create trigger audit after insert or update or delete on public.subcontract_amendments for each row execute function app.audit();
end $$;

-- Certified quantity to date of a subcontract line (latest approved / paid certificate).
create or replace function app.sc_certified_qty(p_item uuid) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce((select cl.qty_verified_to_date from public.sc_certificate_lines cl join public.sc_certificates c on c.id = cl.certificate_id
                   where cl.subcontract_item_id = p_item and c.status in ('approved','paid') order by c.cert_no desc limit 1), 0)
$$;
revoke execute on function app.sc_certified_qty(uuid) from public;

-- Quantities, rates and lines of a certified subcontract change only through an approved amendment.
create or replace function app.trg_sc_item_lock() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(current_setting('sm.sc_amend', true), '') = 'on' then return new; end if;
  if not exists (select 1 from public.sc_certificates c where c.subcontract_id = new.subcontract_id and c.status in ('approved','paid')) then
    return new;
  end if;
  if tg_op = 'INSERT' then
    -- save_subcontract upserts every line: only a genuinely new line counts as an insert
    if not exists (select 1 from public.subcontract_items where id = new.id) then
      raise exception 'Subcontract has certified work — add new lines through an amendment';
    end if;
  elsif new.qty is distinct from old.qty or new.rate is distinct from old.rate then
    raise exception 'Subcontract has certified work — change quantities and rates through an amendment';
  elsif new.deleted_at is not null and old.deleted_at is null then
    raise exception 'Subcontract has certified work — lines cannot be removed (reduce the quantity through an amendment)';
  end if;
  return new;
end $$;
drop trigger if exists sc_item_lock on public.subcontract_items;
create trigger sc_item_lock before insert or update on public.subcontract_items for each row execute function app.trg_sc_item_lock();

-- Overlaps: the same BoQ item or task let to more than one live subcontract.
create or replace view public.v_subcontract_overlaps with (security_invoker = true) as
with live as (
  select si.*, s.number as sc_number, sc.name as subcontractor_name
  from public.subcontract_items si join public.subcontracts s on s.id = si.subcontract_id join public.subcontractors sc on sc.id = s.subcontractor_id
  where si.deleted_at is null and s.status in ('draft','active'))
select 'boq'::text as key_type, l.project_id, l.boq_item_id as key_id, b.item_no || ' ' || b.description as label, b.unit,
       b.quantity as reference_qty, count(distinct l.subcontract_id)::int as subcontracts, sum(l.qty) as total_qty,
       sum(l.qty) > b.quantity as over_reference,
       jsonb_agg(jsonb_build_object('subcontract_id', l.subcontract_id, 'number', l.sc_number, 'subcontractor', l.subcontractor_name,
                                    'item_id', l.id, 'qty', l.qty) order by l.sc_number) as lets
from live l join public.boq_items b on b.id = l.boq_item_id
group by l.project_id, l.boq_item_id, b.item_no, b.description, b.unit, b.quantity
having count(distinct l.subcontract_id) > 1
union all
select 'task', l.project_id, l.task_id, coalesce(t.wbs || ' ', '') || t.name, null, null, count(distinct l.subcontract_id)::int, sum(l.qty), false,
       jsonb_agg(jsonb_build_object('subcontract_id', l.subcontract_id, 'number', l.sc_number, 'subcontractor', l.subcontractor_name,
                                    'item_id', l.id, 'qty', l.qty) order by l.sc_number)
from live l join public.schedule_tasks t on t.id = l.task_id
where l.boq_item_id is null
group by l.project_id, l.task_id, t.wbs, t.name
having count(distinct l.subcontract_id) > 1;
grant select on public.v_subcontract_overlaps to authenticated;

create or replace function app.sc_overlaps_json(p_subcontract uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('key_type', o.key_type, 'label', o.label, 'subcontracts', o.subcontracts,
           'total_qty', o.total_qty, 'reference_qty', o.reference_qty)), '[]'::jsonb)
  from public.v_subcontract_overlaps o
  where o.lets @> jsonb_build_array(jsonb_build_object('subcontract_id', p_subcontract))
$$;
revoke execute on function app.sc_overlaps_json(uuid) from public;

-- Validate amendment lines and compute old / new values. Returns the lines as stored.
create or replace function public.save_sc_amendment(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_id uuid := (p ->> 'id')::uuid;
  a public.subcontract_amendments; s public.subcontracts; si public.subcontract_items;
  ln jsonb; v_line int := 0; v_change text; v_new_qty numeric; v_new_rate numeric; v_cert numeric; v_val numeric; v_total numeric := 0; v_no int;
begin
  if v_seen is not null then return v_seen; end if;
  if v_id is null then raise exception 'Amendment id is required'; end if;
  select * into a from public.subcontract_amendments where id = v_id for update;
  select * into s from public.subcontracts where id = coalesce(a.subcontract_id, (p ->> 'subcontract_id')::uuid) for update;
  if s.id is null then raise exception 'Subcontract not found'; end if;
  perform app.require_member(s.project_id);
  perform app.require_role_txt('office_engineer', 'coordinator', 'manager', 'admin');
  if a.id is not null and a.status <> 'draft' then raise exception 'Amendment % is % — only drafts can be edited', a.number, a.status; end if;
  if s.status not in ('draft','active') then raise exception 'Subcontract % is %', s.number, s.status; end if;
  if coalesce(trim(p ->> 'title'), '') = '' then raise exception 'Give the amendment a title'; end if;
  if coalesce(trim(p ->> 'reason'), '') = '' then raise exception 'Say why the subcontract is amended'; end if;
  if a.id is null then
    select coalesce(max(amendment_no), 0) + 1 into v_no from public.subcontract_amendments where subcontract_id = s.id;
    insert into public.subcontract_amendments (id, project_id, subcontract_id, number, amendment_no, title, reason)
    values (v_id, s.project_id, s.id, s.number || '-AM' || lpad(v_no::text, 2, '0'), v_no, trim(p ->> 'title'), trim(p ->> 'reason'))
    returning * into a;
  end if;
  delete from public.subcontract_amendment_lines where amendment_id = v_id;
  for ln in select x from jsonb_array_elements(coalesce(p -> 'lines', '[]'::jsonb)) x loop
    v_line := v_line + 1;
    v_change := ln ->> 'change';
    v_new_qty := (ln ->> 'new_qty')::numeric; v_new_rate := (ln ->> 'new_rate')::numeric;
    if v_change = 'add' then
      if coalesce(trim(ln ->> 'description'), '') = '' or coalesce(trim(ln ->> 'unit'), '') = '' then
        raise exception 'Line %: description and unit are required', v_line;
      end if;
      if v_new_qty is null or v_new_qty <= 0 or v_new_rate is null or v_new_rate < 0 then
        raise exception 'Line %: enter the quantity and rate of the new work', v_line;
      end if;
      if (ln ->> 'boq_item_id') is not null and not exists (select 1 from public.boq_items where id = (ln ->> 'boq_item_id')::uuid and project_id = s.project_id) then
        raise exception 'Line %: BoQ item not in this project', v_line;
      end if;
      if (ln ->> 'task_id') is not null and not exists (select 1 from public.schedule_tasks where id = (ln ->> 'task_id')::uuid and project_id = s.project_id) then
        raise exception 'Line %: task not in this project', v_line;
      end if;
      v_val := round(v_new_qty * v_new_rate, 2);
      insert into public.subcontract_amendment_lines (amendment_id, project_id, line_no, change, boq_item_id, task_id, description, unit, new_qty, new_rate, value_change)
      values (v_id, s.project_id, v_line, 'add', (ln ->> 'boq_item_id')::uuid, (ln ->> 'task_id')::uuid, trim(ln ->> 'description'), trim(ln ->> 'unit'),
              v_new_qty, v_new_rate, v_val);
    elsif v_change in ('qty', 'rate') then
      select * into si from public.subcontract_items where id = (ln ->> 'subcontract_item_id')::uuid and subcontract_id = s.id and deleted_at is null;
      if not found then raise exception 'Line %: choose a line of this subcontract', v_line; end if;
      v_cert := app.sc_certified_qty(si.id);
      if v_change = 'qty' then
        if v_new_qty is null or v_new_qty < 0 then raise exception 'Line %: enter the new quantity', v_line; end if;
        if v_new_qty = si.qty then raise exception 'Line %: the new quantity is the same as the current one', v_line; end if;
        if v_new_qty < v_cert then
          raise exception 'Line % (%): % % is already certified — the quantity cannot go below that', v_line, si.description, v_cert, si.unit;
        end if;
        v_val := round(v_new_qty * si.rate, 2) - round(si.qty * si.rate, 2);
        insert into public.subcontract_amendment_lines (amendment_id, project_id, line_no, change, subcontract_item_id, description, unit, old_qty, new_qty, old_rate, new_rate, value_change)
        values (v_id, s.project_id, v_line, 'qty', si.id, si.description, si.unit, si.qty, v_new_qty, si.rate, si.rate, v_val);
      else
        if v_new_rate is null or v_new_rate < 0 then raise exception 'Line %: enter the new rate', v_line; end if;
        if v_new_rate = si.rate then raise exception 'Line %: the new rate is the same as the current one', v_line; end if;
        if v_cert > 0 then
          raise exception 'Line % (%): work has been certified at this rate — add a new line for the work at the new rate', v_line, si.description;
        end if;
        v_val := round(si.qty * v_new_rate, 2) - round(si.qty * si.rate, 2);
        insert into public.subcontract_amendment_lines (amendment_id, project_id, line_no, change, subcontract_item_id, description, unit, old_qty, new_qty, old_rate, new_rate, value_change)
        values (v_id, s.project_id, v_line, 'rate', si.id, si.description, si.unit, si.qty, si.qty, si.rate, v_new_rate, v_val);
      end if;
    else
      raise exception 'Line %: change must be add, qty or rate', v_line;
    end if;
    v_total := v_total + v_val;
  end loop;
  if exists (select 1 from public.subcontract_amendment_lines l where l.amendment_id = v_id and l.change in ('qty','rate')
             group by l.subcontract_item_id having count(*) > 1) then
    raise exception 'Each subcontract line can be changed once per amendment';
  end if;
  update public.subcontract_amendments set title = trim(p ->> 'title'), reason = trim(p ->> 'reason'),
    instruction_ref = nullif(trim(p ->> 'instruction_ref'), ''), new_end_date = (p ->> 'new_end_date')::date, value_change = v_total
  where id = v_id;
  return app.op_done(p, 'save_sc_amendment', jsonb_build_object('ok', true, 'id', v_id, 'number', a.number, 'value_change', v_total));
end $$;

create or replace function public.sc_amendment_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  v_action text := p ->> 'action';
  v_comment text := nullif(trim(p ->> 'comment'), '');
  a public.subcontract_amendments; s public.subcontracts; l public.subcontract_amendment_lines; v_to text; v_item uuid; v_lineno int;
begin
  if v_seen is not null then return v_seen; end if;
  select * into a from public.subcontract_amendments where id = (p ->> 'id')::uuid for update;
  if not found then raise exception 'Amendment not found'; end if;
  select * into s from public.subcontracts where id = a.subcontract_id for update;
  perform app.require_member(a.project_id);
  if v_action = 'submit' then
    perform app.require_role_txt('office_engineer', 'coordinator', 'manager', 'admin');
    if a.status <> 'draft' then raise exception 'Amendment % is % — only drafts can be submitted', a.number, a.status; end if;
    if not exists (select 1 from public.subcontract_amendment_lines where amendment_id = a.id) and a.new_end_date is null then
      raise exception 'Nothing to amend: add a changed line or a new finish date';
    end if;
    v_to := 'submitted';
    perform app.notify_roles_txt(a.project_id, '{manager}', 'Subcontract amendment ' || a.number || ' to approve',
      a.title || ' · ' || to_char(a.value_change, 'FM999,999,999,990.00') || ' ETB', 'sc_amendment', a.id);
  elsif v_action = 'approve' then
    perform app.require_role_txt('manager', 'admin');
    if a.status <> 'submitted' then raise exception 'Amendment % is % — only submitted amendments can be approved', a.number, a.status; end if;
    if a.prepared_by = auth.uid() and not app.has_role_txt('admin') then
      raise exception 'You prepared % — another person must approve it', a.number using errcode = '42501';
    end if;
    perform set_config('sm.sc_amend', 'on', true);
    for l in select * from public.subcontract_amendment_lines where amendment_id = a.id order by line_no loop
      if l.change = 'add' then
        select coalesce(max(line_no), 0) + 1 into v_lineno from public.subcontract_items where subcontract_id = s.id;
        v_item := gen_random_uuid();
        insert into public.subcontract_items (id, subcontract_id, project_id, line_no, boq_item_id, task_id, description, unit, qty, rate, amendment_id)
        values (v_item, s.id, s.project_id, v_lineno, l.boq_item_id, l.task_id, l.description, l.unit, l.new_qty, l.new_rate, a.id);
        update public.subcontract_amendment_lines set subcontract_item_id = v_item where id = l.id;
      elsif l.change = 'qty' then
        if l.new_qty < app.sc_certified_qty(l.subcontract_item_id) then
          raise exception 'Line %: more has been certified since the amendment was prepared — revise it', l.line_no;
        end if;
        update public.subcontract_items set qty = l.new_qty where id = l.subcontract_item_id;
      else
        if app.sc_certified_qty(l.subcontract_item_id) > 0 then
          raise exception 'Line %: work has been certified at the old rate since the amendment was prepared — add a new line instead', l.line_no;
        end if;
        update public.subcontract_items set rate = l.new_rate where id = l.subcontract_item_id;
      end if;
    end loop;
    perform set_config('sm.sc_amend', '', true);
    update public.subcontracts set amendment_no = amendment_no + 1, end_date = coalesce(a.new_end_date, end_date) where id = s.id;
    v_to := 'approved';
    perform app.notify_user(a.prepared_by, a.project_id, 'Subcontract amendment ' || a.number || ' approved', a.title, 'sc_amendment', a.id);
  elsif v_action = 'reject' then
    perform app.require_role_txt('manager', 'admin');
    if a.status <> 'submitted' then raise exception 'Amendment % is % — only submitted amendments can be rejected', a.number, a.status; end if;
    if v_comment is null then raise exception 'Say why it is rejected'; end if;
    v_to := 'rejected';
    perform app.notify_user(a.prepared_by, a.project_id, 'Subcontract amendment ' || a.number || ' rejected', v_comment, 'sc_amendment', a.id);
  elsif v_action = 'cancel' then
    perform app.require_role_txt('office_engineer', 'coordinator', 'manager', 'admin');
    if a.status not in ('draft','submitted') then raise exception 'Amendment % is % — it can no longer be cancelled', a.number, a.status; end if;
    v_to := 'cancelled';
  else
    raise exception 'Unknown action %', v_action;
  end if;
  update public.subcontract_amendments set status = v_to,
    submitted_at = case when v_to = 'submitted' then now() else submitted_at end,
    decided_by = case when v_to in ('approved','rejected') then auth.uid() else decided_by end,
    decided_at = case when v_to in ('approved','rejected') then now() else decided_at end,
    decision_comment = coalesce(v_comment, decision_comment)
  where id = a.id;
  return app.op_done(p, 'sc_amendment_action', jsonb_build_object('ok', true, 'id', a.id, 'number', a.number, 'status', v_to,
    'overlaps', case when v_to = 'approved' then app.sc_overlaps_json(s.id) else '[]'::jsonb end));
end $$;

-- Overlap check for one subcontract (shown after saving).
create or replace function public.subcontract_overlaps(p_subcontract uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_project uuid;
begin
  select project_id into v_project from public.subcontracts where id = p_subcontract;
  if v_project is null or not app.can_see_payments(v_project) then return '[]'::jsonb; end if;
  return app.sc_overlaps_json(p_subcontract);
end $$;
grant execute on function public.subcontract_overlaps(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Inspection eligibility
-- ---------------------------------------------------------------------------
-- Quantity of a subcontract line that passed inspection (null = no link to inspected work).
create or replace function app.sc_accepted_qty(p_item uuid) returns numeric
language plpgsql stable security definer set search_path = public as $$
declare si public.subcontract_items; v_task uuid; v_acc numeric; v_total int; v_pass int;
begin
  select * into si from public.subcontract_items where id = p_item;
  if not found then return null; end if;
  -- partial acceptance by quantity (spec M19), when that module is installed
  if to_regclass('public.v_accepted_quantities') is not null then
    begin
      if si.boq_item_id is not null then
        execute 'select sum(accepted_qty) from public.v_accepted_quantities where boq_item_id = $1' into v_acc using si.boq_item_id;
      elsif si.task_id is not null then
        execute 'select sum(accepted_qty) from public.v_accepted_quantities where element_id in (select element_id from public.task_element_links where task_id = $1)' into v_acc using si.task_id;
      end if;
      if v_acc is not null then return round(v_acc, 3); end if;
    exception when others then null;   -- different shape: fall back to inspections
    end;
  end if;
  -- fallback: share of the task's elements whose latest completed inspection passed
  v_task := coalesce(si.task_id, (select l.task_id from public.task_boq_links l where l.boq_item_id = si.boq_item_id and l.deleted_at is null
                                  order by l.created_at limit 1));
  if v_task is null then return null; end if;
  select count(*), count(*) filter (where (select i.result from public.inspections i where i.element_id = tel.element_id and i.status = 'completed'
                                          order by i.inspected_at desc nulls last, i.created_at desc limit 1) in ('pass','conditional'))
    into v_total, v_pass
  from public.task_element_links tel where tel.task_id = v_task;
  if coalesce(v_total, 0) = 0 then return null; end if;
  return round(si.qty * v_pass / v_total, 3);
end $$;
revoke execute on function app.sc_accepted_qty(uuid) from public;

create or replace function app.trg_sc_line_rules() returns trigger
language plpgsql security definer set search_path = public as $$
declare si public.subcontract_items; r record; v_acc numeric;
begin
  if coalesce(current_setting('sm.sc_copy', true), '') = 'on' then return new; end if;
  select * into si from public.subcontract_items where id = new.subcontract_item_id;
  select * into r from app.sc_rules(new.project_id);
  if new.qty_verified_to_date > si.qty and r.over_rule = 'block' and new.qty_verified_to_date > new.qty_previous then
    raise exception 'Line %: verified quantity % is more than the contract quantity (% %) — approve a subcontract amendment first',
      si.line_no, new.qty_verified_to_date, si.qty, si.unit;
  end if;
  if r.insp_rule = 'off' then
    new.accepted_qty := null; new.eligibility := null;
    return new;
  end if;
  v_acc := app.sc_accepted_qty(si.id);
  new.accepted_qty := v_acc;
  new.eligibility := case when v_acc is null then 'not_linked'
                          when new.qty_verified_to_date <= v_acc then 'ok'
                          when v_acc = 0 then 'not_inspected'
                          else 'over_accepted' end;
  if r.insp_rule = 'block' and v_acc is not null and new.qty_verified_to_date > greatest(v_acc, new.qty_previous) then
    raise exception 'Line %: only % % has passed inspection — % cannot be certified yet', si.line_no, v_acc, si.unit, new.qty_verified_to_date;
  end if;
  return new;
end $$;
drop trigger if exists sc_line_rules on public.sc_certificate_lines;
create trigger sc_line_rules before insert or update of qty_verified_to_date on public.sc_certificate_lines
  for each row execute function app.trg_sc_line_rules();

-- ---------------------------------------------------------------------------
-- Disputes
-- ---------------------------------------------------------------------------
create or replace function app.trg_sc_dispute_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.dispute_status = 'open' and new.status is distinct from old.status and new.status in ('approved','paid') then
    raise exception 'Certificate % is disputed (%) — resolve the dispute before it is approved or paid', new.number, new.dispute_reason;
  end if;
  return new;
end $$;
drop trigger if exists sc_dispute_guard on public.sc_certificates;
create trigger sc_dispute_guard before update on public.sc_certificates for each row execute function app.trg_sc_dispute_guard();

create or replace function public.sc_certificate_dispute(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  c public.sc_certificates; v_action text := p ->> 'action'; v_text text := nullif(trim(p ->> 'text'), ''); v_owner uuid;
begin
  if v_seen is not null then return v_seen; end if;
  select * into c from public.sc_certificates where id = (p ->> 'id')::uuid for update;
  if not found then raise exception 'Certificate not found'; end if;
  perform app.require_member(c.project_id);
  perform app.require_role_txt('office_engineer', 'coordinator', 'manager', 'finance', 'admin');
  if v_action = 'raise' then
    if c.status in ('paid','rejected','superseded') then raise exception 'Certificate % is % — it can no longer be disputed', c.number, c.status; end if;
    if c.dispute_status = 'open' then raise exception 'Certificate % is already disputed', c.number; end if;
    if v_text is null then raise exception 'Say what is disputed'; end if;
    v_owner := coalesce((p ->> 'owner_id')::uuid, auth.uid());
    if not exists (select 1 from public.profiles where id = v_owner and is_active) then raise exception 'Choose an active person to resolve it'; end if;
    update public.sc_certificates set dispute_status = 'open', dispute_reason = v_text, dispute_owner = v_owner, dispute_raised_by = auth.uid(),
      dispute_raised_at = now(), dispute_resolution = null, dispute_resolved_by = null, dispute_resolved_at = null
    where id = c.id;
    perform app.pay_event(c.project_id, 'sc_certificate', c.id, 'dispute', c.status, c.status, v_text);
    if v_owner <> auth.uid() then
      perform app.notify_user(v_owner, c.project_id, 'Certificate ' || c.number || ' disputed — you resolve it', v_text, 'sc_certificate', c.id);
    end if;
  elsif v_action = 'resolve' then
    if c.dispute_status is distinct from 'open' then raise exception 'Certificate % has no open dispute', c.number; end if;
    if v_text is null then raise exception 'Record how the dispute was resolved'; end if;
    if c.dispute_owner <> auth.uid() and not app.has_role_txt('coordinator', 'manager', 'admin') then
      raise exception 'Only % or a coordinator / manager can resolve it', (select full_name from public.profiles where id = c.dispute_owner) using errcode = '42501';
    end if;
    update public.sc_certificates set dispute_status = 'resolved', dispute_resolution = v_text, dispute_resolved_by = auth.uid(), dispute_resolved_at = now()
    where id = c.id;
    perform app.pay_event(c.project_id, 'sc_certificate', c.id, 'resolve_dispute', c.status, c.status, v_text);
    perform app.notify_user(c.dispute_raised_by, c.project_id, 'Dispute on ' || c.number || ' resolved', v_text, 'sc_certificate', c.id);
  else
    raise exception 'Unknown action %', v_action;
  end if;
  return app.op_done(p, 'sc_certificate_dispute', jsonb_build_object('ok', true, 'id', c.id, 'dispute_status',
    (select dispute_status from public.sc_certificates where id = c.id)));
end $$;

-- ---------------------------------------------------------------------------
-- Revision of an approved certificate (original kept as 'superseded', cost reversed)
-- ---------------------------------------------------------------------------
create or replace function public.revise_sc_certificate(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p);
  c public.sc_certificates; v_new uuid := coalesce((p ->> 'new_id')::uuid, gen_random_uuid()); v_reason text := nullif(trim(p ->> 'reason'), '');
  v_number text; e record; n int := 0; v_cut date; v_date date;
begin
  if v_seen is not null then return v_seen; end if;
  select * into c from public.sc_certificates where id = (p ->> 'id')::uuid for update;
  if not found then raise exception 'Certificate not found'; end if;
  perform app.require_member(c.project_id);
  perform app.require_role_txt('coordinator', 'manager', 'admin');
  if v_reason is null then raise exception 'Say why the certificate is revised'; end if;
  if c.status = 'paid' then
    raise exception 'Certificate % is paid — correct it on the next certificate (re-measure with a remark)', c.number;
  end if;
  if c.status <> 'approved' then raise exception 'Only an approved certificate can be revised (% is %) — return a draft instead', c.number, c.status; end if;
  if exists (select 1 from public.sc_certificates x where x.subcontract_id = c.subcontract_id and x.id <> c.id
             and (x.cert_no > c.cert_no and x.status not in ('rejected','superseded') or x.status in ('draft','submitted','checked','returned'))) then
    raise exception 'Only the latest certificate can be revised, with no other certificate in progress';
  end if;
  -- reverse the actual cost the approval posted
  v_cut := app.closed_cutoff(c.project_id);
  v_date := app.eat_date(now());
  if v_cut is not null and v_date <= v_cut then v_date := v_cut + 1; end if;
  for e in select * from public.cost_entries ce where ce.source_ref = c.number and ce.source = 'invoice' and ce.reversal_of is null
           and not exists (select 1 from public.cost_entries r where r.reversal_of = ce.id) order by ce.number loop
    n := n + 1;
    insert into public.cost_entries (id, project_id, number, entry_date, category, task_id, boq_item_id, description, subcontractor, qty, uom, rate,
      amount, source, source_ref, reversal_of)
    values (gen_random_uuid(), c.project_id, c.number || '-RV' || n, v_date, e.category, e.task_id, e.boq_item_id,
      'Reversal (certificate revised): ' || e.description, e.subcontractor, -e.qty, e.uom, e.rate, -e.amount, 'invoice', c.number, e.id);
  end loop;
  v_number := regexp_replace(c.number, '-R\d+$', '') || '-R' || (c.revision_no + 1);
  update public.sc_certificates set status = 'superseded' where id = c.id;
  insert into public.sc_certificates (id, project_id, subcontract_id, number, cert_no, period_from, period_to, is_final, status,
    retention_release, material_deduction, penalty, other_deduction, other_deduction_note, remarks, prepared_by,
    revision_no, amends_id, revision_reason)
  values (v_new, c.project_id, c.subcontract_id, v_number, c.cert_no, c.period_from, c.period_to, c.is_final, 'draft',
    c.retention_release, c.material_deduction, c.penalty, c.other_deduction, c.other_deduction_note, c.remarks, c.prepared_by,
    c.revision_no + 1, c.id, v_reason);
  update public.sc_certificates set superseded_by = v_new where id = c.id;
  perform set_config('sm.sc_copy', 'on', true);
  insert into public.sc_certificate_lines (certificate_id, project_id, subcontract_item_id, qty_claimed_to_date, qty_verified_to_date, qty_previous,
    site_qty_to_date, remark, accepted_qty, eligibility)
  select v_new, project_id, subcontract_item_id, qty_claimed_to_date, qty_verified_to_date, qty_previous, site_qty_to_date, remark, accepted_qty, eligibility
  from public.sc_certificate_lines where certificate_id = c.id;
  perform set_config('sm.sc_copy', '', true);
  perform app.sc_recalc(v_new);
  perform app.pay_event(c.project_id, 'sc_certificate', c.id, 'revise', 'approved', 'superseded', v_reason || ' → ' || v_number);
  perform app.pay_event(c.project_id, 'sc_certificate', v_new, 'prepare', null, 'draft', 'Revision of ' || c.number || ': ' || v_reason);
  if c.prepared_by is not null and c.prepared_by <> auth.uid() then
    perform app.notify_user(c.prepared_by, c.project_id, 'Certificate ' || c.number || ' to revise', v_reason, 'sc_certificate', v_new);
  end if;
  return app.op_done(p, 'revise_sc_certificate', jsonb_build_object('ok', true, 'id', v_new, 'number', v_number, 'reversed_entries', n));
end $$;

-- ---------------------------------------------------------------------------
-- Statement of account and line balances
-- ---------------------------------------------------------------------------
create or replace view public.v_subcontract_statement with (security_invoker = true) as
select s.id as subcontract_id, s.project_id, s.number, s.title, s.status, s.amendment_no, sc.name as subcontractor_name,
       v.current_value,
       v.current_value - coalesce(am.approved_value, 0) as original_value,
       coalesce(am.approved_value, 0) as amendments_value,
       coalesce(am.pending_value, 0) as pending_amendments_value,
       coalesce(am.pending_count, 0) as pending_amendments,
       coalesce(lc.gross_to_date, 0) as certified_gross,
       v.current_value - coalesce(lc.gross_to_date, 0) as value_left,
       coalesce(ag.retention_held, 0) as retention_held,
       coalesce(ag.retention_released, 0) as retention_released,
       s.advance_amount,
       coalesce(ag.advance_recovered, 0) as advance_recovered,
       s.advance_amount - coalesce(ag.advance_recovered, 0) as advance_outstanding,
       coalesce(ag.deductions, 0) as deductions,
       coalesce(ag.vat, 0) as vat,
       coalesce(ag.wht, 0) as wht,
       coalesce(ag.net_certified, 0) as net_certified,
       coalesce(ag.net_paid, 0) as net_paid,
       coalesce(ag.net_certified, 0) - coalesce(ag.net_paid, 0) as net_due,
       coalesce(pd.cnt, 0) as pending_certificates,
       coalesce(pd.net, 0) as pending_net,
       coalesce(ds.cnt, 0) as open_disputes,
       ag.last_paid_on
from public.subcontracts s
join public.subcontractors sc on sc.id = s.subcontractor_id
cross join lateral (select coalesce(sum(round(i.qty * i.rate, 2)), 0) as current_value from public.subcontract_items i
                    where i.subcontract_id = s.id and i.deleted_at is null) v
left join lateral (select sum(value_change) filter (where status = 'approved') as approved_value,
                          sum(value_change) filter (where status = 'submitted') as pending_value,
                          count(*) filter (where status in ('draft','submitted')) as pending_count
                   from public.subcontract_amendments a where a.subcontract_id = s.id) am on true
left join lateral (select c.gross_to_date from public.sc_certificates c where c.subcontract_id = s.id and c.status in ('approved','paid')
                   order by c.cert_no desc limit 1) lc on true
left join lateral (select sum(c.retention_this - c.retention_release) as retention_held, sum(c.retention_release) as retention_released,
                          sum(c.advance_recovery_this) as advance_recovered,
                          sum(c.material_deduction + c.penalty + c.other_deduction) as deductions,
                          sum(c.vat_this) as vat, sum(c.wht_this) as wht, sum(c.net_payable) as net_certified,
                          sum(c.net_payable) filter (where c.status = 'paid') as net_paid, max(c.payment_date) as last_paid_on
                   from public.sc_certificates c where c.subcontract_id = s.id and c.status in ('approved','paid')) ag on true
left join lateral (select count(*) as cnt, sum(c.net_payable) as net from public.sc_certificates c
                   where c.subcontract_id = s.id and c.status in ('draft','submitted','checked','returned')) pd on true
left join lateral (select count(*) as cnt from public.sc_certificates c where c.subcontract_id = s.id and c.dispute_status = 'open') ds on true;

create or replace view public.v_subcontract_item_balance with (security_invoker = true) as
select si.id, si.subcontract_id, si.project_id, si.line_no, si.boq_item_id, si.task_id, si.description, si.unit, si.qty, si.rate,
       si.amendment_id,
       round(si.qty * si.rate, 2) as amount,
       app.sc_certified_qty(si.id) as certified_qty,
       si.qty - app.sc_certified_qty(si.id) as qty_left,
       app.sc_accepted_qty(si.id) as accepted_qty,
       (select count(distinct o.subcontract_id) from public.subcontract_items o join public.subcontracts os on os.id = o.subcontract_id
        where o.id <> si.id and o.subcontract_id <> si.subcontract_id and o.deleted_at is null and os.status in ('draft','active')
          and ((si.boq_item_id is not null and o.boq_item_id = si.boq_item_id)
               or (si.boq_item_id is null and si.task_id is not null and o.task_id = si.task_id)))::int as also_let_to
from public.subcontract_items si
where si.deleted_at is null;

grant select on public.v_subcontract_statement, public.v_subcontract_item_balance to authenticated;
grant execute on function app.sc_certified_qty(uuid), app.sc_accepted_qty(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Approvals inbox: amendments to approve (manager) and returned drafts
-- ---------------------------------------------------------------------------
create or replace function app.sc_amendments_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
#variable_conflict use_column
declare v_role text;
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null or v_role not in ('manager','admin') then return; end if;
  return query
  select 'payment'::text, 'sc_amendment'::text, a.id, a.project_id, a.number,
         (select sc.name from public.subcontracts k join public.subcontractors sc on sc.id = k.subcontractor_id where k.id = a.subcontract_id)
           || ' · ' || a.title || ' · ' || to_char(a.value_change, 'FM999,999,999,990.00') || ' ETB',
         a.status, a.prepared_by, a.submitted_at, a.submitted_at < now() - interval '3 days', array['approve'],
         round((extract(epoch from now() - a.submitted_at) / 3600)::numeric, 1)
  from public.subcontract_amendments a
  where a.status = 'submitted'
    and (v_role = 'admin' or exists (select 1 from public.project_members pm where pm.project_id = a.project_id and pm.user_id = p_user));
end $$;
revoke execute on function app.sc_amendments_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.sc_amendments_approvals_for') on conflict do nothing;

-- RPC grants: authenticated only (never anon).
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p
           where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
             and p.proname in ('set_subcontract_rules','save_sc_amendment','sc_amendment_action','subcontract_overlaps',
                               'sc_certificate_dispute','revise_sc_certificate') loop
    execute format('revoke execute on function %s from public', f.sig);
    if exists (select 1 from pg_roles where rolname = 'anon') then execute format('revoke execute on function %s from anon', f.sig); end if;
    execute format('grant execute on function %s to authenticated', f.sig);
  end loop;
end $$;

notify pgrst, 'reload schema';

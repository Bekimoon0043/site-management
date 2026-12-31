-- Client billing on accepted quantities (31 Dec; spec W04 "progress to certificate", M19 → M24 link).
--
-- Quantities per BoQ item are kept apart: reported (verified site progress), accepted (approved QA acceptance,
-- 20261230000030), certified (consultant), paid. Rejected quantity never counts.
--
--   project_settings.billing_acceptance_rule
--     'warn' (default)  BoQ items that have quality measurements are proposed at their accepted quantity; a claim above
--                       the accepted quantity is allowed but shown as a warning on the certificate.
--     'block'           every item is limited to its accepted quantity (no measurements = nothing accepted yet);
--                       preparing a certificate that claims more is refused.
--     'off'             as before: lines are proposed from verified site progress only.
--   Items without any quality measurement keep the old proposal (verified progress) under 'warn', so projects that do
--   not use quality acceptance yet bill exactly as before.
--
--   client_ipc_lines.accepted_qty   accepted to the certificate's period end (null = item not under acceptance)
--   public.billing_quantities(p_project)  reported / accepted / rejected / claimed / certified / paid per BoQ item
--   public.set_billing_acceptance_rule({project_id, rule})   manager / admin
-- Safe to run again.

alter table public.project_settings add column if not exists billing_acceptance_rule text not null default 'warn';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'project_settings_billing_acceptance_rule_chk') then
    alter table public.project_settings add constraint project_settings_billing_acceptance_rule_chk
      check (billing_acceptance_rule in ('warn', 'block', 'off'));
  end if;
end $$;

alter table public.client_ipc_lines add column if not exists accepted_qty numeric(16,3);
alter table public.client_ipc_lines add column if not exists rejected_qty numeric(16,3);

create or replace function app.billing_acceptance_rule(p_project uuid) returns text
language sql stable security definer set search_path = public as $$
  select coalesce((select billing_acceptance_rule from public.project_settings where project_id = p_project), 'warn')
$$;
revoke execute on function app.billing_acceptance_rule(uuid) from public;
grant execute on function app.billing_acceptance_rule(uuid) to authenticated;

-- Accepted and open-rejected quantity per BoQ item, as decided up to the end of p_date.
-- tracked = the item has at least one (non-void) quality measurement.
create or replace function app.billing_accepted_qty(p_project uuid, p_date date)
returns table (boq_item_id uuid, accepted numeric, rejected numeric)
language sql stable security definer set search_path = public as $$
  with m as (
    select qm.id, qm.boq_item_id, qm.reported_qty,
           coalesce((select sum(a.accepted_qty) from public.quality_acceptances a
                     where a.measurement_id = qm.id and a.status = 'approved'
                       and app.local_date(coalesce(a.decided_at, a.proposed_at)) <= p_date), 0) as acc,
           coalesce((select a2.rejected_qty from public.quality_acceptances a2
                     where a2.measurement_id = qm.id and a2.status = 'approved'
                       and app.local_date(coalesce(a2.decided_at, a2.proposed_at)) <= p_date
                     order by a2.seq desc limit 1), 0) as last_rej
    from public.quality_measurements qm
    where qm.project_id = p_project and qm.boq_item_id is not null and qm.status <> 'void')
  select boq_item_id, round(sum(acc), 3), round(sum(least(greatest(reported_qty - acc, 0), last_rej)), 3)
  from m group by boq_item_id
$$;
revoke execute on function app.billing_accepted_qty(uuid, date) from public;

-- Lines of a certificate: as 20261103000060 plus the acceptance rule above.
create or replace function app.ipc_build_lines(p_ipc uuid) returns void
language plpgsql security definer set search_path = public as $$
declare i public.client_ipcs; v_prev uuid; v_rule text;
begin
  select * into i from public.client_ipcs where id = p_ipc;
  v_rule := app.billing_acceptance_rule(i.project_id);
  select id into v_prev from public.client_ipcs
   where project_id = i.project_id and ipc_no < i.ipc_no and status <> 'cancelled' order by ipc_no desc limit 1;
  with v as (select * from app.billing_verified_qty(i.project_id, i.period_to)),
  a as (select * from app.billing_accepted_qty(i.project_id, i.period_to) where v_rule <> 'off'),
  pr as (select boq_item_id, coalesce(certified_cum_qty, cum_qty) as q from public.client_ipc_lines where ipc_id = v_prev),
  items as (
    select b.id, b.item_no, b.description, b.unit, b.quantity, coalesce(r.rate, 0) as rate,
           coalesce(v.qty, 0) as vq, coalesce(pr.q, 0) as pq, a.accepted as aq, a.rejected as rq,
           (a.boq_item_id is not null) as tracked
    from public.boq_items b
    left join public.boq_rates r on r.boq_item_id = b.id
    left join v on v.boq_item_id = b.id
    left join a on a.boq_item_id = b.id
    left join pr on pr.boq_item_id = b.id
    where b.project_id = i.project_id and b.deleted_at is null
      and (coalesce(v.qty, 0) > 0 or coalesce(pr.q, 0) > 0 or coalesce(a.accepted, 0) > 0)),
  prop as (
    select *, case
                when v_rule = 'off' then greatest(vq, pq)
                when tracked then greatest(aq, pq)                  -- accepted and not yet certified
                when v_rule = 'block' then pq                       -- nothing accepted yet: nothing new to bill
                else greatest(vq, pq) end as cq
    from items)
  insert into public.client_ipc_lines (ipc_id, project_id, boq_item_id, item_no, description, unit, contract_qty, rate,
    verified_qty, prev_qty, cum_qty, accepted_qty, rejected_qty)
  select p_ipc, i.project_id, id, item_no, description, unit, quantity, rate, round(vq, 3), round(pq, 3), round(cq, 3),
         case when v_rule = 'off' then null when tracked then aq when v_rule = 'block' then 0 end,
         case when tracked then rq end
  from prop
  on conflict (ipc_id, boq_item_id) do update set item_no = excluded.item_no, description = excluded.description, unit = excluded.unit,
    contract_qty = excluded.contract_qty, rate = excluded.rate, verified_qty = excluded.verified_qty, prev_qty = excluded.prev_qty,
    accepted_qty = excluded.accepted_qty, rejected_qty = excluded.rejected_qty,
    cum_qty = case when public.client_ipc_lines.remeasured then public.client_ipc_lines.cum_qty else excluded.cum_qty end;
end $$;
revoke execute on function app.ipc_build_lines(uuid) from public;

-- Lines added or re-measured by hand also carry the accepted quantity of their item.
create or replace function app.trg_ipc_line_accepted() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_rule text; v_to date; x record;
begin
  if tg_op = 'UPDATE' and new.accepted_qty is not distinct from old.accepted_qty and new.boq_item_id = old.boq_item_id
     and old.accepted_qty is not null then
    return new;                                                     -- already set by the line builder
  end if;
  v_rule := app.billing_acceptance_rule(new.project_id);
  if v_rule = 'off' then new.accepted_qty := null; new.rejected_qty := null; return new; end if;
  select period_to into v_to from public.client_ipcs where id = new.ipc_id;
  select * into x from app.billing_accepted_qty(new.project_id, v_to) q where q.boq_item_id = new.boq_item_id;
  if found then new.accepted_qty := x.accepted; new.rejected_qty := x.rejected;
  elsif v_rule = 'block' then new.accepted_qty := 0; new.rejected_qty := null;
  else new.accepted_qty := null; new.rejected_qty := null;
  end if;
  return new;
end $$;
drop trigger if exists ipc_line_accepted on public.client_ipc_lines;
create trigger ipc_line_accepted before insert or update of boq_item_id, cum_qty on public.client_ipc_lines
  for each row execute function app.trg_ipc_line_accepted();

-- 'block': a certificate claiming more than the accepted quantity (above what was certified before) cannot be prepared.
create or replace function app.trg_ipc_acceptance_block() returns trigger
language plpgsql security definer set search_path = public as $$
declare x record;
begin
  if new.status = 'prepared' and old.status = 'draft' and app.billing_acceptance_rule(new.project_id) = 'block' then
    select l.item_no, l.unit, l.cum_qty, greatest(coalesce(l.accepted_qty, 0), l.prev_qty) as allowed into x
      from public.client_ipc_lines l
     where l.ipc_id = new.id and l.cum_qty > greatest(coalesce(l.accepted_qty, 0), l.prev_qty) + 0.0005
     order by l.item_no limit 1;
    if found then
      raise exception 'Item % claims % % but only % % is accepted by quality — reduce the quantity or get the work accepted first',
        x.item_no, trim(to_char(x.cum_qty, 'FM999,999,990.###')), x.unit, trim(to_char(x.allowed, 'FM999,999,990.###')), x.unit;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists ipc_acceptance_block on public.client_ipcs;
create trigger ipc_acceptance_block before update of status on public.client_ipcs
  for each row execute function app.trg_ipc_acceptance_block();

-- Reported vs accepted vs claimed vs certified vs paid per BoQ item (spec W04). Billing roles with price access.
create or replace function public.billing_quantities(p_project uuid)
returns table (boq_item_id uuid, item_no text, description text, unit text, contract_qty numeric,
               reported_qty numeric, accepted_qty numeric, rejected_qty numeric, under_acceptance boolean,
               claimed_qty numeric, claimed_ipc int, certified_qty numeric, certified_ipc int, paid_qty numeric, paid_ipc int)
language plpgsql stable security definer set search_path = public as $$
declare v_today date := app.local_date(now()); v_claim public.client_ipcs; v_cert public.client_ipcs; v_paid public.client_ipcs;
begin
  perform app.require_member(p_project);
  if app.is_external() or not app.can_see_prices() then
    raise exception 'Client billing needs access to prices — ask the admin to add your role to the price roles' using errcode = '42501';
  end if;
  select * into v_claim from public.client_ipcs where project_id = p_project and status <> 'cancelled' order by ipc_no desc limit 1;
  select * into v_cert from public.client_ipcs where project_id = p_project and status in ('certified', 'paid') order by ipc_no desc limit 1;
  select * into v_paid from public.client_ipcs where project_id = p_project and status = 'paid' order by ipc_no desc limit 1;
  return query
  with v as (select * from app.billing_verified_qty(p_project, v_today)),
       a as (select * from app.billing_accepted_qty(p_project, v_today))
  select b.id, b.item_no, b.description, b.unit, b.quantity,
         round(coalesce(v.qty, 0), 3), a.accepted, a.rejected, (a.boq_item_id is not null),
         lc.cum_qty, v_claim.ipc_no,
         coalesce(lt.certified_cum_qty, lt.cum_qty), v_cert.ipc_no,
         coalesce(lp.certified_cum_qty, lp.cum_qty), v_paid.ipc_no
  from public.boq_items b
  left join v on v.boq_item_id = b.id
  left join a on a.boq_item_id = b.id
  left join public.client_ipc_lines lc on lc.ipc_id = v_claim.id and lc.boq_item_id = b.id
  left join public.client_ipc_lines lt on lt.ipc_id = v_cert.id and lt.boq_item_id = b.id
  left join public.client_ipc_lines lp on lp.ipc_id = v_paid.id and lp.boq_item_id = b.id
  where b.project_id = p_project and b.deleted_at is null
    and (coalesce(v.qty, 0) > 0 or a.boq_item_id is not null or lc.id is not null or lt.id is not null)
  order by b.item_no;
end $$;
revoke execute on function public.billing_quantities(uuid) from public, anon;
grant execute on function public.billing_quantities(uuid) to authenticated;

create or replace function public.set_billing_acceptance_rule(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v_project uuid := (p ->> 'project_id')::uuid; v_rule text := p ->> 'rule';
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_member(v_project);
  perform app.require_role_txt('manager', 'admin');
  if v_rule not in ('warn', 'block', 'off') then raise exception 'Choose warn, block or off'; end if;
  insert into public.project_settings (project_id, billing_acceptance_rule) values (v_project, v_rule)
  on conflict (project_id) do update set billing_acceptance_rule = v_rule, updated_at = now();
  -- Refresh the certificate being prepared so its lines follow the new rule.
  perform app.ipc_build_lines(i.id) from public.client_ipcs i where i.project_id = v_project and i.status = 'draft';
  update public.client_ipcs set claimed = app.ipc_totals(id, 'claimed') where project_id = v_project and status = 'draft';
  return app.op_done(p, 'set_billing_acceptance_rule', jsonb_build_object('ok', true, 'rule', v_rule));
end $$;
revoke execute on function public.set_billing_acceptance_rule(jsonb) from public, anon;
grant execute on function public.set_billing_acceptance_rule(jsonb) to authenticated;

notify pgrst, 'reload schema';

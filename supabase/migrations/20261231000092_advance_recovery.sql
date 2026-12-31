-- =============================================================================
-- ADVANCE RECOVERY FROM PAYROLL (31 Dec). Safe to run again.
--
-- Until now an advance was recovered from a payroll by finance typing a "recovery" entry by hand. Now an advance can
-- carry a recovery plan and be linked to the labour worker who is paid on the daily-labour payroll:
--
--   Plan            fin_advances.recovery_method  none (manual only) | installment (fixed ETB per pay run) | percent (% of the
--                   worker's pay after tax and other deductions), recovery_cap_pct (most of that pay the recovery may take,
--                   default one third), recovery_start (first pay period it applies to), labour_worker_id (who is paid).
--                   Advances can now also be given to a labour worker (holder_kind 'worker').
--   Preparing       Whenever a draft / returned payroll is (re)calculated, each worker line gets an automatic
--                   advance_recovery: per advance the installment or percent, never more than the balance still free
--                   (balance less what other live payrolls already plan to take), never more than the cap, and never more
--                   than the pay left — net pay is never negative. Net = gross − tax − other deductions − advance recovery.
--                   The planned amounts are in payroll_advance_recoveries (one row per payroll and advance).
--   Submitting      Refused if the advance changed since (manual entry, write-off) and the plan no longer fits — save again.
--   Approving       The planned amounts are posted as 'recovery' entries on the advances (the balance drops only now, never
--                   on a draft).
--   Cancelling      cancel_payroll_approval (manager, approved but unpaid payroll): reverses the payroll's labour cost and
--                   posts 'reversal' entries that restore every advance balance. Any move of an approved / paid payroll out
--                   of approved / paid restores the balances the same way; a rejected payroll drops its plan.
--   Manual path     advance_action 'recovery' (and support / refund / write-off) still works, but cannot take money a submitted
--                   or checked payroll is about to recover, and a payroll that already recovers the advance automatically
--                   cannot be entered again by hand — nothing is counted twice.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- A. Recovery plan on the advance; worker advances
-- ---------------------------------------------------------------------------
alter table public.fin_advances add column if not exists labour_worker_id uuid references public.labour_workers (id);
alter table public.fin_advances add column if not exists recovery_method text not null default 'none'
  check (recovery_method in ('none','installment','percent'));
alter table public.fin_advances add column if not exists recovery_installment numeric(18,2) check (recovery_installment > 0);
alter table public.fin_advances add column if not exists recovery_pct numeric(5,2) check (recovery_pct > 0 and recovery_pct <= 100);
alter table public.fin_advances add column if not exists recovery_cap_pct numeric(5,2) not null default 33.33
  check (recovery_cap_pct >= 1 and recovery_cap_pct <= 100);
alter table public.fin_advances add column if not exists recovery_start date;
create index if not exists fin_advances_worker on public.fin_advances (labour_worker_id) where labour_worker_id is not null;

-- holder_kind gains 'worker' (a labour worker on the project's payroll)
do $$
declare c record;
begin
  for c in select conname from pg_constraint
           where conrelid = 'public.fin_advances'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%holder_kind%' loop
    execute format('alter table public.fin_advances drop constraint %I', c.conname);
  end loop;
  alter table public.fin_advances add constraint fin_advances_holder_kind_chk check (holder_kind in ('staff','supplier','subcontractor','worker'));
  alter table public.fin_advances add constraint fin_advances_holder_chk check (
    (holder_kind = 'staff' and holder_user_id is not null) or (holder_kind = 'supplier' and supplier_id is not null)
    or (holder_kind = 'subcontractor' and subcontractor_id is not null) or (holder_kind = 'worker' and labour_worker_id is not null));
  for c in select conname from pg_constraint
           where conrelid = 'public.fin_advances'::regclass and contype = 'c' and conname = 'fin_advances_plan_chk' loop
    execute format('alter table public.fin_advances drop constraint %I', c.conname);
  end loop;
  alter table public.fin_advances add constraint fin_advances_plan_chk check (
    recovery_method = 'none'
    or (recovery_method = 'installment' and recovery_installment is not null and labour_worker_id is not null)
    or (recovery_method = 'percent' and recovery_pct is not null and labour_worker_id is not null));
end $$;

-- entries gain 'reversal' (adds back what a cancelled payroll had recovered)
do $$
declare c record;
begin
  for c in select conname from pg_constraint
           where conrelid = 'public.fin_advance_entries'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%write_off%' loop
    execute format('alter table public.fin_advance_entries drop constraint %I', c.conname);
  end loop;
  alter table public.fin_advance_entries add constraint fin_advance_entries_kind_chk
    check (kind in ('issue','support','refund','recovery','write_off','reversal'));
end $$;

create or replace function app.advance_balance(p_advance uuid) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce(sum(case when kind in ('issue', 'reversal') then amount else -amount end), 0) from public.fin_advance_entries where advance_id = p_advance
$$;
revoke execute on function app.advance_balance(uuid) from public;

-- Same columns as before (a.* now includes the plan); recovered is net of reversals.
drop view if exists public.v_fin_advances;
create view public.v_fin_advances with (security_invoker = true) as
select a.*,
  coalesce(t.issued, 0) as issued, coalesce(t.supported, 0) as supported, coalesce(t.refunded, 0) as refunded,
  coalesce(t.recovered, 0) as recovered, coalesce(t.written_off, 0) as written_off,
  coalesce(t.issued, 0) - coalesce(t.supported, 0) - coalesce(t.refunded, 0) - coalesce(t.recovered, 0) - coalesce(t.written_off, 0) as balance,
  (a.status = 'issued' and a.due_date < app.eat_date(now())
     and coalesce(t.issued, 0) - coalesce(t.supported, 0) - coalesce(t.refunded, 0) - coalesce(t.recovered, 0) - coalesce(t.written_off, 0) > 0) as overdue,
  t.last_entry
from public.fin_advances a
left join lateral (
  select sum(e.amount) filter (where e.kind = 'issue') issued, sum(e.amount) filter (where e.kind = 'support') supported,
         sum(e.amount) filter (where e.kind = 'refund') refunded,
         coalesce(sum(e.amount) filter (where e.kind = 'recovery'), 0) - coalesce(sum(e.amount) filter (where e.kind = 'reversal'), 0) recovered,
         sum(e.amount) filter (where e.kind = 'write_off') written_off, max(e.entry_date) last_entry
  from public.fin_advance_entries e where e.advance_id = a.id) t on true;
grant select on public.v_fin_advances to authenticated;
revoke all on public.v_fin_advances from anon;

-- ---------------------------------------------------------------------------
-- B. Planned / posted recoveries per payroll
-- ---------------------------------------------------------------------------
alter table public.labour_payroll_lines add column if not exists advance_recovery numeric(18,2) not null default 0 check (advance_recovery >= 0);
alter table public.labour_payrolls add column if not exists advance_recovery numeric(18,2) not null default 0;

create table if not exists public.payroll_advance_recoveries (
  id                 uuid primary key default gen_random_uuid(),
  project_id         uuid not null references public.projects (id),
  payroll_id         uuid not null references public.labour_payrolls (id) on delete cascade,
  worker_id          uuid not null references public.labour_workers (id),
  advance_id         uuid not null references public.fin_advances (id),
  planned_amount     numeric(18,2) not null check (planned_amount >= 0),   -- installment / percent before the caps
  amount             numeric(18,2) not null check (amount > 0),            -- deducted on the pay line
  status             text not null default 'pending' check (status in ('pending','posted','reversed','cancelled')),
  entry_id           uuid references public.fin_advance_entries (id),      -- the recovery entry posted on approval
  reversal_entry_id  uuid references public.fin_advance_entries (id),      -- the reversal entry when the payroll was cancelled
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create unique index if not exists payroll_advance_recoveries_live on public.payroll_advance_recoveries (payroll_id, advance_id)
  where status in ('pending','posted');
create index if not exists payroll_advance_recoveries_adv on public.payroll_advance_recoveries (advance_id, status);
create index if not exists payroll_advance_recoveries_line on public.payroll_advance_recoveries (payroll_id, worker_id);

alter table public.payroll_advance_recoveries enable row level security;
revoke all on public.payroll_advance_recoveries from anon;
revoke insert, update, delete on public.payroll_advance_recoveries from authenticated;
-- as restrictive as the pay lines: payment roles of the project only
drop policy if exists payment_read on public.payroll_advance_recoveries;
create policy payment_read on public.payroll_advance_recoveries for select to authenticated using (app.can_see_payments(project_id));
drop trigger if exists touch_updated_at on public.payroll_advance_recoveries;
create trigger touch_updated_at before update on public.payroll_advance_recoveries for each row execute function app.touch_updated_at();
drop trigger if exists audit on public.payroll_advance_recoveries;
create trigger audit after insert or update or delete on public.payroll_advance_recoveries for each row execute function app.audit();

-- What live payrolls (other than p_except) plan to take from an advance and have not posted yet.
create or replace function app.advance_reserved(p_advance uuid, p_except uuid, p_statuses text[]) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce(sum(r.amount), 0) from public.payroll_advance_recoveries r join public.labour_payrolls y on y.id = r.payroll_id
   where r.advance_id = p_advance and r.status = 'pending' and y.status = any (p_statuses) and r.payroll_id is distinct from p_except
$$;
revoke execute on function app.advance_reserved(uuid, uuid, text[]) from public;

-- Plans the recovery for one worker line (draft / returned payroll) and returns the total; p_base = pay after tax and other
-- deductions. On a payroll past draft the plan is frozen and its total is returned.
create or replace function app.payroll_advance_plan(p_payroll uuid, p_worker uuid, p_base numeric) returns numeric
language plpgsql security definer set search_path = public as $$
declare pr public.labour_payrolls; a record; v_base numeric := greatest(coalesce(p_base, 0), 0); v_total numeric := 0;
        v_plan numeric; v_amt numeric; v_avail numeric;
begin
  select * into pr from public.labour_payrolls where id = p_payroll;
  if not found then return 0; end if;
  if pr.status not in ('draft', 'returned') then
    return coalesce((select sum(amount) from public.payroll_advance_recoveries
                      where payroll_id = p_payroll and worker_id = p_worker and status in ('pending', 'posted')), 0);
  end if;
  delete from public.payroll_advance_recoveries where payroll_id = p_payroll and worker_id = p_worker and status = 'pending';
  if v_base <= 0 then return 0; end if;
  for a in select f.* from public.fin_advances f
            where f.labour_worker_id = p_worker and f.project_id = pr.project_id and f.status = 'issued'
              and f.recovery_method in ('installment', 'percent')
              and (f.recovery_start is null or f.recovery_start <= pr.period_to)
            order by coalesce(f.recovery_start, app.eat_date(f.approved_at)), f.number loop
    v_avail := app.advance_balance(a.id) - app.advance_reserved(a.id, p_payroll, array['draft','returned','submitted','checked']);
    if v_avail < 0.01 then continue; end if;
    v_plan := case a.recovery_method when 'installment' then a.recovery_installment else round(v_base * a.recovery_pct / 100, 2) end;
    -- caps: the balance still free, this advance's share of the pay (counting earlier advances), and the pay left
    v_amt := least(v_plan, v_avail, round(v_base * a.recovery_cap_pct / 100, 2) - v_total, v_base - v_total);
    v_amt := floor(v_amt * 100) / 100;
    if v_amt < 0.01 then continue; end if;
    insert into public.payroll_advance_recoveries (project_id, payroll_id, worker_id, advance_id, planned_amount, amount)
    values (pr.project_id, p_payroll, p_worker, a.id, v_plan, v_amt);
    v_total := v_total + v_amt;
  end loop;
  return v_total;
end $$;
revoke execute on function app.payroll_advance_plan(uuid, uuid, numeric) from public;

-- Pay line: the recovery is planned whenever the line is (re)built; net = gross − tax − other deductions − recovery.
create or replace function app.trg_payroll_line_advance() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    delete from public.payroll_advance_recoveries r using public.labour_payrolls y
     where r.payroll_id = old.payroll_id and r.worker_id = old.worker_id and r.status = 'pending'
       and y.id = r.payroll_id and y.status in ('draft', 'returned');
    return old;
  end if;
  new.advance_recovery := app.payroll_advance_plan(new.payroll_id, new.worker_id, new.gross - new.tax - new.other_deduction);
  new.net := new.gross - new.tax - new.other_deduction - new.advance_recovery;
  return new;
end $$;
drop trigger if exists advance_recovery on public.labour_payroll_lines;
create trigger advance_recovery before insert or update of gross, tax, other_deduction on public.labour_payroll_lines
  for each row execute function app.trg_payroll_line_advance();
drop trigger if exists advance_recovery_drop on public.labour_payroll_lines;
create trigger advance_recovery_drop after delete on public.labour_payroll_lines
  for each row execute function app.trg_payroll_line_advance();

-- Payroll header: total recovery (net already includes it).
create or replace function app.trg_payroll_advance_total() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.advance_recovery := coalesce((select sum(advance_recovery) from public.labour_payroll_lines where payroll_id = new.id), 0);
  return new;
end $$;
drop trigger if exists advance_recovery_total on public.labour_payrolls;
create trigger advance_recovery_total before update on public.labour_payrolls for each row execute function app.trg_payroll_advance_total();

-- Restores what a payroll recovered (reversal entries) — used when an approved / paid payroll is cancelled.
create or replace function app.payroll_advance_reverse(p_payroll uuid, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare r record; v_eid uuid;
begin
  for r in select x.*, a.number as adv_no, a.status as adv_status, y.number as pay_no
             from public.payroll_advance_recoveries x join public.fin_advances a on a.id = x.advance_id
             join public.labour_payrolls y on y.id = x.payroll_id
            where x.payroll_id = p_payroll and x.status = 'posted' for update of x loop
    v_eid := gen_random_uuid();
    perform set_config('app.advance_auto', '1', true);
    insert into public.fin_advance_entries (id, advance_id, project_id, kind, entry_date, amount, recovery_doc_type, recovery_doc, note)
    values (v_eid, r.advance_id, r.project_id, 'reversal', app.eat_date(now()), r.amount, 'payroll', r.pay_no,
      'Payroll ' || r.pay_no || ' cancelled' || coalesce(' — ' || p_note, ''));
    perform set_config('app.advance_auto', '', true);
    update public.payroll_advance_recoveries set status = 'reversed', reversal_entry_id = v_eid where id = r.id;
    if r.adv_status = 'settled' then
      update public.fin_advances set status = 'issued', closed_by = null, closed_at = null where id = r.advance_id;
    end if;
  end loop;
end $$;
revoke execute on function app.payroll_advance_reverse(uuid, text) from public;

-- Status moves of the payroll: check on submit, post on approval, restore on cancellation, drop the plan on rejection.
create or replace function app.trg_payroll_advance_status() returns trigger
language plpgsql security definer set search_path = public as $$
declare r record; v_bal numeric; v_eid uuid;
begin
  if new.status is not distinct from old.status then return null; end if;
  if old.status in ('approved', 'paid') and new.status not in ('approved', 'paid') then
    perform app.payroll_advance_reverse(new.id, new.return_comment);
  end if;
  if new.status = 'submitted' then
    for r in select x.*, a.number as adv_no, a.status as adv_status from public.payroll_advance_recoveries x
               join public.fin_advances a on a.id = x.advance_id where x.payroll_id = new.id and x.status = 'pending' loop
      v_bal := app.advance_balance(r.advance_id) - app.advance_reserved(r.advance_id, new.id, array['submitted','checked']);
      if r.adv_status <> 'issued' or r.amount > v_bal + 0.005 then
        raise exception 'Advance % changed since payroll % was prepared (% ETB free, % planned) — save the payroll again to recalculate the recovery',
          r.adv_no, new.number, to_char(greatest(v_bal, 0), 'FM999,999,990.00'), to_char(r.amount, 'FM999,999,990.00');
      end if;
    end loop;
  elsif new.status = 'approved' then
    for r in select x.*, a.number as adv_no, a.status as adv_status, a.holder_user_id, w.full_name
               from public.payroll_advance_recoveries x join public.fin_advances a on a.id = x.advance_id
               join public.labour_workers w on w.id = x.worker_id
              where x.payroll_id = new.id and x.status = 'pending' for update of x loop
      v_bal := app.advance_balance(r.advance_id);
      if r.adv_status <> 'issued' or r.amount > v_bal + 0.005 then
        raise exception 'Advance % has only % ETB outstanding but payroll % recovers % — return the payroll to recalculate',
          r.adv_no, to_char(v_bal, 'FM999,999,990.00'), new.number, to_char(r.amount, 'FM999,999,990.00');
      end if;
      v_eid := gen_random_uuid();
      perform set_config('app.advance_auto', '1', true);
      insert into public.fin_advance_entries (id, advance_id, project_id, kind, entry_date, amount, recovery_doc_type, recovery_doc, note)
      values (v_eid, r.advance_id, r.project_id, 'recovery', app.eat_date(now()), r.amount, 'payroll', new.number,
        'Recovered automatically from payroll ' || new.number || ' (' || r.full_name || ')');
      perform set_config('app.advance_auto', '', true);
      update public.payroll_advance_recoveries set status = 'posted', entry_id = v_eid where id = r.id;
      if r.holder_user_id is not null then
        perform app.notify_user(r.holder_user_id, r.project_id, 'Advance recovered — ' || r.adv_no,
          to_char(r.amount, 'FM999,999,990.00') || ' ETB taken from payroll ' || new.number, 'fin_advance', r.advance_id);
      end if;
      if app.advance_balance(r.advance_id) <= 0.005 then
        perform app.notify_roles_txt(r.project_id, '{finance}', 'Advance recovered in full — ' || r.adv_no,
          'Payroll ' || new.number || ' recovered the last ' || to_char(r.amount, 'FM999,999,990.00') || ' ETB — settle the advance', 'fin_advance', r.advance_id);
      end if;
    end loop;
  elsif new.status = 'rejected' then
    update public.payroll_advance_recoveries set status = 'cancelled' where payroll_id = new.id and status = 'pending';
  end if;
  return null;
end $$;
drop trigger if exists advance_recovery_status on public.labour_payrolls;
create trigger advance_recovery_status after update of status on public.labour_payrolls
  for each row execute function app.trg_payroll_advance_status();

-- Manual entries cannot take what a submitted / checked payroll is about to recover, nor repeat an automatic one.
create or replace function app.trg_advance_entry_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_res numeric; v_bal numeric; v_pay text;
begin
  if coalesce(current_setting('app.advance_auto', true), '') = '1' then return new; end if;
  if new.kind = 'reversal' then raise exception 'Reversals are recorded when a payroll is cancelled'; end if;
  if new.kind in ('support', 'refund', 'recovery', 'write_off') then
    v_res := app.advance_reserved(new.advance_id, null, array['submitted','checked']);
    v_bal := app.advance_balance(new.advance_id);
    if v_res > 0 and new.amount > v_bal - v_res + 0.005 then
      select string_agg(distinct y.number, ', ') into v_pay from public.payroll_advance_recoveries r join public.labour_payrolls y on y.id = r.payroll_id
       where r.advance_id = new.advance_id and r.status = 'pending' and y.status in ('submitted', 'checked');
      raise exception '% ETB of this advance is being recovered on payroll % — only % ETB can be recorded now',
        to_char(v_res, 'FM999,999,990.00'), v_pay, to_char(greatest(v_bal - v_res, 0), 'FM999,999,990.00');
    end if;
    if new.kind = 'recovery' and new.recovery_doc_type = 'payroll' then
      select y.number into v_pay from public.payroll_advance_recoveries r join public.labour_payrolls y on y.id = r.payroll_id
       where r.advance_id = new.advance_id and r.status in ('pending', 'posted') and y.status <> 'rejected'
         and upper(trim(y.number)) = upper(trim(coalesce(new.recovery_doc, ''))) limit 1;
      if v_pay is not null then
        raise exception 'Payroll % already recovers this advance automatically — it is not entered again by hand', v_pay;
      end if;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists advance_recovery_guard on public.fin_advance_entries;
create trigger advance_recovery_guard before insert on public.fin_advance_entries for each row execute function app.trg_advance_entry_guard();

-- ---------------------------------------------------------------------------
-- C. RPCs
-- ---------------------------------------------------------------------------
-- Validates a recovery plan (worker on the project, installment / percent / cap in range).
create or replace function app.advance_plan_check(p_project uuid, p_worker uuid, p_method text, p_inst numeric, p_pct numeric, p_cap numeric)
returns void language plpgsql stable security definer set search_path = public as $$
begin
  if p_method not in ('none', 'installment', 'percent') then raise exception 'Choose how the advance is recovered'; end if;
  if p_worker is not null and not exists (select 1 from public.labour_workers where id = p_worker and project_id = p_project) then
    raise exception 'Worker not registered on this project';
  end if;
  if p_method <> 'none' and p_worker is null then raise exception 'Choose the payroll worker it is recovered from'; end if;
  if p_method = 'installment' and coalesce(p_inst, 0) <= 0 then raise exception 'Enter the amount to recover each pay run'; end if;
  if p_method = 'percent' and (p_pct is null or p_pct <= 0 or p_pct > 100) then raise exception 'Enter the share of pay to recover (1–100 %%)'; end if;
  if p_cap is not null and (p_cap < 1 or p_cap > 100) then raise exception 'The most a pay run may lose is between 1 and 100 %%'; end if;
end $$;
revoke execute on function app.advance_plan_check(uuid, uuid, text, numeric, numeric, numeric) from public;

-- {id, project_id, holder_kind: staff | supplier | subcontractor | worker, holder_user_id | supplier_id | subcontractor_id | labour_worker_id,
--  purpose, amount, ceiling?, due_date, recovery_method?, recovery_installment?, recovery_pct?, recovery_cap_pct?, recovery_start?,
--  payroll_worker_id? (staff paid on the payroll)}
create or replace function public.save_advance(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid; a public.fin_advances;
  v_kind text := coalesce(p ->> 'holder_kind', 'staff'); v_user uuid; v_sup uuid; v_sub uuid; v_wk uuid; v_name text;
  v_amount numeric := (p ->> 'amount')::numeric; v_ceiling numeric := coalesce(nullif(p ->> 'ceiling', '')::numeric, (p ->> 'amount')::numeric);
  v_due date := nullif(p ->> 'due_date', '')::date; v_no text;
  v_method text := coalesce(nullif(p ->> 'recovery_method', ''), 'none'); v_inst numeric := nullif(p ->> 'recovery_installment', '')::numeric;
  v_pct numeric := nullif(p ->> 'recovery_pct', '')::numeric; v_cap numeric := coalesce(nullif(p ->> 'recovery_cap_pct', '')::numeric, 33.33);
  v_start date := nullif(p ->> 'recovery_start', '')::date;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_member(v_project);
  if app.is_external() or app.has_role_txt('client') then raise exception 'Advances are for company staff' using errcode = '42501'; end if;
  select * into a from public.fin_advances where id = v_id for update;
  if found and a.status <> 'requested' then raise exception '% is % — it can no longer be edited', a.number, a.status; end if;
  if found and a.requested_by is distinct from auth.uid() and not app.has_role_txt('finance', 'admin') then
    raise exception 'Only the person who asked for it or finance edits this advance' using errcode = '42501';
  end if;
  if v_kind = 'staff' then
    v_user := coalesce(nullif(p ->> 'holder_user_id', '')::uuid, auth.uid());
    if v_user <> auth.uid() and not app.has_role_txt('finance', 'coordinator', 'manager', 'admin') then
      raise exception 'You can ask for an advance for yourself only' using errcode = '42501';
    end if;
    select full_name into v_name from public.profiles where id = v_user;
    v_wk := nullif(p ->> 'payroll_worker_id', '')::uuid;
    if v_wk is not null and not app.has_role_txt('finance', 'coordinator', 'manager', 'admin') then
      raise exception 'Finance links an advance to a payroll worker' using errcode = '42501';
    end if;
  elsif v_kind = 'supplier' then
    perform app.fin_act(v_project, 'finance', 'procurement', 'coordinator', 'manager', 'admin');
    v_sup := (p ->> 'supplier_id')::uuid; select name into v_name from public.suppliers where id = v_sup;
  elsif v_kind = 'subcontractor' then
    perform app.fin_act(v_project, 'finance', 'office_engineer', 'coordinator', 'manager', 'admin');
    v_sub := (p ->> 'subcontractor_id')::uuid; select name into v_name from public.subcontractors where id = v_sub;
  elsif v_kind = 'worker' then
    perform app.fin_act(v_project, 'finance', 'office_engineer', 'coordinator', 'manager', 'admin');
    v_wk := nullif(coalesce(p ->> 'labour_worker_id', p ->> 'payroll_worker_id'), '')::uuid;
    select full_name into v_name from public.labour_workers where id = v_wk and project_id = v_project;
  else
    raise exception 'Unknown holder type %', v_kind;
  end if;
  if v_name is null then raise exception 'Choose who receives the advance'; end if;
  if v_kind in ('supplier', 'subcontractor') then v_method := 'none'; v_wk := null; end if;
  perform app.advance_plan_check(v_project, v_wk, v_method, v_inst, v_pct, v_cap);
  if length(coalesce(trim(p ->> 'purpose'), '')) < 3 then raise exception 'Say what the advance is for'; end if;
  if v_amount is null or v_amount <= 0 then raise exception 'Enter the amount'; end if;
  if v_ceiling < v_amount then raise exception 'The ceiling cannot be lower than the amount'; end if;
  if v_due is null or v_due < app.eat_date(now()) then raise exception 'Enter when it must be settled (today or later)'; end if;
  v_no := coalesce(a.number, app.pay_next_no(v_project, 'ADV', 'fin_advances'));
  insert into public.fin_advances (id, project_id, number, holder_kind, holder_user_id, supplier_id, subcontractor_id, labour_worker_id, holder_name, purpose,
    amount, ceiling, due_date, requested_by, recovery_method, recovery_installment, recovery_pct, recovery_cap_pct, recovery_start)
  values (v_id, v_project, v_no, v_kind, v_user, v_sup, v_sub, v_wk, v_name, trim(p ->> 'purpose'), v_amount, v_ceiling, v_due, auth.uid(),
    v_method, case when v_method = 'installment' then v_inst end, case when v_method = 'percent' then v_pct end, v_cap, v_start)
  on conflict (id) do update set holder_kind = excluded.holder_kind, holder_user_id = excluded.holder_user_id, supplier_id = excluded.supplier_id,
    subcontractor_id = excluded.subcontractor_id, labour_worker_id = excluded.labour_worker_id, holder_name = excluded.holder_name,
    purpose = excluded.purpose, amount = excluded.amount, ceiling = excluded.ceiling, due_date = excluded.due_date,
    recovery_method = excluded.recovery_method, recovery_installment = excluded.recovery_installment, recovery_pct = excluded.recovery_pct,
    recovery_cap_pct = excluded.recovery_cap_pct, recovery_start = excluded.recovery_start;
  if a.id is null then
    perform app.notify_roles_txt(v_project, '{manager}', 'Advance to approve — ' || v_name,
      v_no || ': ' || to_char(v_amount, 'FM999,999,999,990.00') || ' ETB for ' || trim(p ->> 'purpose'), 'fin_advance', v_id);
  end if;
  return app.op_done(p, 'save_advance', jsonb_build_object('ok', true, 'id', v_id, 'number', v_no));
end $$;

-- Finance / manager change the recovery plan of a live advance (draft payrolls pick it up the next time they are saved).
-- {advance_id, recovery_method, recovery_installment?, recovery_pct?, recovery_cap_pct?, recovery_start?, payroll_worker_id? (staff only)}
create or replace function public.set_advance_recovery(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); a public.fin_advances; v_wk uuid;
  v_method text := coalesce(nullif(p ->> 'recovery_method', ''), 'none'); v_inst numeric := nullif(p ->> 'recovery_installment', '')::numeric;
  v_pct numeric := nullif(p ->> 'recovery_pct', '')::numeric; v_cap numeric; v_start date := nullif(p ->> 'recovery_start', '')::date;
begin
  if v_seen is not null then return v_seen; end if;
  select * into a from public.fin_advances where id = (p ->> 'advance_id')::uuid for update;
  if not found then raise exception 'Advance not found'; end if;
  perform app.fin_act(a.project_id, 'finance', 'manager', 'admin');
  if a.status not in ('requested', 'approved', 'issued') then raise exception '% is % — its recovery can no longer change', a.number, a.status; end if;
  if a.holder_kind in ('supplier', 'subcontractor') then raise exception 'Supplier and subcontractor advances are recovered from their invoices'; end if;
  v_wk := case when a.holder_kind = 'worker' then a.labour_worker_id
               when p ? 'payroll_worker_id' then nullif(p ->> 'payroll_worker_id', '')::uuid else a.labour_worker_id end;
  v_cap := coalesce(nullif(p ->> 'recovery_cap_pct', '')::numeric, a.recovery_cap_pct);
  perform app.advance_plan_check(a.project_id, v_wk, v_method, v_inst, v_pct, v_cap);
  if v_wk is distinct from a.labour_worker_id and exists (select 1 from public.payroll_advance_recoveries r join public.labour_payrolls y on y.id = r.payroll_id
       where r.advance_id = a.id and r.status = 'pending' and y.status in ('submitted', 'checked')) then
    raise exception 'A submitted payroll is recovering % — decide it before changing the worker', a.number;
  end if;
  update public.fin_advances set labour_worker_id = v_wk, recovery_method = v_method,
    recovery_installment = case when v_method = 'installment' then v_inst end, recovery_pct = case when v_method = 'percent' then v_pct end,
    recovery_cap_pct = v_cap, recovery_start = v_start
  where id = a.id;
  return app.op_done(p, 'set_advance_recovery', jsonb_build_object('ok', true, 'id', a.id));
end $$;

-- Cancel an approved, not yet paid payroll: labour cost is reversed, recovered advance balances are restored, the attendance
-- days are free for a new payroll. {payroll_id, reason}
create or replace function public.cancel_payroll_approval(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); pr public.labour_payrolls; ce record; v_cut date; v_date date; v_orig date; v_period uuid;
        v_reason text := nullif(trim(p ->> 'reason'), ''); n int := 0;
begin
  if v_seen is not null then return v_seen; end if;
  select * into pr from public.labour_payrolls where id = (p ->> 'payroll_id')::uuid for update;
  if not found then raise exception 'Payroll not found'; end if;
  perform app.require_member(pr.project_id);
  perform app.require_role_txt('manager', 'admin');
  if pr.status <> 'approved' then
    raise exception 'Payroll % is % — only an approved, unpaid payroll can be cancelled (use a payroll correction after payment)', pr.number, pr.status;
  end if;
  if length(coalesce(v_reason, '')) < 5 then raise exception 'Give the reason for cancelling the payroll'; end if;
  if exists (select 1 from public.payment_batch_lines bl where bl.doc_type = 'payroll' and bl.doc_id = pr.id and bl.status in ('included', 'paid')) then
    raise exception 'Payroll % is in a payment batch — remove it from the batch first', pr.number;
  end if;
  perform app.require_mfa();
  v_cut := app.closed_cutoff(pr.project_id);
  for ce in select * from public.cost_entries c where c.source = 'payroll' and c.source_ref = pr.number and c.reversal_of is null and c.amount <> 0
              and not exists (select 1 from public.cost_entries r where r.reversal_of = c.id) loop
    v_date := app.eat_date(now()); v_orig := null; v_period := null;
    if v_cut is not null and ce.entry_date <= v_cut then v_orig := ce.entry_date; v_period := ce.relates_to_period_id; end if;
    if v_cut is not null and v_date <= v_cut then v_date := v_cut + 1; end if;
    insert into public.cost_entries (id, project_id, number, entry_date, original_entry_date, relates_to_period_id, category, task_id,
      boq_item_id, description, subcontractor, qty, uom, rate, amount, source, source_ref, reversal_of)
    values (gen_random_uuid(), ce.project_id, ce.number || '-R', greatest(v_date, ce.entry_date), v_orig, v_period, ce.category, ce.task_id,
      ce.boq_item_id, 'Reversal: ' || ce.description, ce.subcontractor, ce.qty, ce.uom, ce.rate, -ce.amount, 'payroll', pr.number, ce.id);
    n := n + 1;
  end loop;
  update public.labour_payrolls set status = 'rejected', return_comment = v_reason where id = pr.id;   -- trigger restores the advances
  perform app.pay_event(pr.project_id, 'payroll', pr.id, 'cancel_approval', 'approved', 'rejected', v_reason);
  perform app.notify_user(pr.prepared_by, pr.project_id, 'Labour payroll ' || pr.number || ' cancelled', v_reason, 'payroll', pr.id);
  perform app.notify_roles_txt(pr.project_id, '{finance}', 'Labour payroll ' || pr.number || ' cancelled — do not pay', v_reason, 'payroll', pr.id);
  return app.op_done(p, 'cancel_payroll_approval', jsonb_build_object('ok', true, 'id', pr.id, 'status', 'rejected', 'costs_reversed', n,
    'advances_restored', (select count(*) from public.payroll_advance_recoveries where payroll_id = pr.id and status = 'reversed')));
end $$;

do $$
declare f text;
begin
  foreach f in array array['save_advance', 'set_advance_recovery', 'cancel_payroll_approval'] loop
    execute format('revoke execute on function public.%I(jsonb) from public, anon', f);
    execute format('grant execute on function public.%I(jsonb) to authenticated', f);
  end loop;
end $$;

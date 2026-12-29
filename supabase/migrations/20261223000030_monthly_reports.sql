-- =============================================================================
-- Monthly progress report (MPR) — the report most contracts require every month, assembled from the system.
--
--  * monthly_reports        one per project and month: editable texts (executive summary, key issues, next month),
--                           selected photos, and a SNAPSHOT of the figures (data jsonb, no money) taken when the
--                           report is generated / submitted, so an issued report never changes afterwards.
--  * monthly_report_money   the money part of the snapshot (EVM values, CPI, client certificates and payments),
--                           readable only by roles that can see prices.
--  Workflow: draft (office engineer / coordinator prepares, can refresh the figures) → submitted (figures frozen)
--            → issued by the manager (or returned to draft with a comment); an issued report can be reopened as a
--            new revision by the manager. Issued reports marked "publish to client" are readable by client accounts.
--  Figures (app.mpr_data): physical progress planned vs earned and the S-curve (% of BAC, from the approved
--  baseline), SPI / SPI(t) and forecast finish, activities finished / in progress / starting next month, manpower
--  and equipment (diaries, plant logs), materials received / issued, quality (inspections, snags), safety
--  (incidents, toolbox talks, days without lost time), weather and lost time (diaries, calendar), RFIs,
--  submittals and the top open risks.
-- Client accounts never read other new tables: every policy here excludes app.my_role() = 'client' explicitly
-- (the client guard of 20261106000001 only covers tables that existed then). Re-runnable.
-- =============================================================================

create table if not exists public.monthly_reports (
  id               uuid primary key,
  project_id       uuid not null references public.projects (id),
  number           text not null,
  month            date not null check (extract(day from month) = 1),
  status           text not null default 'draft' check (status in ('draft','submitted','issued')),
  revision         int not null default 0,
  summary          text,
  issues           text,
  next_steps       text,
  photo_ids        uuid[] not null default '{}',
  publish_to_client boolean not null default false,
  data             jsonb not null default '{}'::jsonb,
  generated_at     timestamptz,
  return_comment   text,
  prepared_by      uuid references public.profiles (id),
  submitted_at     timestamptz,
  issued_by        uuid references public.profiles (id),
  issued_at        timestamptz,
  created_by       uuid not null references public.profiles (id),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (project_id, month)
);
create index if not exists monthly_reports_project_idx on public.monthly_reports (project_id, month desc);

create table if not exists public.monthly_report_money (
  report_id    uuid primary key references public.monthly_reports (id) on delete cascade,
  project_id   uuid not null references public.projects (id),
  data         jsonb not null default '{}'::jsonb,
  generated_at timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

do $$
declare t text;
begin
  foreach t in array array['monthly_reports','monthly_report_money'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop trigger if exists touch_updated_at on public.%I', t);
    execute format('create trigger touch_updated_at before update on public.%I for each row execute function app.touch_updated_at()', t);
  end loop;
  execute 'drop trigger if exists audit on public.monthly_reports';
  execute 'create trigger audit after insert or update or delete on public.monthly_reports for each row execute function app.audit()';
end $$;

drop policy if exists mpr_read on public.monthly_reports;
create policy mpr_read on public.monthly_reports for select to authenticated
  using (app.is_member(project_id)
         and (app.my_role()::text <> 'client' or (status = 'issued' and publish_to_client)));
drop policy if exists mpr_money_read on public.monthly_report_money;
create policy mpr_money_read on public.monthly_report_money for select to authenticated
  using (app.is_member(project_id) and app.can_see_prices() and app.my_role()::text <> 'client');

-- ---------------------------------------------------------------------------
-- figures
-- ---------------------------------------------------------------------------
create or replace function app.mpr_schedule(p_project uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select s.id from public.schedules s where s.project_id = p_project and s.status = 'active'
  order by (s.code = 'MASTER') desc, s.created_at limit 1
$$;

create or replace function app.mpr_data(p_project uuid, p_month date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_from date := date_trunc('month', p_month)::date;
  v_to date := (date_trunc('month', p_month) + interval '1 month' - interval '1 day')::date;
  v_nfrom date := (date_trunc('month', p_month) + interval '1 month')::date;
  v_nto date := (date_trunc('month', p_month) + interval '2 month' - interval '1 day')::date;
  v_sid uuid := app.mpr_schedule(p_project); sc public.schedules;
  ev record; evp record;
  v_progress jsonb; v_curve jsonb := '[]'; v_done jsonb := '[]'; v_wip jsonb := '[]'; v_next jsonb := '[]';
  v_manpower jsonb; v_equipment jsonb; v_materials jsonb; v_quality jsonb; v_safety jsonb; v_weather jsonb; v_admin jsonb;
  v_last_lti date; v_workdays int := 0; d date;
begin
  if v_sid is not null then
    select * into sc from public.schedules where id = v_sid;
    select * into ev from app.evm_project_raw(v_sid, v_to);
    select * into evp from app.evm_project_raw(v_sid, v_from - 1);
    v_progress := jsonb_build_object('schedule_id', sc.id, 'schedule_name', sc.name, 'has_baseline', sc.approved_baseline_id is not null,
      'pct_planned', ev.pct_planned, 'pct_earned', ev.pct_earned, 'pct_planned_prev', evp.pct_planned, 'pct_earned_prev', evp.pct_earned,
      'spi', ev.spi, 'spi_t', ev.spi_t, 'sv_t_days', ev.sv_t_days, 'spi_status', ev.spi_status,
      'baseline_start', ev.baseline_start, 'baseline_finish', ev.baseline_finish,
      'forecast_finish', coalesce(sc.fc_finish, ev.fc_finish), 'es_finish', ev.es_finish);
    if coalesce(ev.bac, 0) > 0 then
      select coalesce(jsonb_agg(jsonb_build_object('period_end', t.period_end,
               'planned', round(t.pv / ev.bac * 100, 2),
               'earned', case when t.is_actual then round(t.ev / ev.bac * 100, 2) end) order by t.period_end), '[]'::jsonb)
        into v_curve from app.evm_timeseries_raw(v_sid, 'month', v_to) t;
    end if;
    select coalesce(jsonb_agg(x.j order by x.f), '[]'::jsonb) into v_done from (
      select jsonb_build_object('wbs', t.wbs, 'name', t.name, 'start', t.actual_start, 'finish', t.actual_finish) j, t.actual_finish f
      from public.schedule_tasks t
      where t.schedule_id = v_sid and t.deleted_at is null and not t.is_summary and t.actual_finish between v_from and v_to
      order by t.actual_finish, t.sort_order limit 80) x;
    select coalesce(jsonb_agg(x.j order by x.o), '[]'::jsonb) into v_wip from (
      select jsonb_build_object('wbs', t.wbs, 'name', t.name, 'start', t.actual_start,
               'pct', app.task_earned_pct(t.id, v_to), 'finish', coalesce(t.forecast_finish, t.planned_finish)) j, t.sort_order o
      from public.schedule_tasks t
      where t.schedule_id = v_sid and t.deleted_at is null and not t.is_summary
        and t.actual_start <= v_to and (t.actual_finish is null or t.actual_finish > v_to)
      order by t.sort_order limit 80) x;
    select coalesce(jsonb_agg(x.j order by x.s, x.o), '[]'::jsonb) into v_next from (
      select jsonb_build_object('wbs', t.wbs, 'name', t.name, 'milestone', t.is_milestone,
               'start', coalesce(t.forecast_start, t.planned_start), 'finish', coalesce(t.forecast_finish, t.planned_finish)) j,
             coalesce(t.forecast_start, t.planned_start) s, t.sort_order o
      from public.schedule_tasks t
      where t.schedule_id = v_sid and t.deleted_at is null and not t.is_summary
        and (t.actual_finish is null or t.actual_finish > v_to)
        and coalesce(t.forecast_start, t.planned_start) <= v_nto and coalesce(t.forecast_finish, t.planned_finish) >= v_nfrom
      order by 2, 3 limit 80) x;
  end if;

  -- manpower (site diaries; several diaries per day = several blocks, summed)
  with dd as (select id, diary_date from public.site_diaries where project_id = p_project and diary_date between v_from and v_to),
  l as (select coalesce(lt.name, dl.trade_name) trade, dd.diary_date, sum(dl.headcount) hc
        from public.diary_labour dl join dd on dd.id = dl.diary_id left join public.labour_trades lt on lt.id = dl.trade_id
        where dl.deleted_at is null group by 1, 2)
  select jsonb_build_object(
      'diary_days', (select count(distinct diary_date) from dd),
      'man_days', coalesce((select sum(hc) from l), 0),
      'peak', coalesce((select max(s) from (select sum(hc) s from l group by diary_date) z), 0),
      'avg', coalesce((select round(avg(s), 1) from (select sum(hc) s from l group by diary_date) z), 0),
      'by_trade', coalesce((select jsonb_agg(jsonb_build_object('trade', q.trade, 'man_days', q.md, 'avg', round(q.md::numeric / q.days, 1),
                                                                'peak', q.pk) order by q.md desc)
                            from (select trade, sum(hc) md, count(*) days, max(hc) pk from l group by trade) q), '[]'::jsonb))
    into v_manpower;

  -- equipment: diary records and plant logs
  select jsonb_build_object(
      'diary', coalesce((select jsonb_agg(jsonb_build_object('equipment', q.equipment, 'days', q.days, 'hours_worked', q.hw, 'hours_idle', q.hi,
                                                             'breakdown_days', q.bd) order by q.days desc)
                         from (select de.equipment, count(distinct sd.diary_date) days, coalesce(sum(de.hours_worked), 0) hw,
                                      coalesce(sum(de.hours_idle), 0) hi, count(*) filter (where de.status = 'breakdown') bd
                               from public.diary_equipment de join public.site_diaries sd on sd.id = de.diary_id
                               where sd.project_id = p_project and sd.diary_date between v_from and v_to and de.deleted_at is null
                               group by de.equipment) q), '[]'::jsonb),
      'plant', coalesce((select jsonb_agg(jsonb_build_object('code', q.code, 'name', q.name, 'ownership', q.ownership, 'days', q.days,
                                                             'hours_worked', q.hw, 'hours_idle', q.hi, 'hours_breakdown', q.hb, 'fuel_litres', q.fl)
                                          order by q.code)
                         from (select pi.code, pi.name, pi.ownership, count(*) days, sum(pl.hours_worked) hw, sum(pl.hours_idle) hi,
                                      sum(pl.hours_breakdown) hb, sum(pl.fuel_litres) fl
                               from public.plant_logs pl join public.plant_items pi on pi.id = pl.plant_id
                               where pl.project_id = p_project and pl.log_date between v_from and v_to
                               group by pi.code, pi.name, pi.ownership) q), '[]'::jsonb))
    into v_equipment;

  -- materials received (posted GRNs) and issued (MIVs not reversed)
  with rc as (select gl.material_spec_id sid, sum(gl.qty_accepted) acc, sum(gl.qty_rejected) rej, count(distinct g.id) n
              from public.grn_lines gl join public.grns g on g.id = gl.grn_id
              where g.project_id = p_project and g.status = 'posted' and app.eat_date(g.received_at) between v_from and v_to
              group by 1),
  iss as (select ml.material_spec_id sid, sum(ml.qty) qty
          from public.miv_lines ml join public.mivs m on m.id = ml.miv_id
          where m.project_id = p_project and m.status <> 'reversed' and app.eat_date(m.issued_at) between v_from and v_to
          group by 1),
  al as (select coalesce(rc.sid, iss.sid) sid, rc.acc, rc.rej, rc.n, iss.qty from rc full join iss on iss.sid = rc.sid)
  select coalesce(jsonb_agg(jsonb_build_object('material', trim(mt.name || ' ' || coalesce(ms.grade, '')), 'uom', ms.uom,
             'received', coalesce(al.acc, 0), 'rejected', coalesce(al.rej, 0), 'deliveries', coalesce(al.n, 0), 'issued', coalesce(al.qty, 0))
           order by mt.name, ms.grade), '[]'::jsonb)
    into v_materials
  from al join public.material_specs ms on ms.id = al.sid join public.materials mt on mt.id = ms.material_id;

  -- quality
  select jsonb_build_object(
      'inspections_requested', (select count(*) from public.inspections i where i.project_id = p_project
                                  and app.eat_date(coalesce(i.requested_at, i.created_at)) between v_from and v_to),
      'inspections_pass', (select count(*) from public.inspections i where i.project_id = p_project and i.status = 'completed'
                             and i.result = 'pass' and app.eat_date(i.inspected_at) between v_from and v_to),
      'inspections_conditional', (select count(*) from public.inspections i where i.project_id = p_project and i.status = 'completed'
                             and i.result = 'conditional' and app.eat_date(i.inspected_at) between v_from and v_to),
      'inspections_fail', (select count(*) from public.inspections i where i.project_id = p_project and i.status = 'completed'
                             and i.result = 'fail' and app.eat_date(i.inspected_at) between v_from and v_to),
      'snags_raised', (select count(*) from public.snags s where s.project_id = p_project and app.eat_date(s.created_at) between v_from and v_to),
      'snags_closed', (select count(*) from public.snags s where s.project_id = p_project and s.closed_at is not null
                         and app.eat_date(s.closed_at) between v_from and v_to),
      'snags_open_by_severity', coalesce((select jsonb_object_agg(q.severity, q.n) from (
          select s.severity, count(*) n from public.snags s
          where s.project_id = p_project and s.status <> 'cancelled' and app.eat_date(s.created_at) <= v_to
            and (s.closed_at is null or app.eat_date(s.closed_at) > v_to)
          group by s.severity) q), '{}'::jsonb))
    into v_quality;

  -- safety
  select max(app.eat_date(h.occurred_at)) into v_last_lti from public.hse_incidents h
   where h.project_id = p_project and h.lost_time and app.eat_date(h.occurred_at) <= v_to;
  select jsonb_build_object(
      'incidents', (select count(*) from public.hse_incidents h where h.project_id = p_project and app.eat_date(h.occurred_at) between v_from and v_to),
      'by_kind', coalesce((select jsonb_object_agg(q.kind, q.n) from (
          select h.kind, count(*) n from public.hse_incidents h
          where h.project_id = p_project and app.eat_date(h.occurred_at) between v_from and v_to group by h.kind) q), '{}'::jsonb),
      'lost_time_incidents', (select count(*) from public.hse_incidents h where h.project_id = p_project and h.lost_time
                                and app.eat_date(h.occurred_at) between v_from and v_to),
      'days_lost', coalesce((select sum(h.days_lost) from public.hse_incidents h where h.project_id = p_project
                               and app.eat_date(h.occurred_at) between v_from and v_to), 0),
      'toolbox_talks', (select count(*) from public.toolbox_talks t where t.project_id = p_project and t.held_on between v_from and v_to),
      'toolbox_attendees', coalesce((select sum(t.attendees_count) from public.toolbox_talks t where t.project_id = p_project
                                       and t.held_on between v_from and v_to), 0),
      'last_lost_time', v_last_lti,
      'days_without_lost_time', case when v_last_lti is not null then v_to - v_last_lti end)
    into v_safety;

  -- weather & lost time
  d := v_from;
  while d <= v_to loop
    if app.is_working_day(p_project, d) then v_workdays := v_workdays + 1; end if;
    d := d + 1;
  end loop;
  select jsonb_build_object(
      'working_days', v_workdays,
      'calendar_days', v_to - v_from + 1,
      'rain_days', (select count(distinct sd.diary_date) from public.site_diaries sd where sd.project_id = p_project
                      and sd.diary_date between v_from and v_to
                      and (sd.weather_am in ('rain','heavy_rain') or sd.weather_pm in ('rain','heavy_rain'))),
      'rain_hours', coalesce((select sum(m) from (select max(sd.rain_hours) m from public.site_diaries sd where sd.project_id = p_project
                                 and sd.diary_date between v_from and v_to group by sd.diary_date) z), 0),
      'hours_lost_by_cause', coalesce((select jsonb_object_agg(q.cause, q.h) from (
          select dl.cause, sum(coalesce(dl.hours_lost, 0)) h from public.diary_delays dl join public.site_diaries sd on sd.id = dl.diary_id
          where sd.project_id = p_project and sd.diary_date between v_from and v_to and dl.deleted_at is null group by dl.cause) q), '{}'::jsonb))
    into v_weather;

  -- contract administration
  select jsonb_build_object(
      'rfis_raised', (select count(*) from public.rfis r where r.project_id = p_project and r.kind = 'rfi' and r.raised_on between v_from and v_to),
      'rfis_answered', (select count(*) from public.rfis r where r.project_id = p_project and r.kind = 'rfi' and r.answered_on between v_from and v_to),
      'rfis_open', (select count(*) from public.rfis r where r.project_id = p_project and r.kind = 'rfi' and r.raised_on <= v_to
                      and r.status <> 'void' and (r.answered_on is null or r.answered_on > v_to)),
      'instructions_received', (select count(*) from public.rfis r where r.project_id = p_project and r.kind = 'si' and r.raised_on between v_from and v_to),
      'submittals_pending', (select count(*) from public.submittals s where s.project_id = p_project and s.status = 'submitted'),
      'risks', coalesce((select jsonb_agg(jsonb_build_object('number', q.number, 'kind', q.kind, 'title', q.title, 'score', q.score,
                                                             'response', q.response, 'status', q.status) order by q.score desc, q.number)
                         from (select r.number, r.kind, r.title, r.score, r.response, r.status from public.risks r
                               where r.project_id = p_project and r.status in ('open','occurred') order by r.score desc limit 8) q), '[]'::jsonb))
    into v_admin;

  return jsonb_build_object(
    'period', jsonb_build_object('from', v_from, 'to', v_to, 'next_from', v_nfrom, 'next_to', v_nto),
    'progress', v_progress, 's_curve', v_curve,
    'activities', jsonb_build_object('done', v_done, 'in_progress', v_wip, 'next_month', v_next),
    'manpower', v_manpower, 'equipment', v_equipment, 'materials', v_materials, 'quality', v_quality,
    'safety', v_safety, 'weather', v_weather, 'admin', v_admin);
end $$;
revoke execute on function app.mpr_data(uuid, date) from public;

-- Money part: EVM values and client certificates / payments up to the month end.
create or replace function app.mpr_money(p_project uuid, p_month date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_to date := (date_trunc('month', p_month) + interval '1 month' - interval '1 day')::date;
  v_sid uuid := app.mpr_schedule(p_project); ev record; c public.client_contracts;
  v_evm jsonb; v_ipcs jsonb; v_vo numeric;
begin
  if v_sid is not null then
    select * into ev from app.evm_project_raw(v_sid, v_to);
    v_evm := jsonb_build_object('bac', ev.bac, 'pv', ev.pv, 'ev', ev.ev, 'ac', ev.ac, 'cpi', ev.cpi, 'spi', ev.spi,
      'eac', ev.eac, 'vac', ev.vac, 'cpi_status', ev.cpi_status, 'bac_value', ev.bac_value, 'ev_value', ev.ev_value, 'pv_value', ev.pv_value);
  end if;
  select * into c from public.client_contracts where project_id = p_project;
  select coalesce(sum(v.amount), 0) into v_vo from public.variations v where v.project_id = p_project and v.status = 'approved'
     and app.eat_date(coalesce(v.decided_at, v.updated_at)) <= v_to;
  select coalesce(jsonb_agg(jsonb_build_object('ipc_no', i.ipc_no, 'period_to', i.period_to, 'status', i.status,
             'basis', case when i.certified is not null then 'certified' else 'claimed' end,
             'value_cum', coalesce((coalesce(i.certified, i.claimed) ->> 'value_cum')::numeric, (coalesce(i.certified, i.claimed) ->> 'gross_cum')::numeric),
             'payable', (coalesce(i.certified, i.claimed) ->> 'payable')::numeric,
             'paid', i.paid_amount, 'paid_on', i.paid_on) order by i.ipc_no), '[]'::jsonb)
    into v_ipcs
  from public.client_ipcs i where i.project_id = p_project and i.status <> 'cancelled' and i.period_to <= v_to;
  return jsonb_build_object('evm', v_evm,
    'contract', case when c.project_id is not null then jsonb_build_object('contract_sum', c.contract_sum,
                  'supplementary_sum', coalesce(c.supplementary_sum, 0), 'approved_variations', v_vo) end,
    'ipcs', v_ipcs,
    'certified_to_date', coalesce((select (i.certified ->> 'value_cum')::numeric from public.client_ipcs i
                                    where i.project_id = p_project and i.certified is not null and i.period_to <= v_to
                                    order by i.ipc_no desc limit 1), 0),
    'paid_to_date', coalesce((select sum(i.paid_amount) from public.client_ipcs i where i.project_id = p_project
                               and i.paid_on is not null and i.paid_on <= v_to), 0),
    'outstanding', coalesce((select sum(greatest((i.certified ->> 'payable')::numeric - i.paid_amount, 0)) from public.client_ipcs i
                              where i.project_id = p_project and i.status in ('certified','paid') and i.period_to <= v_to), 0));
end $$;
revoke execute on function app.mpr_money(uuid, date) from public;

create or replace function app.mpr_snapshot(p_report uuid) returns void
language plpgsql security definer set search_path = public as $$
declare r public.monthly_reports;
begin
  select * into r from public.monthly_reports where id = p_report;
  update public.monthly_reports set data = app.mpr_data(r.project_id, r.month), generated_at = now() where id = p_report;
  if app.can_see_prices() then
    insert into public.monthly_report_money (report_id, project_id, data, generated_at)
    values (p_report, r.project_id, app.mpr_money(r.project_id, r.month), now())
    on conflict (report_id) do update set data = excluded.data, generated_at = excluded.generated_at;
  end if;
end $$;
revoke execute on function app.mpr_snapshot(uuid) from public;

-- ---------------------------------------------------------------------------
-- RPCs
-- ---------------------------------------------------------------------------
-- {id, project_id, month (any day of the month), summary?, issues?, next_steps?, photo_ids?, publish_to_client?,
--  refresh?: bool (draft only: re-take the figures)}
create or replace function public.save_monthly_report(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid());
  v_project uuid := (p ->> 'project_id')::uuid; r public.monthly_reports; v_month date; v_photos uuid[];
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_member(v_project);
  perform app.require_role_txt('office_engineer', 'coordinator', 'manager', 'admin');
  if p ? 'photo_ids' then
    select coalesce(array_agg(x::uuid), '{}') into v_photos from jsonb_array_elements_text(coalesce(p -> 'photo_ids', '[]'::jsonb)) x;
    if cardinality(v_photos) > 24 then raise exception 'Pick at most 24 photos'; end if;
    if exists (select 1 from unnest(v_photos) pid where not exists (
                 select 1 from public.attachments a where a.id = pid and a.project_id = v_project and a.deleted_at is null
                   and coalesce(a.mime_type, 'image/') like 'image/%')) then
      raise exception 'A selected photo is not a photo of this project';
    end if;
  end if;
  select * into r from public.monthly_reports where id = v_id for update;
  if not found then
    v_month := date_trunc('month', (p ->> 'month')::date)::date;
    if v_month is null then raise exception 'Choose the month'; end if;
    if v_month > date_trunc('month', app.eat_date(now()))::date then raise exception 'The month has not started yet'; end if;
    if exists (select 1 from public.monthly_reports where project_id = v_project and month = v_month) then
      raise exception 'The report for % already exists — open it', to_char(v_month, 'FMMonth YYYY');
    end if;
    insert into public.monthly_reports (id, project_id, number, month, summary, issues, next_steps, photo_ids, publish_to_client,
                                        prepared_by, created_by)
    values (v_id, v_project, 'MPR-' || to_char(v_month, 'YYYY-MM'), v_month, nullif(p ->> 'summary', ''), nullif(p ->> 'issues', ''),
            nullif(p ->> 'next_steps', ''), coalesce(v_photos, '{}'), coalesce((p ->> 'publish_to_client')::boolean, false), auth.uid(), auth.uid());
    perform app.mpr_snapshot(v_id);
  else
    if r.project_id <> v_project then raise exception 'Report belongs to another project'; end if;
    if r.status <> 'draft' then raise exception '% is % — it cannot be changed', r.number, r.status; end if;
    update public.monthly_reports set
      summary = case when p ? 'summary' then nullif(p ->> 'summary', '') else summary end,
      issues = case when p ? 'issues' then nullif(p ->> 'issues', '') else issues end,
      next_steps = case when p ? 'next_steps' then nullif(p ->> 'next_steps', '') else next_steps end,
      photo_ids = coalesce(v_photos, photo_ids),
      publish_to_client = coalesce((p ->> 'publish_to_client')::boolean, publish_to_client),
      prepared_by = auth.uid()
    where id = v_id;
    if coalesce((p ->> 'refresh')::boolean, false) then perform app.mpr_snapshot(v_id); end if;
  end if;
  select * into r from public.monthly_reports where id = v_id;
  return app.op_done(p, 'save_monthly_report', jsonb_build_object('ok', true, 'id', r.id, 'number', r.number, 'status', r.status,
    'generated_at', r.generated_at));
end $$;

-- action: submit (preparers: draft → submitted, figures re-taken and frozen), return (manager: → draft, comment),
--         issue (manager: submitted → issued), reopen (manager: issued → draft, new revision)
create or replace function public.decide_monthly_report(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); r public.monthly_reports; a text := p ->> 'action'; c text := nullif(trim(p ->> 'comment'), '');
begin
  if v_seen is not null then return v_seen; end if;
  select * into r from public.monthly_reports where id = (p ->> 'id')::uuid for update;
  if not found then raise exception 'Report not found'; end if;
  perform app.require_member(r.project_id);
  if a = 'submit' then
    perform app.require_role_txt('office_engineer', 'coordinator', 'manager', 'admin');
    if r.status <> 'draft' then raise exception '% is % — only a draft can be submitted', r.number, r.status; end if;
    if nullif(trim(coalesce(r.summary, '')), '') is null then raise exception 'Write the executive summary first'; end if;
    perform app.mpr_snapshot(r.id);
    update public.monthly_reports set status = 'submitted', submitted_at = now(), prepared_by = auth.uid(), return_comment = null where id = r.id;
    perform app.notify_roles(r.project_id, '{manager}', 'Monthly report ' || r.number || ' to issue', 'Review and issue the monthly progress report',
      'monthly_report', r.id);
  elsif a = 'return' then
    perform app.require_role_txt('manager', 'admin');
    if r.status <> 'submitted' then raise exception 'Only a submitted report can be returned'; end if;
    if c is null then raise exception 'Say what needs changing'; end if;
    update public.monthly_reports set status = 'draft', return_comment = c where id = r.id;
    if r.prepared_by is not null then
      perform app.notify_user(r.prepared_by, r.project_id, 'Monthly report ' || r.number || ' returned', c, 'monthly_report', r.id);
    end if;
  elsif a = 'issue' then
    perform app.require_role_txt('manager', 'admin');
    if r.status <> 'submitted' then raise exception 'Only a submitted report can be issued'; end if;
    if not exists (select 1 from public.monthly_report_money m where m.report_id = r.id) and app.can_see_prices() then
      insert into public.monthly_report_money (report_id, project_id, data) values (r.id, r.project_id, app.mpr_money(r.project_id, r.month));
    end if;
    update public.monthly_reports set status = 'issued', issued_by = auth.uid(), issued_at = now() where id = r.id;
    if r.prepared_by is not null and r.prepared_by <> auth.uid() then
      perform app.notify_user(r.prepared_by, r.project_id, 'Monthly report ' || r.number || ' issued', null, 'monthly_report', r.id);
    end if;
  elsif a = 'reopen' then
    perform app.require_role_txt('manager', 'admin');
    if r.status <> 'issued' then raise exception 'Only an issued report can be reopened'; end if;
    if c is null then raise exception 'Say why the report is revised'; end if;
    update public.monthly_reports set status = 'draft', revision = revision + 1, return_comment = c, issued_at = null, issued_by = null where id = r.id;
  else
    raise exception 'Unknown action %', a;
  end if;
  select * into r from public.monthly_reports where id = r.id;
  return app.op_done(p, 'decide_monthly_report', jsonb_build_object('ok', true, 'id', r.id, 'status', r.status, 'revision', r.revision));
end $$;

-- ---------------------------------------------------------------------------
-- inbox (kind 'office'): report to issue → manager; returned → preparer; last month's report not started by the
-- 5th → office engineer / coordinator (only for projects with site diaries that month)
-- ---------------------------------------------------------------------------
create or replace function app.mpr_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
declare v_role text; v_today date := app.eat_date(now()); v_last date := (date_trunc('month', app.eat_date(now())) - interval '1 month')::date;
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null or v_role = 'client' then return; end if;
  return query
  with mem as (
    select pm.project_id as pid from public.project_members pm where pm.user_id = p_user
    union select pj.id from public.projects pj where v_role = 'admin')
  select 'office'::text, 'monthly_report'::text, r.id, r.project_id, r.number,
         'Issue the monthly progress report ' || to_char(r.month, 'FMMonth YYYY'),
         r.status, r.prepared_by, r.submitted_at, false, array['open'],
         round((extract(epoch from now() - r.submitted_at) / 3600)::numeric, 1)
  from public.monthly_reports r join mem on mem.pid = r.project_id
  where r.status = 'submitted' and v_role in ('manager','admin')
  union all
  select 'office', 'monthly_report', r.id, r.project_id, r.number,
         'Correct the monthly report ' || to_char(r.month, 'FMMonth YYYY') || ': ' || r.return_comment,
         r.status, r.prepared_by, r.updated_at, false, array['open'],
         round((extract(epoch from now() - r.updated_at) / 3600)::numeric, 1)
  from public.monthly_reports r join mem on mem.pid = r.project_id
  where r.status = 'draft' and r.return_comment is not null and r.prepared_by = p_user
  union all
  select 'office', 'monthly_report_due', pj.id, pj.id, 'MPR-' || to_char(v_last, 'YYYY-MM'),
         'Prepare the monthly progress report for ' || to_char(v_last, 'FMMonth YYYY'),
         'due', null::uuid, (v_last + interval '1 month')::timestamptz, extract(day from v_today) > 10, array['open'],
         round((extract(epoch from now() - (v_last + interval '1 month')::timestamptz) / 3600)::numeric, 1)
  from public.projects pj join mem on mem.pid = pj.id
  where v_role in ('office_engineer','coordinator') and extract(day from v_today) >= 5
    and exists (select 1 from public.site_diaries sd where sd.project_id = pj.id
                and sd.diary_date between v_last and (v_last + interval '1 month' - interval '1 day')::date)
    and not exists (select 1 from public.monthly_reports r where r.project_id = pj.id and r.month = v_last and r.status <> 'draft');
end $$;
revoke execute on function app.mpr_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.mpr_approvals_for') on conflict do nothing;

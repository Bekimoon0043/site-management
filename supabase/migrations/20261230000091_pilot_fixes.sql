-- Pilot modules: fixes found while checking the pages (30 Dec). Safe to run again.

-- 3. Quality: the NCR raised for a rejected quantity reads "Rejected 15 m2", not "Rejected 15.000 m2".
create or replace function app.trg_ncr_title_tidy() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.title ~ '^Rejected [0-9]+\.[0-9]+ ' then
    new.title := regexp_replace(new.title, '^Rejected ([0-9]+)(\.[0-9]*[1-9])?\.?0* ', 'Rejected \1\2 ');
  end if;
  return new;
end $$;
drop trigger if exists ncr_title_tidy on public.quality_ncrs;
create trigger ncr_title_tidy before insert on public.quality_ncrs
  for each row execute function app.trg_ncr_title_tidy();

-- 4. Plant: a breakdown logged in the daily log opens a repair record, so the machine's
--    "Under repair" status has a repair to close (closing the last open repair makes it active again).
create or replace function app.trg_plant_breakdown_repair() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'under_repair' and old.status is distinct from 'under_repair' and auth.uid() is not null
     and not exists (select 1 from public.plant_maintenance o where o.plant_id = new.id and o.kind = 'repair' and o.status = 'open') then
    insert into public.plant_maintenance (id, project_id, plant_id, number, kind, status, reported_on, meter_reading, description, reported_by)
    values (gen_random_uuid(), new.project_id, new.id,
            app.site_doc_no(new.project_id, 'REP', 'plant_maintenance', null), 'repair', 'open',
            app.local_date(now()), new.last_meter, 'Breakdown reported in the daily log', auth.uid());
  elsif old.status = 'under_repair' and new.status = 'active' then
    -- Back at work (a working day was logged, or the last repair was closed): close the automatic breakdown record.
    update public.plant_maintenance set status = 'done', done_on = app.local_date(now()),
           work_done = 'Back at work according to the daily log', done_by = coalesce(auth.uid(), reported_by)
     where plant_id = new.id and kind = 'repair' and status = 'open' and description = 'Breakdown reported in the daily log';
  end if;
  return new;
end $$;
drop trigger if exists plant_breakdown_repair on public.plant_items;
create trigger plant_breakdown_repair after update of status on public.plant_items
  for each row execute function app.trg_plant_breakdown_repair();
-- Closing a repair entered by hand also closes the automatic breakdown record for that machine.
create or replace function app.trg_plant_repair_closed() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.kind = 'repair' and new.status = 'done' and old.status = 'open' and new.description <> 'Breakdown reported in the daily log' then
    update public.plant_maintenance set status = 'done', done_on = new.done_on,
           work_done = 'Closed with ' || new.number, done_by = new.done_by
     where plant_id = new.plant_id and id <> new.id and kind = 'repair' and status = 'open'
       and description = 'Breakdown reported in the daily log';
  end if;
  return new;
end $$;
drop trigger if exists plant_repair_closed on public.plant_maintenance;
create trigger plant_repair_closed after update of status on public.plant_maintenance
  for each row execute function app.trg_plant_repair_closed();

-- 5. Offboarding checklist also lists site custody balances the person still holds.
create or replace function public.offboarding_checklist(p_user uuid, p_project uuid default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v jsonb := '{}'::jsonb; v_role text;
begin
  perform app.require_people_manager();
  if p_project is not null and not app.is_member(p_project) then raise exception 'You are not assigned to this project' using errcode = '42501'; end if;
  select role::text into v_role from public.profiles where id = p_user;
  if v_role is null then raise exception 'User not found'; end if;
  -- Coordinators/managers only see people on projects they share (admins everyone).
  if not app.has_role('admin') and not app.shares_project(p_user) then raise exception 'You can only check people on your projects' using errcode = '42501'; end if;

  v := v || jsonb_build_object('tools', coalesce((
    select jsonb_agg(jsonb_build_object('id', t.id, 'project_id', t.project_id, 'tag', t.tag, 'name', t.name, 'due_on', t.due_on, 'issued_at', t.issued_at) order by t.tag)
    from public.tool_items t where t.holder_id = p_user and t.status = 'issued' and t.deleted_at is null
      and (p_project is null or t.project_id = p_project) and app.is_member(t.project_id)), '[]'::jsonb));

  v := v || jsonb_build_object('petty_cash', coalesce((
    select jsonb_agg(jsonb_build_object('id', f.id, 'project_id', f.project_id, 'name', f.name, 'float_amount',
             case when app.can_see_petty(f.project_id, f.id) then f.float_amount end))
    from public.petty_cash_floats f where f.custodian_id = p_user and f.is_active
      and (p_project is null or f.project_id = p_project) and app.is_member(f.project_id)), '[]'::jsonb));

  v := v || jsonb_build_object('open_requests', coalesce((
    select jsonb_agg(jsonb_build_object('id', m.id, 'project_id', m.project_id, 'number', m.number, 'status', m.status) order by m.number)
    from public.material_requests m where m.requested_by = p_user
      and m.status::text in ('draft', 'submitted', 'reviewed', 'returned')
      and (p_project is null or m.project_id = p_project) and app.is_member(m.project_id)), '[]'::jsonb));

  v := v || jsonb_build_object('design_reviews', coalesce((
    select jsonb_agg(jsonb_build_object('id', s.id, 'review_id', s.review_id, 'project_id', s.project_id, 'number', r.number,
             'status', s.status, 'due_date', s.due_date) order by r.number)
    from public.design_review_steps s join public.design_reviews r on r.id = s.review_id
    where s.reviewer_id = p_user and s.status in ('waiting', 'pending') and r.status = 'open'
      and (p_project is null or s.project_id = p_project) and app.is_participant(s.project_id)), '[]'::jsonb));

  v := v || jsonb_build_object('delegations', coalesce((
    select jsonb_agg(jsonb_build_object('id', d.id, 'project_id', d.project_id, 'doc_type', d.doc_type, 'valid_to', d.valid_to,
             'direction', case when d.from_user = p_user then 'from' else 'to' end))
    from public.approval_delegations d where (d.from_user = p_user or d.to_user = p_user)
      and d.revoked_at is null and d.valid_to >= current_date
      and (p_project is null or d.project_id is null or d.project_id = p_project)), '[]'::jsonb));

  -- Approvals only this person can give: projects where nobody else active holds the same role.
  v := v || jsonb_build_object('sole_approver', coalesce((
    select jsonb_agg(jsonb_build_object('project_id', m.project_id, 'role', v_role))
    from public.project_members m
    where m.user_id = p_user and app.window_open(m.starts_on, m.ends_on, m.revoked_at)
      and v_role in ('coordinator', 'manager', 'office_engineer', 'finance', 'procurement')
      and (p_project is null or m.project_id = p_project) and app.is_member(m.project_id)
      and not exists (select 1 from public.project_members o join public.profiles op on op.id = o.user_id
                      where o.project_id = m.project_id and o.user_id <> p_user and op.is_active
                        and op.role::text = v_role and app.window_open(o.starts_on, o.ends_on, o.revoked_at)
                        and (o.project_role is null or o.project_role::text = v_role))), '[]'::jsonb));


  -- Site custody: materials this person still holds on site, and machines they are booked to operate.
  v := v || jsonb_build_object('custody', coalesce((
    select jsonb_agg(jsonb_build_object('project_id', b.project_id, 'material', trim(coalesce(mt.name, '') || ' ' || coalesce(ms.grade, '')),
             'uom', coalesce(ms.uom, ''), 'qty', b.expected) order by mt.name)
    from public.v_custody_balance b left join public.material_specs ms on ms.id = b.material_spec_id
    left join public.materials mt on mt.id = ms.material_id
    where b.holder_id = p_user and b.expected > 0.0005
      and (p_project is null or b.project_id = p_project) and app.is_member(b.project_id)), '[]'::jsonb));

  v := v || jsonb_build_object('appointments', coalesce((
    select jsonb_agg(jsonb_build_object('project_id', m.project_id, 'code', pj.code, 'name', pj.name,
             'project_role', m.project_role, 'access_level', m.access_level, 'ends_on', m.ends_on))
    from public.project_members m join public.projects pj on pj.id = m.project_id
    where m.user_id = p_user and app.window_open(m.starts_on, m.ends_on, m.revoked_at)
      and (p_project is null or m.project_id = p_project) and app.is_member(m.project_id)), '[]'::jsonb));

  return v || jsonb_build_object('user_id', p_user, 'role', v_role,
    'clear', jsonb_array_length(v -> 'tools') = 0 and jsonb_array_length(v -> 'petty_cash') = 0
             and jsonb_array_length(v -> 'design_reviews') = 0 and jsonb_array_length(v -> 'open_requests') = 0
             and jsonb_array_length(v -> 'custody') = 0);
end $$;

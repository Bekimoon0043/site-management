-- Pilot modules integration fixes (30 Dec).
-- 1. Site custody: an issue voucher can still be reversed while its materials sit untouched in custody.
--    Reversal is refused only once something has happened in the field (use, return, handover, loss, count).

create or replace function app.trg_custody_miv_status() returns trigger
language plpgsql security definer set search_path = public as $$
declare cl record;
begin
  if new.status = 'acknowledged' and old.status = 'pending_ack' and coalesce(current_setting('app.custody_skip_ack', true), '') <> '1' then
    for cl in select id, issued_qty - accepted_qty - recalled_qty as left_qty from public.custody_lines
              where miv_id = new.id and accepted_qty = 0 and status = 'in_transit' loop
      if cl.left_qty > 0 then perform app.custody_accept_line(cl.id, cl.left_qty, new.issued_to, 'Acknowledged on the issue voucher'); end if;
    end loop;
  elsif new.status = 'reversed' and old.status <> 'reversed' then
    -- Refuse when the holder no longer holds everything this voucher put in custody (some was used, returned or moved).
    if exists (
      select 1 from public.custody_lines l
      where l.miv_id = new.id and l.accepted_qty > 0
        and coalesce((select sum(m.qty) from public.custody_moves m
                      where m.project_id = l.project_id and m.holder_id = l.holder_id
                        and m.material_spec_id = l.material_spec_id and app.custody_counts_in(m.status)), 0)
            < (select sum(l2.accepted_qty) from public.custody_lines l2
               where l2.miv_id = new.id and l2.holder_id = l.holder_id and l2.material_spec_id = l.material_spec_id) - 0.0005
        or exists (select 1 from public.custody_moves m
                   where m.project_id = l.project_id and m.holder_id = l.holder_id and m.material_spec_id = l.material_spec_id
                     and m.kind <> 'receive' and m.status not in ('rejected','reversed') and m.event_at >= l.created_at)) then
      raise exception 'Materials of % are already in custody and in use on site — return them to the store instead of reversing', new.number;
    end if;
    update public.custody_moves m set status = 'reversed', updated_at = now()
      from public.custody_lines l where l.id = m.custody_line_id and l.miv_id = new.id and m.kind = 'receive';
    update public.custody_lines set status = 'cancelled', updated_at = now() where miv_id = new.id;
  end if;
  return new;
end $$;

-- 2. Read-only project members: the restrictive write guard from 20261230000060 also covers the
--    tables created after it (subcontract amendments, labour admin, ...). Same loop, safe to rerun.
do $$
declare r record;
begin
  for r in
    select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
      and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'project_id' and not a.attisdropped)
      and c.relname not in ('notifications', 'notification_prefs', 'push_tokens', 'devices', 'audit_log', 'user_module_access')
      and c.relname not like 'design\_%' and c.relname not like 'msg\_%' and c.relname not like 'message%'
      and c.relname not like 'access\_review%'
  loop
    execute format('drop policy if exists read_only_guard_insert on public.%I', r.relname);
    execute format('drop policy if exists read_only_guard_update on public.%I', r.relname);
    execute format('drop policy if exists read_only_guard_delete on public.%I', r.relname);
    execute format('create policy read_only_guard_insert on public.%I as restrictive for insert to authenticated with check (app.project_write_ok(project_id))', r.relname);
    execute format('create policy read_only_guard_update on public.%I as restrictive for update to authenticated using (app.project_write_ok(project_id))', r.relname);
    execute format('create policy read_only_guard_delete on public.%I as restrictive for delete to authenticated using (app.project_write_ok(project_id))', r.relname);
  end loop;
end $$;


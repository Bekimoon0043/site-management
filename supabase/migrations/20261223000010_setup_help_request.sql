-- =============================================================================
-- "Ask for setup" from an empty page: a field user whose role cannot import the schedule / BoQ notifies the
-- office engineers and coordinators of the project. Members only; at most once a day per user and topic.
-- Re-runnable.
-- =============================================================================

create or replace function public.request_setup_help(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_project uuid := (p ->> 'project_id')::uuid;
  v_topic text := coalesce(p ->> 'topic', 'schedule');
  v_who text;
  v_label text;
begin
  perform app.require_member(v_project);
  if v_topic not in ('schedule', 'boq') then raise exception 'Unknown topic %', v_topic; end if;
  v_label := case v_topic when 'schedule' then 'the MS Project schedule' else 'the bill of quantities (BoQ)' end;
  if exists (select 1 from public.notifications n
             where n.project_id = v_project and n.entity_type = 'setup_request:' || v_topic and n.entity_id = auth.uid()
               and n.created_at > now() - interval '1 day') then
    return jsonb_build_object('ok', true, 'sent', false);
  end if;
  select coalesce(nullif(full_name, ''), email) into v_who from public.profiles where id = auth.uid();
  perform app.notify_roles(v_project, '{office_engineer,coordinator}', 'Please import ' || v_label,
    coalesce(v_who, 'A team member') || ' needs it to report daily progress.', 'setup_request:' || v_topic, auth.uid());
  return jsonb_build_object('ok', true, 'sent', true);
end $$;

revoke execute on function public.request_setup_help(jsonb) from public, anon;
grant execute on function public.request_setup_help(jsonb) to authenticated;

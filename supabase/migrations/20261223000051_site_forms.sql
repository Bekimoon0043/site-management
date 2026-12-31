-- =============================================================================
-- Site forms: a form builder for any company form (benchmark gap #8, like Sitemate Dashpivot).
--
-- * form_templates          company-wide (project_id null) or per project; code, name, category, approval step,
--                           a draft schema being edited, status (draft / published / archived).
-- * form_template_versions  immutable published schemas (version 1, 2, …): a submission always points at the version
--                           it was filled against, so editing a template never changes old records.
-- * form_submissions        filled forms (client id → works offline from the mobile outbox): answers keyed by field,
--                           checklist failures flagged, optional approval (submitted → approved / returned → resubmitted).
--
-- Schema: {sections: [{title, fields: [{key, label, type, required?, options?, unit?, min?, max?, help?}]}]}
-- Field types: text, textarea, number, yes_no, choice, multi_choice, date, time, photo, signature, checklist.
--   checklist answer = 'pass' | 'fail' | 'na' (a note may go in "<key>__note"); signature = SVG path in a 320×140 box;
--   photos are attachments (entity_type 'form_submission', caption = field key) and are checked on the device.
-- Builders: coordinator / manager / admin (office engineer for project templates). Fillers: every project member
-- except clients. Approvers: office engineer / coordinator / manager / admin, not the person who filled it.
-- Starter templates: daily safety walk, scaffold inspection, concrete pre-pour checklist. Re-runnable.
-- =============================================================================

create table if not exists public.form_templates (
  id               uuid primary key,
  project_id       uuid references public.projects (id),
  code             text not null check (code ~ '^[A-Z0-9][A-Z0-9-]{1,19}$'),
  name             text not null check (length(name) between 2 and 120),
  category         text not null default 'general' check (category in ('safety','quality','inspection','environment','handover','general')),
  description      text,
  needs_approval   boolean not null default false,
  status           text not null default 'draft' check (status in ('draft','published','archived')),
  current_version  int not null default 0,
  draft_schema     jsonb not null default '{"sections":[]}'::jsonb,
  created_by       uuid references public.profiles (id),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create unique index if not exists form_templates_code_uq
  on public.form_templates (coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), code);

create table if not exists public.form_template_versions (
  id            uuid primary key default gen_random_uuid(),
  template_id   uuid not null references public.form_templates (id) on delete cascade,
  version       int not null check (version > 0),
  schema        jsonb not null,
  field_count   int not null default 0,
  published_by  uuid references public.profiles (id),
  published_at  timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (template_id, version)
);

create table if not exists public.form_submissions (
  id                uuid primary key,
  project_id        uuid not null references public.projects (id),
  template_id       uuid not null references public.form_templates (id),
  version           int not null,
  number            text not null,
  answers           jsonb not null default '{}'::jsonb,
  status            text not null default 'recorded' check (status in ('recorded','submitted','approved','returned')),
  has_failures      boolean not null default false,
  location_text     text,
  element_id        uuid references public.elements (id),
  submitted_by      uuid not null references public.profiles (id),
  submitted_at      timestamptz not null default now(),
  decided_by        uuid references public.profiles (id),
  decided_at        timestamptz,
  decision_comment  text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (project_id, number),
  foreign key (template_id, version) references public.form_template_versions (template_id, version)
);
create index if not exists form_submissions_project_idx on public.form_submissions (project_id, submitted_at desc);
create index if not exists form_submissions_template_idx on public.form_submissions (template_id, submitted_at desc);

do $$
declare t text;
begin
  foreach t in array array['form_templates','form_template_versions','form_submissions'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop trigger if exists touch_updated_at on public.%I', t);
    execute format('create trigger touch_updated_at before update on public.%I for each row execute function app.touch_updated_at()', t);
    execute format('drop policy if exists client_portal_read_guard on public.%I', t);
    execute format('create policy client_portal_read_guard on public.%I as restrictive for select to authenticated using (app.my_role()::text <> ''client'')', t);
  end loop;
  foreach t in array array['form_templates','form_submissions'] loop
    execute format('drop trigger if exists audit on public.%I', t);
    execute format('create trigger audit after insert or update or delete on public.%I for each row execute function app.audit()', t);
  end loop;
end $$;

drop policy if exists template_read on public.form_templates;
create policy template_read on public.form_templates for select to authenticated
  using (app.is_active_user() and (project_id is null or app.is_member(project_id)));
drop policy if exists version_read on public.form_template_versions;
create policy version_read on public.form_template_versions for select to authenticated
  using (exists (select 1 from public.form_templates t where t.id = template_id));
drop policy if exists member_read on public.form_submissions;
create policy member_read on public.form_submissions for select to authenticated using (app.is_member(project_id));

-- ---------------------------------------------------------------------------
-- Schema validation: returns the number of fields, raises on any problem.
-- ---------------------------------------------------------------------------
create or replace function app.form_schema_check(p_schema jsonb) returns int
language plpgsql immutable set search_path = public as $$
declare sec jsonb; f jsonb; keys text[] := '{}'; k text; t text; n int := 0; si int := 0;
begin
  if jsonb_typeof(p_schema) <> 'object' or jsonb_typeof(p_schema -> 'sections') <> 'array' then
    raise exception 'The form layout must have a list of sections';
  end if;
  if jsonb_array_length(p_schema -> 'sections') = 0 then raise exception 'Add at least one section'; end if;
  if jsonb_array_length(p_schema -> 'sections') > 30 then raise exception 'A form can have at most 30 sections'; end if;
  for sec in select * from jsonb_array_elements(p_schema -> 'sections') loop
    si := si + 1;
    if nullif(trim(sec ->> 'title'), '') is null then raise exception 'Section % needs a title', si; end if;
    if jsonb_typeof(sec -> 'fields') <> 'array' or jsonb_array_length(sec -> 'fields') = 0 then
      raise exception 'Section "%" has no fields', sec ->> 'title';
    end if;
    for f in select * from jsonb_array_elements(sec -> 'fields') loop
      n := n + 1;
      k := f ->> 'key'; t := f ->> 'type';
      if k is null or k !~ '^[a-z][a-z0-9_]{0,39}$' or k like '%\_\_note' then
        raise exception 'Field % has an invalid key "%" (lower-case letters, digits and _)', n, coalesce(k, '');
      end if;
      if k = any (keys) then raise exception 'Two fields use the key "%"', k; end if;
      keys := keys || k;
      if nullif(trim(f ->> 'label'), '') is null or length(f ->> 'label') > 200 then raise exception 'Field "%" needs a label (up to 200 characters)', k; end if;
      if t is null or t not in ('text','textarea','number','yes_no','choice','multi_choice','date','time','photo','signature','checklist') then
        raise exception 'Field "%" has an unknown type "%"', k, coalesce(t, '');
      end if;
      if t in ('choice','multi_choice') and (jsonb_typeof(f -> 'options') <> 'array' or jsonb_array_length(f -> 'options') < 2
          or exists (select 1 from jsonb_array_elements(f -> 'options') o where jsonb_typeof(o) <> 'string' or nullif(trim(o #>> '{}'), '') is null)) then
        raise exception 'Choice field "%" needs at least two options', k;
      end if;
      if t = 'number' and (f ? 'min') and (f ? 'max') and (f ->> 'min')::numeric > (f ->> 'max')::numeric then
        raise exception 'Field "%": minimum is above maximum', k;
      end if;
    end loop;
  end loop;
  if n > 200 then raise exception 'A form can have at most 200 fields'; end if;
  return n;
end $$;

-- ---------------------------------------------------------------------------
-- save_form_template {id, project_id?, code, name, category?, description?, needs_approval?, schema?, publish?, archive?}
-- ---------------------------------------------------------------------------
create or replace function public.save_form_template(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := nullif(p ->> 'project_id', '')::uuid;
  t public.form_templates; v_n int; v_ver int; v_exists boolean;
begin
  if v_seen is not null then return v_seen; end if;
  if v_project is null then
    perform app.require_role_txt('coordinator', 'manager', 'admin');
  else
    perform app.require_member(v_project);
    perform app.require_role_txt('office_engineer', 'coordinator', 'manager', 'admin');
  end if;
  if v_id is null then raise exception 'Missing id'; end if;
  select * into t from public.form_templates where id = v_id for update;
  v_exists := found;
  if v_exists and t.project_id is distinct from v_project then raise exception 'A template cannot move between projects'; end if;
  if v_exists and t.project_id is null and not app.has_role_txt('coordinator', 'manager', 'admin') then
    raise exception 'Only a coordinator or manager can change company templates' using errcode = '42501';
  end if;
  if coalesce((p ->> 'archive')::boolean, false) then
    if not v_exists then raise exception 'Template not found'; end if;
    update public.form_templates set status = 'archived' where id = v_id;
    return app.op_done(p, 'save_form_template', jsonb_build_object('ok', true, 'id', v_id, 'status', 'archived'));
  end if;
  if p ? 'schema' then perform app.form_schema_check(p -> 'schema'); end if;
  if not v_exists then
    if nullif(trim(p ->> 'code'), '') is null or nullif(trim(p ->> 'name'), '') is null then raise exception 'Enter the form code and name'; end if;
    insert into public.form_templates (id, project_id, code, name, category, description, needs_approval, draft_schema, created_by)
    values (v_id, v_project, upper(trim(p ->> 'code')), trim(p ->> 'name'), coalesce(nullif(p ->> 'category', ''), 'general'),
      nullif(trim(p ->> 'description'), ''), coalesce((p ->> 'needs_approval')::boolean, false),
      coalesce(p -> 'schema', '{"sections":[]}'::jsonb), auth.uid());
  else
    update public.form_templates set
      code = coalesce(upper(nullif(trim(p ->> 'code'), '')), code),
      name = coalesce(nullif(trim(p ->> 'name'), ''), name),
      category = coalesce(nullif(p ->> 'category', ''), category),
      description = case when p ? 'description' then nullif(trim(p ->> 'description'), '') else description end,
      needs_approval = coalesce((p ->> 'needs_approval')::boolean, needs_approval),
      draft_schema = coalesce(p -> 'schema', draft_schema),
      status = case when status = 'archived' then 'draft' else status end
    where id = v_id;
  end if;
  select * into t from public.form_templates where id = v_id;
  if coalesce((p ->> 'publish')::boolean, false) then
    v_n := app.form_schema_check(t.draft_schema);
    v_ver := t.current_version + 1;
    insert into public.form_template_versions (template_id, version, schema, field_count, published_by)
    values (v_id, v_ver, t.draft_schema, v_n, auth.uid());
    update public.form_templates set current_version = v_ver, status = 'published' where id = v_id;
  end if;
  select * into t from public.form_templates where id = v_id;
  return app.op_done(p, 'save_form_template', jsonb_build_object('ok', true, 'id', v_id, 'status', t.status, 'version', t.current_version));
end $$;

-- ---------------------------------------------------------------------------
-- Answer validation against a published version. Returns has_failures.
-- ---------------------------------------------------------------------------
create or replace function app.form_answers_check(p_schema jsonb, p_answers jsonb) returns boolean
language plpgsql immutable set search_path = public as $$
declare f jsonb; k text; t text; v jsonb; s text; fails boolean := false; known text[] := '{}'; a text;
begin
  if jsonb_typeof(p_answers) <> 'object' then raise exception 'Answers must be an object'; end if;
  if length(p_answers::text) > 200000 then raise exception 'The form is too large'; end if;
  for f in select x from jsonb_array_elements(p_schema -> 'sections') sec, jsonb_array_elements(sec -> 'fields') x loop
    k := f ->> 'key'; t := f ->> 'type'; v := p_answers -> k;
    known := known || k || (k || '__note');
    if v is null or v = 'null'::jsonb or (jsonb_typeof(v) = 'string' and trim(v #>> '{}') = '') or (jsonb_typeof(v) = 'array' and jsonb_array_length(v) = 0) then
      if coalesce((f ->> 'required')::boolean, false) and t not in ('photo') then
        raise exception 'Answer "%"', f ->> 'label';
      end if;
      continue;
    end if;
    s := v #>> '{}';
    case t
      when 'text', 'textarea' then
        if jsonb_typeof(v) <> 'string' or length(s) > 4000 then raise exception '"%": text up to 4000 characters', f ->> 'label'; end if;
      when 'number' then
        if jsonb_typeof(v) <> 'number' then raise exception '"%" must be a number', f ->> 'label'; end if;
        if (f ? 'min') and v::text::numeric < (f ->> 'min')::numeric then raise exception '"%" must be at least %', f ->> 'label', f ->> 'min'; end if;
        if (f ? 'max') and v::text::numeric > (f ->> 'max')::numeric then raise exception '"%" must be at most %', f ->> 'label', f ->> 'max'; end if;
      when 'yes_no' then
        if jsonb_typeof(v) <> 'boolean' then raise exception '"%" must be yes or no', f ->> 'label'; end if;
      when 'choice' then
        if jsonb_typeof(v) <> 'string' or not (f -> 'options' ? s) then raise exception '"%": pick one of the options', f ->> 'label'; end if;
      when 'multi_choice' then
        if jsonb_typeof(v) <> 'array' or exists (select 1 from jsonb_array_elements_text(v) o where not (f -> 'options' ? o)) then
          raise exception '"%": pick from the options', f ->> 'label';
        end if;
      when 'date' then
        if jsonb_typeof(v) <> 'string' or s !~ '^\d{4}-\d{2}-\d{2}$' then raise exception '"%" must be a date', f ->> 'label'; end if;
        perform s::date;
      when 'time' then
        if jsonb_typeof(v) <> 'string' or s !~ '^([01]\d|2[0-3]):[0-5]\d$' then raise exception '"%" must be a time (HH:MM)', f ->> 'label'; end if;
      when 'signature' then
        if jsonb_typeof(v) <> 'string' or length(s) > 30000 or s !~ '^[MLml0-9., -]+$' then raise exception '"%": invalid signature', f ->> 'label'; end if;
      when 'checklist' then
        if jsonb_typeof(v) <> 'string' or s not in ('pass','fail','na') then raise exception '"%": pass, fail or N/A', f ->> 'label'; end if;
        if s = 'fail' then fails := true; end if;
      when 'photo' then
        null;  -- photos are attachments; the answer may hold a count
    end case;
  end loop;
  for a in select jsonb_object_keys(p_answers) loop
    if not (a = any (known)) then raise exception 'Unknown field "%"', a; end if;
    if a like '%\_\_note' and (jsonb_typeof(p_answers -> a) <> 'string' or length(p_answers ->> a) > 2000) then
      raise exception 'Notes are text up to 2000 characters';
    end if;
  end loop;
  return fails;
end $$;

-- ---------------------------------------------------------------------------
-- submit_form {id, project_id, template_id, version, answers, number?, location_text?, element_id?}
-- New → recorded (no approval step) or submitted; a returned form can be corrected and submitted again.
-- ---------------------------------------------------------------------------
create or replace function public.submit_form(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid;
  tpl public.form_templates; ver public.form_template_versions; s public.form_submissions; v_fail boolean; v_no text; v_new boolean;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.require_member(v_project);
  if app.my_role()::text = 'client' then raise exception 'Clients cannot fill site forms' using errcode = '42501'; end if;
  if v_id is null then raise exception 'Missing id'; end if;
  select * into tpl from public.form_templates where id = (p ->> 'template_id')::uuid;
  if not found or (tpl.project_id is not null and tpl.project_id <> v_project) then raise exception 'Form template not found'; end if;
  select * into ver from public.form_template_versions where template_id = tpl.id and version = (p ->> 'version')::int;
  if not found then raise exception 'That version of "%" is not published', tpl.name; end if;
  select * into s from public.form_submissions where id = v_id for update;
  v_new := not found;
  if v_new and tpl.status <> 'published' then raise exception '"%" is not available for new entries', tpl.name; end if;
  if not v_new then
    if s.project_id <> v_project or s.template_id <> tpl.id then raise exception 'This entry belongs to another form'; end if;
    if s.submitted_by <> auth.uid() then raise exception 'Only the person who filled the form can change it' using errcode = '42501'; end if;
    if s.status not in ('returned') then raise exception '% is % and cannot be changed', s.number, s.status; end if;
  end if;
  if p ? 'element_id' and nullif(p ->> 'element_id', '') is not null
     and not exists (select 1 from public.elements e where e.id = (p ->> 'element_id')::uuid and e.project_id = v_project) then
    raise exception 'Element is not in this project';
  end if;
  v_fail := app.form_answers_check(ver.schema, coalesce(p -> 'answers', '{}'::jsonb));
  v_no := coalesce(s.number, app.site_doc_no(v_project, 'FRM', 'form_submissions', p ->> 'number'));
  insert into public.form_submissions (id, project_id, template_id, version, number, answers, status, has_failures,
    location_text, element_id, submitted_by)
  values (v_id, v_project, tpl.id, ver.version, v_no, coalesce(p -> 'answers', '{}'::jsonb),
    case when tpl.needs_approval then 'submitted' else 'recorded' end, v_fail,
    nullif(trim(p ->> 'location_text'), ''), nullif(p ->> 'element_id', '')::uuid, auth.uid())
  on conflict (id) do update set version = excluded.version, answers = excluded.answers, has_failures = excluded.has_failures,
    location_text = excluded.location_text, element_id = excluded.element_id, status = 'submitted', submitted_at = now(),
    decided_by = null, decided_at = null;
  if v_fail then
    perform app.notify_roles_txt(v_project, '{coordinator,manager}', tpl.name || ' ' || v_no || ': items failed',
      'Checklist items marked fail — follow up', 'form_submission', v_id, tpl.category = 'safety');
  end if;
  return app.op_done(p, 'submit_form', jsonb_build_object('ok', true, 'id', v_id, 'number', v_no,
    'status', (select status from public.form_submissions where id = v_id), 'has_failures', v_fail));
end $$;

-- form_action {submission_id, action: approve | return, comment?}
create or replace function public.form_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); s public.form_submissions; a text := p ->> 'action'; c text := nullif(trim(p ->> 'comment'), '');
begin
  if v_seen is not null then return v_seen; end if;
  select * into s from public.form_submissions where id = (p ->> 'submission_id')::uuid for update;
  if not found or not app.is_member(s.project_id) then raise exception 'Form entry not found'; end if;
  perform app.require_role_txt('office_engineer', 'coordinator', 'manager', 'admin');
  if s.status <> 'submitted' then raise exception '% is % — only a submitted form can be decided', s.number, s.status; end if;
  if s.submitted_by = auth.uid() and not app.has_role_txt('admin') then
    raise exception 'You filled % — another person must approve it', s.number using errcode = '42501';
  end if;
  if a = 'approve' then
    update public.form_submissions set status = 'approved', decided_by = auth.uid(), decided_at = now(), decision_comment = c where id = s.id;
  elsif a = 'return' then
    if c is null then raise exception 'Say what needs correcting'; end if;
    update public.form_submissions set status = 'returned', decided_by = auth.uid(), decided_at = now(), decision_comment = c where id = s.id;
    perform app.notify_user(s.submitted_by, s.project_id, s.number || ' returned', c, 'form_submission', s.id);
  else
    raise exception 'Unknown action %', a;
  end if;
  return app.op_done(p, 'form_action', jsonb_build_object('ok', true, 'id', s.id, 'status', (select status from public.form_submissions where id = s.id)));
end $$;

do $$
declare f text;
begin
  foreach f in array array['save_form_template','submit_form','form_action'] loop
    execute format('revoke execute on function public.%I(jsonb) from public', f);
    execute format('grant execute on function public.%I(jsonb) to authenticated', f);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Inbox (kind 'office'): forms to approve; my returned forms to correct.
-- ---------------------------------------------------------------------------
create or replace function app.forms_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
declare v_role text;
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null or v_role = 'client' then return; end if;
  return query
  with mem as (
    select pm.project_id as pid from public.project_members pm where pm.user_id = p_user
    union select pj.id from public.projects pj where v_role = 'admin')
  select 'office'::text, 'form_submission'::text, s.id, s.project_id, s.number,
         case when s.status = 'submitted' then 'Approve form: ' else 'Correct and resubmit: ' end || t.name
           || case when s.has_failures then ' (items failed)' else '' end,
         s.status, s.submitted_by, coalesce(s.decided_at, s.submitted_at), s.has_failures,
         array[case when s.status = 'submitted' then 'approve' else 'correct' end],
         round((extract(epoch from now() - coalesce(s.decided_at, s.submitted_at)) / 3600)::numeric, 1)
  from public.form_submissions s join public.form_templates t on t.id = s.template_id
  where s.project_id in (select pid from mem)
    and ((s.status = 'submitted' and v_role in ('office_engineer','coordinator','manager','admin') and (s.submitted_by <> p_user or v_role = 'admin'))
      or (s.status = 'returned' and s.submitted_by = p_user));
end $$;
revoke execute on function app.forms_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.forms_approvals_for') on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Starter templates (company-wide, published v1). Fixed ids: re-running never duplicates them.
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
  v_n int;
begin
  for r in select * from (values
    ('6f0a1c00-0000-4000-8000-000000000001'::uuid, 'SAFETY-WALK', 'Daily safety walk', 'safety',
     'Morning walk-round by the site engineer or safety officer before work starts.', false,
     '{"sections":[
       {"title":"General","fields":[
         {"key":"area","label":"Area / block walked","type":"text","required":true},
         {"key":"workers_on_site","label":"Workers on site","type":"number","min":0,"required":true},
         {"key":"weather","label":"Weather","type":"choice","options":["Dry","Rain","Windy","Hot"],"required":true}]},
       {"title":"Checks","fields":[
         {"key":"ppe","label":"Everyone wearing helmet, boots and vest","type":"checklist","required":true},
         {"key":"edges","label":"Open edges and slab openings protected","type":"checklist","required":true},
         {"key":"scaffold_tags","label":"Scaffolds tagged and inspected","type":"checklist","required":true},
         {"key":"housekeeping","label":"Access routes clear, no loose rebar ends","type":"checklist","required":true},
         {"key":"electrical","label":"Cables and DBs safe (no bare wires, covers on)","type":"checklist","required":true},
         {"key":"first_aid","label":"First-aid box stocked and reachable","type":"checklist","required":true}]},
       {"title":"Findings","fields":[
         {"key":"actions","label":"Actions taken / needed","type":"textarea"},
         {"key":"photos","label":"Photos of findings","type":"photo"},
         {"key":"signature","label":"Inspected by (signature)","type":"signature","required":true}]}]}'::jsonb),
    ('6f0a1c00-0000-4000-8000-000000000002'::uuid, 'SCAFFOLD', 'Scaffold inspection', 'inspection',
     'Before first use, weekly, and after bad weather or alteration. A failed item means the scaffold is tagged "Do not use".', true,
     '{"sections":[
       {"title":"Scaffold","fields":[
         {"key":"location","label":"Location / grid","type":"text","required":true},
         {"key":"type","label":"Type","type":"choice","options":["Tube & coupler","System (cup-lock)","Bamboo / timber","Mobile tower"],"required":true},
         {"key":"height_m","label":"Working height","type":"number","unit":"m","min":0,"max":120,"required":true},
         {"key":"reason","label":"Inspection reason","type":"choice","options":["Before first use","Weekly","After bad weather","After alteration"],"required":true}]},
       {"title":"Checks","fields":[
         {"key":"base","label":"Base plates / sole boards on firm ground","type":"checklist","required":true},
         {"key":"bracing","label":"Bracing and ties in place","type":"checklist","required":true},
         {"key":"platforms","label":"Platforms fully boarded, no gaps","type":"checklist","required":true},
         {"key":"guardrails","label":"Guardrails and toe boards on open sides","type":"checklist","required":true},
         {"key":"access","label":"Safe ladder / stair access","type":"checklist","required":true},
         {"key":"loading","label":"Not overloaded with materials","type":"checklist","required":true}]},
       {"title":"Result","fields":[
         {"key":"safe_to_use","label":"Safe to use","type":"yes_no","required":true},
         {"key":"tag","label":"Tag applied","type":"choice","options":["Green — safe","Yellow — restricted","Red — do not use"],"required":true},
         {"key":"photos","label":"Photos","type":"photo"},
         {"key":"signature","label":"Competent person (signature)","type":"signature","required":true}]}]}'::jsonb),
    ('6f0a1c00-0000-4000-8000-000000000003'::uuid, 'PRE-POUR', 'Concrete pre-pour checklist', 'quality',
     'Signed off before concrete is ordered. The consultant''s approval reference goes in the last section.', true,
     '{"sections":[
       {"title":"Pour","fields":[
         {"key":"element","label":"Element / location","type":"text","required":true},
         {"key":"grade","label":"Concrete grade","type":"choice","options":["C-20","C-25","C-30","C-35","C-40"],"required":true},
         {"key":"volume_m3","label":"Planned volume","type":"number","unit":"m³","min":0,"required":true},
         {"key":"pour_date","label":"Planned pour date","type":"date","required":true}]},
       {"title":"Formwork & reinforcement","fields":[
         {"key":"formwork_line","label":"Formwork line, level and plumb checked","type":"checklist","required":true},
         {"key":"formwork_tight","label":"Formwork tight, propped and cleaned, release agent applied","type":"checklist","required":true},
         {"key":"rebar_bbs","label":"Bar sizes, spacing and laps as per BBS","type":"checklist","required":true},
         {"key":"cover","label":"Cover blocks in place (correct cover)","type":"checklist","required":true},
         {"key":"embedded","label":"Embedded items, sleeves and conduits fixed","type":"checklist","required":true}]},
       {"title":"Readiness","fields":[
         {"key":"vibrators","label":"Vibrators and standby available","type":"checklist","required":true},
         {"key":"cube_moulds","label":"Cube moulds and slump cone on site","type":"checklist","required":true},
         {"key":"curing","label":"Curing method ready","type":"choice","options":["Water","Wet hessian","Curing compound","Plastic sheet"],"required":true},
         {"key":"consultant_ref","label":"Consultant approval reference","type":"text"},
         {"key":"photos","label":"Photos of reinforcement","type":"photo"},
         {"key":"signature","label":"Site engineer (signature)","type":"signature","required":true}]}]}'::jsonb)
  ) as x(id, code, name, category, description, needs_approval, schema) loop
    if not exists (select 1 from public.form_templates where id = r.id) then
      v_n := app.form_schema_check(r.schema);
      insert into public.form_templates (id, project_id, code, name, category, description, needs_approval, status, current_version, draft_schema)
      values (r.id, null, r.code, r.name, r.category, r.description, r.needs_approval, 'published', 1, r.schema);
      insert into public.form_template_versions (template_id, version, schema, field_count)
      values (r.id, 1, r.schema, v_n);
    end if;
  end loop;
end $$;

-- =============================================================================
-- Project communications: text messaging with channels, private groups, direct messages, record-linked
-- discussions and numbered formal letters (like Procore / Aconex correspondence, with Slack-style chat).
--
-- * msg_conversations   one row per conversation, always inside a project:
--     channel  named; open_internal = every internal project member may read and post (the default "General"),
--              otherwise only its listed members. Created / archived by admin, manager, coordinator.
--     group    private group: only its listed members; any project member may start one (they own it).
--     direct   1-to-1 between two people who share the project (dm_key = the two user ids, sorted).
--     record   discussion about one record (entity_type + entity_id, e.g. an RFI or a design document):
--              readable by exactly the people who can see that record — see app.msg_record_visible_as.
--     letter   formal correspondence: numbered letter with subject, to / cc, reply-by date and status.
-- * msg_members         explicit members (channel / group / direct / letter). Record discussions have none.
-- * msg_messages        text (≤ 8000), thread replies (parent_id), @mentions, links to records, pin, soft delete.
--                       Client-chosen id → the phone outbox can send offline and retry safely.
-- * msg_message_edits   every edit / deletion keeps the previous text (author and admin can read it).
-- * msg_reads           read state per person and conversation (unread counts).
-- * msg_letters         the letter register (number, subject, to / cc, reply_by, open → replied → closed).
-- * msg_user_settings   the administrator can switch messaging off for a person.
-- * msg_settings        edit window (minutes) and optional retention (days) for chat — letters are never purged.
--
-- External roles (architect, consultant, supervisor, client) read only conversations they are listed in
-- (or record discussions for records they may open). The administrator (super admin) reads channels,
-- groups, letters and record discussions for moderation and export, but not other people's direct messages.
-- Every write goes through the security-definer RPCs below; tables have read policies only. Re-runnable.
-- =============================================================================

create table if not exists public.msg_conversations (
  id               uuid primary key,
  project_id       uuid not null references public.projects (id),
  kind             text not null check (kind in ('channel','group','direct','record','letter')),
  name             text check (name is null or length(name) between 1 and 80),
  topic            text check (topic is null or length(topic) <= 300),
  open_internal    boolean not null default false,
  is_default       boolean not null default false,
  dm_key           text,
  entity_type      text,
  entity_id        uuid,
  archived_at      timestamptz,
  archived_by      uuid references public.profiles (id),
  created_by       uuid references public.profiles (id),
  last_message_at  timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  check (kind <> 'direct' or dm_key is not null),
  check (kind <> 'record' or (entity_type is not null and entity_id is not null)),
  check (kind in ('channel','group','letter') or name is null or kind = 'record')
);
create unique index if not exists msg_conversations_dm_uq on public.msg_conversations (project_id, dm_key) where dm_key is not null;
create unique index if not exists msg_conversations_record_uq on public.msg_conversations (project_id, entity_type, entity_id) where kind = 'record';
create unique index if not exists msg_conversations_default_uq on public.msg_conversations (project_id) where is_default;
create unique index if not exists msg_conversations_channel_name_uq on public.msg_conversations (project_id, lower(name))
  where kind = 'channel' and archived_at is null;
create index if not exists msg_conversations_project_idx on public.msg_conversations (project_id, last_message_at desc nulls last);

create table if not exists public.msg_members (
  conversation_id  uuid not null references public.msg_conversations (id) on delete cascade,
  user_id          uuid not null references public.profiles (id),
  member_role      text not null default 'member' check (member_role in ('owner','member')),
  added_by         uuid references public.profiles (id),
  added_at         timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  primary key (conversation_id, user_id)
);
create index if not exists msg_members_user_idx on public.msg_members (user_id);

create table if not exists public.msg_messages (
  id               uuid primary key,
  conversation_id  uuid not null references public.msg_conversations (id) on delete cascade,
  project_id       uuid not null references public.projects (id),
  author_id        uuid not null references public.profiles (id),
  parent_id        uuid references public.msg_messages (id),
  kind             text not null default 'text' check (kind in ('text','letter','system')),
  body             text not null default '' check (length(body) <= 8000),
  mentions         uuid[] not null default '{}',
  links            jsonb not null default '[]'::jsonb check (jsonb_typeof(links) = 'array'),
  reply_count      int not null default 0,
  edited_at        timestamptz,
  deleted_at       timestamptz,
  deleted_by       uuid references public.profiles (id),
  pinned_at        timestamptz,
  pinned_by        uuid references public.profiles (id),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index if not exists msg_messages_conv_idx on public.msg_messages (conversation_id, created_at desc);
create index if not exists msg_messages_parent_idx on public.msg_messages (parent_id, created_at) where parent_id is not null;
create index if not exists msg_messages_updated_idx on public.msg_messages (project_id, updated_at);

create table if not exists public.msg_message_edits (
  id          bigint generated always as identity primary key,
  message_id  uuid not null references public.msg_messages (id) on delete cascade,
  action      text not null check (action in ('edit','delete','moderate')),
  old_body    text not null,
  edited_by   uuid not null references public.profiles (id),
  edited_at   timestamptz not null default now()
);
create index if not exists msg_message_edits_msg_idx on public.msg_message_edits (message_id);

create table if not exists public.msg_reads (
  conversation_id  uuid not null references public.msg_conversations (id) on delete cascade,
  user_id          uuid not null references public.profiles (id),
  last_read_at     timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  primary key (conversation_id, user_id)
);

create table if not exists public.msg_letters (
  message_id       uuid primary key references public.msg_messages (id) on delete cascade,
  conversation_id  uuid not null references public.msg_conversations (id) on delete cascade,
  project_id       uuid not null references public.projects (id),
  number           text not null,
  subject          text not null check (length(subject) between 3 and 200),
  to_users         uuid[] not null check (cardinality(to_users) between 1 and 30),
  cc_users         uuid[] not null default '{}' check (cardinality(cc_users) <= 30),
  reply_by         date,
  status           text not null default 'open' check (status in ('open','replied','closed')),
  replied_at       timestamptz,
  replied_by       uuid references public.profiles (id),
  closed_at        timestamptz,
  closed_by        uuid references public.profiles (id),
  created_by       uuid not null references public.profiles (id),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (project_id, number)
);
create index if not exists msg_letters_project_idx on public.msg_letters (project_id, created_at desc);

create table if not exists public.msg_user_settings (
  user_id            uuid primary key references public.profiles (id) on delete cascade,
  messaging_enabled  boolean not null default true,
  note               text check (note is null or length(note) <= 300),
  updated_by         uuid references public.profiles (id),
  updated_at         timestamptz not null default now()
);

create table if not exists public.msg_settings (
  id                   int primary key default 1 check (id = 1),
  edit_window_minutes  int not null default 15 check (edit_window_minutes between 0 and 1440),
  retention_days       int check (retention_days is null or retention_days >= 30),
  updated_by           uuid references public.profiles (id),
  updated_at           timestamptz not null default now()
);
insert into public.msg_settings (id) values (1) on conflict (id) do nothing;

do $$
declare t text;
begin
  foreach t in array array['msg_conversations','msg_members','msg_messages','msg_reads','msg_letters','msg_user_settings','msg_settings'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop trigger if exists touch_updated_at on public.%I', t);
    execute format('create trigger touch_updated_at before update on public.%I for each row execute function app.touch_updated_at()', t);
  end loop;
  execute 'alter table public.msg_message_edits enable row level security';
  foreach t in array array['msg_conversations','msg_members','msg_letters','msg_user_settings','msg_settings'] loop
    execute format('drop trigger if exists audit on public.%I', t);
    execute format('create trigger audit after insert or update or delete on public.%I for each row execute function app.audit()', t);
  end loop;
  -- 20261106000001_client_portal.sql adds "not a client" guards to every RLS table when it (re)runs; clients
  -- take part in conversations they are listed in, so those guards are removed again here.
  foreach t in array array['msg_conversations','msg_members','msg_messages','msg_message_edits','msg_reads','msg_letters','msg_user_settings','msg_settings'] loop
    execute format('drop policy if exists client_portal_read_guard on public.%I', t);
    execute format('drop policy if exists client_portal_insert_guard on public.%I', t);
    execute format('drop policy if exists client_portal_update_guard on public.%I', t);
    execute format('drop policy if exists client_portal_delete_guard on public.%I', t);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Access helpers
-- ---------------------------------------------------------------------------
create or replace function app.msg_is_external(p_role text) returns boolean
language sql immutable as $$
  select coalesce(p_role, '') in ('architect','consultant','supervisor','client')
$$;

-- Active person on the project (administrators belong to every project, as in app.is_member).
create or replace function app.msg_on_project(p_user uuid, p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles pr
    where pr.id = p_user and pr.is_active
      and (pr.role::text = 'admin' or exists (select 1 from public.project_members m where m.project_id = p_project and m.user_id = p_user))
  )
$$;

create or replace function app.msg_require_on_project(p_project uuid) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if p_project is null or not app.msg_on_project(auth.uid(), p_project) then
    raise exception 'You are not assigned to this project' using errcode = '42501';
  end if;
end $$;

create or replace function app.msg_enabled(p_user uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select messaging_enabled from public.msg_user_settings where user_id = p_user), true)
      or coalesce((select role::text = 'admin' from public.profiles where id = p_user), false)
$$;

-- Table and display expression of each record type that can be discussed or linked.
create or replace function app.msg_record_table(p_type text) returns text[]
language sql immutable as $$
  select case p_type
    when 'project_document'  then array['project_documents', $q$doc_no || ' — ' || title$q$]
    when 'rfi'               then array['rfis', $q$number || ' — ' || subject$q$]
    when 'submittal'         then array['submittals', $q$number || ' — ' || title$q$]
    when 'snag'              then array['snags', $q$number || ' — ' || title$q$]
    when 'inspection'        then array['inspections', 'number']
    when 'meeting'           then array['meetings', $q$number || ' — ' || title$q$]
    when 'risk'              then array['risks', $q$number || ' — ' || title$q$]
    when 'material_request'  then array['material_requests', 'number']
    when 'purchase_order'    then array['purchase_orders', 'number']
    when 'variation'         then array['variations', $q$number || ' — ' || title$q$]
    when 'form_submission'   then array['form_submissions', 'number']
    else null
  end
$$;

-- Can p_user see record (p_type, p_id) of p_project? Extend here when a new module wants discussions.
--   design_document → the design module's own rule: app.design_can_view(doc, user) when it exists, else
--                     app.design_document_visible(doc, user) (20261228000011_design.sql), else
--                     app.design_can_view(doc) for the caller; denied while the design module is absent.
--   other types     → active project member, not an external role, the row exists in the project, and for the
--                     caller the same rule as their attachments (app.attachment_visible); for someone else
--                     (mentions, notifications) the matching role rule.
create or replace function app.msg_record_visible_as(p_type text, p_id uuid, p_project uuid, p_user uuid) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare v_role text; v_tbl text[]; v_found boolean; v_ok boolean;
begin
  if p_type is null or p_id is null or p_user is null then return false; end if;
  if not app.msg_on_project(p_user, p_project) then return false; end if;
  select role::text into v_role from public.profiles where id = p_user;
  if p_type = 'design_document' then
    if to_regprocedure('app.design_can_view(uuid,uuid)') is not null then
      execute 'select app.design_can_view($1, $2)' into v_ok using p_id, p_user;
      return coalesce(v_ok, false);
    elsif to_regprocedure('app.design_document_visible(uuid,uuid)') is not null then
      execute 'select app.design_document_visible($1, $2) and exists (select 1 from public.design_documents where id = $1 and project_id = $3)'
        into v_ok using p_id, p_user, p_project;
      return coalesce(v_ok, false);
    elsif to_regprocedure('app.design_can_view(uuid)') is not null and p_user = auth.uid() then
      execute 'select app.design_can_view($1)' into v_ok using p_id;
      return coalesce(v_ok, false);
    end if;
    return false;
  end if;
  if app.msg_is_external(v_role) then return false; end if;
  v_tbl := app.msg_record_table(p_type);
  if v_tbl is null or to_regclass('public.' || v_tbl[1]) is null then return false; end if;
  execute format('select exists (select 1 from public.%I where id = $1 and project_id = $2)', v_tbl[1]) into v_found using p_id, p_project;
  if not v_found then return false; end if;
  if p_user = auth.uid() then return app.attachment_visible(p_type, p_project); end if;
  return v_role = 'admin' or case
    when p_type in ('purchase_order','variation') then
      v_role = any (coalesce((select price_roles::text[] from public.app_settings where id = 1), '{}'))
    when p_type = 'risk' then v_role in ('office_engineer','coordinator','manager')
    else true
  end;
end $$;

create or replace function app.msg_record_title(p_type text, p_id uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare v_tbl text[] := app.msg_record_table(p_type); v_title text;
begin
  if p_type = 'design_document' then
    if to_regprocedure('app.design_doc_title(uuid)') is not null then
      execute 'select app.design_doc_title($1)' into v_title using p_id;
    elsif to_regclass('public.design_documents') is not null then
      execute $q$select doc_no || ' — ' || title from public.design_documents where id = $1$q$ into v_title using p_id;
    end if;
    return coalesce(v_title, 'Design document');
  end if;
  if v_tbl is null or to_regclass('public.' || v_tbl[1]) is null then return null; end if;
  execute format('select %s from public.%I where id = $1', v_tbl[2], v_tbl[1]) into v_title using p_id;
  return v_title;
end $$;

-- The core rule: may p_user read conversation p_conv?
create or replace function app.msg_can_read_as(p_conv uuid, p_user uuid) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare c public.msg_conversations; v_role text; v_active boolean;
begin
  if p_conv is null or p_user is null then return false; end if;
  select * into c from public.msg_conversations where id = p_conv;
  if not found then return false; end if;
  select role::text, is_active into v_role, v_active from public.profiles where id = p_user;
  if not coalesce(v_active, false) or not app.msg_enabled(p_user) or not app.msg_on_project(p_user, c.project_id) then return false; end if;
  if c.kind = 'record' then return app.msg_record_visible_as(c.entity_type, c.entity_id, c.project_id, p_user); end if;
  if exists (select 1 from public.msg_members m where m.conversation_id = c.id and m.user_id = p_user) then return true; end if;
  if c.kind = 'channel' and c.open_internal and not app.msg_is_external(v_role) then return true; end if;
  -- the administrator (super admin) oversees channels, groups and letters, not other people's direct messages
  return v_role = 'admin' and c.kind <> 'direct';
end $$;

create or replace function app.msg_can_read(p_conv uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select app.msg_can_read_as(p_conv, auth.uid())
$$;

-- Manage = rename, archive, add / remove members, pin in channels.
create or replace function app.msg_can_manage(p_conv uuid) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare c public.msg_conversations; v_role text := app.my_role()::text;
begin
  select * into c from public.msg_conversations where id = p_conv;
  if not found or not app.msg_can_read(p_conv) then return false; end if;
  if v_role = 'admin' then return true; end if;
  if c.kind = 'channel' then return v_role in ('manager','coordinator') and app.is_member(c.project_id); end if;
  if c.kind = 'group' then
    return exists (select 1 from public.msg_members m where m.conversation_id = c.id and m.user_id = auth.uid() and m.member_role = 'owner');
  end if;
  if c.kind = 'letter' then return c.created_by = auth.uid() or (v_role in ('manager','coordinator') and app.is_member(c.project_id)); end if;
  return false;
end $$;

-- Display name for people who share a project with the caller (others: null).
create or replace function app.msg_person_name(p_user uuid) returns text
language sql stable security definer set search_path = public as $$
  select coalesce(nullif(pr.full_name, ''), pr.email, 'User')
  from public.profiles pr
  where pr.id = p_user and (
    p_user = auth.uid() or app.my_role()::text = 'admin' or pr.role::text = 'admin'
    or exists (select 1 from public.project_members a join public.project_members b on b.project_id = a.project_id
               where a.user_id = auth.uid() and b.user_id = p_user))
$$;

create or replace function app.msg_conv_title(p_conv uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare c public.msg_conversations; v_other uuid; v_names text;
begin
  select * into c from public.msg_conversations where id = p_conv;
  if not found then return null; end if;
  if c.kind = 'direct' then
    select m.user_id into v_other from public.msg_members m where m.conversation_id = c.id and m.user_id <> auth.uid() limit 1;
    if exists (select 1 from public.msg_members m where m.conversation_id = c.id and m.user_id = auth.uid()) then
      return coalesce(app.msg_person_name(v_other), 'Direct message');
    end if;
    select string_agg(coalesce(app.msg_person_name(m.user_id), 'User'), ' ↔ ' order by m.user_id) into v_names
      from public.msg_members m where m.conversation_id = c.id;
    return v_names;
  end if;
  if c.kind = 'record' then
    return coalesce(c.name, case when app.msg_record_visible_as(c.entity_type, c.entity_id, c.project_id, auth.uid())
                                 then app.msg_record_title(c.entity_type, c.entity_id) end, 'Discussion');
  end if;
  if c.kind = 'letter' then
    return coalesce((select l.number || ' — ' || l.subject from public.msg_letters l where l.conversation_id = c.id order by l.created_at limit 1), c.name);
  end if;
  return c.name;
end $$;

do $$
declare f text;
begin
  foreach f in array array['app.msg_on_project(uuid,uuid)','app.msg_require_on_project(uuid)','app.msg_enabled(uuid)','app.msg_record_visible_as(text,uuid,uuid,uuid)',
      'app.msg_record_title(text,uuid)','app.msg_can_read_as(uuid,uuid)','app.msg_can_read(uuid)','app.msg_can_manage(uuid)',
      'app.msg_person_name(uuid)','app.msg_conv_title(uuid)'] loop
    execute format('revoke execute on function %s from public', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Read policies (writes only through the RPCs)
-- ---------------------------------------------------------------------------
drop policy if exists conv_read on public.msg_conversations;
create policy conv_read on public.msg_conversations for select to authenticated using (app.msg_can_read(id));
drop policy if exists member_read on public.msg_members;
create policy member_read on public.msg_members for select to authenticated using (app.msg_can_read(conversation_id));
drop policy if exists message_read on public.msg_messages;
create policy message_read on public.msg_messages for select to authenticated using (app.msg_can_read(conversation_id));
drop policy if exists edit_read on public.msg_message_edits;
create policy edit_read on public.msg_message_edits for select to authenticated
  using (app.my_role()::text = 'admin' or exists (select 1 from public.msg_messages m where m.id = message_id and m.author_id = auth.uid()));
drop policy if exists read_own on public.msg_reads;
create policy read_own on public.msg_reads for select to authenticated using (user_id = auth.uid());
drop policy if exists letter_read on public.msg_letters;
create policy letter_read on public.msg_letters for select to authenticated using (app.msg_can_read(conversation_id));
drop policy if exists own_or_admin on public.msg_user_settings;
create policy own_or_admin on public.msg_user_settings for select to authenticated using (user_id = auth.uid() or app.my_role()::text = 'admin');
drop policy if exists settings_read on public.msg_settings;
create policy settings_read on public.msg_settings for select to authenticated using (app.is_active_user());

-- ---------------------------------------------------------------------------
-- Attachments on messages: same audience as the conversation; only the author attaches.
-- Storage name = <project>/message/<attachment id>.<ext>
-- ---------------------------------------------------------------------------
create or replace function app.msg_attachment_ok(p_entity_type text, p_entity uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select case when p_entity_type = 'message'
    then exists (select 1 from public.msg_messages m where m.id = p_entity and app.msg_can_read(m.conversation_id))
    else true end
$$;
create or replace function app.msg_attachment_insert_ok(p_entity_type text, p_entity uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select case when p_entity_type = 'message'
    then exists (select 1 from public.msg_messages m join public.msg_conversations c on c.id = m.conversation_id
                 where m.id = p_entity and m.author_id = auth.uid() and m.deleted_at is null and c.archived_at is null
                   and app.msg_can_read(m.conversation_id))
    else true end
$$;
create or replace function app.msg_storage_ok(p_name text, p_insert boolean) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare f text[] := storage.foldername(p_name); v_project uuid;
begin
  if coalesce(f[2], '') <> 'message' then return true; end if;
  begin v_project := f[1]::uuid; exception when others then return false; end;
  if p_insert then return app.msg_on_project(auth.uid(), v_project) and app.msg_enabled(auth.uid()); end if;
  return exists (select 1 from public.attachments a join public.msg_messages m on m.id = a.entity_id
                 where a.storage_path = p_name and a.entity_type = 'message' and app.msg_can_read(m.conversation_id));
end $$;
do $$
declare f text;
begin
  foreach f in array array['app.msg_attachment_ok(text,uuid)','app.msg_attachment_insert_ok(text,uuid)','app.msg_storage_ok(text,boolean)'] loop
    execute format('revoke execute on function %s from public', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

-- The shared visibility functions (redefined by several modules) get a 'message' branch: message files are open to
-- every participant of the project at this level — external accounts too — and the restrictive policies below
-- narrow them to the conversation. The current definition is kept as *_core and wrapped, so a module that
-- redefines the shared function later keeps its logic: re-running this migration wraps the newest version.
do $$
declare v_def text;
begin
  select pg_get_functiondef('app.attachment_visible(text,uuid)'::regprocedure) into v_def;
  if position('msg_on_project' in v_def) = 0 then
    execute replace(v_def, 'FUNCTION app.attachment_visible(', 'FUNCTION app.attachment_visible_core(');
  end if;
  select pg_get_functiondef('app.storage_path_visible(text)'::regprocedure) into v_def;
  if position('msg_storage_ok' in v_def) = 0 then
    execute replace(v_def, 'FUNCTION app.storage_path_visible(', 'FUNCTION app.storage_path_visible_core(');
  end if;
end $$;
revoke execute on function app.attachment_visible_core(text, uuid) from public;
grant execute on function app.attachment_visible_core(text, uuid) to authenticated;
revoke execute on function app.storage_path_visible_core(text) from public;
grant execute on function app.storage_path_visible_core(text) to authenticated;

create or replace function app.attachment_visible(p_entity_type text, p_project uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select case when p_entity_type = 'message' then app.msg_on_project(auth.uid(), p_project)   -- msg_on_project: messages branch
              else app.attachment_visible_core(p_entity_type, p_project) end
$$;
create or replace function app.storage_path_visible(p_name text) returns boolean
language plpgsql stable security definer set search_path = public as $$
begin
  if coalesce((storage.foldername(p_name))[2], '') = 'message' then
    -- msg_storage_ok: an existing file follows its conversation; a new upload needs messaging on this project
    return app.msg_storage_ok(p_name, not exists (select 1 from public.attachments a where a.storage_path = p_name));
  end if;
  return app.storage_path_visible_core(p_name);
end $$;

drop policy if exists msg_attach_read_any on public.attachments;
create policy msg_attach_read_any on public.attachments for select to authenticated
  using (entity_type = 'message' and app.msg_attachment_ok(entity_type, entity_id));
drop policy if exists msg_attach_insert_any on public.attachments;
create policy msg_attach_insert_any on public.attachments for insert to authenticated
  with check (entity_type = 'message' and app.msg_attachment_insert_ok(entity_type, entity_id));
drop policy if exists msg_attach_read on public.attachments;
create policy msg_attach_read on public.attachments as restrictive for select to authenticated
  using (app.msg_attachment_ok(entity_type, entity_id));
drop policy if exists msg_attach_insert on public.attachments;
create policy msg_attach_insert on public.attachments as restrictive for insert to authenticated
  with check (app.msg_attachment_insert_ok(entity_type, entity_id));
drop policy if exists msg_objects_read on storage.objects;
create policy msg_objects_read on storage.objects as restrictive for select to authenticated
  using (bucket_id <> 'attachments' or app.msg_storage_ok(name, false));
drop policy if exists msg_objects_insert on storage.objects;
create policy msg_objects_insert on storage.objects as restrictive for insert to authenticated
  with check (bucket_id <> 'attachments' or app.msg_storage_ok(name, true));

-- ---------------------------------------------------------------------------
-- Default "General" channel for every project (existing and new)
-- ---------------------------------------------------------------------------
create or replace function app.msg_ensure_general(p_project uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  select id into v_id from public.msg_conversations where project_id = p_project and is_default;
  if v_id is null then
    v_id := gen_random_uuid();
    insert into public.msg_conversations (id, project_id, kind, name, topic, open_internal, is_default, created_by)
    values (v_id, p_project, 'channel', 'General', 'Everyone on the project team', true, true, auth.uid())
    on conflict do nothing;
    select id into v_id from public.msg_conversations where project_id = p_project and is_default;
  end if;
  return v_id;
end $$;
revoke execute on function app.msg_ensure_general(uuid) from public;

create or replace function app.msg_project_created() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform app.msg_ensure_general(new.id);
  return new;
end $$;
drop trigger if exists msg_general_channel on public.projects;
create trigger msg_general_channel after insert on public.projects for each row execute function app.msg_project_created();

select app.msg_ensure_general(p.id) from public.projects p
where not exists (select 1 from public.msg_conversations c where c.project_id = p.id and c.is_default);

-- ---------------------------------------------------------------------------
-- Internal helpers for the RPCs
-- ---------------------------------------------------------------------------
create or replace function app.msg_require_enabled() returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if not app.is_active_user() then raise exception 'Account is inactive' using errcode = '42501'; end if;
  if not app.msg_enabled(auth.uid()) then
    raise exception 'Messaging is switched off for your account — ask the administrator' using errcode = '42501';
  end if;
end $$;

create or replace function app.msg_require_read(p_conv uuid) returns public.msg_conversations
language plpgsql stable security definer set search_path = public as $$
declare c public.msg_conversations;
begin
  perform app.msg_require_enabled();
  select * into c from public.msg_conversations where id = p_conv;
  if not found or not app.msg_can_read(p_conv) then raise exception 'Conversation not found' using errcode = '42501'; end if;
  return c;
end $$;

-- Notify p_user about a message unless they already have an unread notification for that conversation.
create or replace function app.msg_notify(p_user uuid, c public.msg_conversations, p_title text, p_body text, p_critical boolean default false)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_user is null or p_user = auth.uid() or not app.msg_can_read_as(c.id, p_user) then return; end if;
  if exists (select 1 from public.notifications n where n.user_id = p_user and n.entity_type = 'conversation'
             and n.entity_id = c.id and n.read_at is null) then return; end if;
  perform app.notify_user(p_user, c.project_id, p_title, p_body, 'conversation', c.id, p_critical);
end $$;
do $$
declare f text;
begin
  foreach f in array array['app.msg_require_enabled()','app.msg_require_read(uuid)',
      'app.msg_notify(uuid,public.msg_conversations,text,text,boolean)'] loop
    execute format('revoke execute on function %s from public', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

-- Validate a list of user ids: active people on the project, messaging on; returns the de-duplicated list.
create or replace function app.msg_check_people(p_project uuid, p_ids jsonb) returns uuid[]
language plpgsql stable security definer set search_path = public as $$
declare v uuid; out uuid[] := '{}';
begin
  if p_ids is null or jsonb_typeof(p_ids) = 'null' then return out; end if;
  if jsonb_typeof(p_ids) <> 'array' then raise exception 'People must be a list'; end if;
  for v in select distinct x::uuid from jsonb_array_elements_text(p_ids) x loop
    if not app.msg_on_project(v, p_project) then raise exception 'Everyone added must be on this project' using errcode = '42501'; end if;
    if not app.msg_enabled(v) then raise exception '% cannot receive messages (messaging switched off)', coalesce(app.msg_person_name(v), 'A person'); end if;
    out := out || v;
  end loop;
  return out;
end $$;
revoke execute on function app.msg_check_people(uuid, jsonb) from public;

-- Links: [{entity_type, entity_id}] — only the reference is stored; readers resolve it with their own access.
create or replace function app.msg_check_links(p_links jsonb) returns jsonb
language plpgsql immutable as $$
declare l jsonb; out jsonb := '[]'::jsonb;
begin
  if p_links is null or jsonb_typeof(p_links) = 'null' then return out; end if;
  if jsonb_typeof(p_links) <> 'array' or jsonb_array_length(p_links) > 10 then raise exception 'Up to 10 linked records per message'; end if;
  for l in select * from jsonb_array_elements(p_links) loop
    if coalesce(l ->> 'entity_type', '') !~ '^[a-z_]{2,40}$' then raise exception 'Invalid linked record type'; end if;
    perform (l ->> 'entity_id')::uuid;
    out := out || jsonb_build_array(jsonb_build_object('entity_type', l ->> 'entity_type', 'entity_id', l ->> 'entity_id'));
  end loop;
  return out;
end $$;

-- ---------------------------------------------------------------------------
-- msg_ensure_project {project_id} → {general_id}: makes sure the General channel exists.
-- ---------------------------------------------------------------------------
create or replace function public.msg_ensure_project(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid;
begin
  perform app.msg_require_on_project(v_project);
  return jsonb_build_object('general_id', app.msg_ensure_general(v_project));
end $$;

-- ---------------------------------------------------------------------------
-- msg_create_conversation {id, project_id, kind: channel | group, name, topic?, open_internal?, member_ids?}
-- Channels: admin, manager, coordinator. Groups: anyone on the project (they become the owner).
-- ---------------------------------------------------------------------------
create or replace function public.msg_create_conversation(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid;
  v_kind text := p ->> 'kind'; v_name text := nullif(trim(p ->> 'name'), ''); v_members uuid[]; v_role text := app.my_role()::text; u uuid;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.msg_require_enabled();
  perform app.msg_require_on_project(v_project);
  if v_id is null then raise exception 'Missing id'; end if;
  if v_kind not in ('channel','group') then raise exception 'Choose a channel or a group'; end if;
  if v_name is null or length(v_name) > 80 then raise exception 'Give it a name (up to 80 characters)'; end if;
  if v_kind = 'channel' and v_role not in ('admin','manager','coordinator') then
    raise exception 'Only the administrator, a manager or a coordinator can create channels' using errcode = '42501';
  end if;
  if v_kind = 'channel' and exists (select 1 from public.msg_conversations where project_id = v_project and kind = 'channel'
                                     and archived_at is null and lower(name) = lower(v_name)) then
    raise exception 'A channel called "%" already exists', v_name;
  end if;
  v_members := app.msg_check_people(v_project, p -> 'member_ids');
  if v_kind = 'group' and cardinality(array_remove(v_members, auth.uid())) = 0 then raise exception 'Add at least one other person to the group'; end if;
  insert into public.msg_conversations (id, project_id, kind, name, topic, open_internal, created_by)
  values (v_id, v_project, v_kind, v_name, nullif(trim(p ->> 'topic'), ''),
          v_kind = 'channel' and coalesce((p ->> 'open_internal')::boolean, true), auth.uid());
  insert into public.msg_members (conversation_id, user_id, member_role, added_by)
  values (v_id, auth.uid(), 'owner', auth.uid()) on conflict do nothing;
  foreach u in array v_members loop
    insert into public.msg_members (conversation_id, user_id, added_by) values (v_id, u, auth.uid()) on conflict do nothing;
  end loop;
  return app.op_done(p, 'msg_create_conversation', jsonb_build_object('ok', true, 'id', v_id));
end $$;

-- msg_open_direct {project_id, user_id} → {id}: the 1-to-1 conversation with someone on the same project.
create or replace function public.msg_open_direct(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; v_other uuid := (p ->> 'user_id')::uuid; v_key text; v_id uuid;
begin
  perform app.msg_require_enabled();
  perform app.msg_require_on_project(v_project);
  if v_other is null or v_other = auth.uid() then raise exception 'Choose another person'; end if;
  if not app.msg_on_project(v_other, v_project) then raise exception 'That person is not on this project' using errcode = '42501'; end if;
  if not app.msg_enabled(v_other) then raise exception 'Messaging is switched off for that person'; end if;
  v_key := least(auth.uid()::text, v_other::text) || ':' || greatest(auth.uid()::text, v_other::text);
  select id into v_id from public.msg_conversations where project_id = v_project and dm_key = v_key;
  if v_id is null then
    v_id := gen_random_uuid();
    insert into public.msg_conversations (id, project_id, kind, dm_key, created_by) values (v_id, v_project, 'direct', v_key, auth.uid())
    on conflict do nothing;
    select id into v_id from public.msg_conversations where project_id = v_project and dm_key = v_key;
    insert into public.msg_members (conversation_id, user_id, added_by) values (v_id, auth.uid(), auth.uid()), (v_id, v_other, auth.uid())
    on conflict do nothing;
  end if;
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

-- msg_open_record {project_id, entity_type, entity_id} → {id}: the discussion of a record (the "Discuss" button).
create or replace function public.msg_open_record(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; v_type text := p ->> 'entity_type'; v_ent uuid := (p ->> 'entity_id')::uuid; v_id uuid;
begin
  perform app.msg_require_enabled();
  perform app.msg_require_on_project(v_project);
  if not app.msg_record_visible_as(v_type, v_ent, v_project, auth.uid()) then
    raise exception 'Record not found or not open to you' using errcode = '42501';
  end if;
  select id into v_id from public.msg_conversations where project_id = v_project and kind = 'record' and entity_type = v_type and entity_id = v_ent;
  if v_id is null then
    v_id := gen_random_uuid();
    insert into public.msg_conversations (id, project_id, kind, entity_type, entity_id, created_by)
    values (v_id, v_project, 'record', v_type, v_ent, auth.uid()) on conflict do nothing;
    select id into v_id from public.msg_conversations where project_id = v_project and kind = 'record' and entity_type = v_type and entity_id = v_ent;
  end if;
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

-- msg_update_conversation {conversation_id, name?, topic?, open_internal?, archived?}
create or replace function public.msg_update_conversation(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.msg_conversations := app.msg_require_read((p ->> 'conversation_id')::uuid); v_name text := nullif(trim(p ->> 'name'), '');
begin
  if not app.msg_can_manage(c.id) then raise exception 'You cannot change this conversation' using errcode = '42501'; end if;
  if c.kind not in ('channel','group') and (p ? 'name' or p ? 'open_internal') then raise exception 'Only channels and groups can be renamed'; end if;
  if (p ? 'archived') and (p ->> 'archived')::boolean and c.is_default then raise exception 'The General channel cannot be archived'; end if;
  if v_name is not null and c.kind = 'channel' and exists (select 1 from public.msg_conversations where project_id = c.project_id and kind = 'channel'
       and archived_at is null and lower(name) = lower(v_name) and id <> c.id) then
    raise exception 'A channel called "%" already exists', v_name;
  end if;
  update public.msg_conversations set
    name = case when p ? 'name' then coalesce(v_name, name) else name end,
    topic = case when p ? 'topic' then nullif(trim(p ->> 'topic'), '') else topic end,
    open_internal = case when p ? 'open_internal' and kind = 'channel' then (p ->> 'open_internal')::boolean else open_internal end,
    archived_at = case when p ? 'archived' then case when (p ->> 'archived')::boolean then coalesce(archived_at, now()) end else archived_at end,
    archived_by = case when p ? 'archived' then case when (p ->> 'archived')::boolean then auth.uid() end else archived_by end
  where id = c.id;
  return jsonb_build_object('ok', true, 'id', c.id);
end $$;

-- msg_set_members {conversation_id, add?: [user], remove?: [user]} — managers; anyone may remove themselves (leave).
create or replace function public.msg_set_members(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.msg_conversations := app.msg_require_read((p ->> 'conversation_id')::uuid); v_add uuid[]; u uuid; v_manage boolean;
begin
  if c.kind not in ('channel','group','letter') then raise exception 'People cannot be added to this conversation'; end if;
  v_manage := app.msg_can_manage(c.id);
  v_add := app.msg_check_people(c.project_id, p -> 'add');
  if cardinality(v_add) > 0 and not v_manage then raise exception 'Only the owner or a manager can add people' using errcode = '42501'; end if;
  if cardinality(v_add) > 0 and c.archived_at is not null then raise exception 'This conversation is archived'; end if;
  foreach u in array v_add loop
    insert into public.msg_members (conversation_id, user_id, added_by) values (c.id, u, auth.uid()) on conflict do nothing;
  end loop;
  for u in select distinct x::uuid from jsonb_array_elements_text(coalesce(p -> 'remove', '[]'::jsonb)) x loop
    if u <> auth.uid() and not v_manage then raise exception 'Only the owner or a manager can remove people' using errcode = '42501'; end if;
    delete from public.msg_members where conversation_id = c.id and user_id = u;
  end loop;
  if c.kind = 'group' and not exists (select 1 from public.msg_members where conversation_id = c.id and member_role = 'owner')
     and exists (select 1 from public.msg_members where conversation_id = c.id) then
    update public.msg_members set member_role = 'owner'
    where conversation_id = c.id and user_id = (select user_id from public.msg_members where conversation_id = c.id order by added_at limit 1);
  end if;
  return jsonb_build_object('ok', true, 'members', (select count(*) from public.msg_members where conversation_id = c.id));
end $$;

-- ---------------------------------------------------------------------------
-- msg_send {id, conversation_id, body, parent_id?, mentions?: [user], links?: [{entity_type, entity_id}]}
-- ---------------------------------------------------------------------------
create or replace function app.msg_insert(c public.msg_conversations, p_id uuid, p_body text, p_parent uuid,
  p_mentions jsonb, p_links jsonb, p_kind text) returns public.msg_messages
language plpgsql security definer set search_path = public as $$
declare
  m public.msg_messages; v_parent public.msg_messages; v_mentions uuid[] := '{}'; u uuid; v_author text := coalesce(app.msg_person_name(auth.uid()), 'Someone');
  v_title text := coalesce(app.msg_conv_title(c.id), 'a conversation'); v_snip text; v_letter public.msg_letters;
begin
  if c.archived_at is not null then raise exception 'This conversation is archived'; end if;
  if p_id is null then raise exception 'Missing id'; end if;
  p_body := trim(coalesce(p_body, ''));
  if p_body = '' then raise exception 'Write a message'; end if;
  if length(p_body) > 8000 then raise exception 'A message can be up to 8000 characters'; end if;
  if p_parent is not null then
    select * into v_parent from public.msg_messages where id = p_parent;
    if not found or v_parent.conversation_id <> c.id then raise exception 'Reply to a message in this conversation'; end if;
    if v_parent.parent_id is not null then p_parent := v_parent.parent_id; end if;   -- one level of threads
  end if;
  if p_mentions is not null and jsonb_typeof(p_mentions) = 'array' then
    for u in select distinct x::uuid from jsonb_array_elements_text(p_mentions) x loop
      if u <> auth.uid() and app.msg_can_read_as(c.id, u) then v_mentions := v_mentions || u; end if;   -- others are ignored
    end loop;
  end if;
  insert into public.msg_messages (id, conversation_id, project_id, author_id, parent_id, kind, body, mentions, links)
  values (p_id, c.id, c.project_id, auth.uid(), p_parent, p_kind, p_body, v_mentions, app.msg_check_links(p_links))
  returning * into m;
  if p_parent is not null then update public.msg_messages set reply_count = reply_count + 1 where id = p_parent; end if;
  update public.msg_conversations set last_message_at = m.created_at where id = c.id;
  insert into public.msg_reads (conversation_id, user_id, last_read_at) values (c.id, auth.uid(), m.created_at)
  on conflict (conversation_id, user_id) do update set last_read_at = greatest(public.msg_reads.last_read_at, excluded.last_read_at);
  -- a recipient answering a letter marks it replied
  if c.kind = 'letter' then
    select * into v_letter from public.msg_letters where conversation_id = c.id order by created_at limit 1;
    if found and v_letter.status = 'open' and p_kind <> 'letter' and auth.uid() = any (v_letter.to_users) then
      update public.msg_letters set status = 'replied', replied_at = now(), replied_by = auth.uid() where message_id = v_letter.message_id;
    end if;
  end if;
  -- notifications: mentions; direct / group / letter / record participants; the thread starter
  v_snip := left(regexp_replace(p_body, '\s+', ' ', 'g'), 140);
  foreach u in array v_mentions loop
    perform app.msg_notify(u, c, v_author || ' mentioned you in ' || v_title, v_snip);
  end loop;
  if p_kind = 'letter' then
    null;   -- msg_send_letter notifies the to / cc recipients itself
  elsif c.kind in ('direct','group','letter') then
    for u in select user_id from public.msg_members where conversation_id = c.id and not (user_id = any (v_mentions)) loop
      perform app.msg_notify(u, c, case when c.kind = 'direct' then 'Message from ' || v_author else v_author || ' in ' || v_title end, v_snip);
    end loop;
  elsif c.kind = 'record' then
    for u in select distinct author_id from public.msg_messages where conversation_id = c.id and not (author_id = any (v_mentions)) loop
      perform app.msg_notify(u, c, v_author || ' in ' || v_title, v_snip);
    end loop;
  end if;
  if p_parent is not null then
    perform app.msg_notify((select author_id from public.msg_messages where id = p_parent), c, v_author || ' replied in ' || v_title, v_snip);
  end if;
  return m;
end $$;
revoke execute on function app.msg_insert(public.msg_conversations, uuid, text, uuid, jsonb, jsonb, text) from public;

create or replace function public.msg_send(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); c public.msg_conversations; m public.msg_messages;
begin
  if v_seen is not null then return v_seen; end if;
  c := app.msg_require_read((p ->> 'conversation_id')::uuid);
  if exists (select 1 from public.msg_messages where id = (p ->> 'id')::uuid) then
    raise exception 'This message was already sent';
  end if;
  m := app.msg_insert(c, (p ->> 'id')::uuid, p ->> 'body', nullif(p ->> 'parent_id', '')::uuid, p -> 'mentions', p -> 'links', 'text');
  return app.op_done(p, 'msg_send', jsonb_build_object('ok', true, 'id', m.id, 'created_at', m.created_at, 'parent_id', m.parent_id));
end $$;

-- msg_edit {message_id, body}: the author, within the edit window; the old text is kept.
create or replace function public.msg_edit(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare m public.msg_messages; v_body text := trim(coalesce(p ->> 'body', '')); v_win int := (select edit_window_minutes from public.msg_settings where id = 1);
begin
  select * into m from public.msg_messages where id = (p ->> 'message_id')::uuid for update;
  if not found then raise exception 'Message not found'; end if;
  perform app.msg_require_read(m.conversation_id);
  if m.author_id <> auth.uid() then raise exception 'You can only edit your own messages' using errcode = '42501'; end if;
  if m.deleted_at is not null then raise exception 'This message was deleted'; end if;
  if m.kind = 'letter' then raise exception 'A sent letter cannot be changed — send a follow-up'; end if;
  if m.created_at < now() - make_interval(mins => v_win) then raise exception 'Messages can be edited for % minutes after sending', v_win; end if;
  if v_body = '' then raise exception 'Write a message'; end if;
  if length(v_body) > 8000 then raise exception 'A message can be up to 8000 characters'; end if;
  if v_body = m.body then return jsonb_build_object('ok', true, 'id', m.id); end if;
  insert into public.msg_message_edits (message_id, action, old_body, edited_by) values (m.id, 'edit', m.body, auth.uid());
  update public.msg_messages set body = v_body, edited_at = now() where id = m.id;
  return jsonb_build_object('ok', true, 'id', m.id);
end $$;

-- msg_delete {message_id}: the author within the edit window, or the administrator at any time (moderation).
create or replace function public.msg_delete(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare m public.msg_messages; v_win int := (select edit_window_minutes from public.msg_settings where id = 1); v_admin boolean := app.my_role()::text = 'admin';
begin
  select * into m from public.msg_messages where id = (p ->> 'message_id')::uuid for update;
  if not found then raise exception 'Message not found'; end if;
  perform app.msg_require_read(m.conversation_id);
  if m.deleted_at is not null then return jsonb_build_object('ok', true, 'id', m.id); end if;
  if not v_admin then
    if m.author_id <> auth.uid() then raise exception 'You can only delete your own messages' using errcode = '42501'; end if;
    if m.kind = 'letter' then raise exception 'A sent letter cannot be deleted — close it instead'; end if;
    if m.created_at < now() - make_interval(mins => v_win) then raise exception 'Messages can be deleted for % minutes after sending', v_win; end if;
  end if;
  insert into public.msg_message_edits (message_id, action, old_body, edited_by)
  values (m.id, case when m.author_id = auth.uid() then 'delete' else 'moderate' end, m.body, auth.uid());
  update public.msg_messages set body = '', mentions = '{}', links = '[]'::jsonb, deleted_at = now(), deleted_by = auth.uid(),
    pinned_at = null, pinned_by = null where id = m.id;
  update public.attachments set deleted_at = now() where entity_type = 'message' and entity_id = m.id and deleted_at is null;
  return jsonb_build_object('ok', true, 'id', m.id);
end $$;

-- msg_pin {message_id, pinned}: managers of a channel / letter; any participant of a group, direct or record discussion.
create or replace function public.msg_pin(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare m public.msg_messages; c public.msg_conversations; v_pin boolean := coalesce((p ->> 'pinned')::boolean, true);
begin
  select * into m from public.msg_messages where id = (p ->> 'message_id')::uuid for update;
  if not found then raise exception 'Message not found'; end if;
  c := app.msg_require_read(m.conversation_id);
  if c.kind in ('channel','letter') and not app.msg_can_manage(c.id) then raise exception 'Only a manager of this conversation can pin' using errcode = '42501'; end if;
  if m.deleted_at is not null then raise exception 'This message was deleted'; end if;
  if v_pin and (select count(*) from public.msg_messages where conversation_id = c.id and pinned_at is not null) >= 20 then
    raise exception 'Up to 20 pinned messages — unpin one first';
  end if;
  update public.msg_messages set pinned_at = case when v_pin then coalesce(pinned_at, now()) end, pinned_by = case when v_pin then auth.uid() end where id = m.id;
  return jsonb_build_object('ok', true, 'id', m.id, 'pinned', v_pin);
end $$;

-- msg_mark_read {conversation_id, at?}
create or replace function public.msg_mark_read(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.msg_conversations := app.msg_require_read((p ->> 'conversation_id')::uuid);
  v_at timestamptz := least(coalesce(nullif(p ->> 'at', '')::timestamptz, now()), now());
begin
  insert into public.msg_reads (conversation_id, user_id, last_read_at) values (c.id, auth.uid(), v_at)
  on conflict (conversation_id, user_id) do update set last_read_at = greatest(public.msg_reads.last_read_at, excluded.last_read_at);
  update public.notifications set read_at = now() where user_id = auth.uid() and entity_type = 'conversation' and entity_id = c.id and read_at is null;
  return jsonb_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------------------
-- Formal letters
-- msg_send_letter {id, project_id, subject, body, to: [user], cc?: [user], reply_by?, links?}
-- Creates a letter conversation (sender + to + cc), the numbered letter and its text as the first message.
-- External consultants / architects may send letters too (correspondence goes both ways).
-- ---------------------------------------------------------------------------
create or replace function public.msg_send_letter(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := (p ->> 'id')::uuid; v_project uuid := (p ->> 'project_id')::uuid;
  v_subject text := trim(coalesce(p ->> 'subject', '')); v_to uuid[]; v_cc uuid[]; v_conv uuid := gen_random_uuid();
  c public.msg_conversations; v_no text; v_reply date := nullif(p ->> 'reply_by', '')::date; u uuid; m public.msg_messages;
begin
  if v_seen is not null then return v_seen; end if;
  perform app.msg_require_enabled();
  perform app.msg_require_on_project(v_project);
  if v_id is null then raise exception 'Missing id'; end if;
  if length(v_subject) < 3 or length(v_subject) > 200 then raise exception 'Give the letter a subject (3–200 characters)'; end if;
  v_to := array_remove(app.msg_check_people(v_project, p -> 'to'), auth.uid());
  v_cc := array(select x from unnest(app.msg_check_people(v_project, p -> 'cc')) x where x <> auth.uid() and not (x = any (v_to)));
  if cardinality(v_to) = 0 then raise exception 'Address the letter to at least one person'; end if;
  if v_reply is not null and v_reply < app.local_date(now()) then raise exception 'The reply date cannot be in the past'; end if;
  v_no := app.site_doc_no(v_project, 'LTR', 'msg_letters', null);
  insert into public.msg_conversations (id, project_id, kind, name, created_by)
  values (v_conv, v_project, 'letter', left(v_no || ' — ' || v_subject, 80), auth.uid())
  returning * into c;
  insert into public.msg_members (conversation_id, user_id, member_role, added_by) values (v_conv, auth.uid(), 'owner', auth.uid());
  foreach u in array v_to || v_cc loop
    insert into public.msg_members (conversation_id, user_id, added_by) values (v_conv, u, auth.uid()) on conflict do nothing;
  end loop;
  -- the letter text goes through the common path (no mentions in letters; recipients are notified below)
  m := app.msg_insert(c, v_id, p ->> 'body', null, null, p -> 'links', 'letter');
  insert into public.msg_letters (message_id, conversation_id, project_id, number, subject, to_users, cc_users, reply_by, created_by)
  values (v_id, v_conv, v_project, v_no, v_subject, v_to, v_cc, v_reply, auth.uid());
  -- letters always notify their recipients (a fresh notification per letter)
  foreach u in array v_to loop
    perform app.notify_user(u, v_project, 'Letter ' || v_no || ': ' || v_subject,
      case when v_reply is not null then 'Reply requested by ' || to_char(v_reply, 'DD Mon YYYY') else 'For your attention' end, 'conversation', v_conv);
  end loop;
  foreach u in array v_cc loop
    perform app.notify_user(u, v_project, 'Copy of letter ' || v_no || ': ' || v_subject, 'For information', 'conversation', v_conv);
  end loop;
  return app.op_done(p, 'msg_send_letter', jsonb_build_object('ok', true, 'id', v_id, 'conversation_id', v_conv, 'number', v_no));
end $$;

-- msg_letter_action {message_id, action: close | reopen}: the sender, a manager / coordinator, or the administrator.
create or replace function public.msg_letter_action(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare l public.msg_letters; a text := p ->> 'action';
begin
  select * into l from public.msg_letters where message_id = (p ->> 'message_id')::uuid for update;
  if not found then raise exception 'Letter not found'; end if;
  perform app.msg_require_read(l.conversation_id);
  if not app.msg_can_manage(l.conversation_id) then raise exception 'Only the sender or a manager can close a letter' using errcode = '42501'; end if;
  if a = 'close' then
    update public.msg_letters set status = 'closed', closed_at = now(), closed_by = auth.uid() where message_id = l.message_id;
  elsif a = 'reopen' then
    update public.msg_letters set status = case when replied_at is not null then 'replied' else 'open' end, closed_at = null, closed_by = null
    where message_id = l.message_id;
  else
    raise exception 'Unknown action %', a;
  end if;
  return jsonb_build_object('ok', true, 'status', (select status from public.msg_letters where message_id = l.message_id));
end $$;

-- ---------------------------------------------------------------------------
-- Reading helpers
-- ---------------------------------------------------------------------------
-- msg_people {project_id} → people on the project you can message / mention (id, name, role, messaging_enabled).
create or replace function public.msg_people(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid;
begin
  perform app.msg_require_on_project(v_project);
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', pr.id, 'name', coalesce(nullif(pr.full_name, ''), pr.email, 'User'), 'role', pr.role,
                                        'messaging_enabled', app.msg_enabled(pr.id)) order by coalesce(nullif(pr.full_name, ''), pr.email))
    from public.profiles pr
    where pr.is_active and (pr.role::text = 'admin' or exists (select 1 from public.project_members m where m.project_id = v_project and m.user_id = pr.id))
  ), '[]'::jsonb);
end $$;

-- msg_link_preview {links: [{entity_type, entity_id}], project_id} → [{entity_type, entity_id, visible, title}]
-- Each link is resolved with the READER's access: no access → visible false and no title.
create or replace function public.msg_link_preview(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; l jsonb; out jsonb := '[]'::jsonb; v_ok boolean; v_id uuid;
begin
  perform app.msg_require_on_project(v_project);
  for l in select * from jsonb_array_elements(coalesce(p -> 'links', '[]'::jsonb)) limit 100 loop
    begin v_id := (l ->> 'entity_id')::uuid; exception when others then v_id := null; end;
    v_ok := v_id is not null and app.msg_record_visible_as(l ->> 'entity_type', v_id, v_project, auth.uid());
    out := out || jsonb_build_array(jsonb_build_object('entity_type', l ->> 'entity_type', 'entity_id', l ->> 'entity_id', 'visible', v_ok,
      'title', case when v_ok then app.msg_record_title(l ->> 'entity_type', v_id) end));
  end loop;
  return out;
end $$;

-- msg_search {project_id, q, conversation_id?} → up to 50 messages from conversations you can read.
create or replace function public.msg_search(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; v_q text := trim(coalesce(p ->> 'q', '')); v_conv uuid := nullif(p ->> 'conversation_id', '')::uuid;
begin
  perform app.msg_require_enabled();
  perform app.msg_require_on_project(v_project);
  if length(v_q) < 2 then raise exception 'Type at least 2 characters to search'; end if;
  return coalesce((
    select jsonb_agg(r order by r.created_at desc) from (
      select m.id, m.conversation_id, m.parent_id, m.author_id, app.msg_person_name(m.author_id) as author_name, left(m.body, 300) as body,
             m.created_at, app.msg_conv_title(m.conversation_id) as conversation_title
      from public.msg_messages m
      where m.project_id = v_project and m.deleted_at is null and (v_conv is null or m.conversation_id = v_conv)
        and m.body ilike '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%'
        and app.msg_can_read(m.conversation_id)
      order by m.created_at desc limit 50) r
  ), '[]'::jsonb);
end $$;

-- msg_conversation_detail {conversation_id} → members (name, role), letter, permissions.
create or replace function public.msg_conversation_detail(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.msg_conversations := app.msg_require_read((p ->> 'conversation_id')::uuid);
begin
  return jsonb_build_object(
    'id', c.id, 'kind', c.kind, 'title', app.msg_conv_title(c.id), 'topic', c.topic, 'open_internal', c.open_internal, 'is_default', c.is_default,
    'archived_at', c.archived_at, 'entity_type', c.entity_type, 'entity_id', c.entity_id,
    'can_manage', app.msg_can_manage(c.id), 'can_post', c.archived_at is null,
    'members', coalesce((select jsonb_agg(jsonb_build_object('id', m.user_id, 'name', app.msg_person_name(m.user_id), 'member_role', m.member_role,
                          'role', (select role from public.profiles where id = m.user_id)) order by m.added_at)
                         from public.msg_members m where m.conversation_id = c.id), '[]'::jsonb),
    'letter', (select to_jsonb(l) || jsonb_build_object(
                 'to_names', (select jsonb_agg(app.msg_person_name(x)) from unnest(l.to_users) x),
                 'cc_names', (select jsonb_agg(app.msg_person_name(x)) from unnest(l.cc_users) x),
                 'overdue', l.status = 'open' and l.reply_by is not null and l.reply_by < app.local_date(now()))
               from public.msg_letters l where l.conversation_id = c.id order by l.created_at limit 1));
end $$;

-- My conversations in a project with unread counts and the last message (RLS decides the rows).
drop view if exists public.v_my_conversations;
create view public.v_my_conversations with (security_invoker = true) as
select c.id, c.project_id, c.kind, c.name, c.topic, c.open_internal, c.is_default, c.entity_type, c.entity_id,
       c.archived_at, c.created_by, c.created_at, c.last_message_at, c.updated_at,
       app.msg_conv_title(c.id) as title,
       exists (select 1 from public.msg_members mm where mm.conversation_id = c.id and mm.user_id = auth.uid()) as is_member,
       r.last_read_at,
       (select count(*)::int from public.msg_messages m
        where m.conversation_id = c.id and m.deleted_at is null and m.author_id <> auth.uid()
          and m.created_at > coalesce(r.last_read_at,
                (select mm.added_at from public.msg_members mm where mm.conversation_id = c.id and mm.user_id = auth.uid()) - interval '1 second',
                greatest(c.created_at, now() - interval '14 days'))) as unread,
       lm.body as last_body, lm.author_id as last_author_id, app.msg_person_name(lm.author_id) as last_author_name,
       l.number as letter_number, l.status as letter_status, l.reply_by as letter_reply_by,
       (l.status = 'open' and l.reply_by is not null and l.reply_by < app.local_date(now())) as letter_overdue
from public.msg_conversations c
left join public.msg_reads r on r.conversation_id = c.id and r.user_id = auth.uid()
left join lateral (select left(case when m.deleted_at is null then m.body else '' end, 140) as body, m.author_id
                   from public.msg_messages m where m.conversation_id = c.id order by m.created_at desc limit 1) lm on true
left join lateral (select x.number, x.status, x.reply_by from public.msg_letters x where x.conversation_id = c.id order by x.created_at limit 1) l on true;
grant select on public.v_my_conversations to authenticated;

-- Total unread messages for the sidebar badge (runs as the caller, so it counts only what they can read).
create or replace function public.msg_unread_total(p jsonb) returns int
language sql stable security invoker set search_path = public as $$
  select coalesce(sum(unread), 0)::int from public.v_my_conversations
  where project_id = (p ->> 'project_id')::uuid and archived_at is null
$$;

-- ---------------------------------------------------------------------------
-- Administrator (super admin) controls
-- ---------------------------------------------------------------------------
-- msg_admin_set_user {user_id, enabled, note?}
create or replace function public.msg_admin_set_user(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_user uuid := (p ->> 'user_id')::uuid;
begin
  perform app.require_role_txt('admin');
  if not exists (select 1 from public.profiles where id = v_user) then raise exception 'User not found'; end if;
  insert into public.msg_user_settings (user_id, messaging_enabled, note, updated_by)
  values (v_user, coalesce((p ->> 'enabled')::boolean, true), nullif(trim(p ->> 'note'), ''), auth.uid())
  on conflict (user_id) do update set messaging_enabled = excluded.messaging_enabled, note = excluded.note, updated_by = excluded.updated_by;
  return jsonb_build_object('ok', true, 'user_id', v_user, 'enabled', coalesce((p ->> 'enabled')::boolean, true));
end $$;

-- msg_admin_settings {edit_window_minutes?, retention_days? (null = keep for ever)}
create or replace function public.msg_admin_settings(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform app.require_role_txt('admin');
  update public.msg_settings set
    edit_window_minutes = coalesce(nullif(p ->> 'edit_window_minutes', '')::int, edit_window_minutes),
    retention_days = case when p ? 'retention_days' then nullif(p ->> 'retention_days', '')::int else retention_days end,
    updated_by = auth.uid()
  where id = 1;
  return (select to_jsonb(s) from public.msg_settings s where id = 1);
end $$;

-- Retention: chat (channels, groups, direct, record discussions) older than retention_days is removed.
-- Letters are formal records and are never purged.
create or replace function app.msg_apply_retention() returns int
language plpgsql security definer set search_path = public as $$
declare v_days int := (select retention_days from public.msg_settings where id = 1); v_n int := 0;
begin
  if v_days is null then return 0; end if;
  with old as (
    select m.id from public.msg_messages m join public.msg_conversations c on c.id = m.conversation_id
    where c.kind <> 'letter' and m.created_at < now() - make_interval(days => v_days) and m.pinned_at is null
      and not exists (select 1 from public.msg_messages r where r.parent_id = m.id and r.created_at >= now() - make_interval(days => v_days))
  ), att as (
    update public.attachments a set deleted_at = now() from old where a.entity_type = 'message' and a.entity_id = old.id and a.deleted_at is null
  ), unthread as (
    update public.msg_messages r set parent_id = null from old where r.parent_id = old.id and not (r.id in (select id from old))
  )
  delete from public.msg_messages m using old where m.id = old.id;
  get diagnostics v_n = row_count;
  return v_n;
end $$;
revoke execute on function app.msg_apply_retention() from public;

create or replace function public.msg_run_retention(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform app.require_role_txt('admin');
  return jsonb_build_object('ok', true, 'removed', app.msg_apply_retention());
end $$;

-- msg_export {conversation_id} → the whole conversation as JSON (administrator; letters also for their manager).
create or replace function public.msg_export(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.msg_conversations := app.msg_require_read((p ->> 'conversation_id')::uuid);
begin
  if not (app.my_role()::text = 'admin' or (c.kind = 'letter' and app.msg_can_manage(c.id))) then
    raise exception 'Only the administrator can export conversations' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'conversation', jsonb_build_object('id', c.id, 'kind', c.kind, 'title', app.msg_conv_title(c.id), 'project',
                     (select code || ' — ' || name from public.projects where id = c.project_id), 'exported_at', now()),
    'letter', (select to_jsonb(l) from public.msg_letters l where l.conversation_id = c.id order by l.created_at limit 1),
    'messages', coalesce((select jsonb_agg(jsonb_build_object('id', m.id, 'at', m.created_at, 'author', app.msg_person_name(m.author_id),
                   'reply_to', m.parent_id, 'body', m.body, 'edited_at', m.edited_at, 'deleted_at', m.deleted_at,
                   'attachments', (select count(*) from public.attachments a where a.entity_type = 'message' and a.entity_id = m.id)) order by m.created_at)
                 from public.msg_messages m where m.conversation_id = c.id), '[]'::jsonb));
end $$;

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p
           where p.pronamespace = 'public'::regnamespace and p.proname like 'msg\_%' loop
    execute format('revoke execute on function %s from public', f.sig);
    execute format('grant execute on function %s to authenticated', f.sig);
    if exists (select 1 from pg_roles where rolname = 'anon') then execute format('revoke execute on function %s from anon', f.sig); end if;
  end loop;
end $$;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $c$select cron.schedule('sm-message-retention', '40 3 * * *', 'select app.msg_apply_retention()')$c$;
  end if;
exception when others then
  raise notice 'Message retention not scheduled (%): the administrator can run it from Messages', sqlerrm;
end $$;

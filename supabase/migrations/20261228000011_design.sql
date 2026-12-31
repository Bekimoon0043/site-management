-- =============================================================================
-- Design section: a common data environment for design documents (ISO 19650 style), modelled on what Aconex,
-- Procore (documents / submittals), Autodesk Docs, Bluebeam Studio, Newforma and ProjectWise do for design review.
--
--  design_folders            discipline folders (architectural, structural, MEP …) and custom sub-folders
--  design_folder_grants      who may do what per folder: role or user → none / view / comment / upload / review /
--                            approve / manage. Nearest folder wins, a user grant beats a role grant on the same folder.
--                            No grant anywhere: manager / coordinator / office engineer manage, site engineer views,
--                            everyone else (incl. architect, consultant, supervisor) sees nothing.
--  design_documents          register (doc no., title, discipline, type, originator) — one current revision
--  design_revisions          P01, P02 … / C01 … / A, B …; ISO 19650 state WIP → Shared → Published → Archived with a
--                            suitability code (S0–S4, A1–A3, B1, CR); file = attachment entity_type 'design_revision'.
--                            WIP is visible only to the author team (upload level and up) — "shared" makes it visible.
--                            A new revision supersedes the previous one (flag + open reviews cancelled).
--  design_reviews / _steps   review & approval rounds: reviewers in parallel or in sequence, due dates, outcome codes
--                            A approved · B approved with comments · C revise & resubmit · D rejected (comment required
--                            for B–D). Final outcome = the worst step; sequential rounds stop at the first C/D.
--                            For approval / for construction rounds need reviewers with the approve level.
--  design_comments           threaded comments per revision, optional pin (page, x, y), open / answered / closed,
--                            @mentions → notifications; the comment-response sheet is printed from this table.
--  design_transmittals       numbered transmittals of revisions to people (+ company) with a purpose; recipients
--                            acknowledge receipt and can open the transmitted revisions even without a folder grant.
--  design_changes            design change register (reason, origin, cost / time impact, affected documents, decision).
--  design_activity           readable history per document (who uploaded, shared, submitted, decided, published …).
--  design_access_log         every access change made by the administrator.
--  Publishing: an approved "for construction" drawing revision is published to the Drawings register
--  (project_documents / document_revisions, 20261223000020) as a new sheet revision — no duplicate register.
-- All writes go through the security-definer RPCs below; tables have read policies only. Re-runnable.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table if not exists public.design_folders (
  id           uuid primary key,
  project_id   uuid not null references public.projects (id),
  parent_id    uuid references public.design_folders (id) on delete cascade,
  name         text not null check (length(trim(name)) between 1 and 120),
  discipline   text not null default 'other'
               check (discipline in ('architectural','structural','mep','civil','landscape','interior','other')),
  code         text check (code is null or length(code) <= 20),
  sort_order   int not null default 0,
  archived_at  timestamptz,
  created_by   uuid not null references public.profiles (id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create unique index if not exists design_folders_name_uq
  on public.design_folders (project_id, coalesce(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(trim(name)));
create index if not exists design_folders_project_idx on public.design_folders (project_id);

create table if not exists public.design_folder_grants (
  id          uuid primary key default gen_random_uuid(),
  project_id  uuid not null references public.projects (id) on delete cascade,
  folder_id   uuid not null references public.design_folders (id) on delete cascade,
  role        public.app_role,
  user_id     uuid references public.profiles (id) on delete cascade,
  level       text not null check (level in ('none','view','comment','upload','review','approve','manage')),
  granted_by  uuid not null references public.profiles (id),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint design_grant_target_chk check ((role is null) <> (user_id is null)),
  constraint design_grant_not_client check (role is null or role::text not in ('client', 'admin'))
);
create unique index if not exists design_grants_role_uq on public.design_folder_grants (folder_id, role) where role is not null;
create unique index if not exists design_grants_user_uq on public.design_folder_grants (folder_id, user_id) where user_id is not null;

create table if not exists public.design_documents (
  id                   uuid primary key,
  project_id           uuid not null references public.projects (id),
  folder_id            uuid not null references public.design_folders (id),
  doc_no               text not null check (length(trim(doc_no)) between 1 and 60),
  title                text not null check (length(trim(title)) between 1 and 300),
  discipline           text not null default 'other'
                       check (discipline in ('architectural','structural','mep','civil','landscape','interior','other')),
  doc_type             text not null default 'drawing'
                       check (doc_type in ('drawing','specification','calculation','report','model','boq','other')),
  originator           text check (originator is null or length(originator) <= 120),
  description          text check (description is null or length(description) <= 2000),
  current_revision_id  uuid,
  drawing_document_id  uuid references public.project_documents (id) on delete set null,
  created_by           uuid not null references public.profiles (id),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  deleted_at           timestamptz,
  unique (project_id, doc_no)
);
create index if not exists design_documents_folder_idx on public.design_documents (folder_id) where deleted_at is null;

create table if not exists public.design_revisions (
  id                     uuid primary key,
  project_id             uuid not null references public.projects (id),
  document_id            uuid not null references public.design_documents (id) on delete cascade,
  rev                    text not null check (length(trim(rev)) between 1 and 10),
  seq                    int not null,
  state                  text not null default 'wip' check (state in ('wip','shared','published','archived')),
  suitability            text not null default 'S0' check (suitability in ('S0','S1','S2','S3','S4','A1','A2','A3','B1','CR')),
  status                 text not null default 'draft'
                         check (status in ('draft','under_review','approved','approved_with_comments','revise_resubmit','rejected')),
  notes                  text check (notes is null or length(notes) <= 2000),
  previous_revision_id   uuid references public.design_revisions (id) on delete set null,
  resubmits_review_id    uuid,
  superseded_at          timestamptz,
  published_drawing_revision_id uuid references public.document_revisions (id) on delete set null,
  published_at           timestamptz,
  published_by           uuid references public.profiles (id),
  created_by             uuid not null references public.profiles (id),
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  unique (document_id, rev)
);
create index if not exists design_revisions_doc_idx on public.design_revisions (document_id, seq desc);
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'design_documents_current_fk') then
    alter table public.design_documents add constraint design_documents_current_fk
      foreign key (current_revision_id) references public.design_revisions (id) on delete set null;
  end if;
end $$;

create table if not exists public.design_reviews (
  id                uuid primary key,
  project_id        uuid not null references public.projects (id),
  number            text not null,
  document_id       uuid not null references public.design_documents (id) on delete cascade,
  revision_id       uuid not null references public.design_revisions (id) on delete cascade,
  purpose           text not null default 'for_review' check (purpose in ('for_review','for_approval','for_construction','for_information')),
  mode              text not null default 'parallel' check (mode in ('parallel','sequential')),
  due_date          date,
  message           text check (message is null or length(message) <= 2000),
  status            text not null default 'open' check (status in ('open','completed','cancelled')),
  outcome           text check (outcome in ('A','B','C','D')),
  submitted_by      uuid not null references public.profiles (id),
  submitted_at      timestamptz not null default now(),
  completed_at      timestamptz,
  cancelled_reason  text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (project_id, number)
);
create index if not exists design_reviews_revision_idx on public.design_reviews (revision_id);
create unique index if not exists design_reviews_one_open on public.design_reviews (revision_id) where status = 'open';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'design_revisions_resubmits_fk') then
    alter table public.design_revisions add constraint design_revisions_resubmits_fk
      foreign key (resubmits_review_id) references public.design_reviews (id) on delete set null;
  end if;
end $$;

create table if not exists public.design_review_steps (
  id           uuid primary key default gen_random_uuid(),
  review_id    uuid not null references public.design_reviews (id) on delete cascade,
  project_id   uuid not null references public.projects (id),
  step_no      int not null check (step_no between 1 and 20),
  reviewer_id  uuid not null references public.profiles (id),
  due_date     date,
  status       text not null default 'pending' check (status in ('waiting','pending','done','skipped')),
  outcome      text check (outcome in ('A','B','C','D')),
  comment      text check (comment is null or length(comment) <= 4000),
  decided_at   timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (review_id, reviewer_id)
);
create index if not exists design_review_steps_reviewer_idx on public.design_review_steps (reviewer_id) where status = 'pending';

create table if not exists public.design_comments (
  id           uuid primary key,
  project_id   uuid not null references public.projects (id),
  document_id  uuid not null references public.design_documents (id) on delete cascade,
  revision_id  uuid not null references public.design_revisions (id) on delete cascade,
  parent_id    uuid references public.design_comments (id) on delete cascade,
  review_id    uuid references public.design_reviews (id) on delete set null,
  body         text not null check (length(trim(body)) between 1 and 4000),
  page         int check (page is null or page between 1 and 500),
  x            numeric(7,6) check (x is null or x between 0 and 1),
  y            numeric(7,6) check (y is null or y between 0 and 1),
  status       text not null default 'open' check (status in ('open','answered','closed')),
  mentions     uuid[] not null default '{}',
  created_by   uuid not null references public.profiles (id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  edited_at    timestamptz,
  deleted_at   timestamptz,
  closed_by    uuid references public.profiles (id),
  closed_at    timestamptz,
  constraint design_comment_pin_chk check ((x is null) = (y is null))
);
create index if not exists design_comments_revision_idx on public.design_comments (revision_id, created_at);

create table if not exists public.design_transmittals (
  id                 uuid primary key,
  project_id         uuid not null references public.projects (id),
  number             text not null,
  subject            text not null check (length(trim(subject)) between 1 and 200),
  purpose            text not null check (purpose in ('for_review','for_approval','for_construction','for_information')),
  message            text check (message is null or length(message) <= 4000),
  recipient_company  text check (recipient_company is null or length(recipient_company) <= 120),
  sent_by            uuid not null references public.profiles (id),
  sent_at            timestamptz not null default now(),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (project_id, number)
);
create table if not exists public.design_transmittal_items (
  transmittal_id  uuid not null references public.design_transmittals (id) on delete cascade,
  revision_id     uuid not null references public.design_revisions (id) on delete cascade,
  project_id      uuid not null references public.projects (id),
  primary key (transmittal_id, revision_id)
);
create table if not exists public.design_transmittal_recipients (
  transmittal_id   uuid not null references public.design_transmittals (id) on delete cascade,
  user_id          uuid not null references public.profiles (id),
  project_id       uuid not null references public.projects (id),
  acknowledged_at  timestamptz,
  primary key (transmittal_id, user_id)
);
create index if not exists design_transmittal_recipients_user_idx on public.design_transmittal_recipients (user_id);

create table if not exists public.design_changes (
  id             uuid primary key,
  project_id     uuid not null references public.projects (id),
  number         text not null,
  title          text not null check (length(trim(title)) between 1 and 200),
  reason         text check (reason is null or length(reason) <= 2000),
  description    text check (description is null or length(description) <= 4000),
  origin         text not null default 'design_development'
                 check (origin in ('client','design_development','site_condition','authority','coordination','error','other')),
  cost_impact    boolean not null default false,
  time_impact    boolean not null default false,
  cost_note      text check (cost_note is null or length(cost_note) <= 500),
  time_days      int check (time_days is null or time_days between 0 and 3650),
  status         text not null default 'proposed' check (status in ('proposed','approved','rejected','implemented','withdrawn')),
  raised_by      uuid not null references public.profiles (id),
  decided_by     uuid references public.profiles (id),
  decided_at     timestamptz,
  decision_note  text check (decision_note is null or length(decision_note) <= 2000),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (project_id, number)
);
create table if not exists public.design_change_documents (
  change_id    uuid not null references public.design_changes (id) on delete cascade,
  document_id  uuid not null references public.design_documents (id) on delete cascade,
  project_id   uuid not null references public.projects (id),
  primary key (change_id, document_id)
);

create table if not exists public.design_activity (
  id           uuid primary key default gen_random_uuid(),
  project_id   uuid not null references public.projects (id),
  document_id  uuid references public.design_documents (id) on delete cascade,
  revision_id  uuid references public.design_revisions (id) on delete set null,
  action       text not null,
  detail       text,
  actor        uuid references public.profiles (id),
  created_at   timestamptz not null default now()
);
create index if not exists design_activity_doc_idx on public.design_activity (document_id, created_at desc);
create index if not exists design_activity_project_idx on public.design_activity (project_id, created_at desc);

create table if not exists public.design_access_log (
  id           uuid primary key default gen_random_uuid(),
  project_id   uuid not null references public.projects (id) on delete cascade,
  actor        uuid not null references public.profiles (id),
  action       text not null,
  folder_id    uuid references public.design_folders (id) on delete set null,
  target_role  text,
  target_user  uuid references public.profiles (id) on delete set null,
  module       text,
  old_value    text,
  new_value    text,
  created_at   timestamptz not null default now()
);
create index if not exists design_access_log_project_idx on public.design_access_log (project_id, created_at desc);

-- updated_at + audit triggers
do $$
declare t text;
begin
  foreach t in array array['design_folders','design_folder_grants','design_documents','design_revisions','design_reviews',
                           'design_review_steps','design_comments','design_transmittals','design_changes'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop trigger if exists touch_updated_at on public.%I', t);
    execute format('create trigger touch_updated_at before update on public.%I for each row execute function app.touch_updated_at()', t);
    execute format('drop trigger if exists audit on public.%I', t);
    execute format('create trigger audit after insert or update or delete on public.%I for each row execute function app.audit()', t);
  end loop;
  foreach t in array array['design_transmittal_items','design_transmittal_recipients','design_change_documents',
                           'design_activity','design_access_log'] loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Permission helpers
-- ---------------------------------------------------------------------------
create or replace function app.design_rank(p_level text) returns int
language sql immutable as $$
  select case p_level when 'view' then 1 when 'comment' then 2 when 'upload' then 3 when 'review' then 4
                      when 'approve' then 5 when 'manage' then 6 else 0 end
$$;

-- Effective level of a user on a folder.
create or replace function app.design_folder_level(p_folder uuid, p_user uuid default null) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  v_user uuid := coalesce(p_user, auth.uid());
  v_role text; v_project uuid; f uuid := p_folder; v_level text; v_depth int := 0;
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = v_user and pr.is_active;
  if v_role is null then return 'none'; end if;
  select project_id into v_project from public.design_folders where id = p_folder;
  if v_project is null then return 'none'; end if;
  if v_role = 'admin' then return 'manage'; end if;
  if not app.is_participant(v_project, v_user) then return 'none'; end if;
  while f is not null and v_depth < 20 loop
    select g.level into v_level from public.design_folder_grants g where g.folder_id = f and g.user_id = v_user;
    if found then return v_level; end if;
    select g.level into v_level from public.design_folder_grants g where g.folder_id = f and g.role::text = v_role;
    if found then return v_level; end if;
    select parent_id into f from public.design_folders where id = f;
    v_depth := v_depth + 1;
  end loop;
  return case when v_role in ('manager','coordinator','office_engineer') then 'manage'
              when v_role = 'site_engineer' then 'view' else 'none' end;
end $$;
revoke execute on function app.design_folder_level(uuid, uuid) from public;
grant execute on function app.design_folder_level(uuid, uuid) to authenticated;

-- Highest level the caller has on any folder of the project (who may raise design changes, etc.).
create or replace function app.design_project_rank(p_project uuid, p_user uuid default null) returns int
language sql stable security definer set search_path = public as $$
  select coalesce(max(app.design_rank(app.design_folder_level(f.id, p_user))), case
           when (select role::text from public.profiles where id = coalesce(p_user, auth.uid()) and is_active) = 'admin' then 6
           when app.is_participant(p_project, p_user)
             and (select role::text from public.profiles where id = coalesce(p_user, auth.uid())) in ('manager','coordinator','office_engineer') then 6
           else 0 end)
  from public.design_folders f where f.project_id = p_project and f.archived_at is null
$$;
revoke execute on function app.design_project_rank(uuid, uuid) from public;
grant execute on function app.design_project_rank(uuid, uuid) to authenticated;

create or replace function app.design_doc_rank(p_document uuid, p_user uuid default null) returns int
language sql stable security definer set search_path = public as $$
  select app.design_rank(app.design_folder_level(d.folder_id, p_user)) from public.design_documents d where d.id = p_document
$$;
revoke execute on function app.design_doc_rank(uuid, uuid) from public;

-- Levels are capabilities, not a single ladder: authors (upload) do not review, reviewers do not upload.
--   view     read shared / published revisions, files, comments
--   comment  + comment and reply
--   upload   author team: + register documents, upload revisions, see work in progress, share, submit, transmit
--   review   + be a reviewer (for review / for information rounds), close comments
--   approve  + be a reviewer on for approval / for construction rounds, publish
--   manage   everything on the folder (sub-folders, archive, delete)
create or replace function app.design_can(p_level text, p_what text) returns boolean
language sql immutable as $$
  select case p_what
    when 'view' then app.design_rank(p_level) >= 1
    when 'comment' then app.design_rank(p_level) >= 2
    when 'upload' then p_level in ('upload', 'manage')
    when 'review' then p_level in ('review', 'approve', 'manage')
    when 'approve' then p_level in ('approve', 'manage')
    when 'manage' then p_level = 'manage'
    else false end
$$;

create or replace function app.design_doc_can(p_document uuid, p_what text, p_user uuid default null) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select app.design_can(app.design_folder_level(d.folder_id, p_user), p_what)
                   from public.design_documents d where d.id = p_document), false)
$$;
revoke execute on function app.design_doc_can(uuid, text, uuid) from public;
grant execute on function app.design_doc_can(uuid, text, uuid) to authenticated;

-- Can the user do p_what in at least one folder of the project?
create or replace function app.design_project_can(p_project uuid, p_what text, p_user uuid default null) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.design_folders f where f.project_id = p_project and f.archived_at is null
                 and app.design_can(app.design_folder_level(f.id, p_user), p_what))
$$;
revoke execute on function app.design_project_can(uuid, text, uuid) from public;
grant execute on function app.design_project_can(uuid, text, uuid) to authenticated;

create or replace function app.design_revision_visible(p_revision uuid, p_user uuid default null) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare r public.design_revisions; v_user uuid := coalesce(p_user, auth.uid()); v_rank int;
begin
  select * into r from public.design_revisions where id = p_revision;
  if not found or not app.is_participant(r.project_id, v_user) then return false; end if;
  if exists (select 1 from public.design_documents d where d.id = r.document_id and d.deleted_at is not null) then
    return app.design_doc_can(r.document_id, 'manage', v_user);
  end if;
  v_rank := app.design_doc_rank(r.document_id, v_user);
  if r.created_by = v_user then return true; end if;
  if r.state = 'wip' then return app.design_doc_can(r.document_id, 'upload', v_user); end if;
  return v_rank >= 1
      or exists (select 1 from public.design_review_steps s join public.design_reviews v on v.id = s.review_id
                 where v.revision_id = r.id and s.reviewer_id = v_user)
      or exists (select 1 from public.design_transmittal_items i
                 join public.design_transmittal_recipients t on t.transmittal_id = i.transmittal_id
                 where i.revision_id = r.id and t.user_id = v_user);
end $$;
revoke execute on function app.design_revision_visible(uuid, uuid) from public;
grant execute on function app.design_revision_visible(uuid, uuid) to authenticated;

create or replace function app.design_document_visible(p_document uuid, p_user uuid default null) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare d public.design_documents; v_user uuid := coalesce(p_user, auth.uid()); v_rank int;
begin
  select * into d from public.design_documents where id = p_document;
  if not found or not app.is_participant(d.project_id, v_user) then return false; end if;
  v_rank := app.design_doc_rank(d.id, v_user);
  if d.deleted_at is not null then return app.design_doc_can(d.id, 'manage', v_user); end if;
  if app.design_doc_can(d.id, 'upload', v_user) or d.created_by = v_user then return true; end if;
  return exists (select 1 from public.design_revisions r where r.document_id = d.id and app.design_revision_visible(r.id, v_user));
end $$;
revoke execute on function app.design_document_visible(uuid, uuid) from public;
grant execute on function app.design_document_visible(uuid, uuid) to authenticated;

create or replace function app.design_review_visible(p_review uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.design_reviews v where v.id = p_review
                 and (v.submitted_by = auth.uid() or app.design_revision_visible(v.revision_id)))
$$;
revoke execute on function app.design_review_visible(uuid) from public;
grant execute on function app.design_review_visible(uuid) to authenticated;

create or replace function app.design_transmittal_visible(p_transmittal uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.design_transmittals t where t.id = p_transmittal and app.is_participant(t.project_id)
                 and (t.sent_by = auth.uid() or app.has_role_txt('admin')
                      or exists (select 1 from public.design_transmittal_recipients r where r.transmittal_id = t.id and r.user_id = auth.uid())
                      or app.design_project_can(t.project_id, 'manage')))
$$;
revoke execute on function app.design_transmittal_visible(uuid) from public;
grant execute on function app.design_transmittal_visible(uuid) to authenticated;

-- Attachment rows on design records.
create or replace function app.design_entity_visible(p_entity_type text, p_entity uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select case p_entity_type
    when 'design_revision' then app.design_revision_visible(p_entity)
    when 'design_comment' then exists (select 1 from public.design_comments c where c.id = p_entity and c.deleted_at is null
                                       and app.design_revision_visible(c.revision_id))
    else true end
$$;
revoke execute on function app.design_entity_visible(text, uuid) from public;
grant execute on function app.design_entity_visible(text, uuid) to authenticated;

create or replace function app.design_attach_insert_ok(p_entity_type text, p_entity uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select case p_entity_type
    when 'design_revision' then exists (select 1 from public.design_revisions r where r.id = p_entity and r.superseded_at is null
                                        and r.status in ('draft','revise_resubmit','rejected') and r.state = 'wip'
                                        and (r.created_by = auth.uid() or app.design_doc_can(r.document_id, 'upload')))
    when 'design_comment' then exists (select 1 from public.design_comments c where c.id = p_entity and c.created_by = auth.uid()
                                       and c.deleted_at is null)
    else true end
$$;
revoke execute on function app.design_attach_insert_ok(text, uuid) from public;
grant execute on function app.design_attach_insert_ok(text, uuid) to authenticated;

drop policy if exists design_attach_guard on public.attachments;
create policy design_attach_guard on public.attachments as restrictive for select to authenticated
  using (not app.is_design_entity(entity_type) or app.design_entity_visible(entity_type, entity_id));
drop policy if exists design_attach_insert_guard on public.attachments;
create policy design_attach_insert_guard on public.attachments as restrictive for insert to authenticated
  with check (not app.is_design_entity(entity_type) or app.design_attach_insert_ok(entity_type, entity_id));

-- Storage objects: a design file is readable when its attachment row is; an upload (before the row exists) needs
-- upload rights somewhere in the project (revision files) or comment rights (comment files).
create or replace function app.storage_path_visible(p_name text) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare f text[] := storage.foldername(p_name); v_project uuid; v_entity text; v_att public.attachments;
begin
  begin v_project := f[1]::uuid; exception when others then return false; end;
  v_entity := coalesce(f[2], '');
  if app.is_design_entity(v_entity) then
    if not app.is_participant(v_project) then return false; end if;
    select * into v_att from public.attachments where storage_path = p_name limit 1;
    if found then return v_att.deleted_at is null and app.design_entity_visible(v_att.entity_type, v_att.entity_id); end if;
    return app.design_project_can(v_project, case when v_entity = 'design_revision' then 'upload' else 'comment' end);
  end if;
  if app.my_role()::text = 'client' then
    return exists (
      select 1 from public.attachments a
      where a.storage_path = p_name and a.project_id = v_project
        and a.client_visible and a.deleted_at is null and coalesce(a.mime_type, '') like 'image/%'
        and app.is_member(a.project_id)
    );
  end if;
  return app.attachment_visible(v_entity, v_project);
end $$;
revoke execute on function app.storage_path_visible(text) from public;
grant execute on function app.storage_path_visible(text) to authenticated;

-- ---------------------------------------------------------------------------
-- Read policies
-- ---------------------------------------------------------------------------
drop policy if exists design_read on public.design_folders;
create policy design_read on public.design_folders for select to authenticated
  using (app.design_rank(app.design_folder_level(id)) >= 1
         or exists (select 1 from public.design_documents d where d.folder_id = design_folders.id and app.design_document_visible(d.id)));
drop policy if exists design_read on public.design_folder_grants;
create policy design_read on public.design_folder_grants for select to authenticated
  using (app.has_role_txt('admin') or user_id = auth.uid() or app.design_folder_level(folder_id) = 'manage');
drop policy if exists design_read on public.design_documents;
create policy design_read on public.design_documents for select to authenticated using (app.design_document_visible(id));
drop policy if exists design_read on public.design_revisions;
create policy design_read on public.design_revisions for select to authenticated using (app.design_revision_visible(id));
drop policy if exists design_read on public.design_reviews;
create policy design_read on public.design_reviews for select to authenticated using (app.design_review_visible(id));
drop policy if exists design_read on public.design_review_steps;
create policy design_read on public.design_review_steps for select to authenticated
  using (reviewer_id = auth.uid() or app.design_review_visible(review_id));
drop policy if exists design_read on public.design_comments;
create policy design_read on public.design_comments for select to authenticated using (app.design_revision_visible(revision_id));
drop policy if exists design_read on public.design_transmittals;
create policy design_read on public.design_transmittals for select to authenticated using (app.design_transmittal_visible(id));
drop policy if exists design_read on public.design_transmittal_items;
create policy design_read on public.design_transmittal_items for select to authenticated using (app.design_transmittal_visible(transmittal_id));
drop policy if exists design_read on public.design_transmittal_recipients;
create policy design_read on public.design_transmittal_recipients for select to authenticated using (app.design_transmittal_visible(transmittal_id));
drop policy if exists design_read on public.design_changes;
create policy design_read on public.design_changes for select to authenticated
  using (app.is_participant(project_id) and app.design_project_rank(project_id) >= 1);
drop policy if exists design_read on public.design_change_documents;
create policy design_read on public.design_change_documents for select to authenticated
  using (app.design_document_visible(document_id));
drop policy if exists design_read on public.design_activity;
create policy design_read on public.design_activity for select to authenticated
  using (case when document_id is null then app.is_participant(project_id) and app.design_project_rank(project_id) >= 1
              else app.design_document_visible(document_id) end);
drop policy if exists design_read on public.design_access_log;
create policy design_read on public.design_access_log for select to authenticated using (app.has_role_txt('admin'));

-- Register views (RLS of the base tables applies).
create or replace view public.v_design_folders with (security_invoker = true) as
select f.*, app.design_folder_level(f.id) as my_level,
       (select count(*)::int from public.design_documents d where d.folder_id = f.id and d.deleted_at is null) as documents
from public.design_folders f;
grant select on public.v_design_folders to authenticated;

create or replace view public.v_design_documents with (security_invoker = true) as
select d.*, r.rev as current_rev, r.state as current_state, r.suitability as current_suitability, r.status as current_status,
       r.created_at as current_rev_at, r.published_drawing_revision_id,
       f.name as folder_name, app.design_folder_level(d.folder_id) as my_level,
       (select count(*)::int from public.design_comments c where c.revision_id = r.id and c.parent_id is null
          and c.deleted_at is null and c.status <> 'closed') as open_comments,
       (select v.number from public.design_reviews v where v.revision_id = r.id order by v.submitted_at desc limit 1) as last_review_no,
       (select v.status from public.design_reviews v where v.revision_id = r.id order by v.submitted_at desc limit 1) as last_review_status,
       (select v.due_date from public.design_reviews v where v.revision_id = r.id and v.status = 'open' limit 1) as review_due
from public.design_documents d
left join public.design_revisions r on r.id = d.current_revision_id
left join public.design_folders f on f.id = d.folder_id;
grant select on public.v_design_documents to authenticated;

-- ---------------------------------------------------------------------------
-- Internal helpers
-- ---------------------------------------------------------------------------
create or replace function app.design_log(p_project uuid, p_document uuid, p_revision uuid, p_action text, p_detail text) returns void
language sql security definer set search_path = public as $$
  insert into public.design_activity (project_id, document_id, revision_id, action, detail, actor)
  values (p_project, p_document, p_revision, p_action, p_detail, auth.uid())
$$;
revoke execute on function app.design_log(uuid, uuid, uuid, text, text) from public;

create or replace function app.design_next_number(p_project uuid, p_prefix text) returns text
language plpgsql security definer set search_path = public as $$
declare v_n int;
begin
  perform pg_advisory_xact_lock(hashtext(p_project::text || p_prefix));
  select coalesce(max(substring(x.number from '(\d+)$')::int), 0) + 1 into v_n from (
    select number from public.design_reviews where project_id = p_project and p_prefix = 'DR'
    union all select number from public.design_transmittals where project_id = p_project and p_prefix = 'TR'
    union all select number from public.design_changes where project_id = p_project and p_prefix = 'DC') x;
  return p_prefix || '-' || lpad(v_n::text, 4, '0');
end $$;
revoke execute on function app.design_next_number(uuid, text) from public;

create or replace function app.design_require(p_folder uuid, p_what text) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if not app.design_can(app.design_folder_level(p_folder), p_what) then
    raise exception 'You do not have % rights on this design folder', p_what using errcode = '42501';
  end if;
end $$;
revoke execute on function app.design_require(uuid, text) from public;

create or replace function app.design_doc_label(p_document uuid, p_revision uuid default null) returns text
language sql stable security definer set search_path = public as $$
  select d.doc_no || coalesce(' rev ' || (select rev from public.design_revisions where id = coalesce(p_revision, d.current_revision_id)), '')
         || ' — ' || d.title
  from public.design_documents d where d.id = p_document
$$;
revoke execute on function app.design_doc_label(uuid, uuid) from public;

-- Next revision code after p_prev: P01 → P02, C01 → C02, A → B, 1 → 2; nothing yet → P01.
create or replace function app.design_next_rev(p_prev text) returns text
language plpgsql immutable as $$
declare m text[];
begin
  if p_prev is null or p_prev = '' then return 'P01'; end if;
  m := regexp_match(p_prev, '^([A-Za-z]*)(\d+)$');
  if m is not null then return upper(m[1]) || lpad(((m[2])::int + 1)::text, length(m[2]), '0'); end if;
  if p_prev ~ '^[A-Ya-y]$' then return chr(ascii(upper(p_prev)) + 1); end if;
  return p_prev || '.1';
end $$;

-- Notify a user of a design record, only if they may open it.
create or replace function app.design_notify(p_user uuid, p_project uuid, p_title text, p_body text, p_document uuid,
                                             p_critical boolean default false) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_user is null or p_user = auth.uid() then return; end if;
  if p_document is not null and not app.design_document_visible(p_document, p_user) then return; end if;
  perform app.notify_user(p_user, p_project, p_title, p_body, 'design_document', p_document, p_critical);
end $$;
revoke execute on function app.design_notify(uuid, uuid, text, text, uuid, boolean) from public;

-- Supersede earlier revisions of a document and cancel their open reviews.
create or replace function app.design_supersede(p_document uuid, p_keep uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update public.design_reviews set status = 'cancelled', cancelled_reason = 'Superseded by a new revision', completed_at = now()
   where document_id = p_document and revision_id <> p_keep and status = 'open';
  update public.design_review_steps s set status = 'skipped'
    from public.design_reviews v where v.id = s.review_id and v.document_id = p_document and v.revision_id <> p_keep
     and s.status in ('pending','waiting');
  update public.design_revisions set superseded_at = now(),
         state = case when state = 'published' then 'archived' else state end
   where document_id = p_document and id <> p_keep and superseded_at is null;
end $$;
revoke execute on function app.design_supersede(uuid, uuid) from public;

-- Insert a new revision (caller already checked rights).
create or replace function app.design_add_revision(p_document uuid, p_id uuid, p_rev text, p_notes text, p_suitability text) returns uuid
language plpgsql security definer set search_path = public as $$
declare d public.design_documents; prev public.design_revisions; v_rev text; v_resub uuid; v_id uuid := coalesce(p_id, gen_random_uuid());
begin
  select * into d from public.design_documents where id = p_document for update;
  select * into prev from public.design_revisions where id = d.current_revision_id;
  if prev.id is not null and prev.status = 'under_review' then
    raise exception 'Revision % is under review — wait for the outcome or cancel the review first', prev.rev;
  end if;
  v_rev := upper(coalesce(nullif(trim(p_rev), ''), app.design_next_rev(prev.rev)));
  if exists (select 1 from public.design_revisions where document_id = p_document and rev = v_rev) then
    raise exception 'Revision % of % already exists', v_rev, d.doc_no;
  end if;
  if prev.id is not null then
    select v.id into v_resub from public.design_reviews v where v.revision_id = prev.id and v.status = 'completed' and v.outcome in ('C','D')
     order by v.completed_at desc limit 1;
  end if;
  insert into public.design_revisions (id, project_id, document_id, rev, seq, suitability, notes, previous_revision_id, resubmits_review_id, created_by)
  values (v_id, d.project_id, p_document, v_rev, coalesce((select max(seq) from public.design_revisions where document_id = p_document), 0) + 1,
          coalesce(nullif(p_suitability, ''), 'S0'), nullif(trim(coalesce(p_notes, '')), ''), prev.id, v_resub, auth.uid());
  update public.design_documents set current_revision_id = v_id where id = p_document;
  perform app.design_supersede(p_document, v_id);
  perform app.design_log(d.project_id, p_document, v_id, 'revision',
    'Revision ' || v_rev || ' created' || case when v_resub is not null then ' (resubmission after ' || (select number from public.design_reviews where id = v_resub) || ')' else '' end);
  return v_id;
end $$;
revoke execute on function app.design_add_revision(uuid, uuid, text, text, text) from public;

-- ---------------------------------------------------------------------------
-- RPCs: folders & access (administrator = super admin)
-- ---------------------------------------------------------------------------
-- {project_id} → default discipline folders when the project has none yet.
create or replace function public.design_ensure_folders(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; n int := 0; r record;
begin
  if not app.is_participant(v_project) then raise exception 'You are not assigned to this project' using errcode = '42501'; end if;
  if exists (select 1 from public.design_folders where project_id = v_project) then return jsonb_build_object('ok', true, 'created', 0); end if;
  if not app.has_role_txt('admin', 'manager', 'coordinator', 'office_engineer') then
    return jsonb_build_object('ok', true, 'created', 0);
  end if;
  for r in select * from (values (1, 'Architectural', 'architectural', 'A'), (2, 'Structural', 'structural', 'S'), (3, 'MEP', 'mep', 'M'),
                                 (4, 'Civil', 'civil', 'C'), (5, 'Landscape', 'landscape', 'L'), (6, 'Interior', 'interior', 'I'),
                                 (7, 'Other', 'other', 'X')) as t(s, name, disc, code) loop
    insert into public.design_folders (id, project_id, name, discipline, code, sort_order, created_by)
    values (gen_random_uuid(), v_project, r.name, r.disc, r.code, r.s, auth.uid()) on conflict do nothing;
    n := n + 1;
  end loop;
  return jsonb_build_object('ok', true, 'created', n);
end $$;

-- {id, project_id, parent_id?, name, discipline?, code?, sort_order?, archived?}
create or replace function public.save_design_folder(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid());
  v_project uuid := (p ->> 'project_id')::uuid; v_parent uuid := nullif(p ->> 'parent_id', '')::uuid; f public.design_folders;
begin
  if v_seen is not null then return v_seen; end if;
  if not app.is_participant(v_project) then raise exception 'You are not assigned to this project' using errcode = '42501'; end if;
  select * into f from public.design_folders where id = v_id for update;
  if found then
    if f.project_id <> v_project then raise exception 'Belongs to another project'; end if;
    perform app.design_require(v_id, 'manage');
    v_parent := f.parent_id;
  elsif v_parent is not null then
    if not exists (select 1 from public.design_folders where id = v_parent and project_id = v_project) then raise exception 'Parent folder not found'; end if;
    perform app.design_require(v_parent, 'manage');
  elsif not app.has_role_txt('admin', 'manager', 'coordinator', 'office_engineer') then
    raise exception 'Only the administrator or project management add top-level folders' using errcode = '42501';
  end if;
  if nullif(trim(p ->> 'name'), '') is null then raise exception 'Folder name is required'; end if;
  insert into public.design_folders (id, project_id, parent_id, name, discipline, code, sort_order, created_by)
  values (v_id, v_project, v_parent, trim(p ->> 'name'),
          coalesce(nullif(p ->> 'discipline', ''), (select discipline from public.design_folders where id = v_parent), 'other'),
          nullif(trim(p ->> 'code'), ''), coalesce((p ->> 'sort_order')::int, 0), auth.uid())
  on conflict (id) do update set name = excluded.name, discipline = excluded.discipline, code = excluded.code,
     sort_order = excluded.sort_order,
     archived_at = case when coalesce((p ->> 'archived')::boolean, false) then coalesce(design_folders.archived_at, now()) else null end;
  return app.op_done(p, 'save_design_folder', jsonb_build_object('ok', true, 'id', v_id));
end $$;

-- {project_id, folder_id, role? | user_id?, level | null (= remove the grant)} — administrator only.
create or replace function public.set_design_grant(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_project uuid := (p ->> 'project_id')::uuid; v_folder uuid := (p ->> 'folder_id')::uuid;
  v_role text := nullif(p ->> 'role', ''); v_user uuid := nullif(p ->> 'user_id', '')::uuid; v_level text := nullif(p ->> 'level', '');
  v_old text;
begin
  if not app.has_role_txt('admin') then raise exception 'Only the administrator changes who may see design folders' using errcode = '42501'; end if;
  if not exists (select 1 from public.design_folders where id = v_folder and project_id = v_project) then raise exception 'Folder not found'; end if;
  if (v_role is null) = (v_user is null) then raise exception 'Give either a role or a user'; end if;
  if v_level is not null and v_level not in ('none','view','comment','upload','review','approve','manage') then raise exception 'Unknown level %', v_level; end if;
  if v_role in ('client', 'admin') then raise exception 'The % role cannot be given design folder rights', v_role; end if;
  if v_user is not null and not app.is_participant(v_project, v_user) then raise exception 'Add the user to the project first'; end if;
  if v_user is not null and (select role::text from public.profiles where id = v_user) in ('client', 'admin') then
    raise exception 'This account cannot be given design folder rights';
  end if;
  if v_role is not null then
    select level into v_old from public.design_folder_grants where folder_id = v_folder and role::text = v_role;
    if v_level is null then delete from public.design_folder_grants where folder_id = v_folder and role::text = v_role;
    elsif v_old is null then
      insert into public.design_folder_grants (project_id, folder_id, role, level, granted_by) values (v_project, v_folder, v_role::public.app_role, v_level, auth.uid());
    else update public.design_folder_grants set level = v_level, granted_by = auth.uid() where folder_id = v_folder and role::text = v_role;
    end if;
  else
    select level into v_old from public.design_folder_grants where folder_id = v_folder and user_id = v_user;
    if v_level is null then delete from public.design_folder_grants where folder_id = v_folder and user_id = v_user;
    elsif v_old is null then
      insert into public.design_folder_grants (project_id, folder_id, user_id, level, granted_by) values (v_project, v_folder, v_user, v_level, auth.uid());
    else update public.design_folder_grants set level = v_level, granted_by = auth.uid() where folder_id = v_folder and user_id = v_user;
    end if;
  end if;
  if v_old is distinct from v_level then
    insert into public.design_access_log (project_id, actor, action, folder_id, target_role, target_user, old_value, new_value)
    values (v_project, auth.uid(), 'folder_grant', v_folder, v_role, v_user, coalesce(v_old, '(default)'), coalesce(v_level, '(default)'));
    if v_user is not null then
      perform app.notify_user(v_user, v_project, 'Design access changed',
        (select name from public.design_folders where id = v_folder) || ': ' || coalesce(v_level, 'default'), 'design_folder', v_folder);
    end if;
  end if;
  return jsonb_build_object('ok', true, 'old', v_old, 'level', v_level);
end $$;

-- {project_id, user_id, module, granted} — administrator only; external accounts only.
create or replace function public.set_module_access(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_project uuid := (p ->> 'project_id')::uuid; v_user uuid := (p ->> 'user_id')::uuid; v_module text := p ->> 'module';
        v_on boolean := coalesce((p ->> 'granted')::boolean, false); v_had boolean;
begin
  if not app.has_role_txt('admin') then raise exception 'Only the administrator grants module access' using errcode = '42501'; end if;
  if v_module not in ('drawings') then raise exception 'Unknown module %', v_module; end if;
  if not app.is_external_role((select role::text from public.profiles where id = v_user)) then
    raise exception 'Internal roles already see this module by their role';
  end if;
  if not app.is_participant(v_project, v_user) then raise exception 'Add the user to the project first'; end if;
  v_had := exists (select 1 from public.user_module_access where project_id = v_project and user_id = v_user and module = v_module);
  if v_on and not v_had then
    insert into public.user_module_access (project_id, user_id, module, granted_by) values (v_project, v_user, v_module, auth.uid());
  elsif not v_on and v_had then
    delete from public.user_module_access where project_id = v_project and user_id = v_user and module = v_module;
  end if;
  if v_on <> v_had then
    insert into public.design_access_log (project_id, actor, action, target_user, module, old_value, new_value)
    values (v_project, auth.uid(), 'module', v_user, v_module, case when v_had then 'granted' else 'none' end, case when v_on then 'granted' else 'none' end);
  end if;
  return jsonb_build_object('ok', true, 'granted', v_on);
end $$;

-- Access matrix for the administrator: every folder × every participant with their effective level.
create or replace function public.design_access_matrix(p_project uuid)
returns table (folder_id uuid, user_id uuid, full_name text, role text, level text, source text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not app.has_role_txt('admin') then raise exception 'Only the administrator sees the access matrix' using errcode = '42501'; end if;
  return query
  select f.id, pr.id, pr.full_name, pr.role::text, app.design_folder_level(f.id, pr.id),
         case when exists (select 1 from public.design_folder_grants g where g.folder_id = f.id and g.user_id = pr.id) then 'user'
              when exists (select 1 from public.design_folder_grants g where g.folder_id = f.id and g.role = pr.role) then 'role'
              else 'inherited' end
  from public.design_folders f
  cross join public.profiles pr
  where f.project_id = p_project and f.archived_at is null and pr.is_active and pr.role::text not in ('admin', 'client')
    and exists (select 1 from public.project_members m where m.project_id = p_project and m.user_id = pr.id)
  order by f.sort_order, f.name, pr.full_name;
end $$;

-- People who can be picked as reviewers / transmittal recipients for a document (with their level).
create or replace function public.design_people(p_document uuid)
returns table (user_id uuid, full_name text, role text, level text)
language plpgsql stable security definer set search_path = public as $$
declare d public.design_documents;
begin
  select * into d from public.design_documents where id = p_document;
  if not found or not app.design_document_visible(p_document) then return; end if;
  return query
  select pr.id, pr.full_name, pr.role::text, app.design_folder_level(d.folder_id, pr.id)
  from public.profiles pr
  where pr.is_active and pr.role::text <> 'client'
    and (pr.role = 'admin' or exists (select 1 from public.project_members m where m.project_id = d.project_id and m.user_id = pr.id))
  order by pr.full_name;
end $$;

-- ---------------------------------------------------------------------------
-- RPCs: documents & revisions
-- ---------------------------------------------------------------------------
-- {id, project_id, folder_id, doc_no, title, doc_type?, originator?, description?,
--  revision?: {id?, rev?, notes?, suitability?}}
create or replace function public.save_design_document(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid());
  v_project uuid := (p ->> 'project_id')::uuid; v_folder uuid := (p ->> 'folder_id')::uuid;
  d public.design_documents; fo public.design_folders; v_rev uuid; rv jsonb := p -> 'revision';
begin
  if v_seen is not null then return v_seen; end if;
  if not app.is_participant(v_project) then raise exception 'You are not assigned to this project' using errcode = '42501'; end if;
  select * into fo from public.design_folders where id = v_folder and project_id = v_project;
  if not found then raise exception 'Folder not found'; end if;
  if fo.archived_at is not null then raise exception 'Folder % is archived', fo.name; end if;
  perform app.design_require(v_folder, 'upload');
  if nullif(trim(p ->> 'doc_no'), '') is null or nullif(trim(p ->> 'title'), '') is null then raise exception 'Document no. and title are required'; end if;
  select * into d from public.design_documents where id = v_id for update;
  if found then
    if d.project_id <> v_project then raise exception 'Belongs to another project'; end if;
    perform app.design_require(d.folder_id, 'upload');
    update public.design_documents set doc_no = trim(p ->> 'doc_no'), title = trim(p ->> 'title'), folder_id = v_folder,
      discipline = fo.discipline, doc_type = coalesce(nullif(p ->> 'doc_type', ''), doc_type),
      originator = nullif(trim(coalesce(p ->> 'originator', '')), ''), description = nullif(trim(coalesce(p ->> 'description', '')), ''),
      deleted_at = null where id = v_id;
    perform app.design_log(v_project, v_id, null, 'edit', 'Details updated');
  else
    if exists (select 1 from public.design_documents where project_id = v_project and doc_no = trim(p ->> 'doc_no')) then
      raise exception 'Document % is already in the register — add a revision to it', trim(p ->> 'doc_no');
    end if;
    insert into public.design_documents (id, project_id, folder_id, doc_no, title, discipline, doc_type, originator, description, created_by)
    values (v_id, v_project, v_folder, trim(p ->> 'doc_no'), trim(p ->> 'title'), fo.discipline, coalesce(nullif(p ->> 'doc_type', ''), 'drawing'),
            nullif(trim(coalesce(p ->> 'originator', '')), ''), nullif(trim(coalesce(p ->> 'description', '')), ''), auth.uid());
    perform app.design_log(v_project, v_id, null, 'create', 'Added to ' || fo.name);
  end if;
  if rv is not null then
    v_rev := app.design_add_revision(v_id, (rv ->> 'id')::uuid, rv ->> 'rev', rv ->> 'notes', rv ->> 'suitability');
  end if;
  return app.op_done(p, 'save_design_document', jsonb_build_object('ok', true, 'id', v_id, 'revision_id', v_rev));
end $$;

-- {id (new revision), document_id, rev?, notes?, suitability?}
create or replace function public.add_design_revision(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); d public.design_documents; v_rev uuid;
begin
  if v_seen is not null then return v_seen; end if;
  select * into d from public.design_documents where id = (p ->> 'document_id')::uuid and deleted_at is null;
  if not found or not app.is_participant(d.project_id) then raise exception 'Document not found'; end if;
  perform app.design_require(d.folder_id, 'upload');
  v_rev := app.design_add_revision(d.id, (p ->> 'id')::uuid, p ->> 'rev', p ->> 'notes', p ->> 'suitability');
  perform app.notify_user(s.reviewer_id, d.project_id, 'Resubmitted: ' || app.design_doc_label(d.id, v_rev),
           'A new revision answers your review', 'design_document', d.id)
    from public.design_review_steps s join public.design_revisions r on r.resubmits_review_id = s.review_id
   where r.id = v_rev and s.outcome in ('C','D');
  return app.op_done(p, 'add_design_revision', jsonb_build_object('ok', true, 'id', v_rev,
    'rev', (select rev from public.design_revisions where id = v_rev)));
end $$;

-- {id (revision), state: shared | published | archived | wip, suitability?}
create or replace function public.set_design_revision_state(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); r public.design_revisions; d public.design_documents; v_state text := p ->> 'state';
        v_suit text := nullif(p ->> 'suitability', '');
begin
  if v_seen is not null then return v_seen; end if;
  select * into r from public.design_revisions where id = (p ->> 'id')::uuid for update;
  if not found or not app.design_revision_visible(r.id) then raise exception 'Revision not found'; end if;
  select * into d from public.design_documents where id = r.document_id;
  if v_state not in ('wip','shared','published','archived') then raise exception 'Unknown state %', v_state; end if;
  if v_suit is not null and v_suit not in ('S0','S1','S2','S3','S4','A1','A2','A3','B1','CR') then raise exception 'Unknown suitability code %', v_suit; end if;
  if r.status = 'under_review' then raise exception 'Revision % is under review', r.rev; end if;
  if v_state = 'shared' then
    if not app.design_doc_can(d.id, 'upload') then raise exception 'You do not have upload rights on this folder' using errcode = '42501'; end if;
    if r.superseded_at is not null then raise exception 'Revision % is superseded', r.rev; end if;
    if not exists (select 1 from public.attachments a where a.entity_type = 'design_revision' and a.entity_id = r.id and a.deleted_at is null) then
      raise exception 'Upload the file of revision % before sharing it', r.rev;
    end if;
  elsif v_state = 'published' then
    if not app.design_doc_can(d.id, 'approve') then raise exception 'Publishing needs the approve level on this folder' using errcode = '42501'; end if;
    if r.superseded_at is not null then raise exception 'Revision % is superseded', r.rev; end if;
    if r.status in ('revise_resubmit','rejected') then raise exception 'Revision % was not accepted — upload a new revision', r.rev; end if;
  elsif v_state = 'archived' then
    if not app.design_doc_can(d.id, 'manage') then raise exception 'Archiving needs the manage level on this folder' using errcode = '42501'; end if;
  elsif v_state = 'wip' then
    if not app.design_doc_can(d.id, 'upload') then raise exception 'You do not have upload rights on this folder' using errcode = '42501'; end if;
    if r.state <> 'shared' or r.status <> 'draft' then raise exception 'Only a shared revision that was never reviewed goes back to work in progress'; end if;
  end if;
  update public.design_revisions set state = v_state,
    suitability = coalesce(v_suit, case v_state when 'shared' then case when suitability = 'S0' then 'S2' else suitability end
                                                when 'wip' then 'S0' when 'published' then case when suitability like 'S%' then 'A1' else suitability end
                                                else suitability end)
   where id = r.id;
  perform app.design_log(r.project_id, r.document_id, r.id, 'state', 'Revision ' || r.rev || ': ' || r.state || ' → ' || v_state);
  return app.op_done(p, 'set_design_revision_state', jsonb_build_object('ok', true, 'state', v_state));
end $$;

-- {id} — soft-delete a document (manage level); its files stay for the audit trail.
create or replace function public.delete_design_document(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare d public.design_documents;
begin
  select * into d from public.design_documents where id = (p ->> 'id')::uuid for update;
  if not found or not app.is_participant(d.project_id) then raise exception 'Document not found'; end if;
  perform app.design_require(d.folder_id, 'manage');
  if exists (select 1 from public.design_reviews where document_id = d.id and status = 'open') then raise exception 'Cancel the open review first'; end if;
  update public.design_documents set deleted_at = now() where id = d.id;
  perform app.design_log(d.project_id, d.id, null, 'delete', 'Removed from the register');
  return jsonb_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------------------
-- RPCs: review & approval
-- ---------------------------------------------------------------------------
-- {id (review), revision_id, purpose, mode, due_date?, message?, reviewers: [{user_id, due_date?}]}
create or replace function public.submit_design_review(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid());
  r public.design_revisions; d public.design_documents; v_purpose text := coalesce(nullif(p ->> 'purpose', ''), 'for_review');
  v_mode text := coalesce(nullif(p ->> 'mode', ''), 'parallel'); v_number text; x jsonb; i int := 0; v_user uuid; v_need text;
  v_due date := nullif(p ->> 'due_date', '')::date;
begin
  if v_seen is not null then return v_seen; end if;
  select * into r from public.design_revisions where id = (p ->> 'revision_id')::uuid for update;
  if not found or not app.design_revision_visible(r.id) then raise exception 'Revision not found'; end if;
  select * into d from public.design_documents where id = r.document_id;
  if not app.design_doc_can(d.id, 'upload') and r.created_by <> auth.uid() then raise exception 'You do not have upload rights on this folder' using errcode = '42501'; end if;
  if r.superseded_at is not null or d.current_revision_id <> r.id then raise exception 'Only the current revision can be submitted'; end if;
  if r.status <> 'draft' then raise exception 'Revision % was already reviewed (%) — upload a new revision to resubmit', r.rev, replace(r.status, '_', ' '); end if;
  if v_purpose not in ('for_review','for_approval','for_construction','for_information') then raise exception 'Unknown purpose %', v_purpose; end if;
  if v_mode not in ('parallel','sequential') then raise exception 'Unknown review mode %', v_mode; end if;
  if v_due is not null and v_due < app.eat_date(now()) then raise exception 'The due date is in the past'; end if;
  if not exists (select 1 from public.attachments a where a.entity_type = 'design_revision' and a.entity_id = r.id and a.deleted_at is null) then
    raise exception 'Upload the file of revision % before submitting it', r.rev;
  end if;
  if jsonb_typeof(p -> 'reviewers') <> 'array' or jsonb_array_length(p -> 'reviewers') = 0 then raise exception 'Choose at least one reviewer'; end if;
  if jsonb_array_length(p -> 'reviewers') > 20 then raise exception 'At most 20 reviewers'; end if;
  v_need := case when v_purpose in ('for_approval','for_construction') then 'approve' else 'review' end;
  v_number := app.design_next_number(d.project_id, 'DR');
  insert into public.design_reviews (id, project_id, number, document_id, revision_id, purpose, mode, due_date, message, submitted_by)
  values (v_id, d.project_id, v_number, d.id, r.id, v_purpose, v_mode, v_due, nullif(trim(coalesce(p ->> 'message', '')), ''), auth.uid());
  for x in select * from jsonb_array_elements(p -> 'reviewers') loop
    i := i + 1;
    v_user := (x ->> 'user_id')::uuid;
    if v_user = auth.uid() then raise exception 'You cannot review your own submission'; end if;
    if not app.design_can(app.design_folder_level(d.folder_id, v_user), v_need) then
      raise exception '% cannot be a reviewer here: % needs the % level on this folder',
        coalesce((select full_name from public.profiles where id = v_user), 'This person'), replace(v_purpose, '_', ' '),
        v_need;
    end if;
    insert into public.design_review_steps (review_id, project_id, step_no, reviewer_id, due_date, status)
    values (v_id, d.project_id, i, v_user, coalesce(nullif(x ->> 'due_date', '')::date, v_due),
            case when v_mode = 'sequential' and i > 1 then 'waiting' else 'pending' end);
  end loop;
  update public.design_revisions set status = 'under_review',
    state = case when state = 'wip' then 'shared' else state end,
    suitability = case v_purpose when 'for_review' then 'S3' when 'for_information' then 'S2' else 'S4' end
   where id = r.id;
  perform app.design_log(d.project_id, d.id, r.id, 'submit',
    v_number || ' — revision ' || r.rev || ' submitted ' || replace(v_purpose, '_', ' ') || ' (' || v_mode || ', ' || i || ' reviewer' || case when i = 1 then '' else 's' end || ')');
  perform app.notify_user(s.reviewer_id, d.project_id, 'Review ' || v_number || ': ' || app.design_doc_label(d.id, r.id),
           replace(v_purpose, '_', ' ') || coalesce(' · due ' || to_char(s.due_date, 'DD Mon'), ''), 'design_document', d.id)
    from public.design_review_steps s where s.review_id = v_id and s.status = 'pending';
  return app.op_done(p, 'submit_design_review', jsonb_build_object('ok', true, 'id', v_id, 'number', v_number));
end $$;

-- Close a review when every step is decided (or a sequential step said C/D) and apply the outcome.
create or replace function app.design_review_settle(p_review uuid) returns text
language plpgsql security definer set search_path = public as $$
declare v public.design_reviews; v_outcome text; v_left int; r public.design_revisions; v_next uuid;
begin
  select * into v from public.design_reviews where id = p_review for update;
  if v.status <> 'open' then return v.status; end if;
  select count(*) into v_left from public.design_review_steps where review_id = v.id and status in ('pending','waiting');
  if v.mode = 'sequential' and exists (select 1 from public.design_review_steps where review_id = v.id and outcome in ('C','D')) then
    update public.design_review_steps set status = 'skipped' where review_id = v.id and status in ('pending','waiting');
    v_left := 0;
  end if;
  if v_left > 0 then
    if v.mode = 'sequential' and not exists (select 1 from public.design_review_steps where review_id = v.id and status = 'pending') then
      select id into v_next from public.design_review_steps where review_id = v.id and status = 'waiting' order by step_no limit 1;
      update public.design_review_steps set status = 'pending' where id = v_next;
      perform app.notify_user(s.reviewer_id, v.project_id, 'Review ' || v.number || ': ' || app.design_doc_label(v.document_id, v.revision_id),
               'Your turn in the review sequence', 'design_document', v.document_id)
        from public.design_review_steps s where s.id = v_next;
    end if;
    return 'open';
  end if;
  select max(outcome) into v_outcome from public.design_review_steps where review_id = v.id and status = 'done';
  update public.design_reviews set status = 'completed', outcome = v_outcome, completed_at = now() where id = v.id;
  select * into r from public.design_revisions where id = v.revision_id for update;
  update public.design_revisions set
    status = case v_outcome when 'A' then 'approved' when 'B' then 'approved_with_comments' when 'C' then 'revise_resubmit' else 'rejected' end,
    state = case when v_outcome in ('A','B') and v.purpose in ('for_approval','for_construction') then 'published' else state end,
    suitability = case when v_outcome in ('A','B') and v.purpose = 'for_construction' then 'A1'
                       when v_outcome in ('A','B') and v.purpose = 'for_approval' then 'S4' else suitability end,
    published_at = case when v_outcome in ('A','B') and v.purpose in ('for_approval','for_construction') then now() else published_at end
   where id = r.id;
  perform app.design_log(v.project_id, v.document_id, v.revision_id, 'outcome',
    v.number || ' completed: ' || case v_outcome when 'A' then 'A — Approved' when 'B' then 'B — Approved with comments'
                                                when 'C' then 'C — Revise and resubmit' else 'D — Rejected' end);
  perform app.design_notify(x.u, v.project_id, v.number || ' ' || case v_outcome when 'A' then 'approved' when 'B' then 'approved with comments'
                                                                 when 'C' then 'revise & resubmit' else 'rejected' end || ': ' || app.design_doc_label(v.document_id, v.revision_id),
           case when v_outcome in ('C','D') then 'Answer the comments and upload a new revision' else 'Review completed' end, v.document_id, v_outcome = 'D')
    from (select v.submitted_by as u union select r.created_by) x;
  return 'completed';
end $$;
revoke execute on function app.design_review_settle(uuid) from public;

-- {review_id, outcome: A | B | C | D, comment?}
create or replace function public.decide_design_review(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); v public.design_reviews; s public.design_review_steps; d public.design_documents;
        v_outcome text := upper(coalesce(p ->> 'outcome', '')); v_comment text := nullif(trim(coalesce(p ->> 'comment', '')), ''); v_status text;
begin
  if v_seen is not null then return v_seen; end if;
  select * into v from public.design_reviews where id = (p ->> 'review_id')::uuid for update;
  if not found then raise exception 'Review not found'; end if;
  if v.status <> 'open' then raise exception 'Review % is %', v.number, v.status; end if;
  select * into s from public.design_review_steps where review_id = v.id and reviewer_id = auth.uid() for update;
  if not found then raise exception 'You are not a reviewer on %', v.number using errcode = '42501'; end if;
  if s.status = 'waiting' then raise exception 'Wait for the earlier reviewers in the sequence'; end if;
  if s.status <> 'pending' then raise exception 'You already recorded your outcome on %', v.number; end if;
  if v_outcome not in ('A','B','C','D') then raise exception 'Choose an outcome: A, B, C or D'; end if;
  if v_outcome in ('B','C','D') and v_comment is null then raise exception 'A comment is required for outcome %', v_outcome; end if;
  select * into d from public.design_documents where id = v.document_id;
  if not app.design_can(app.design_folder_level(d.folder_id), (case when v.purpose in ('for_approval','for_construction') then 'approve' else 'review' end)) then
    raise exception 'Your rights on this folder no longer allow you to decide this review' using errcode = '42501';
  end if;
  update public.design_review_steps set status = 'done', outcome = v_outcome, comment = v_comment, decided_at = now() where id = s.id;
  if v_comment is not null then
    insert into public.design_comments (id, project_id, document_id, revision_id, review_id, body, created_by)
    values (gen_random_uuid(), v.project_id, v.document_id, v.revision_id, v.id, '[' || v.number || ' · ' || v_outcome || '] ' || v_comment, auth.uid());
  end if;
  perform app.design_log(v.project_id, v.document_id, v.revision_id, 'decision',
    v.number || ': ' || coalesce((select full_name from public.profiles where id = auth.uid()), '') || ' → ' || v_outcome);
  v_status := app.design_review_settle(v.id);
  return app.op_done(p, 'decide_design_review', jsonb_build_object('ok', true, 'review_status', v_status,
    'outcome', (select outcome from public.design_reviews where id = v.id)));
end $$;

-- {review_id, reason}
create or replace function public.cancel_design_review(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v public.design_reviews;
begin
  select * into v from public.design_reviews where id = (p ->> 'review_id')::uuid for update;
  if not found or not app.design_review_visible(v.id) then raise exception 'Review not found'; end if;
  if v.status <> 'open' then raise exception 'Review % is %', v.number, v.status; end if;
  if v.submitted_by <> auth.uid() and not app.design_doc_can(v.document_id, 'manage') then raise exception 'Only the submitter or a folder manager cancels a review' using errcode = '42501'; end if;
  if nullif(trim(coalesce(p ->> 'reason', '')), '') is null then raise exception 'Give a reason'; end if;
  update public.design_reviews set status = 'cancelled', cancelled_reason = trim(p ->> 'reason'), completed_at = now() where id = v.id;
  update public.design_review_steps set status = 'skipped' where review_id = v.id and status in ('pending','waiting');
  update public.design_revisions set status = 'draft' where id = v.revision_id and status = 'under_review';
  perform app.design_log(v.project_id, v.document_id, v.revision_id, 'cancel', v.number || ' cancelled: ' || trim(p ->> 'reason'));
  return jsonb_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------------------
-- RPCs: comments
-- ---------------------------------------------------------------------------
-- New: {id, revision_id, parent_id?, body, page?, x?, y?, review_id?, mentions?: uuid[]}; edit own: {id, body}
create or replace function public.save_design_comment(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid());
  c public.design_comments; r public.design_revisions; root public.design_comments; v_parent uuid := nullif(p ->> 'parent_id', '')::uuid;
  v_body text := trim(coalesce(p ->> 'body', '')); v_mentions uuid[]; m uuid; v_reviewer boolean;
begin
  if v_seen is not null then return v_seen; end if;
  if v_body = '' then raise exception 'Write a comment'; end if;
  select * into c from public.design_comments where id = v_id for update;
  if found then
    if c.created_by <> auth.uid() then raise exception 'You can only edit your own comments' using errcode = '42501'; end if;
    if c.deleted_at is not null then raise exception 'This comment was deleted'; end if;
    update public.design_comments set body = v_body, edited_at = now() where id = v_id;
    return app.op_done(p, 'save_design_comment', jsonb_build_object('ok', true, 'id', v_id));
  end if;
  select * into r from public.design_revisions where id = (p ->> 'revision_id')::uuid;
  if not found or not app.design_revision_visible(r.id) then raise exception 'Revision not found'; end if;
  v_reviewer := exists (select 1 from public.design_review_steps s join public.design_reviews v on v.id = s.review_id
                        where v.revision_id = r.id and s.reviewer_id = auth.uid());
  if not app.design_doc_can(r.document_id, 'comment') and not v_reviewer then
    raise exception 'You have view-only rights on this folder' using errcode = '42501';
  end if;
  if v_parent is not null then
    select * into root from public.design_comments where id = v_parent and revision_id = r.id;
    if not found then raise exception 'The comment you reply to is not on this revision'; end if;
    if root.parent_id is not null then v_parent := root.parent_id; select * into root from public.design_comments where id = v_parent; end if;
  end if;
  select coalesce(array_agg(distinct u), '{}') into v_mentions
    from (select (jsonb_array_elements_text(coalesce(p -> 'mentions', '[]'::jsonb)))::uuid u) x;
  insert into public.design_comments (id, project_id, document_id, revision_id, parent_id, review_id, body, page, x, y, mentions, created_by)
  values (v_id, r.project_id, r.document_id, r.id, v_parent, nullif(p ->> 'review_id', '')::uuid, v_body,
          case when v_parent is null then (p ->> 'page')::int end, case when v_parent is null then (p ->> 'x')::numeric end,
          case when v_parent is null then (p ->> 'y')::numeric end, v_mentions, auth.uid());
  if v_parent is not null then
    if root.status = 'open' and root.created_by <> auth.uid() then
      update public.design_comments set status = 'answered' where id = root.id;
    end if;
    perform app.design_notify(root.created_by, r.project_id, 'Reply on ' || app.design_doc_label(r.document_id, r.id), left(v_body, 140), r.document_id);
  end if;
  foreach m in array v_mentions loop
    perform app.design_notify(m, r.project_id, 'You were mentioned on ' || app.design_doc_label(r.document_id, r.id), left(v_body, 140), r.document_id);
  end loop;
  return app.op_done(p, 'save_design_comment', jsonb_build_object('ok', true, 'id', v_id));
end $$;

-- {id, status: open | answered | closed}
create or replace function public.set_design_comment_status(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.design_comments; v_status text := p ->> 'status';
begin
  select * into c from public.design_comments where id = (p ->> 'id')::uuid for update;
  if not found or not app.design_revision_visible(c.revision_id) then raise exception 'Comment not found'; end if;
  if c.parent_id is not null then raise exception 'Only a thread has a status'; end if;
  if v_status not in ('open','answered','closed') then raise exception 'Unknown status %', v_status; end if;
  if c.created_by <> auth.uid() and not app.design_doc_can(c.document_id, 'review') then
    raise exception 'Only the author or a reviewer changes the status of this comment' using errcode = '42501';
  end if;
  update public.design_comments set status = v_status,
    closed_by = case when v_status = 'closed' then auth.uid() end, closed_at = case when v_status = 'closed' then now() end
   where id = c.id;
  return jsonb_build_object('ok', true, 'status', v_status);
end $$;

-- {id}
create or replace function public.delete_design_comment(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.design_comments;
begin
  select * into c from public.design_comments where id = (p ->> 'id')::uuid for update;
  if not found or not app.design_revision_visible(c.revision_id) then raise exception 'Comment not found'; end if;
  if c.created_by <> auth.uid() and not app.design_doc_can(c.document_id, 'manage') then raise exception 'You can only delete your own comments' using errcode = '42501'; end if;
  update public.design_comments set deleted_at = now() where id = c.id;
  return jsonb_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------------------
-- RPCs: transmittals
-- ---------------------------------------------------------------------------
-- {id, project_id, subject, purpose, message?, recipient_company?, revision_ids: uuid[], recipients: uuid[]}
create or replace function public.send_design_transmittal(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid()); v_project uuid := (p ->> 'project_id')::uuid;
  v_number text; rid uuid; uid uuid; r public.design_revisions; n_items int := 0; n_people int := 0;
begin
  if v_seen is not null then return v_seen; end if;
  if not app.is_participant(v_project) then raise exception 'You are not assigned to this project' using errcode = '42501'; end if;
  if nullif(trim(p ->> 'subject'), '') is null then raise exception 'Subject is required'; end if;
  if coalesce(p ->> 'purpose', '') not in ('for_review','for_approval','for_construction','for_information') then raise exception 'Choose a purpose'; end if;
  if jsonb_array_length(coalesce(p -> 'revision_ids', '[]')) = 0 then raise exception 'Add at least one document'; end if;
  if jsonb_array_length(coalesce(p -> 'recipients', '[]')) = 0 then raise exception 'Add at least one recipient'; end if;
  v_number := app.design_next_number(v_project, 'TR');
  insert into public.design_transmittals (id, project_id, number, subject, purpose, message, recipient_company, sent_by)
  values (v_id, v_project, v_number, trim(p ->> 'subject'), p ->> 'purpose', nullif(trim(coalesce(p ->> 'message', '')), ''),
          nullif(trim(coalesce(p ->> 'recipient_company', '')), ''), auth.uid());
  for rid in select (jsonb_array_elements_text(p -> 'revision_ids'))::uuid loop
    select * into r from public.design_revisions where id = rid and project_id = v_project;
    if not found or not app.design_revision_visible(rid) then raise exception 'A document in the transmittal was not found'; end if;
    if not app.design_doc_can(r.document_id, 'upload') then
      raise exception 'You need upload rights to transmit %', app.design_doc_label(r.document_id, r.id) using errcode = '42501';
    end if;
    if r.state = 'wip' then
      update public.design_revisions set state = 'shared', suitability = case when suitability = 'S0' then 'S2' else suitability end where id = rid;
    end if;
    insert into public.design_transmittal_items (transmittal_id, revision_id, project_id) values (v_id, rid, v_project) on conflict do nothing;
    perform app.design_log(v_project, r.document_id, rid, 'transmittal', v_number || ' — ' || replace(p ->> 'purpose', '_', ' '));
    n_items := n_items + 1;
  end loop;
  for uid in select distinct (jsonb_array_elements_text(p -> 'recipients'))::uuid loop
    if not app.is_participant(v_project, uid) or (select role::text from public.profiles where id = uid) = 'client' then
      raise exception 'A recipient is not on this project';
    end if;
    insert into public.design_transmittal_recipients (transmittal_id, user_id, project_id) values (v_id, uid, v_project) on conflict do nothing;
    perform app.notify_user(uid, v_project, 'Transmittal ' || v_number || ': ' || trim(p ->> 'subject'),
      n_items || ' document' || case when n_items = 1 then '' else 's' end || ' ' || replace(p ->> 'purpose', '_', ' ') || ' — acknowledge receipt',
      'design_transmittal', v_id);
    n_people := n_people + 1;
  end loop;
  return app.op_done(p, 'send_design_transmittal', jsonb_build_object('ok', true, 'id', v_id, 'number', v_number, 'items', n_items, 'recipients', n_people));
end $$;

-- {id}
create or replace function public.acknowledge_design_transmittal(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare t public.design_transmittals;
begin
  select * into t from public.design_transmittals where id = (p ->> 'id')::uuid;
  if not found then raise exception 'Transmittal not found'; end if;
  update public.design_transmittal_recipients set acknowledged_at = coalesce(acknowledged_at, now())
   where transmittal_id = t.id and user_id = auth.uid();
  if not found then raise exception 'You are not a recipient of %', t.number using errcode = '42501'; end if;
  perform app.notify_user(t.sent_by, t.project_id, t.number || ' acknowledged',
    coalesce((select full_name from public.profiles where id = auth.uid()), '') || ' confirmed receipt', 'design_transmittal', t.id);
  return jsonb_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------------------
-- RPCs: design change register
-- ---------------------------------------------------------------------------
-- {id, project_id, title, reason?, description?, origin?, cost_impact?, time_impact?, cost_note?, time_days?, document_ids?: uuid[]}
create or replace function public.save_design_change(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_seen jsonb := app.op_seen(p); v_id uuid := coalesce((p ->> 'id')::uuid, gen_random_uuid()); v_project uuid := (p ->> 'project_id')::uuid;
  c public.design_changes; v_number text; did uuid;
begin
  if v_seen is not null then return v_seen; end if;
  if not app.is_participant(v_project) then raise exception 'You are not assigned to this project' using errcode = '42501'; end if;
  if not app.design_project_can(v_project, 'comment') then raise exception 'You need at least comment rights in the design section' using errcode = '42501'; end if;
  if nullif(trim(p ->> 'title'), '') is null then raise exception 'Title is required'; end if;
  select * into c from public.design_changes where id = v_id for update;
  if found then
    if c.project_id <> v_project then raise exception 'Belongs to another project'; end if;
    if c.status <> 'proposed' then raise exception '% is % — it can no longer be edited', c.number, c.status; end if;
    if c.raised_by <> auth.uid() and not app.design_project_can(v_project, 'manage') then raise exception 'Only the person who raised it edits a change' using errcode = '42501'; end if;
    v_number := c.number;
    update public.design_changes set title = trim(p ->> 'title'), reason = nullif(trim(coalesce(p ->> 'reason', '')), ''),
      description = nullif(trim(coalesce(p ->> 'description', '')), ''), origin = coalesce(nullif(p ->> 'origin', ''), origin),
      cost_impact = coalesce((p ->> 'cost_impact')::boolean, false), time_impact = coalesce((p ->> 'time_impact')::boolean, false),
      cost_note = nullif(trim(coalesce(p ->> 'cost_note', '')), ''), time_days = nullif(p ->> 'time_days', '')::int where id = v_id;
    delete from public.design_change_documents where change_id = v_id;
  else
    v_number := app.design_next_number(v_project, 'DC');
    insert into public.design_changes (id, project_id, number, title, reason, description, origin, cost_impact, time_impact, cost_note, time_days, raised_by)
    values (v_id, v_project, v_number, trim(p ->> 'title'), nullif(trim(coalesce(p ->> 'reason', '')), ''), nullif(trim(coalesce(p ->> 'description', '')), ''),
            coalesce(nullif(p ->> 'origin', ''), 'design_development'), coalesce((p ->> 'cost_impact')::boolean, false),
            coalesce((p ->> 'time_impact')::boolean, false), nullif(trim(coalesce(p ->> 'cost_note', '')), ''), nullif(p ->> 'time_days', '')::int, auth.uid());
    perform app.notify_user(m.user_id, v_project, 'Design change ' || v_number || ' proposed', trim(p ->> 'title'), 'design_change', v_id)
      from public.project_members m join public.profiles pr on pr.id = m.user_id
     where m.project_id = v_project and pr.is_active and pr.role::text in ('coordinator','manager');
  end if;
  for did in select (jsonb_array_elements_text(coalesce(p -> 'document_ids', '[]')))::uuid loop
    if not exists (select 1 from public.design_documents where id = did and project_id = v_project) or not app.design_document_visible(did) then
      raise exception 'An affected document was not found';
    end if;
    insert into public.design_change_documents (change_id, document_id, project_id) values (v_id, did, v_project) on conflict do nothing;
    perform app.design_log(v_project, did, null, 'change', v_number || ' — ' || trim(p ->> 'title'));
  end loop;
  return app.op_done(p, 'save_design_change', jsonb_build_object('ok', true, 'id', v_id, 'number', v_number));
end $$;

-- {id, decision: approved | rejected | implemented | withdrawn, note?}
create or replace function public.decide_design_change(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.design_changes; v_dec text := p ->> 'decision';
begin
  select * into c from public.design_changes where id = (p ->> 'id')::uuid for update;
  if not found or not app.is_participant(c.project_id) then raise exception 'Design change not found'; end if;
  if v_dec in ('approved','rejected') then
    if c.status <> 'proposed' then raise exception '% is already %', c.number, c.status; end if;
    if not (app.has_role_txt('admin','manager','coordinator') or (app.is_external() and app.design_project_can(c.project_id, 'approve'))) then
      raise exception 'Approving design changes needs management or a consultant with the approve level' using errcode = '42501';
    end if;
    if c.raised_by = auth.uid() and not app.has_role_txt('admin') then raise exception 'You cannot decide a change you raised'; end if;
    if v_dec = 'rejected' and nullif(trim(coalesce(p ->> 'note', '')), '') is null then raise exception 'Give the reason for rejecting'; end if;
  elsif v_dec = 'implemented' then
    if c.status <> 'approved' then raise exception 'Only an approved change is implemented'; end if;
    if not app.design_project_can(c.project_id, 'upload') then raise exception 'You need upload rights to mark a change implemented' using errcode = '42501'; end if;
  elsif v_dec = 'withdrawn' then
    if c.status <> 'proposed' then raise exception 'Only a proposed change is withdrawn'; end if;
    if c.raised_by <> auth.uid() and not app.design_project_can(c.project_id, 'manage') then raise exception 'Only the person who raised it withdraws a change' using errcode = '42501'; end if;
  else raise exception 'Unknown decision %', v_dec;
  end if;
  update public.design_changes set status = v_dec, decided_by = auth.uid(), decided_at = now(),
    decision_note = coalesce(nullif(trim(coalesce(p ->> 'note', '')), ''), decision_note) where id = c.id;
  perform app.notify_user(c.raised_by, c.project_id, c.number || ' ' || v_dec, c.title, 'design_change', c.id);
  return jsonb_build_object('ok', true, 'status', v_dec);
end $$;

-- ---------------------------------------------------------------------------
-- Publish an approved construction drawing to the Drawings register (20261223000020)
-- ---------------------------------------------------------------------------
-- {revision_id} → {document_id, document_revision_id}; the caller then copies the file onto the sheet revision.
create or replace function public.publish_design_to_drawings(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_seen jsonb := app.op_seen(p); r public.design_revisions; d public.design_documents; v_doc uuid; v_drev uuid; v_disc text;
begin
  if v_seen is not null then return v_seen; end if;
  select * into r from public.design_revisions where id = (p ->> 'revision_id')::uuid for update;
  if not found or not app.design_revision_visible(r.id) then raise exception 'Revision not found'; end if;
  select * into d from public.design_documents where id = r.document_id;
  if not app.is_member(d.project_id) or not app.has_role_txt('office_engineer', 'coordinator', 'manager', 'admin') then
    raise exception 'The office engineer or management publishes to the Drawings register' using errcode = '42501';
  end if;
  if d.doc_type <> 'drawing' then raise exception 'Only drawings go to the Drawings register'; end if;
  if r.superseded_at is not null then raise exception 'Revision % is superseded', r.rev; end if;
  if r.status not in ('approved','approved_with_comments') or r.state <> 'published' then
    raise exception 'Only a revision approved for construction (published) can be issued to site';
  end if;
  if r.published_drawing_revision_id is not null then raise exception 'Revision % is already in the Drawings register', r.rev; end if;
  v_disc := case d.discipline when 'architectural' then 'architectural' when 'structural' then 'structural' when 'mep' then 'mechanical'
                              when 'civil' then 'civil' when 'interior' then 'architectural' else 'general' end;
  v_doc := coalesce(d.drawing_document_id, (select id from public.project_documents where project_id = d.project_id and doc_no = d.doc_no));
  perform public.save_document(jsonb_build_object('op_id', gen_random_uuid(), 'id', coalesce(v_doc, gen_random_uuid()), 'project_id', d.project_id,
    'doc_no', d.doc_no, 'title', d.title, 'discipline', v_disc, 'doc_type', 'drawing',
    'revision', jsonb_build_object('rev', r.rev, 'status', 'for_construction', 'rev_date', app.eat_date(coalesce(r.published_at, now())),
      'transmittal_ref', (select number from public.design_reviews where revision_id = r.id and status = 'completed' order by completed_at desc limit 1),
      'notes', 'Issued from the Design section')));
  select id into v_doc from public.project_documents where project_id = d.project_id and doc_no = d.doc_no;
  select id into v_drev from public.document_revisions where document_id = v_doc and rev = upper(r.rev);
  update public.design_documents set drawing_document_id = v_doc where id = d.id;
  update public.design_revisions set published_drawing_revision_id = v_drev, published_by = auth.uid() where id = r.id;
  perform app.design_log(d.project_id, d.id, r.id, 'publish', 'Revision ' || r.rev || ' issued to the Drawings register for construction');
  return app.op_done(p, 'publish_design_to_drawings', jsonb_build_object('ok', true, 'document_id', v_doc, 'document_revision_id', v_drev));
end $$;

-- ---------------------------------------------------------------------------
-- Approvals inbox
-- ---------------------------------------------------------------------------
create or replace function app.design_approvals_for(p_user uuid)
returns table (kind text, entity_type text, entity_id uuid, project_id uuid, number text, title text, status text,
               requested_by uuid, requested_at timestamptz, is_urgent boolean, actions text[], age_hours numeric)
language plpgsql stable security definer set search_path = public as $$
declare v_role text; v_today date := app.eat_date(now());
begin
  select pr.role::text into v_role from public.profiles pr where pr.id = p_user and pr.is_active;
  if v_role is null then return; end if;
  return query
  -- reviews waiting for my outcome
  select 'design'::text, 'design_review'::text, v.id, v.project_id, v.number,
         'Review ' || replace(v.purpose, '_', ' ') || ' — ' || app.design_doc_label(v.document_id, v.revision_id)
           || coalesce(' · due ' || to_char(s.due_date, 'DD Mon'), ''),
         case when s.due_date < v_today then 'overdue' else 'pending' end, v.submitted_by, v.submitted_at,
         coalesce(s.due_date < v_today, false) or v.purpose = 'for_construction', array['review'],
         round((extract(epoch from now() - v.submitted_at) / 3600)::numeric, 1)
  from public.design_review_steps s join public.design_reviews v on v.id = s.review_id
  where s.reviewer_id = p_user and s.status = 'pending' and v.status = 'open'
  union all
  -- my submissions returned with C / D and not yet resubmitted
  select 'design', 'design_review', v.id, v.project_id, v.number,
         'Revise & resubmit — ' || app.design_doc_label(v.document_id, v.revision_id) || ' (' || v.outcome || ')',
         v.outcome, v.submitted_by, v.completed_at, v.outcome = 'D', array['resubmit'],
         round((extract(epoch from now() - v.completed_at) / 3600)::numeric, 1)
  from public.design_reviews v join public.design_documents d on d.id = v.document_id and d.deleted_at is null
  where v.submitted_by = p_user and v.status = 'completed' and v.outcome in ('C','D') and d.current_revision_id = v.revision_id
  union all
  -- transmittals to acknowledge
  select 'design', 'design_transmittal', t.id, t.project_id, t.number,
         'Acknowledge transmittal — ' || t.subject, 'sent', t.sent_by, t.sent_at, t.purpose = 'for_construction', array['acknowledge'],
         round((extract(epoch from now() - t.sent_at) / 3600)::numeric, 1)
  from public.design_transmittal_recipients x join public.design_transmittals t on t.id = x.transmittal_id
  where x.user_id = p_user and x.acknowledged_at is null
  union all
  -- design changes to decide
  select 'design', 'design_change', c.id, c.project_id, c.number,
         'Decide design change — ' || c.title || case when c.cost_impact or c.time_impact then ' (cost / time impact)' else '' end,
         c.status, c.raised_by, c.created_at, c.cost_impact or c.time_impact, array['approve', 'reject'],
         round((extract(epoch from now() - c.created_at) / 3600)::numeric, 1)
  from public.design_changes c
  where c.status = 'proposed' and c.raised_by <> p_user
    and app.is_participant(c.project_id, p_user)
    and (v_role in ('manager','coordinator','admin')
         or app.is_external_role(v_role) and app.design_project_can(c.project_id, 'approve', p_user));
end $$;
revoke execute on function app.design_approvals_for(uuid) from public;
insert into app.approval_sources (fn) values ('app.design_approvals_for') on conflict do nothing;

-- RPC grants: authenticated only (M2 — never anon).
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p
           where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
             and p.proname in ('design_ensure_folders','save_design_folder','set_design_grant','set_module_access','design_access_matrix',
                               'design_people','save_design_document','add_design_revision','set_design_revision_state','delete_design_document',
                               'submit_design_review','decide_design_review','cancel_design_review','save_design_comment',
                               'set_design_comment_status','delete_design_comment','send_design_transmittal','acknowledge_design_transmittal',
                               'save_design_change','decide_design_change','publish_design_to_drawings') loop
    execute format('revoke execute on function %s from public', f.sig);
    execute format('revoke execute on function %s from anon', f.sig);
    execute format('grant execute on function %s to authenticated', f.sig);
  end loop;
end $$;

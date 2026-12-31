-- Cost-code tree: shared base (31 Dec). Other 31 Dec migrations rely on this shape; the setup screens,
-- write functions and defaults are in 20261231000080_setup_data.sql. Safe to run again.
--
--   cost_codes   project_id null = company-wide code list; a project may add its own codes.
--                parent_id builds the tree (e.g. 03 Concrete > 03.20 Slabs > 03.20.10 Slab concrete).
--   cost_code_id is added (nullable) to budget_lines, boq_items, cost_entries and po_lines so budgets,
--   commitments and actual cost can be rolled up by code. Existing rows keep working with no code.

create table if not exists public.cost_codes (
  id          uuid primary key default gen_random_uuid(),
  project_id  uuid references public.projects (id),
  code        text not null,
  name        text not null,
  parent_id   uuid references public.cost_codes (id),
  level       int not null default 1 check (level between 1 and 6),
  kind        text not null default 'mixed' check (kind in ('material','labour','plant','subcontract','overhead','mixed')),
  is_active   boolean not null default true,
  sort_order  int not null default 0,
  created_by  uuid references public.profiles (id) default auth.uid(),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create unique index if not exists cost_codes_code_uq on public.cost_codes (coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid), code);
create index if not exists cost_codes_parent_idx on public.cost_codes (parent_id);

alter table public.cost_codes enable row level security;
revoke insert, update, delete on public.cost_codes from anon, authenticated;
grant select on public.cost_codes to authenticated;

-- Internal staff read company codes and the codes of their projects; external accounts read none.
drop policy if exists cost_codes_read on public.cost_codes;
create policy cost_codes_read on public.cost_codes for select to authenticated
  using (not app.is_external() and (project_id is null or app.is_member(project_id)));

alter table public.budget_lines add column if not exists cost_code_id uuid references public.cost_codes (id);
alter table public.boq_items    add column if not exists cost_code_id uuid references public.cost_codes (id);
alter table public.cost_entries add column if not exists cost_code_id uuid references public.cost_codes (id);
alter table public.po_lines     add column if not exists cost_code_id uuid references public.cost_codes (id);
create index if not exists budget_lines_cost_code_idx on public.budget_lines (cost_code_id);
create index if not exists cost_entries_cost_code_idx on public.cost_entries (cost_code_id);

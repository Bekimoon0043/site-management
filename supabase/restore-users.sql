-- =============================================================================
-- Site Materials Management — RESTORE user profiles after a clean reinstall (last step)
-- Run AFTER reset-hosted.sql and setup-1.sql … setup-4.sql (all setup scripts, in order).
--
-- Every existing login (Authentication → Users) gets its profile back, with the name, phone, role and
-- active flag it had before the reset. Accounts with no saved profile come back as site engineers,
-- and an administrator can change that on the Users page. Project memberships were part of the deleted
-- data: add people to projects again on the Users page.
-- =============================================================================

do $$
begin
  if to_regclass('sm_backup.profiles') is not null then
    insert into public.profiles (id, full_name, email, phone, role, is_active)
    select u.id,
           coalesce(b.full_name, u.raw_user_meta_data ->> 'full_name', ''),
           u.email,
           coalesce(b.phone, u.phone),
           coalesce(b.role, u.raw_app_meta_data ->> 'role', 'site_engineer')::public.app_role,
           coalesce(b.is_active, true)
    from auth.users u
    left join sm_backup.profiles b on b.id = u.id
    on conflict (id) do update
      set full_name = excluded.full_name, phone = excluded.phone,
          role = excluded.role, is_active = excluded.is_active;
  else
    insert into public.profiles (id, full_name, email, phone, role)
    select u.id, coalesce(u.raw_user_meta_data ->> 'full_name', ''), u.email, u.phone,
           coalesce(u.raw_app_meta_data ->> 'role', 'site_engineer')::public.app_role
    from auth.users u
    on conflict (id) do nothing;
  end if;
end $$;

-- Check: everyone and their role. Make sure at least one person is 'admin'.
select email, role, is_active from public.profiles order by role, email;

-- No admin listed? Make yourself admin (put your login email):
--   update public.profiles set role = 'admin' where email = 'you@example.com';

-- When the list looks right, remove the temporary copy:
--   drop schema sm_backup cascade;

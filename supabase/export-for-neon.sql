-- =============================================================================
-- Site Materials Management — EXPORT logins (and MFA factors) from hosted Supabase for the Neon move
--
-- Read-only: this only SELECTs; nothing in Supabase is changed.
-- Output: ONE row, ONE column ("export") holding a JSON document:
--   { "format": "sm-supabase-auth-export", "version": 1, "exported_at": ..., "users": [...], "mfa_factors": [...] }
-- Import it with:  node tools/import-supabase-users.mjs <file.json> --dry-run   (then without --dry-run)
--
-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
-- !! THE OUTPUT IS SENSITIVE.                                                                          !!
-- !!  * encrypted_password = bcrypt hashes of every user's password (offline-crackable if leaked).     !!
-- !!  * mfa_factors.secret  = the TOTP SEEDS in clear text. Whoever holds a seed can generate valid    !!
-- !!    2FA codes for that user forever (until the factor is removed). Treat the file like a password  !!
-- !!    vault: keep it on your own encrypted disk, never e-mail/chat/upload/commit it, never paste it  !!
-- !!    into an AI tool, and DELETE it (and empty the recycle bin) as soon as the import is verified.  !!
-- !!  If you prefer not to move TOTP seeds at all, run the variant at the bottom (no secrets) and have !!
-- !!  every MFA user re-enrol their authenticator after the cut-over.                                 !!
-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
--
-- How to save the result to a file (the Dashboard SQL editor can truncate long cells — prefer psql):
--   psql "<Supabase connection string, Session pooler, from Project Settings → Database>" \
--        -At -f supabase/export-for-neon.sql -o supabase-auth-export.json
--   (psql prints only the JSON because of -A -t.) Save it OUTSIDE the repository folder.
--
-- Profiles (name, role, active flag, project memberships) are NOT in this file: they are public-schema data
-- and move with the pg_dump step in docs/DEPLOY-NEON-RAILWAY.md. Like supabase/restore-users.sql, the import
-- keeps every login's id, so profiles and memberships line up again by id.
-- =============================================================================

select json_build_object(
  'format', 'sm-supabase-auth-export',
  'version', 1,
  'exported_at', now(),
  'users', coalesce((
    select json_agg(json_build_object(
      'id', u.id,
      'email', u.email,
      'phone', nullif(u.phone, ''),
      'encrypted_password', u.encrypted_password,        -- bcrypt ($2a$/$2b$), kept as-is
      'raw_app_meta_data', coalesce(u.raw_app_meta_data, '{}'::jsonb),
      'raw_user_meta_data', coalesce(u.raw_user_meta_data, '{}'::jsonb),
      'email_confirmed_at', u.email_confirmed_at,
      'phone_confirmed_at', u.phone_confirmed_at,
      'banned_until', u.banned_until,
      'created_at', u.created_at,
      'updated_at', u.updated_at
    ) order by u.created_at)
    from auth.users u
    where u.deleted_at is null                            -- soft-deleted accounts stay behind
      and coalesce(u.is_anonymous, false) = false
  ), '[]'::json),
  'mfa_factors', coalesce((
    select json_agg(json_build_object(
      'id', f.id,
      'user_id', f.user_id,
      'friendly_name', f.friendly_name,
      'factor_type', f.factor_type,                       -- 'totp' (others are not supported by the new server)
      'status', f.status,                                 -- only 'verified' factors are useful
      'secret', f.secret,                                 -- !! TOTP SEED, see warning above
      'created_at', f.created_at,
      'updated_at', f.updated_at
    ) order by f.created_at)
    from auth.mfa_factors f
    join auth.users u on u.id = f.user_id and u.deleted_at is null
    where f.factor_type = 'totp' and f.status = 'verified'
  ), '[]'::json)
) as export;

-- -----------------------------------------------------------------------------
-- Variant WITHOUT any TOTP seeds (users re-enrol MFA after the move). Run this instead of the query above:
--
-- select json_build_object('format', 'sm-supabase-auth-export', 'version', 1, 'exported_at', now(),
--   'users', coalesce((select json_agg(json_build_object(
--       'id', u.id, 'email', u.email, 'phone', nullif(u.phone, ''), 'encrypted_password', u.encrypted_password,
--       'raw_app_meta_data', coalesce(u.raw_app_meta_data, '{}'::jsonb),
--       'raw_user_meta_data', coalesce(u.raw_user_meta_data, '{}'::jsonb),
--       'email_confirmed_at', u.email_confirmed_at, 'phone_confirmed_at', u.phone_confirmed_at,
--       'banned_until', u.banned_until, 'created_at', u.created_at, 'updated_at', u.updated_at) order by u.created_at)
--     from auth.users u where u.deleted_at is null and coalesce(u.is_anonymous, false) = false), '[]'::json),
--   'mfa_factors', '[]'::json) as export;
--
-- Quick sanity counts (compare with the importer's dry-run summary):
--   select count(*) filter (where deleted_at is null) as users,
--          count(*) filter (where encrypted_password like '$2%') as bcrypt_passwords
--   from auth.users;
--   select count(*) as verified_totp from auth.mfa_factors where factor_type = 'totp' and status = 'verified';

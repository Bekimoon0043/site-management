# Security research & audit — December 2026

Scope: Supabase schema (all migrations up to `20261106000004`), storage, edge functions, web console,
mobile app, local server. Method: every migration applied to a fresh PGlite database and queried
(scripts in the session scratchpad: RLS coverage, definer functions, grants, money/PII columns, write
policies, audit triggers), plus code review and `npm audit`. No code was changed.

## 1. What good looks like (research)

| Source | Expectation relevant to us |
|---|---|
| Procore / Autodesk Construction Cloud trust pages | ISO 27001 + SOC 2 Type II; SSO/MFA for admins; role-based permissions per project; full audit history; encryption in transit/at rest; customer data export. |
| Supabase security checklist & database advisors | RLS on every exposed table; no `security definer` views/functions without fixed `search_path`; revoke `anon` execute on RPCs; leaked-password protection; MFA (TOTP) with `aal2` checks for sensitive actions; short JWT expiry; never ship the service-role key; storage policies per bucket. |
| OWASP ASVS L2 / Top 10 (2021) | A01 broken access control (most of our findings); A07 auth failures (password length ≥ 8–12, rate limiting, MFA); A09 logging (who/what/when on financial changes); output encoding, CSP, dependency hygiene. |
| Ethiopia Personal Data Protection Proclamation No. 1321/2024 | Lawful purpose + data minimisation for personal data (worker ID numbers, phones, bank accounts, TINs, GPS in photos); access limited to need; data-subject access/correction; breach notification to the authority (72 h); restrictions on cross-border transfer (hosted Supabase region matters). |

*Standards summarised from prior knowledge — verify against the current official texts before
relying on them for compliance.*

## 2. What is already solid

- RLS is enabled on **every** public table (0 exceptions); every `security definer` function sets `search_path`.
- Transactional data is written only through guarded RPCs; direct table writes are limited to master
  data/settings for management roles.
- Client portal: restrictive policies deny all base tables to the `client` role; client views expose
  narrow, filtered columns; client storage access limited to client-visible images.
- Storage paths `<project>/<entity_type>/…` are checked per entity type; no update/delete on objects.
- Posted stock documents and the audit log are immutable; audit log has no insert/update/delete path for users.
- No secrets in the repository; `.env*` ignored; bundles only contain the public anon key.
- Mobile: session in SecureStore (chunked), offline DB encrypted with SQLCipher, random 256-bit key.
- SheetJS pinned to patched 0.20.3; local server uses scrypt, timing-safe JWT check, parameterised SQL.

## 3. Findings

### HIGH

**H1 — Account takeover / self-promotion through `admin-users`.**
`supabase/functions/admin-users/index.ts:12,38,46-50,78-90,104-109`.
Any active coordinator or manager may `reset_password` or `update` (incl. `role`) of **any non-admin
user in the company**, including themselves and higher roles. Scenario: a coordinator resets the
finance officer's password, signs in as finance and pays a certificate; or sets their own role to
`manager`/`finance` (only `admin` is protected). `create` also accepts arbitrary `project_ids`, so a
coordinator can put new accounts into projects they don't belong to. Actions run as service role, so
`audit_log.user_id` is null — no trace of who did it.
Fix: role rank (admin > manager > coordinator > others); forbid changing own role; only admin may
reset passwords or change roles of manager/finance/coordinator; coordinators only manage site roles
and only in projects they are members of (check `project_ids` and target's projects); write an
explicit audit row with the caller's id for every action.

### MEDIUM

**M1 — Notification webhooks fail open and trust the payload.**
`supabase/functions/dispatch-notification/index.ts:30-35,47-52`, `send-push/index.ts:15-16`
(both `verify_jwt = false`). If the secret env var is unset, anyone can POST. The push text and target
user come from the request (`record.user_id/title/body`) while the plan is looked up by id — a
signed-in user can reuse one of their own notification ids to push arbitrary text (phishing) to any
user's phone/Telegram. Fix: fail closed when the secret is missing; constant-time compare; load the
notification row from the DB by id and ignore payload fields.

**M2 — 60 public RPCs executable by `anon`.**
Functions added from `20261103000010` onwards (e.g. `payment_action`, `save_client_ipc`,
`decide_holiday`, `save_supplier_invoice`) skip the `revoke … from public, anon` used in earlier
migrations; on hosted Supabase default privileges also grant `anon`. All 60 currently raise on a
missing user (verified), so this is defence in depth, but one future function without a guard
becomes public. Fix: final migration `revoke execute on all functions in schema public from public, anon;
grant … to authenticated;` plus `alter default privileges … revoke execute on functions from anon, public`.

**M3 — Commercial figures readable by every project member.**
`eot_claims.cost_claimed/cost_granted`, `rfis.cost_amount`, `risks.cost_exposure`
(`20261105000040_contract_admin.sql`) use plain `is_member` read policies — store keepers, security,
site engineers see claim values. Fix: move amounts to price-gated tables/columns or expose through
views that null them unless `app.can_see_prices()`.

**M4 — Weak authentication baseline.**
Password minimum 6 (`admin-users/index.ts:56,106`); no MFA anywhere; `supabase/config.toml` has no
`[auth]` section (leaked-password protection, session timebox, refresh-token reuse window left at
defaults). Fix: min 10 + leaked-password protection; TOTP MFA required (`aal2`) for admin, manager,
finance and for `payment_action('pay')`, approvals above a limit, user management; 8–12 h session timebox.

**M5 — Local server is unsafe beyond a single PC.**
`local-server/server.mjs:707` binds `0.0.0.0`; seeded demo accounts share password `demo1234`;
no login rate limiting (`:257-260`); deactivated users can still obtain tokens; refresh tokens never
expire; plain HTTP; CORS `*`. It has been run as a site-LAN deployment. Fix: bind 127.0.0.1 unless
`--lan`; refuse to start on LAN with demo passwords; rate-limit `/token`; honour `is_active`; expire
refresh tokens; document TLS via reverse proxy.

**M6 — Audit gaps on money detail.**
~75 tables have no audit trigger, including `sc_certificate_lines`, `labour_payroll_lines`,
`labour_attendance`, `labour_piecework`, `supplier_invoice_lines`, `client_ipc_lines`,
`variation_lines`, `quotation_line_prices`, `po_line_prices`, `attachments`. Draft amounts can change
with only header totals audited. Fix: add `app.audit()` triggers to these line tables.

### LOW

- **L1** `profiles.email/phone` readable by all active users across all projects (`20261029000002_security.sql`) — limit to shared-project members.
- **L2** `labour_workers.bank_account/id_no/tin` readable by site engineers — split sensitive columns to payment roles (PDPP minimisation).
- **L3** Photo GPS (`attachments.latitude/longitude`) visible to all members; verify EXIF GPS is stripped before client-visible images are served.
- **L4** `approval_limits` writable by managers (`mgmt_write`) — a manager can raise their own limit; restrict to admin (segregation of duties).
- **L5** `npm audit` (web): 1 high — `es-toolkit` via `recharts` (GHSA-mc5p-3gj7-h877, `template` not used by us); update recharts. Mobile has no lockfile, so it cannot be audited and installs are unpinned.
- **L6** Android `allowBackup="true"`: DB is encrypted, but queued photos in `documents/photos` are plain files included in backups — exclude in backup rules.
- **L7** `daily-summary:21`, `telegram-webhook:95` compare secrets with `!==` (not constant-time).
- **L8** No CSP / security headers for the hosted web console; `mobile/android/app/build` (contains release source maps) is not git-ignored.

## 4. Priority order

1. H1 `admin-users` hierarchy + audit. 2. M1 webhooks fail-closed. 3. M2 revoke anon. 4. M4 MFA + password
policy. 5. M3 commercial fields. 6. M6 audit triggers. 7. M5 local-server LAN hardening. 8. Lows.

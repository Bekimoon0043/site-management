# Deploying on Neon + Railway (moving off Supabase)

Production runs as:

| Piece | Where | What |
|---|---|---|
| Database | **Neon** Postgres, project `fragrant-queen-71261684` (Free plan) | all tables, RLS, RPCs, `auth.users` |
| Files | **Neon object storage** (S3-compatible bucket) | photos, drawings, attachments — keys `<bucket>/<path>` |
| API | **Railway** service `api` — `local-server/` (Node 22, `local-server/Dockerfile`) | `/auth/v1`, `/rest/v1`, `/storage/v1`, `/functions/v1` (Supabase-compatible, so the apps keep using `supabase-js`) |
| Web console | **Railway** service `web` — `web/` (`web/Dockerfile`) | static Vite build served by `serve` |
| Scheduler | **Railway** cron service `cron` | `POST /functions/v1/_cron/tick` every 30 min |
| Mobile app | EAS build | points at the `api` URL |

Hosted Supabase stays **untouched** until you cut over (see [Rollback](#10-rollback-plan)).

> Values written `<like this>` are yours. Never paste secrets into chat, issues, commits or AI tools.
> Everything in the "Secret" column below goes only into Railway Variables (or your own terminal).

---

## 1. Neon: database

1. Neon console → project **fragrant-queen-71261684** → **Branches**. Use the default branch `main`
   (production) — and create a second branch (e.g. `migration-test`) to rehearse the data move first; branches
   are cheap copies.
2. **Databases**: use `neondb` (or create `site`), owned by the default owner role (e.g. `neondb_owner`).
   The API runs migrations as this role, so it owns every table — that matters for the data load in step 8.
3. **Connect** → pick the branch, database and role → copy two connection strings:
   * **Pooled** (host contains `-pooler`) → `DATABASE_URL` of the api service. Append `?sslmode=require`
     if it is not already there.
   * **Direct** (no `-pooler`) → only for your own `psql`/`pg_dump` sessions during the migration (session
     features and long transactions behave better on the direct host).
4. Region: pick the one closest to your users **and** to the Railway region you choose (e.g. both in
   Europe/Frankfurt) — every API request makes several database round-trips.

The API's per-request settings use `set_config(..., true)` (transaction-local), which is what PgBouncer's
transaction pooling on the `-pooler` host needs.

## 2. Neon: object storage

1. Neon console → the project → **Object storage** (or **Storage**) → create a bucket, e.g. `site-files`.
   Keep it **private** (no public read). Browsers never talk to it: the API hands out its own short-lived
   signed URLs (`/storage/v1/object/sign/…`, at most 24 h) and streams the file from the bucket itself.
2. Create an **access key** for it. Neon's keys are **branch-wide** (they can reach every bucket of the
   branch), so treat them like the database password.
3. Note: endpoint URL, bucket name, region, access key id, secret access key → the `S3_*` variables below.
4. No CORS rules on the bucket and no `VITE_STORAGE_URL` are needed (downloads come from the API origin).
   Every download is read from the bucket by the API and sent on to the browser, so it counts against Neon's
   egress/transfer allowance **and** Railway egress. Uploads are limited to `SM_UPLOAD_MAX_MB` (default 50)
   and to the file types the apps use (photos, PDF, CAD/BIM, Office, ZIP, CSV/XML/XER/MPP, MP4).
5. All four of `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` must be set (a partial
   set stops the API at startup). Without them the API stores files on the container disk, which Railway
   wipes on every deploy — the startup log warns about this in production.

## 3. Secrets you generate yourself

Run these in **your own** terminal; paste the output straight into Railway Variables.

```bash
# SM_JWT_SECRET — signs every login token. ≥ 32 chars. Rotating it signs everyone out and changes the anon key.
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"

# SM_MFA_KEY — encrypts 2FA secrets. ≥ 32 chars. Keep it safe and never rotate it casually.
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"

# CRON_SECRET, TELEGRAM_WEBHOOK_SECRET, PUSH_WEBHOOK_SECRET, DISPATCH_WEBHOOK_SECRET — one each
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

The **anon key** (public — it ships inside the web bundle and the app) is derived from `SM_JWT_SECRET`:

```bash
# bash
SM_JWT_SECRET='<the secret>' node tools/make-anon-key.mjs
# PowerShell
$env:SM_JWT_SECRET='<the secret>'; node tools/make-anon-key.mjs; Remove-Item Env:SM_JWT_SECRET
```

It prints only the key. The secret is read from the environment, never from arguments.

## 4. Railway: project and services

Create one Railway project from the GitHub repo, with three services.

### 4.1 `api`

| Setting | Value |
|---|---|
| Source | this repo, production branch |
| **Root Directory** | *(empty — repo root)*. The image needs `supabase/migrations` and `supabase/functions` next to `local-server/`, which a `local-server` root would hide from the build. |
| **Config file path** | `/local-server/railway.toml` (Dockerfile builder, `local-server/Dockerfile`, health check `/health`, one replica, restart on failure) |
| Networking | *Generate domain* → this is `<api-url>` (e.g. `https://api-production-xxxx.up.railway.app`), or attach your own domain |
| Serverless / app sleeping | **Off** (see [section 6](#6-scheduler-cron-and-the-free-neon-compute)) |
| Replicas | 1 (migrations run on boot; the scheduler must not run twice) |

### 4.2 `web`

| Setting | Value |
|---|---|
| **Root Directory** | `web` |
| Config | `web/railway.toml` is picked up automatically (Dockerfile builder, `web/Dockerfile`) |
| Networking | *Generate domain* → `<web-url>` (or your domain) |

The build **fails on purpose** if `VITE_SUPABASE_URL` or `VITE_SUPABASE_ANON_KEY` is empty, is the
`.env.example` placeholder, or if the key is not an `anon` JWT (so a service key can never be shipped to
browsers). Vite inlines these at **build** time: after changing them, redeploy the web service.

### 4.3 `cron`

| Setting | Value |
|---|---|
| Source | Docker image `curlimages/curl:latest` |
| **Cron schedule** | `*/30 * * * *` (UTC) |
| Start command | `sh -c 'curl -fsS --max-time 120 -X POST -H "x-cron-secret: $CRON_SECRET" "$API_URL/functions/v1/_cron/tick"'` |
| Variables | `API_URL=<api-url>`, `CRON_SECRET=${{api.CRON_SECRET}}` (reference variable, so it is stored once) |

A Railway cron service must exit when done — `curl` does. `-f` makes a non-2xx answer a failed run, which
shows up in the cron service's logs.

### 4.4 Variables

**api** service:

| Variable | Secret? | Value |
|---|---|---|
| `DATABASE_URL` | **yes** | Neon **pooled** URL, `sslmode=require` |
| `SM_JWT_SECRET` | **yes** | from step 3, ≥ 32 chars |
| `CRON_SECRET` | **yes** | from step 3; also used by the `cron` service |
| `SM_MFA_KEY` | **yes** | from step 3, ≥ 32 chars. Encrypts authenticator (2FA) secrets at rest. Never change or lose it: everyone would have to set up their authenticator again |
| `SM_TRUST_PROXY` | no | `1` on Railway (uses the right-most `X-Forwarded-For`), so the sign-in lock-out counts each visitor separately |
| `S3_ENDPOINT` | no | Neon object storage endpoint URL |
| `S3_BUCKET` | no | e.g. `site-files` |
| `S3_REGION` | no | as shown by Neon (must match what the store signs with); default `us-east-1` |
| `S3_ACCESS_KEY_ID` | **yes** | Neon storage access key id |
| `S3_SECRET_ACCESS_KEY` | **yes** | Neon storage secret |
| `TELEGRAM_BOT_TOKEN` | **yes** | from @BotFather (only if Telegram is used) |
| `TELEGRAM_WEBHOOK_SECRET` | **yes** | from step 3 |
| `PUSH_WEBHOOK_SECRET` | **yes** | from step 3 (send-push) |
| `DISPATCH_WEBHOOK_SECRET` | **yes** | from step 3 (dispatch-notification) |
| `ALLOWED_ORIGINS` | no | `<web-url>` (comma-separated; see [CORS](#5-cors--allowed-origins)) — *if the server build supports it* |
| `SM_UPLOAD_MAX_MB` | no | optional, default `50` — largest accepted upload (413 above it) |
| `SM_SCHED_IDLE_MINUTES` | no | optional, default `4` — see [section 6](#6-scheduler-cron-and-the-free-neon-compute); `0` = timer off |
| `SM_DB_SSL` | no | optional, default `auto` (`auto` / `require` / `no-verify` / `disable`); leave unset for Neon |
| `PORT` | no | set by Railway automatically — do not set |
| `NODE_ENV` | no | `production` — already set in `local-server/Dockerfile` |

Production mode (`NODE_ENV=production` or `DATABASE_URL` set) requires `SM_JWT_SECRET` and never seeds the
demo data, so no `demo1234` users can appear. Confirm in the startup log that no demo data was seeded.

The Supabase-only `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` are **not** needed on Railway: the functions
run inside the API process.

**web** service (all public — they end up in the JS bundle):

| Variable | Value |
|---|---|
| `VITE_SUPABASE_URL` | `<api-url>` (no trailing slash) |
| `VITE_SUPABASE_ANON_KEY` | output of `tools/make-anon-key.mjs` |
| `VITE_TELEGRAM_BOT` | bot username without `@` |
| `VITE_MPP_CONVERTER_URL` | optional — only if you host `tools/mpp-converter` |

**cron** service: `API_URL` (no) and `CRON_SECRET` (**yes**, reference `${{api.CRON_SECRET}}`).

## 5. CORS / allowed origins

Browsers call the API from `<web-url>`. Allow exactly that origin (and your custom domain if any), not
`*`: with `ALLOWED_ORIGINS=<web-url>` the API should answer CORS only for those origins. The Android app
is not a browser and is unaffected. After setting it, open the console and check the browser's network tab
for CORS errors.

## 6. Scheduler, cron and the free Neon compute

Several features are time-driven: approval escalation (every 30 min), alert rules (every 15 min), the daily
summary (15:00 UTC = 18:00 EAT), look-ahead generation/refresh/reminders, the daily reminder jobs, and
notification delivery (push / Telegram). On Supabase these were `pg_cron` jobs and a database webhook.

Neon Free **suspends the compute after 5 minutes without queries** and counts compute hours while it is
awake (minimum size 0.25 CU; about **100 CU-hours per month** at the time of writing — check
<https://neon.com/pricing>). Anything that queries every few minutes keeps it awake 24/7: 730 h × 0.25 CU
≈ **183 CU-hours**, far over the allowance. So the API never polls the database on its own:

| Trigger | What runs | Wakes Neon? |
|---|---|---|
| **Railway cron → `POST /functions/v1/_cron/tick`** (header `x-cron-secret`), every 30 min | every job that is due, with catch-up (anything missed in the last `SM_SCHED_CATCHUP_MINUTES`, default 24 h), then notification delivery | **yes** — the only clock that does |
| **In-process timer**, every minute | due jobs — but **only if a request touched the database in the last `SM_SCHED_IDLE_MINUTES`** (default 4), i.e. while Neon is awake anyway. Otherwise it does nothing and sends no query | no |
| **Activity**: after each successful write (non-GET `/rest/v1`, or a `/functions/v1` call) | notification delivery (`dispatchPending`), debounced: 3 s after the last write, at most every 10 s | no (the request already did) |

Consequences:

* **Notifications** created by users are delivered within ~3–10 s. Notifications created by scheduled jobs
  are delivered right after the job. Undelivered ones older than `DISPATCH_MAX_AGE_MINUTES` (default 60)
  are dropped, so keep the tick at **≤ 30 min**.
* While nobody uses the system, jobs run **only on the tick**: `run-alert-rules` (every 15 min) and
  approval escalation (every 30 min) then effectively run every 30 min; daily jobs run at the first tick at
  or after their time (at most 30 min late). While people are working, the timer runs them on time.
* A missed tick (redeploy, Railway hiccup) only delays work: the next tick catches up.
* Keep **app sleeping off** for `api` (a sleeping API would make the tick pay two wake-ups and lose the
  in-process timer state). One replica: several would be safe (jobs are claimed atomically), but are not needed.

**Compute estimate (assumptions stated; check Neon → Usage in the first weeks):**

* Each idle tick keeps Neon awake ≈ 5 min (a few seconds of work + the 5-minute suspend delay):
  48 ticks/day ≈ 4 h/day ≈ **1 CU-hour/day ≈ 30 CU-hours/month** with nobody using the system.
* Working time keeps it awake for as long as **any** browser tab of the console is visible (it polls
  notifications and badge counts every 60 s; hidden tabs do not poll) or the Android app is in the
  foreground (sync every 3 min), plus up to ~9 min after the last request.
* Example: 10 h/day of use on 22 days/month → 220 h; idle ticks in the remaining time ≈ 28/day on work days
  and 48/day otherwise ≈ 85 h; total ≈ 305 h × 0.25 CU ≈ **76 CU-hours/month** — inside 100, with little
  margin. A console left open on a visible screen all day and night is 24/7 (≈ 183 CU-hours) whatever the
  scheduler does. A tick every **60 min** saves ≈ 10 CU-hours/month but delays idle-time jobs by up to an
  hour and can drop job-created notifications older than 60 min; every 15 min costs ≈ 20 more.

## 7. First boot

1. Deploy `api`. On boot it applies every file in `supabase/migrations/` (77 at the time of writing) plus
   `supabase/seed.sql` on an empty database, then answers `GET /health` with 200. The first boot against
   a fresh Neon database can take a minute or two (the health-check timeout is 300 s).
2. Check the deploy log: migrations applied, no demo seeding, listening on `PORT`.
3. `curl <api-url>/health` → `{"ok":true,...}`.
4. Deploy `web` (after its variables are set), open `<web-url>`.

### First administrator

* **Moving from Supabase:** your existing admin comes across with the user import (step 8) — same e-mail,
  same password, same role.
* **Fresh install:** Neon console → SQL editor (on the production branch):

  ```sql
  create extension if not exists pgcrypto;
  insert into auth.users (id, email, encrypted_password, raw_app_meta_data, raw_user_meta_data)
  values (gen_random_uuid(), '<you@company.et>', crypt('<a unique 14+ character password>', gen_salt('bf', 12)),
          '{"role":"admin"}', '{"full_name":"<Your Name>"}');
  update public.profiles set role = 'admin' where email = '<you@company.et>';
  ```

  This stores a bcrypt hash (the API accepts bcrypt and its own scrypt format). The Neon SQL editor keeps a
  query history: change the password from the console right after the first sign-in, and turn on MFA.
  Everyone else is created from the console's **Users** page.

## 8. Data migration from Supabase

Rehearse the whole section on the `migration-test` Neon branch first; repeat it on `main` at cut-over.
Tools you need locally: Node 22, and PostgreSQL client tools (`pg_dump`, `psql`) of **the same major
version or newer** than the Supabase and Neon servers (17 covers both today).

Size check first (Neon Free storage is small — about 0.5 GB per project at the time of writing):

```sql
-- in Supabase SQL editor
select pg_size_pretty(pg_database_size(current_database()));
select pg_size_pretty(sum(coalesce((metadata->>'size')::bigint, 0))) from storage.objects;
```

### 8.1 Freeze

Announce a short downtime. Tell office users to stop; make sure field phones have synced (their outbox is
empty) — anything queued on a phone after the dump will be sent to the old server. Switch the Supabase
project to read-only in practice by not using it from here on (do **not** delete anything).

### 8.2 Logins (`auth.users`, MFA)

1. Supabase connection string: Supabase → **Project Settings → Database → Connection string**
   (Session pooler if your network has no IPv6).
2. Export (read-only), saving **outside** the repository:

   ```bash
   psql "<supabase connection string>" -At -f supabase/export-for-neon.sql -o ~/sm-migration/auth-export.json
   ```

   The file contains every bcrypt password hash and, unless you use the no-secrets variant at the bottom of
   `supabase/export-for-neon.sql`, the **TOTP seeds** of every MFA user. Treat it like a password vault and
   delete it after step 8.6.
3. Import into Neon (the api must have booted once so the schema exists):

   ```bash
   cd local-server && npm install && cd ..       # provides the "pg" package for the tools
   DATABASE_URL='<neon direct url>' node tools/import-supabase-users.mjs ~/sm-migration/auth-export.json --dry-run
   DATABASE_URL='<neon direct url>' node tools/import-supabase-users.mjs ~/sm-migration/auth-export.json
   ```

   Ids and bcrypt hashes are kept, so people sign in with their current passwords. Sessions are not carried
   over: everyone signs in once. If the target has no MFA table yet, factors are skipped with a warning
   (those users re-enrol). Re-running is safe (upsert by id).

### 8.3 Table data (`public` and `app` schemas)

```bash
pg_dump "<supabase connection string>" --data-only --schema=public --schema=app \
        --no-owner --no-privileges -f ~/sm-migration/public-data.sql
```

Stop the `api` service on Railway (so nothing writes), then:

```bash
psql "<neon direct url>" -v ON_ERROR_STOP=1 -v dump=$HOME/sm-migration/public-data.sql \
     -f supabase/neon-load-public-data.sql
```

What `supabase/neon-load-public-data.sql` does, and why:

* `pg_dump --disable-triggers` and `SET session_replication_role = replica` both need a **superuser**,
  which Neon does not provide. Loading with our ~200 triggers **on** would be wrong: audit triggers would
  write a second audit trail, immutability guards would reject rows, numbering triggers could renumber
  documents, and insert triggers would send notifications again.
* Instead it uses what the table **owner** may do: `ALTER TABLE … DISABLE TRIGGER USER` (our triggers only;
  the internal foreign-key triggers stay on), and makes the foreign keys temporarily `DEFERRABLE` so the
  load order and circular references do not matter. All keys are checked at the end and restored to what
  they were.
* It first **empties** every table in `public` and `app` (rows from `seed.sql` and the profiles the user
  import just created), so the result is an exact copy. Sequences are set by the `setval` lines in the
  dump.
* One transaction: if anything fails, Neon is left exactly as before. Fix and re-run.

Caveats, honestly:

* It must run as the role that owns the tables (the one in `DATABASE_URL`). Another role gets
  "must be owner of table".
* Rows whose foreign key points at a login that was not exported (e.g. a soft-deleted Supabase user) fail
  the final check. Fix by exporting that user or cleaning the row in Supabase, then re-dump.
* Derived data maintained by triggers is copied as-is (it was already correct in Supabase); nothing is
  recomputed.
* If your schema on Supabase is behind the repository's migrations, the column lists differ and `COPY`
  fails: bring Supabase up to date first (or dump from a branch that is).
* `storage.objects` (Supabase's file catalogue) is not part of this dump; see 8.4.

Alternative if the script cannot be used (e.g. not the owner): load table by table with triggers on, in
dependency order, with a Node script that re-inserts through `on conflict do nothing` — slower, and the
side effects above (duplicate audit rows, renumbering) then have to be cleaned up by hand. Prefer fixing
ownership.

### 8.4 Files

On your own machine, with the keys only in that shell:

```bash
export SUPABASE_URL='https://<ref>.supabase.co'
export SUPABASE_SERVICE_KEY='<service_role key — never commit/share>'
export S3_ENDPOINT='...' S3_BUCKET='site-files' S3_REGION='...' S3_ACCESS_KEY_ID='...' S3_SECRET_ACCESS_KEY='...'
node tools/copy-storage-to-s3.mjs --dry-run
node tools/copy-storage-to-s3.mjs                       # re-runnable; skips keys already copied
# add --register-objects (with DATABASE_URL set) if the server checks storage.objects rows
```

Keys are kept as `<supabase bucket>/<path>` (e.g. `attachments/...`), which is what the paths stored in
the tables refer to. Then close the shell (or `unset` the variables).

### 8.5 Start and verify

1. Start `api` again; check `/health` and the log.
2. Sign in on `<web-url>` as admin (existing password; MFA code if you had MFA).
3. Spot-check: projects, a material request with its approval history, a drawing/photo opens (file from
   object storage), reports, the audit log, the Users page.
4. Compare row counts for a few big tables between Supabase and Neon.
5. Build the mobile app against the new API (section 9) and sync a phone.

### 8.6 Clean up

Delete `~/sm-migration/` (export JSON with hashes/TOTP seeds, the SQL dump with all business data) and
empty the recycle bin. Rotate the Supabase service key (or later delete the project).

## 9. Mobile app

`mobile/.env` (or EAS environment variables for cloud builds):

```
EXPO_PUBLIC_SUPABASE_URL=<api-url>
EXPO_PUBLIC_SUPABASE_ANON_KEY=<anon key from tools/make-anon-key.mjs>
EXPO_PUBLIC_TELEGRAM_BOT=<bot username>
```

`EXPO_PUBLIC_*` values are compiled into the APK — public, like the web ones. Build a new APK/AAB
(`eas build -p android --profile preview` / `production`) and roll it out; old builds keep talking to
Supabase until they are updated, so plan the cut-over so that no one keeps using an old build.

Telegram: point the bot's webhook at the new API (one-off, from your own terminal):

```bash
curl -fsS "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  --data-urlencode "url=<api-url>/functions/v1/telegram-webhook" \
  --data-urlencode "secret_token=<TELEGRAM_WEBHOOK_SECRET>"
```

## 10. Rollback plan

* Supabase is never modified by any step above (export and dump are read-only). Until you are confident,
  keep it running and do not delete it.
* Roll back = set `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` of the `web` service back to the Supabase
  values and redeploy; mobile users keep (or reinstall) the Supabase build; re-point the Telegram webhook.
* Data written on Neon after the cut-over is **not** copied back automatically. Decide a go/no-go point
  (e.g. end of the first working day); after it, rolling back means exporting from Neon the same way.
* Neon branches let you snapshot before risky steps: create a branch from `main` right before the load.

## 11. Costs and limits (free tiers — verify current numbers before relying on them)

| Service | Plan | Limits that matter |
|---|---|---|
| Neon | Free | compute scales to zero after 5 min idle; ~100 CU-hours/month; ~0.5 GB database storage per project; **5 GB egress/month** (every API response comes out of this — large reports and exports count); not superuser; object storage size/egress per Neon's current terms |
| Railway | Trial / Free credit, then **Hobby (~US$5/month incl. US$5 usage)** | an always-on Node API + a static site + a cron run usually fit in Hobby usage; the free credit alone will not keep an always-on API up for a month |
| EAS | Free | limited cloud builds per month, queue waits |

Watch: Neon → **Usage** (compute hours, storage, egress) and Railway → **Usage** weekly during the first
month. When storage or compute gets near the limit, upgrade Neon to Launch before it blocks writes.

## 12. Pre-launch security checklist

- [ ] `SM_JWT_SECRET` is random, ≥ 32 chars, only in Railway Variables of `api` (not in `web`, not in git).
- [ ] `web` and the mobile app only contain the **anon** key (the web build refuses any other role).
- [ ] `DATABASE_URL`, `S3_SECRET_ACCESS_KEY`, `CRON_SECRET`, Telegram/push secrets are marked secret in Railway
      and appear nowhere in the repo (`git grep` for the first characters of each).
- [ ] No demo seeding in production; no `demo1234` / `@site.local` accounts exist
      (`select email from auth.users where email like '%@site.local'` returns nothing).
- [ ] At least one admin, with **MFA** enabled; MFA required for approvers of money.
- [ ] CORS allows only `<web-url>` (and custom domains).
- [ ] Object storage bucket is private; files are reached only via the API's signed URLs (≤ 24 h). Startup log says `Storage: S3`.
- [ ] `POST /functions/v1/_cron/tick` without the `x-cron-secret` header returns 401/403.
- [ ] `GET <api-url>/rest/v1/profiles` with only the anon key returns no rows (RLS).
- [ ] HTTPS only (Railway domains are HTTPS); custom domains have certificates issued.
- [ ] Neon: the owner role password is not shared; IP allow-list if your plan supports it; a branch/backup
      exists before the data load (Free plan history/restore window is short).
- [ ] Migration files (`auth-export.json`, `public-data.sql`) deleted; Supabase service key rotated.
- [ ] Railway project members: only people who need it; 2FA on the Railway, Neon and GitHub accounts.
- [ ] Telegram webhook uses `secret_token`; old Supabase webhook removed after the cut-over.

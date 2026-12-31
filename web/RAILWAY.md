# Deploying the Web Console on Railway

Full production guide (Neon + Railway, API, cron, data migration): [../docs/DEPLOY-NEON-RAILWAY.md](../docs/DEPLOY-NEON-RAILWAY.md).

## Service settings

| Setting | Value |
|---------|-------|
| **Root Directory** | `web` |
| **Builder** | Dockerfile — set by `web/railway.toml` (builds `web/Dockerfile`) |

## Variables (build time — Vite inlines them; all are public)

```
VITE_SUPABASE_URL=<api service URL, e.g. https://api-production-xxxx.up.railway.app>
VITE_SUPABASE_ANON_KEY=<output of: node tools/make-anon-key.mjs>
VITE_TELEGRAM_BOT=<bot username without @>
# optional
VITE_STORAGE_URL=<object storage endpoint origin, if files are served from presigned S3 URLs>
VITE_MPP_CONVERTER_URL=<hosted tools/mpp-converter URL>
```

The build fails if `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` are empty, still the `.env.example`
placeholders, or if the key is not an `anon` key. Change a variable → redeploy (it is baked into the bundle).

Never put `SM_JWT_SECRET`, a service-role key, the Telegram bot token or any other secret on this service:
everything here is readable by anyone who opens the site.

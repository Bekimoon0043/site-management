# syntax=docker/dockerfile:1
# API service ("api" on Railway): the Node server in local-server/ backed by Neon Postgres.
#
# BUILD CONTEXT MUST BE THE REPO ROOT, not local-server/: the server reads, at runtime,
#   ../supabase/migrations/*.sql            (applied on boot)
#   ../supabase/seed.sql                    (reference data on an empty database)
#   ../supabase/functions/_shared/*.js      (user-admin policy, shared with the Edge Functions)
#   ../supabase/functions/*                 (function handlers served under /functions/v1)
# Railway: leave the service's Root Directory EMPTY and set its config file to /local-server/railway.toml
# (see docs/DEPLOY-NEON-RAILWAY.md). Local check:  docker build -f local-server/Dockerfile .
#
# Requires local-server/package.json (+ package-lock.json for reproducible installs) that lists the
# production dependencies (pg driver, bcrypt verifier, S3 client, ...).

FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=8080 \
    SM_DATA_DIR=/app/data

WORKDIR /app

# Production dependencies only. Installed before copying the source so the layer is cached.
COPY local-server/package.json local-server/package-lock.json* ./local-server/
RUN cd local-server \
 && if [ -f package-lock.json ]; then npm ci --omit=dev --no-audit --no-fund; \
    else npm install --omit=dev --no-audit --no-fund; fi \
 && npm cache clean --force

# Server source and the runtime files it reads (see header). .dockerignore keeps out data*, .env*, node_modules.
COPY local-server/ ./local-server/
COPY supabase/migrations/ ./supabase/migrations/
COPY supabase/seed.sql ./supabase/seed.sql
COPY supabase/functions/ ./supabase/functions/

# Scratch directory (container filesystem is ephemeral on Railway: nothing durable may live here —
# data is in Neon, files are in Neon object storage, the JWT secret comes from SM_JWT_SECRET).
RUN mkdir -p /app/data && chown node:node /app/data

# Run as the unprivileged "node" user that ships with the image; source files stay root-owned (read-only for it).
USER node

EXPOSE 8080

# Railway uses healthcheckPath from railway.toml; this is for plain `docker run`.
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/health" || exit 1

CMD ["node", "local-server/server.mjs"]

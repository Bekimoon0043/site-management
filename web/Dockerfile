# syntax=docker/dockerfile:1
# Web console ("web" service on Railway). Service settings: Root Directory = web.
# Railway passes service Variables to the build as --build-arg for every ARG declared below.

# ---- Build stage -------------------------------------------------------------
FROM node:22-alpine AS builder

WORKDIR /app

# Install dependencies first (better layer caching)
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# Copy source (.dockerignore keeps out node_modules, dist and any local .env)
COPY . .

# Vite inlines these at build time. They are PUBLIC values (they end up in the JS bundle):
# never put a service_role key, SM_JWT_SECRET or any other secret here.
ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_ANON_KEY
ARG VITE_TELEGRAM_BOT
ARG VITE_STORAGE_URL
ARG VITE_MPP_CONVERTER_URL

ENV VITE_SUPABASE_URL=$VITE_SUPABASE_URL \
    VITE_SUPABASE_ANON_KEY=$VITE_SUPABASE_ANON_KEY \
    VITE_TELEGRAM_BOT=$VITE_TELEGRAM_BOT \
    VITE_STORAGE_URL=$VITE_STORAGE_URL \
    VITE_MPP_CONVERTER_URL=$VITE_MPP_CONVERTER_URL

# Fail fast with a clear message (vite.config.ts repeats and extends this check for non-Docker builds).
RUN if [ -z "$VITE_SUPABASE_URL" ] || [ -z "$VITE_SUPABASE_ANON_KEY" ]; then \
      echo "ERROR: VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY must be set as Railway Variables of the web service (build time)." >&2; \
      exit 1; \
    fi

RUN npm run build

# ---- Runtime stage -----------------------------------------------------------
FROM node:22-alpine

WORKDIR /app

# Lightweight static file server (pinned)
RUN npm install -g serve@14.2.4 --no-audit --no-fund && npm cache clean --force

COPY --from=builder /app/dist ./dist

USER node

# Railway injects PORT
ENV PORT=3000
EXPOSE 3000

# -s enables SPA fallback (all routes -> index.html)
CMD ["sh", "-c", "exec serve -s dist -l tcp://0.0.0.0:${PORT}"]

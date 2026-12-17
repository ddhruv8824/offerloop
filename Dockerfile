# One image, one process: the Next.js platform on $PORT (default 3100). Resume Studio's
# engine runs inside it, so there is nothing else to start.
#
#   docker build -t offerloop .
#   docker run -p 3100:3100 -v offerloop-data:/data --env-file apps/platform/.env.local offerloop

FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable
# Prisma's migration engine needs OpenSSL, which the slim image leaves out.
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*

# The lockfile pins every package to the versions that were tested; --frozen-lockfile below
# fails the build instead of quietly installing newer ones.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/platform/package.json apps/platform/
COPY modules/resume-studio/package.json modules/resume-studio/
COPY shared/storage/package.json shared/storage/
COPY services/job-agent/package.json services/job-agent/
# The database package generates its Prisma client on install, from its schema.
COPY shared/database ./shared/database
RUN pnpm install --frozen-lockfile

COPY apps/platform ./apps/platform
COPY modules ./modules
COPY shared ./shared
# Optional: serve under a path (BASE_PATH=/offerloop) and show another site (PORTFOLIO_URL) on the
# rest of the domain. Both are baked in at build time; Render passes the service's settings here.
ARG BASE_PATH=""
ARG PORTFOLIO_URL=""
ENV NEXT_TELEMETRY_DISABLED=1 \
    BASE_PATH=$BASE_PATH \
    PORTFOLIO_URL=$PORTFOLIO_URL
RUN pnpm --filter @offerloop/platform build

FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
COPY --from=build /app /app
# `next start` reads next.config.ts again, so it must see the same values as the build.
ARG BASE_PATH=""
ARG PORTFOLIO_URL=""
WORKDIR /app/apps/platform

# Saved workflows (automations.json) and Resume Studio workspaces (redline/) live in /data —
# or in a Postgres database (e.g. Supabase) when DATABASE_URL is set.
ENV NODE_ENV=production \
    BASE_PATH=$BASE_PATH \
    PORTFOLIO_URL=$PORTFOLIO_URL \
    PORT=3100 \
    OFFERLOOP_DATA_DIR=/data \
    NEXT_TELEMETRY_DISABLED=1

# Without DATABASE_URL, mount a persistent disk or volume at /data.
EXPOSE 3100

# With a database, bring its tables up to date first (shared/database/prisma/migrations). If a
# migration fails, the server doesn't start, so the host keeps the previous version running.
CMD ["sh", "-c", "if [ -n \"$DATABASE_URL\" ]; then (cd /app/shared/database && node node_modules/prisma/build/index.js migrate deploy) || exit 1; fi; exec node node_modules/next/dist/bin/next start --port \"$PORT\" --hostname 0.0.0.0"]

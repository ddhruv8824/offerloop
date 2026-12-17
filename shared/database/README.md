# @offerloop/database

The platform's relational tables (Postgres, through Prisma). Data is moving here from the
`offerloop_kv` key/value table one feature at a time; `@offerloop/storage` keeps serving the
rest until it has all moved.

| Phase | Tables |
|---|---|
| 1 (done) | `salary_observations`, `apply_queue`, `workflow_runs` |
| 2 (now) | `users`, `career_profiles`, `skills`, `user_skills`, `user_settings`, `workflows`, `workflow_seen_jobs`, `applications`, `application_events`, `email_detections` |
| 3 | resumes and versions, learning items, study notes, DSA progress |
| 4 | invite codes, agent credentials, approval tokens, AI caches |
| last | remove `offerloop_kv` |

## Rules

- **Tables live in the `platform` Postgres schema**, migration history included. That keeps them apart from
  `offerloop_kv` and from the job agent's own Prisma tables (`services/job-agent`, its own
  schema and migrations), and out of Supabase's public REST API.
- **Naming:** models are singular PascalCase, tables plural snake_case, columns snake_case.
- **Ids and times:** ids are text and times are `timestamptz`.
- **JSONB is for snapshots** that are always read and written whole. Anything queried or shared on its own gets columns or a table.
- **One client per server process** (`database()`), with a pool of `DATABASE_POOL_MAX` (default 3) connections. Never one per request.
- **Keep transactions short:** do slow work (searches, AI calls) outside them.
- **The job agent never connects here.** It uses the platform's authenticated `/api/agent/*` endpoints.
- **Postgres only:** these tables have no JSON-file version, so the app needs `DATABASE_URL`, locally
  too (any Postgres: a local one, or a free Supabase project).
- **Every person's rows point to `users`** (`ON DELETE CASCADE`). `users.id` is the Supabase Auth id
  (Supabase keeps passwords and sign-in), or `local` on a one-person install.
- **Changes that read, then write, take a per-user lock** (`pg_advisory_xact_lock`) inside the
  transaction: the apply queue, the Tracker, workflows and the profile. Runs lock their row instead.
- **Keys stay encrypted:** `user_settings.signal_key_box` and `ai_key_box` hold what
  `secret-box.ts` sealed (AES-GCM with `SECRET_KEY`), never the key itself.

## What's in the tables (phase 2)

```
users ─┬─ career_profiles (1:1) ── user_skills ── skills (one row per skill, seeded from the catalogue)
       ├─ user_settings (1:1)     Signal + AI keys (encrypted), Gmail and Tracker flags
       ├─ workflows ─┬─ workflow_seen_jobs
       │             └─ workflow_runs (workflow_id set to null when the workflow is deleted)
       ├─ apply_queue ── workflow_runs
       ├─ applications ── application_events     the Tracker: one row per card and per timeline line
       └─ email_detections                        every Gmail message a scan looked at; suggestions
```

Still in `offerloop_kv` until their phase: invite codes, the job agent's key, approval links, the
Learn list and study notes, DSA progress, Resume Studio.

## Local setup

```bash
docker run -d --name offerloop-db -p 5432:5432 -e POSTGRES_PASSWORD=dev postgres:16
export DATABASE_URL=postgresql://postgres:dev@localhost:5432/postgres
pnpm --filter @offerloop/database migrate:deploy
```

Tests that need the database run when `TEST_DATABASE_URL` points at a Postgres you don't mind
wiping (its `platform` tables are emptied).

## Changing the schema

1. Edit `prisma/schema.prisma`.
2. `pnpm --filter @offerloop/database migrate:dev --name <what_changed>` against a **local** database, which creates `prisma/migrations/<time>_<name>/migration.sql`.
3. Add anything Prisma can't express (partial unique indexes) to that SQL file by hand.
4. Commit the schema and the migration together.

## Deploying

The Docker image runs `prisma migrate deploy` before starting the server whenever `DATABASE_URL`
is set. If a migration fails, the new server doesn't start, and Render keeps the old one running. Use
Supabase's **Session pooler** string: the direct connection is IPv6-only and fails from Render.

Copying existing data from `offerloop_kv` into new tables happens by itself: on start, the server
runs each step in `apps/platform/src/lib/server/data-migrations.ts` that hasn't finished yet,
before it serves anything. The table `platform.data_migrations` records each finished step, so a
step runs once. Two servers starting together can't both run it. A step that fails is logged
(`[data] …`) and tried again on the next start. Nothing is ever deleted from `offerloop_kv`, and
a person's damaged document is skipped and named in the log.

To run the copy by hand (safe to repeat):

```bash
cd apps/platform
DATABASE_URL="<session pooler string>" npx tsx scripts/copy-kv-to-tables.ts
```

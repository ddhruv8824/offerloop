# @offerloop/database

The platform's tables (Postgres, through Prisma), in the `platform` schema. All of Offerloop's
data is here: nothing is saved in files or in the old `offerloop_kv` key/value table any more.

| Phase | Tables |
|---|---|
| 1 | `salary_observations`, `apply_queue`, `workflow_runs` |
| 2 | `users`, `career_profiles`, `skills`, `user_skills`, `user_settings`, `workflows`, `workflow_seen_jobs`, `applications`, `application_events`, `email_detections` |
| 3 | `resume_workspaces`, `resume_versions`, `resume_ai_runs`, `learning_items`, `dsa_progress` |
| 4 | `invite_codes`, `pending_signups`, `agent_keys`, `approval_links`, `salary_market_scans`, `jd_analysis_cache` |

Plus `data_migrations` (which one-time copy steps have run) and Prisma's `_prisma_migrations`.

## Rules

- **Tables live in the `platform` Postgres schema**, migration history included. That keeps them apart from
  the old `public.offerloop_kv` and from the job agent's own Prisma tables (`services/job-agent`, its own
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
  transaction: the apply queue, the Tracker, workflows, the profile, the Learn list, and copying a
  Resume Studio workspace in. Runs lock their row instead.
- **Keys stay encrypted:** `user_settings.signal_key_box` and `ai_key_box` hold what
  `secret-box.ts` sealed (AES-GCM with `SECRET_KEY`), never the key itself.
- **Secrets that prove who you are are stored as hashes only:** the job agent's key
  (`agent_keys.key_hash`, sha256), one-tap approval links (`approval_links.token_hash`, sha256)
  and the email behind a pending sign-up (`pending_signups.email_hash`). The secret itself is
  shown once and never saved.
- **Counters change in one statement:** an invite code's use is `UPDATE … SET uses = uses + 1
  WHERE … uses < max_uses`, so two people can't both take its last use.

## The tables

```
users ─┬─ career_profiles (1:1) ── user_skills ── skills (one row per skill, seeded from the catalogue)
       ├─ user_settings (1:1)     Signal + AI keys (encrypted), Gmail and Tracker flags
       ├─ agent_keys (1:1)        the job agent's key (sha256, unique), last check-in, what it's stuck on
       ├─ workflows ─┬─ workflow_seen_jobs
       │             └─ workflow_runs (workflow_id set to null when the workflow is deleted)
       │                   └─ approval_links   one-tap approve/skip links (sha256), 24 h, per run;
       │                                       (run_id, user_id) → workflow_runs (id, user_id)
       ├─ apply_queue ── workflow_runs
       ├─ applications ── application_events     the Tracker: one row per card and per timeline line
       ├─ email_detections                        every Gmail message a scan looked at; suggestions
       ├─ resume_workspaces (1:1)  the uploaded resume (parsed) and the master profile, JSONB
       ├─ resume_versions          one tailored resume per job: list columns + the rest as JSONB
       ├─ resume_ai_runs           step log of each tailoring run (newest 30) and chat turn (newest 100)
       ├─ learning_items           the Learn list, with each tool's study notes (JSONB) in its row
       └─ dsa_progress             one row per question marked or on "My list"

Shared (no owner):
  invite_codes          codes from the Admin page: uses, limit, turned off (INVITE_CODES from the
                        environment aren't rows); users.invite is the code each member joined with
  pending_signups       a code entered at sign-up, by the email's hash, until the first sign-in
  salary_observations   pay published in postings (newest 4,000, 120 days)
  salary_market_scans   when each role's wide salary sample last ran
  jd_analysis_cache     Resume Studio's job-description analyses, by the hash of the JD text
  data_migrations       one-time copy steps that have run; "legacy-owner" = who got the data
                        from before accounts
```

| Table | Holds | Keys and rules |
|---|---|---|
| `users` | Members: email, role, when they joined, the invite they used | PK id (Supabase Auth id, or `local`) |
| `career_profiles` | The profile: target role, experience, locations, pay, deal-breakers | PK user_id → users |
| `skills`, `user_skills` | One row per skill; a person's skills in order | unique skill key; PK (user_id, skill_id) |
| `user_settings` | Signal and AI keys (encrypted), last Signal message, Gmail and Tracker flags | PK user_id → users |
| `workflows` | Automations: trigger, steps (JSONB), schedule | PK id; user_id → users |
| `workflow_seen_jobs` | Jobs a workflow has already offered | PK (workflow_id, job_id) |
| `workflow_runs` | Every run: status, steps, jobs (JSONB) | PK id; unique (user_id, workflow_id, scheduled_for): a time slot starts once |
| `apply_queue` | Hirist jobs waiting for the PC agent, and their result | PK id; per-user lock |
| `applications`, `application_events` | The Tracker's cards and their timelines | PK (user_id, id) |
| `email_detections` | Gmail messages a scan looked at, and suggestions | PK (user_id, message_id) |
| `resume_workspaces` | Uploaded resume and master profile | PK user_id |
| `resume_versions` | Tailored resumes | PK (user_id, id) |
| `resume_ai_runs` | Tailoring logs and chat turns | PK (user_id, id); newest 30 / 100 kept |
| `learning_items` | The Learn list with study notes | PK (user_id, key) |
| `dsa_progress` | DSA status and "My list" | PK (user_id, slug) |
| `invite_codes` | Admin-made invite codes | PK code (upper case); uses ≤ max_uses (0 = unlimited) |
| `pending_signups` | A code held for an email until it's confirmed | PK email_hash (40 hex); taken with `DELETE … RETURNING` |
| `agent_keys` | The job agent's key | PK user_id → users; unique key_hash (64 hex) |
| `approval_links` | One-tap approval links | PK token_hash (64 hex); (run_id, user_id) → workflow_runs, so a link can only name its owner's run; removed with the run; expired ones cleared when new ones are made; newest 200 per person |
| `salary_observations` | Pay from postings | PK job_id |
| `salary_market_scans` | When each role was last sampled (twice a day at most) | PK role; a later time always wins |
| `jd_analysis_cache` | JD analyses (shared: the same JD gives the same analysis) | PK key (analysis version + sha256 of the JD) |
| `data_migrations` | One-time copy steps; who got the data from before accounts | PK name |

Resume Studio (`modules/resume-studio`) uses these tables through `@offerloop/database` too; its
"workspace" is the person's user id (the platform pins every request to it).

## Indexes

Every index matches a query in the code, and every foreign key has an index that starts with it
(so deleting a workflow, a run or a person never scans a whole table). Reviewed in the final
phase (migration `20261218120000_index_review`):

| Change | Why |
|---|---|
| + `apply_queue (run_id)` | Old runs are pruned; their queue items' `run_id` is set to null through this key |
| + `workflow_runs (workflow_id)` | Deleting a workflow sets its runs' `workflow_id` to null |
| `approval_links (run_id)` → `(run_id, user_id)` | Matches the two-column key to `workflow_runs` |
| `email_detections (user_id, state)` → `(user_id, seq DESC)` | Reads are "newest first per person"; suggestions use the partial index `email_detections_suggested` |
| − `workflow_runs (user_id, workflow_id, status)` | The unique `(user_id, workflow_id, scheduled_for)` already starts with the same columns |
| − `users (email)` | Nothing looks members up by email |
| − `approval_links (expires_at)` | Expired links are cleared per person, by `(user_id, created_at)` |

Partial indexes written by hand in the migrations: `workflow_runs_running` (runs still running, for
the scheduler's stuck-run check) and `email_detections_suggested`.

## Performance

- **One query per screen, not one per document.** Pages read only their own rows (the Tracker
  reads its cards and events in two queries; the run list, apply queue, chat and logs are capped
  with `take`) instead of loading and re-saving a whole per-person JSON document.
- **Writes change only what changed:** a Tracker move updates one card and adds one event row;
  new queue items and new timeline lines go in one multi-row `INSERT`.
- **Atomic counters and claims** (invite uses, pending sign-ups, data steps) replace
  read-modify-write cycles and in-process locks, so they're correct across servers too.
- **Lookups by hash are one indexed read** (agent keys, approval links) instead of a separate index document.
- **Bounded growth:** runs, seen jobs, Gmail detections, AI logs, salary observations and approval
  links are trimmed to fixed sizes when written.
- **Pool:** one Prisma client per process, at most `DATABASE_POOL_MAX` (default 3) connections,
  idle ones closed after 30 s, and a request fails after waiting 10 s for a connection instead of
  hanging. Transactions hold no slow work (searches and AI calls happen outside them); the shared
  `transaction()` helper waits at most 10 s to start one and lets it run at most 20 s.
- **Per-person locks** (`pg_advisory_xact_lock`) serialize one person's read-then-write changes
  without blocking anyone else.

## Backups and rollback

- **Backups:** Supabase's own backups depend on your plan, so take your own before a risky
  deploy (and now and then): `pg_dump "$DATABASE_URL" --schema=platform --no-owner > offerloop-platform.sql`
  (and `--table=public.offerloop_kv` for the old table while it exists).
- **Rolling back code:** Render → offerloop → **Events** → pick the previous deploy → **Rollback**.
  Migrations so far only add tables, columns and indexes (the last one only changes indexes),
  so the previous version runs on the newer schema; nothing needs to be undone in the database.
- **Restoring data:** `psql "$DATABASE_URL" -f offerloop-platform.sql` into an empty database (or
  Supabase's own restore), then point `DATABASE_URL` at it.

## Remaining technical debt

- **Migration tooling** (`legacy-kv.ts`, `data-migrations.ts`, `legacy.ts`, the import-workspace
  route, `copy-kv-to-tables.ts`, `offerloop-kv.ts`) stays until every install has moved over; it
  does nothing once `offerloop_kv` is gone. A later clean-up can delete it.
- **Browser-side one-time movers** (workflows from `localStorage` before the server kept them; a
  browser's Resume Studio workspace from before accounts) stay for the same reason.
- **One server process:** the scheduler's timers live in the process (data steps and run claims
  are safe across processes, but timers would fire on each), so run one instance.
- **JSONB snapshots** (run steps and jobs, workflow steps, resume content, study notes) are read
  and written whole by design; they'd need columns only if something starts querying inside them.
- **`jd_analysis_cache` has no expiry** (analyses don't change for the same JD and version); it
  could be trimmed by age if it ever grows large.

## Data from older versions (offerloop_kv)

Older versions kept everything in one key/value table, `public.offerloop_kv` (or JSON files in a
folder, for an install without a database). On start, the server copies it into these tables
once (`apps/platform/src/lib/server/data-migrations.ts`); after that nothing reads it except
`legacy-kv.ts`, read-only, for that copy:

- `@offerloop/database/legacy-kv` reads `offerloop_kv` (or, with `useLegacyFolder`, a folder) and
  finds nothing once the table is gone.
- `apps/platform/scripts/copy-kv-to-tables.ts` runs the copy again by hand (`--from-folder` for
  files).
- `apps/platform/scripts/offerloop-kv.ts` checks that everything reached the tables, backs the old
  table up, and removes it when you say so (see
  [deploy/RENDER.md](../../deploy/RENDER.md#removing-offerloop_kv-the-old-data-table-optional)).
  Nothing removes it by itself.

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

Copying data from an older version (`offerloop_kv`) into the tables happens by itself: on start,
the server runs each step in `apps/platform/src/lib/server/data-migrations.ts` that hasn't
finished yet, before it serves anything. The table `platform.data_migrations` records each
finished step, so a step runs once. Two servers starting together (Render runs the old and new
side by side during a deploy) can't both run it: each claims it first, and a claim left by a
server that stopped midway is taken over after 10 minutes. A step that fails is logged
(`[data] …`) and tried again on the next start, with the steps after it. Every step only adds
rows that are missing, so running it again never duplicates or overwrites anything. Nothing is
ever deleted from `offerloop_kv`, and a person's damaged document is skipped and named in the
log. Without `offerloop_kv` (a new install, or after you removed it) the steps finish at once.

To run the copy by hand (safe to repeat):

```bash
cd apps/platform
DATABASE_URL="<session pooler string>" npx tsx scripts/copy-kv-to-tables.ts
```

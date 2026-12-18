# Deploy Offerloop for free: Render + Supabase + cron-job.org

```
your browser ──► Render (free)                ──► Supabase (free Postgres)
                 runs the app                      keeps your data
                        ▲
cron-job.org (free) ────┘ every 10 minutes: keeps the app awake, runs automations
```

- **Render** runs the app. Its free plan has no lasting disk and sleeps after 15 minutes
  idle, so:
- **Supabase** stores the data (resumes, versions, workflows, salary data), and
- **cron-job.org** calls the app every 10 minutes, so it never sleeps and scheduled
  automations run on time.

No card needed. Takes about 20 minutes. Do the steps in order — each one needs something
from the one before.

## 1. Supabase: create the database

1. Go to <https://supabase.com> → **Start your project** → sign in with GitHub.
2. **New project**:
   - Name: `offerloop`
   - Database password: click **Generate a password**, then **copy it somewhere safe** —
     you need it in a minute and Supabase won't show it again.
   - Region: **Southeast Asia (Singapore)** (same region as Render = faster).
   - Plan: **Free**.
3. Wait a minute or two until the project is ready.
4. Click **Connect** (top of the project page) → **Connection String** → pick the
   **Session pooler** connection string, which looks like:

   ```
   postgresql://postgres.abcdefghij:[YOUR-PASSWORD]@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres
   ```

5. Copy it and replace `[YOUR-PASSWORD]` (brackets included) with your database password.
   This full line is your **`DATABASE_URL`**.

> Use the **Session pooler** string, not "Direct connection": the direct one needs IPv6,
> which Render may not have.
>
> If your password contains `@ # / ? : %`, the link breaks. Easiest fix: Project Settings →
> Database → **Reset database password** to one with only letters and numbers.

You don't need to create any tables: on every start the server applies its migrations (the
`platform` schema), then copies any data from older versions (the `offerloop_kv` table) into the
tables once (look for `[data] … done` in the logs).

## 2. Render: deploy the app

1. Go to <https://render.com> → sign in with GitHub.
2. **New → Blueprint** → connect **ddhruv8824/offerloop**. Render reads `render.yaml` and
   shows one free web service, **offerloop**.
3. Fill in:
   - **DATABASE_URL**: the line from step 1.
   - **ADMIN_EMAILS**: your email.
   - **SUPABASE_URL** and **SUPABASE_ANON_KEY**: Supabase → **Connect** → **App Frameworks** →
     Next.js (then do the sign-in settings in
     [Running Offerloop](../apps/platform/content/docs/running-offerloop.md#turn-on-accounts)).
     Leave them empty for a private one-person install (then set `APP_PASSWORD` instead).
   - Leave the others empty for now.
4. **Apply**. The first build takes about 5–10 minutes (**Logs** tab).
5. When it's live, copy its address, e.g. `https://offerloop-xxxx.onrender.com`.
6. Check it's using the database: open `https://offerloop-xxxx.onrender.com/api/health`.
   It should say `"storage":"database"`. (`"files"` means `DATABASE_URL` is missing.)
   On every start, before the site comes up, the server brings the database tables up to
   date (`prisma migrate deploy`, in the **Logs** tab). If that fails, the new version doesn't
   start and the old one keeps running.
7. Open the site and sign up with your admin email — you're in. Invite others from the
   **Admin** page.

**If Render asks for a card** or the Blueprint fails, create the service by hand instead:
**New → Web Service** → the repo → Language **Docker**, Region **Singapore**, Instance type
**Free**, Health Check Path `/api/health` → **Environment Variables**:

| Key | Value |
|---|---|
| `DATABASE_URL` | the line from step 1 |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | from Supabase → Connect (accounts) |
| `ADMIN_EMAILS` | your email |
| `INBOX_SECRET` | any long random text (e.g. 40 letters and digits) |
| `CRON_SECRET` | another long random text, different from the one above |
| `NODE_OPTIONS` | `--max-old-space-size=384` |

## 3. cron-job.org: keep it awake

1. In Render → offerloop → **Environment**, copy the value of **`CRON_SECRET`**.
2. Go to <https://cron-job.org> → sign up (free) → **Create cronjob**:
   - Title: `Offerloop`
   - URL: `https://offerloop-xxxx.onrender.com/api/automations/tick` (your address)
   - Schedule: **every 10 minutes**
   - **Advanced** tab:
     - Request method: **POST**
     - Headers: add `Authorization` with value `Bearer <your CRON_SECRET>` (the word
       `Bearer`, a space, then the secret)
3. Save, then **Test run**: it should answer **200** with something like `{"started":[]}`.
   A 401 means the header is wrong; a 404 means `CRON_SECRET` isn't set on Render.

## 4. Check everything

- **Resume Studio**: add your AI key in AI settings, upload a resume, run one tailoring.
- **Dashboard**: run a job search. Some job sites block cloud servers; if the feed stays
  empty, check which source failed.
- **Survives a restart**: Render → **Manual Deploy → Restart service**, then reload —
  your resume and workflows are still there.

## Gmail → Tracker (optional)

1. Google Cloud Console → Credentials → your OAuth client → add the redirect URI
   `https://offerloop-xxxx.onrender.com/api/inbox/google/callback`.
2. Render → offerloop → **Environment** → set `GOOGLE_CLIENT_ID` and
   `GOOGLE_CLIENT_SECRET` → save (it redeploys).

## Everyday use

| Task | How |
|---|---|
| Deploy new code | Push to `main` — Render deploys it automatically |
| See logs | Render → offerloop → **Logs** |
| Change a setting | Render → offerloop → **Environment** → edit → save |
| See your data | Supabase → **Table Editor** → schema `platform` (users, workflows, applications, resume_versions, learning_items, invite_codes…) |
| Own domain | Render → **Settings → Custom Domains**, then set `PUBLIC_URL` to `https://` + it (under a path: [see below](#under-a-path-on-your-own-domain-eg-examplecomofferloop)) |

## Removing offerloop_kv (the old data table, optional)

Older versions kept everything in one table, `public.offerloop_kv`. The site no longer reads or
writes it: on start it copied everything into the `platform` tables (once). The old table stays
until **you** remove it. Do this only once the site has run on this version and you've checked
your data. On your PC, in the repository:

```bash
cd apps/platform
export DATABASE_URL="<the Session pooler string>"
```

1. **Check.** Every line should say `ok`:

   ```bash
   npx tsx scripts/offerloop-kv.ts verify
   ```

   A `MISS` line names what isn't in the tables. The usual reason is in brackets (e.g. a workflow
   you deleted since). If the copy steps aren't finished, restart the service, or run
   `npx tsx scripts/copy-kv-to-tables.ts` (safe to repeat) and check again.
   Writes the old version made *during* the deploy (a few seconds) can be missing: running the
   copy script again brings them in.

2. **Back up** (two copies: one this script can restore, one plain SQL):

   ```bash
   npx tsx scripts/offerloop-kv.ts backup --out offerloop_kv-backup.jsonl
   pg_dump "$DATABASE_URL" --table=public.offerloop_kv --data-only --column-inserts > offerloop_kv-backup.sql
   ```

   Keep both files private (they hold your old data; saved keys inside stay encrypted).

3. **Use the site** for a while (sign in, run a workflow, open Resume Studio, Learn and DSA).

4. **Remove** the table:

   ```bash
   npx tsx scripts/offerloop-kv.ts drop --backup offerloop_kv-backup.jsonl --yes-drop-offerloop-kv
   ```

   It refuses unless every copy step has finished and the backup holds exactly what the table
   holds now (same rows, same values); then it removes only `public.offerloop_kv`.

If you ever need it back: `npx tsx scripts/offerloop-kv.ts restore --backup offerloop_kv-backup.jsonl`
(or `psql "$DATABASE_URL" -f offerloop_kv-backup.sql` after creating the table).

## Under a path on your own domain (e.g. example.com/offerloop)

Offerloop can share a domain with another site: the app at `https://www.example.com/offerloop`,
and the rest of the domain (`/`) showing, say, a portfolio. Offerloop answers for the whole
domain and fetches the other site for every address outside `/offerloop`.

1. Deploy the other site on its own (e.g. a Render **Static Site**) and note its
   `onrender.com` address.
2. On the Offerloop service, set (**Environment**):
   - `BASE_PATH` = `/offerloop`
   - `PORTFOLIO_URL` = the other site's address, e.g. `https://portfolio-xxxx.onrender.com`
   - `PUBLIC_URL` = your domain **without** the path, e.g. `https://www.example.com`
3. **Settings → Health Check Path** = `/offerloop/api/health`.
4. `BASE_PATH` and `PORTFOLIO_URL` are built into the app, so after changing them run
   **Manual Deploy → Clear build cache & deploy**.
5. Move the custom domains (`example.com`, `www.example.com`) from the other site to the
   Offerloop service: remove them there, add them under Offerloop → **Settings → Custom
   Domains**. The root's `A` record stays; point the `www` `CNAME` at the Offerloop service's
   `onrender.com` address (Render shows it when you add the domain).
6. Every Offerloop address gains the path:
   - pinger: `https://www.example.com/offerloop/api/automations/tick`
   - Gmail redirect URI: `https://www.example.com/offerloop/api/inbox/google/callback`
   - Supabase → Authentication → URL Configuration: Site URL `https://www.example.com/offerloop`,
     redirect URL `https://www.example.com/offerloop/auth/callback`
   - Hirist agent's `OFFERLOOP_URL`: `https://www.example.com/offerloop` (the Automations page
     shows it)

[`render.yaml`](../render.yaml) is set up this way for www.ddhruvvv.tech.

## Limits of the free plans

- **Render free hours**: enough for one service awake all month. If another free service
  (e.g. an old project) also runs, the hours run out before the month ends — delete what
  you don't use.
- **Deploys** take the site offline for about a minute.
- **Supabase** pauses a free project after about a week with no activity; the 10-minute
  pinger keeps it active. If it ever pauses (pinger stopped), open the Supabase project and
  click **Restore**.
- **Storage**: Supabase's free database (about 500 MB) is far more than Offerloop needs.
- Free-plan limits change — check Render's and Supabase's pricing pages if something stops.

## Signal alerts

Each person sets up their own on **Automations → Signal alerts** — see the
[Signal guide](../apps/platform/content/docs/signal.md). (On a one-person install,
`SIGNAL_PHONE` and `SIGNAL_CALLMEBOT_KEY` in the environment still work.)

// The old key/value table (public.offerloop_kv): check that everything in it reached the tables,
// back it up, and — only when you say so — remove it. The site no longer reads or writes it
// (only the one-time copy reads it), so removing it changes nothing for the site.
//
//   cd apps/platform
//   export DATABASE_URL="<Supabase session pooler string>"
//
//   npx tsx scripts/offerloop-kv.ts verify                 # what's in it, and is it all in the tables?
//   npx tsx scripts/offerloop-kv.ts backup [--out FILE]    # every row, as JSON lines (default: offerloop_kv-<time>.jsonl)
//   npx tsx scripts/offerloop-kv.ts drop --backup FILE --yes-drop-offerloop-kv
//   npx tsx scripts/offerloop-kv.ts restore --backup FILE  # put it back from a backup (if ever needed)
//
// drop refuses unless every copy step has finished, and the backup file holds exactly the rows
// the table holds now (same keys, same values). Nothing else is ever deleted.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { closeDatabase, database, databaseConfigured } from "@offerloop/database";
import { legacyKv, legacyKvCount, legacyKvExists } from "@offerloop/database/legacy-kv";
import { emailKey, normalCode, type Member } from "@/lib/server/auth/members";
import { STEPS } from "@/lib/server/data-migrations";
import type { OldInvites, OldMarket, OldUserData } from "@/lib/server/legacy-types";

type Row = { key: string; value: string; updated_at: string };
const BATCH = 500;

const arg = (name: string) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
};

/** Steps that haven't finished (the server runs them at start). */
async function unfinishedSteps(): Promise<string[]> {
  const done = await database().dataMigration.findMany({ where: { finishedAt: { not: null } }, select: { name: true } });
  const names = new Set(done.map((d) => d.name));
  return STEPS.map((s) => s.name).filter((n) => !names.has(n));
}

/** Every row, in key order, a batch at a time. */
async function* allRows(): AsyncGenerator<Row> {
  let after = "";
  for (;;) {
    const rows = await database().$queryRaw<Row[]>`
      SELECT key, value, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
      FROM public.offerloop_kv WHERE key COLLATE "C" > ${after} ORDER BY key COLLATE "C" LIMIT ${BATCH}`;
    if (!rows.length) return;
    yield* rows;
    after = rows[rows.length - 1].key;
  }
}

const rowHash = (r: { key: string; value: string }) => createHash("sha256").update(r.key).update("\0").update(r.value).digest("hex");

/* ── verify ──────────────────────────────────────────────────────────────────────────────── */

async function verify(): Promise<boolean> {
  if (!(await legacyKvExists())) {
    console.log("offerloop_kv isn't there (already removed): nothing to check.");
    return true;
  }
  const db = database();
  let ok = true;
  const line = (good: boolean, text: string) => {
    if (!good) ok = false;
    console.log(`${good ? "ok  " : "MISS"} ${text}`);
  };
  const note = (text: string) => console.log(`     ${text}`);

  // What's in it, by area.
  const areas = await db.$queryRaw<Array<{ area: string; n: number }>>`
    SELECT split_part(key, '/', 1) || '/' || split_part(key, '/', 2) AS area, count(*)::int AS n
    FROM public.offerloop_kv GROUP BY 1 ORDER BY 1`;
  console.log(`offerloop_kv: ${await legacyKvCount()} rows`);
  for (const a of areas) note(`${a.area.padEnd(28)} ${a.n}`);
  console.log("");

  const unfinished = await unfinishedSteps();
  line(!unfinished.length, unfinished.length ? `copy steps not finished: ${unfinished.join(", ")} (start the site, or run scripts/copy-kv-to-tables.ts)` : `all ${STEPS.length} copy steps finished`);

  const users = new Map((await db.user.findMany({ select: { id: true, email: true } })).map((u) => [u.id, u.email]));
  const accounts = legacyKv("accounts");
  const platform = legacyKv("platform");
  const redline = legacyKv("redline");

  // Members.
  const members = (await accounts.list<Member>("members/")).map((e) => e.key.slice("members/".length));
  const lostMembers = members.filter((m) => !users.has(m));
  line(!lostMembers.length, `members: ${members.length} in offerloop_kv, ${members.length - lostMembers.length} in users` + (lostMembers.length ? ` — not in users: ${lostMembers.join(", ")}` : ""));

  // Invite codes and sign-ups.
  const codes = ((await accounts.get<OldInvites>("invites"))?.codes ?? []).map((c) => normalCode(String(c?.code ?? ""))).filter(Boolean);
  const haveCodes = new Set((await db.inviteCode.findMany({ select: { code: true } })).map((c) => c.code));
  const lostCodes = codes.filter((c) => !haveCodes.has(c));
  line(!lostCodes.length, `invite codes: ${codes.length} in offerloop_kv, ${codes.length - lostCodes.length} in invite_codes` + (lostCodes.length ? ` — missing: ${lostCodes.join(", ")}` : ""));
  const pending = (await accounts.keys("pending/")).map((k) => k.slice("pending/".length));
  const havePending = new Set((await db.pendingSignup.findMany({ select: { emailHash: true } })).map((p) => p.emailHash));
  const joined = new Set([...users.values()].map(emailKey));
  const lostPending = pending.filter((h) => !havePending.has(h) && !joined.has(h));
  line(!lostPending.length, `pending sign-ups: ${pending.length} in offerloop_kv; ${pending.length - lostPending.length} in pending_signups or already joined` + (lostPending.length ? ` — ${lostPending.length} missing` : ""));

  // Each member's data.
  const totals = {
    workflows: [0, 0], runs: [0, 0], queue: [0, 0], learning: [0, 0], agents: [0, 0],
    settings: [0, 0], profiles: [0, 0], cards: [0, 0], dsa: [0, 0], versions: [0, 0],
  };
  let settingsChanged = 0;
  for (const uid of users.keys()) {
    let doc: OldUserData | null = null;
    try {
      doc = await platform.get<OldUserData>(`users/${uid}/automations`);
    } catch {
      line(false, `${uid}: their automations document is damaged (it was not copied)`);
    }
    const ids = <T extends { id?: unknown }>(list: unknown) => (Array.isArray(list) ? (list as T[]).map((x) => String(x?.id ?? "")).filter(Boolean) : []);
    const count = async (kind: keyof typeof totals, want: string[], have: () => Promise<string[]>) => {
      if (!want.length) return;
      const got = new Set(await have());
      totals[kind][0] += want.length;
      totals[kind][1] += want.filter((id) => got.has(id)).length;
    };
    await count("workflows", ids(doc?.workflows), async () => (await db.workflow.findMany({ where: { userId: uid }, select: { id: true } })).map((r) => r.id));
    await count("runs", ids(doc?.runs), async () => (await db.workflowRun.findMany({ where: { userId: uid }, select: { id: true } })).map((r) => r.id));
    await count("queue", ids(doc?.applyQueue), async () => (await db.applyQueueItem.findMany({ where: { userId: uid }, select: { id: true } })).map((r) => r.id));
    const keys = Array.isArray(doc?.learning) ? doc.learning.map((l) => String(l?.key ?? "")).filter(Boolean) : [];
    await count("learning", keys, async () => (await db.learningItem.findMany({ where: { userId: uid }, select: { key: true } })).map((r) => r.key));
    if (doc?.agent?.keyHash) {
      totals.agents[0]++;
      if (await db.agentKey.findUnique({ where: { userId: uid } })) totals.agents[1]++;
    }

    // Settings: the saved (encrypted) keys are copied as they were, so they compare equal —
    // unless the person saved new ones since.
    const saved = await db.userSettings.findUnique({ where: { userId: uid } });
    for (const [old, now] of [[doc?.signal?.keyBox, saved?.signalKeyBox], [doc?.ai?.keyBox, saved?.aiKeyBox]] as const) {
      if (!old) continue;
      totals.settings[0]++;
      if (now) totals.settings[1]++;
      if (now && now !== old) settingsChanged++;
    }

    // What the browser synced: the profile, the Tracker's cards, DSA progress.
    const synced = async (name: string) => {
      try {
        return (await platform.get<{ value?: Record<string, unknown> }>(`users/${uid}/docs/${name}`))?.value ?? null;
      } catch {
        line(false, `${uid}: their ${name} document is damaged (it was not copied)`);
        return null;
      }
    };
    const profile = await synced("profile");
    if (profile || doc?.profile) {
      totals.profiles[0]++;
      if (await db.careerProfile.findUnique({ where: { userId: uid }, select: { userId: true } })) totals.profiles[1]++;
    }
    const tracker = await synced("tracker");
    await count("cards", ids(tracker?.cards), async () => (await db.application.findMany({ where: { userId: uid }, select: { id: true } })).map((r) => r.id));
    const dsa = (await synced("dsa")) as { status?: Record<string, unknown>; saved?: unknown[] } | null;
    const slugs = [...new Set([...Object.keys(dsa?.status ?? {}), ...(Array.isArray(dsa?.saved) ? dsa.saved.map(String) : [])])];
    await count("dsa", slugs, async () => (await db.dsaProgress.findMany({ where: { userId: uid }, select: { slug: true } })).map((r) => r.slug));

    // Resume Studio's tailored versions.
    const versions = (await redline.keys(`workspaces/${uid}/versions/`)).map((k) => k.split("/").pop()!);
    await count("versions", versions, async () => (await db.resumeVersion.findMany({ where: { userId: uid }, select: { id: true } })).map((r) => r.id));
  }
  const people = (label: string, [want, have]: number[], why: string) =>
    line(want === have, `${label}: ${want} in offerloop_kv, ${have} in the tables` + (want !== have ? ` — ${want - have} not there (${why})` : ""));
  people("workflows", totals.workflows, "deleted since, or another person's has the same id");
  people("workflow runs", totals.runs, "older than the history keeps, or deleted with their workflow");
  people("apply queue", totals.queue, "cleared since");
  people("learn tools", totals.learning, "removed since");
  people("job agent keys", totals.agents, "disconnected since");
  people("saved Signal / AI keys", totals.settings, "removed since");
  if (settingsChanged) note(`${settingsChanged} of them were replaced by keys saved since (newer data is kept)`);
  people("profiles", totals.profiles, "not filled in enough to copy");
  people("tracker cards", totals.cards, "deleted since");
  people("dsa questions", totals.dsa, "unmarked since");
  people("tailored resumes", totals.versions, "deleted since");

  // Shared data.
  const scans = Object.keys((await platform.get<OldMarket>("market").catch(() => null))?.marketScans ?? {});
  const haveScans = new Set((await db.salaryMarketScan.findMany({ select: { role: true } })).map((s) => s.role));
  const lostScans = scans.filter((r) => !haveScans.has(r));
  line(!lostScans.length, `salary market samples: ${scans.length} roles in offerloop_kv, ${scans.length - lostScans.length} in salary_market_scans`);
  const jds = (await redline.keys("jd_cache/")).map((k) => k.slice("jd_cache/".length));
  const haveJds = new Set((await db.jdAnalysisCache.findMany({ select: { key: true } })).map((j) => j.key));
  const lostJds = jds.filter((k) => !haveJds.has(k));
  line(!lostJds.length, `jd analyses: ${jds.length} in offerloop_kv, ${jds.length - lostJds.length} in jd_analysis_cache`);

  // Resume Studio: members' workspaces with a resume.
  const workspaces = (await redline.allKeys("workspaces/")).map((k) => /^workspaces\/([^/]+)\/current_resume$/.exec(k.key)?.[1]).filter((w): w is string => !!w);
  const mine = workspaces.filter((w) => users.has(w));
  const haveResumes = new Set((await db.$queryRaw<Array<{ user_id: string }>>`SELECT user_id FROM platform.resume_workspaces WHERE resume IS NOT NULL`).map((r) => r.user_id));
  const lostResumes = mine.filter((w) => !haveResumes.has(w));
  line(!lostResumes.length, `resumes: ${mine.length} members' workspaces in offerloop_kv, ${mine.length - lostResumes.length} in resume_workspaces`);
  if (workspaces.length > mine.length) note(`${workspaces.length - mine.length} browser workspaces from before accounts (not a member's; each was copied when its browser opened Resume Studio, if it did)`);

  console.log("");
  console.log(ok ? "Everything in offerloop_kv is in the tables." : "Some entries aren't in the tables: check the MISS lines (the reasons in brackets are the usual ones).");
  return ok;
}

/* ── backup ──────────────────────────────────────────────────────────────────────────────── */

async function backup(): Promise<void> {
  if (!(await legacyKvExists())) throw new Error("offerloop_kv isn't there: nothing to back up.");
  const out = arg("--out") ?? `offerloop_kv-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
  if (existsSync(out)) throw new Error(`${out} already exists: pick another --out.`);
  const file = createWriteStream(out, { flags: "wx", mode: 0o600 });
  const write = async (line: string) => {
    if (!file.write(line + "\n")) await once(file, "drain");
  };
  let rows = 0;
  const all = createHash("sha256");
  await write(JSON.stringify({ offerloop_kv_backup: 1, at: new Date().toISOString() }));
  for await (const r of allRows()) {
    await write(JSON.stringify(r));
    all.update(rowHash(r));
    rows++;
  }
  file.end();
  await once(file, "finish");
  console.log(`Backed up ${rows} rows to ${out} (checksum ${all.digest("hex").slice(0, 16)}).`);
  console.log("It holds everything the old table held (encrypted keys stay encrypted, but keep the file private).");
  console.log("A second, database-level copy is a good idea too:");
  console.log('  pg_dump "$DATABASE_URL" --table=public.offerloop_kv --data-only --column-inserts > offerloop_kv.sql');
}

/** The rows of a backup file. */
async function readBackup(path: string): Promise<Row[]> {
  if (!existsSync(path)) throw new Error(`${path} not found.`);
  const lines = createInterface({ input: createReadStream(path, "utf8"), crlfDelay: Infinity });
  const rows: Row[] = [];
  let header = false;
  for await (const line of lines) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line);
    if (!header) {
      if (parsed?.offerloop_kv_backup !== 1) throw new Error(`${path} isn't a backup made by this script.`);
      header = true;
      continue;
    }
    if (typeof parsed?.key !== "string" || typeof parsed?.value !== "string") throw new Error(`${path}: a damaged line.`);
    rows.push(parsed);
  }
  if (!header) throw new Error(`${path} is empty.`);
  return rows;
}

/* ── drop ────────────────────────────────────────────────────────────────────────────────── */

async function drop(): Promise<void> {
  const file = arg("--backup");
  if (!file || !process.argv.includes("--yes-drop-offerloop-kv")) {
    throw new Error("drop needs --backup FILE (made by `backup`) and --yes-drop-offerloop-kv.");
  }
  if (!(await legacyKvExists())) {
    console.log("offerloop_kv isn't there: already removed.");
    return;
  }
  const unfinished = await unfinishedSteps();
  if (unfinished.length) throw new Error(`Not removed: copy steps not finished: ${unfinished.join(", ")}.`);
  const saved = new Map((await readBackup(file)).map((r) => [r.key, rowHash(r)]));

  await database().$transaction(
    async (tx) => {
      // Nobody changes it while we compare and remove it.
      await tx.$executeRaw`LOCK TABLE public.offerloop_kv IN ACCESS EXCLUSIVE MODE`;
      const now = await tx.$queryRaw<Array<{ key: string; value: string }>>`SELECT key, value FROM public.offerloop_kv`;
      const changed = now.filter((r) => saved.get(r.key) !== rowHash(r)).map((r) => r.key);
      if (now.length !== saved.size || changed.length) {
        throw new Error(
          `Not removed: the backup doesn't match the table (table ${now.length} rows, backup ${saved.size}` +
            (changed.length ? `; new or changed since: ${changed.slice(0, 5).join(", ")}${changed.length > 5 ? "…" : ""}` : "") +
            "). Make a fresh backup and try again.",
        );
      }
      await tx.$executeRaw`DROP TABLE public.offerloop_kv`;
    },
    { timeout: 120_000 },
  );
  console.log(`Removed offerloop_kv (${saved.size} rows; they're in ${file}).`);
}

/* ── restore ─────────────────────────────────────────────────────────────────────────────── */

async function restore(): Promise<void> {
  const file = arg("--backup");
  if (!file) throw new Error("restore needs --backup FILE.");
  const rows = await readBackup(file);
  await database().$transaction(
    async (tx) => {
      await tx.$executeRaw`
        CREATE TABLE IF NOT EXISTS public.offerloop_kv (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`;
      for (let i = 0; i < rows.length; i += BATCH) {
        for (const r of rows.slice(i, i + BATCH)) {
          // A row already there is left as it is.
          await tx.$executeRaw`
            INSERT INTO public.offerloop_kv (key, value, updated_at) VALUES (${r.key}, ${r.value}, ${new Date(r.updated_at)})
            ON CONFLICT (key) DO NOTHING`;
        }
      }
    },
    { timeout: 600_000 },
  );
  console.log(`Restored offerloop_kv from ${file} (${rows.length} rows; rows already there were kept).`);
}

async function main() {
  if (!databaseConfigured()) throw new Error("Set DATABASE_URL to the database the site uses.");
  const command = process.argv[2];
  if (command === "verify") {
    if (!(await verify())) process.exitCode = 1;
  } else if (command === "backup") await backup();
  else if (command === "drop") await drop();
  else if (command === "restore") await restore();
  else throw new Error("Usage: npx tsx scripts/offerloop-kv.ts verify | backup [--out FILE] | drop --backup FILE --yes-drop-offerloop-kv | restore --backup FILE");
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDatabase());

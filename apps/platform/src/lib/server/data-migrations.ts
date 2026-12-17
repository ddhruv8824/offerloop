// Server only. One-time data steps: copying data saved before the database tables existed (in
// offerloop_kv) into the tables. The server runs every step not done yet when it starts
// (instrumentation.ts), once; the data_migrations table records which are done.
//
// Every step is safe to repeat: rows already in a table are left as they are, so nothing is
// copied twice and newer data is never overwritten. Steps only read offerloop_kv — the old
// copies stay there until you decide to remove them. To run them again by hand:
//
//   cd apps/platform && DATABASE_URL="…" npx tsx scripts/copy-kv-to-tables.ts
import { database, databaseConfigured } from "@offerloop/database";
import { copyOldWorkspace, type WorkspaceCopy } from "@offerloop/resume-studio/server";
import type { ApplyItem } from "@/lib/apply-queue";
import type { StudyNotes } from "@/lib/learn";
import type { SalaryObservation } from "@/lib/salary";
import { startingTracker } from "@/lib/tracker-core";
import type { CareerProfile } from "@/lib/types";
import type { WorkflowRun } from "@/lib/workflow-defs";
import { authMode, LOCAL_USER } from "./auth/config";
import { oldMembers } from "./auth/members";
import { importItems } from "./repos/apply-queue";
import { importDsa } from "./repos/dsa";
import { importLearning } from "./repos/learning";
import { importProfile, parseCareerProfile } from "./repos/profiles";
import { importRuns } from "./repos/runs";
import { recordObservations } from "./repos/salary";
import { importSettings } from "./repos/settings";
import { cleanTracker, startTracker } from "./repos/tracker";
import { addUserIfMissing, ensureLocalUser, userIds } from "./repos/users";
import { importWorkflows } from "./repos/workflows";
import { platformStorage, type OldUserData } from "./store";

/** Pay data: the shared "market" document (and the document from before accounts, if still there). */
export async function copySalaries(): Promise<string> {
  const s = platformStorage();
  const found: SalaryObservation[] = [];
  for (const key of ["market", "automations"]) {
    const doc = await s.get<{ salaryObservations?: SalaryObservation[] }>(key);
    found.push(...(doc?.salaryObservations ?? []));
  }
  // Older sightings first, so the newest of each posting is the one written.
  found.sort((a, b) => a.seenAt.localeCompare(b.seenAt));
  const copied = found.length ? await recordObservations(found, { keepExisting: true }) : 0;
  return `salary observations: ${found.length} found, ${copied} postings offered to the table (existing rows kept; older than 120 days dropped)`;
}

/* ── Phase 2: people, profiles, settings, workflows and the Tracker ───────────────────────── */

/** Members, from where they were kept before the users table ("accounts/members/<uid>"). */
export async function copyMembers(): Promise<string> {
  const members = await oldMembers();
  let added = 0;
  const unusable: string[] = [];
  for (const m of members) {
    if (!m.email || (m.role !== "admin" && m.role !== "member") || Number.isNaN(Date.parse(m.joinedAt))) {
      unusable.push(m.uid);
      continue;
    }
    if (await addUserIfMissing(m)) added++;
  }
  if (authMode() === "single") await ensureLocalUser(LOCAL_USER);
  return (
    `members: ${members.length} found, ${added} added to users (existing rows kept)` +
    (unusable.length ? `; not copied (incomplete record, left as it is): ${unusable.join(", ")}` : "")
  );
}

/** Everyone with data in offerloop_kv: their automations document, or a synced profile or Tracker. */
async function peopleWithData(): Promise<string[]> {
  const rows = await database().$queryRaw<Array<{ key: string }>>`
    SELECT key FROM public.offerloop_kv
    WHERE key LIKE 'platform/users/%/automations' OR key LIKE 'platform/users/%/docs/profile' OR key LIKE 'platform/users/%/docs/tracker'`;
  return [...new Set(rows.map((r) => r.key.split("/")[2]))].sort();
}

export interface PersonCopy {
  workflows: number;
  workflowClashes: string[];
  runs: number;
  queue: number;
  settings: string[];
  profile: boolean;
  tracker: { cards: number; dropped: number } | null;
}

/**
 * Copy one person's data from offerloop_kv into the tables: workflows (with the jobs each has
 * seen), runs, the apply queue, settings, the profile and the Tracker. Only fills what's
 * missing: rows already there are kept, a profile already saved isn't replaced, and a Tracker
 * already started isn't touched. Reads offerloop_kv, never changes it.
 */
export async function copyPersonIn(uid: string): Promise<PersonCopy> {
  const s = platformStorage();
  const doc = ((await s.get<OldUserData>(`users/${uid}/automations`)) ?? {}) as OldUserData;
  const synced = <T>(v: { value?: T } | null) => v?.value ?? null;
  const profileDoc = synced(await s.get<{ value?: unknown }>(`users/${uid}/docs/profile`));
  const trackerDoc = synced(await s.get<{ value?: unknown }>(`users/${uid}/docs/tracker`));

  // Workflows before runs, so runs link to their workflow.
  const wf = await importWorkflows(uid, Array.isArray(doc.workflows) ? doc.workflows : [], doc.seenJobs && typeof doc.seenJobs === "object" ? doc.seenJobs : {});
  const runs = await importRuns(uid, Array.isArray(doc.runs) ? (doc.runs as WorkflowRun[]) : []);
  const queue = await importItems(uid, Array.isArray(doc.applyQueue) ? (doc.applyQueue as ApplyItem[]) : []);
  const settings = await importSettings(uid, { signal: doc.signal, ai: doc.ai, signalLast: doc.signalLast });

  // The profile the browser synced (complete), else the part workflows were given (no name).
  let profile: CareerProfile | null = parseCareerProfile(profileDoc);
  if (!profile && doc.profile) profile = parseCareerProfile({ name: "", headline: "", ...doc.profile });
  const profileAdded = profile ? await importProfile(uid, profile) : false;

  let tracker: PersonCopy["tracker"] = null;
  if (trackerDoc) {
    const { state, dropped } = cleanTracker(trackerDoc);
    const started = await startTracker(uid, state, () => startingTracker());
    if (started.started) tracker = { cards: state.cards.length, dropped };
  }
  return { workflows: wf.added, workflowClashes: wf.clashes, runs: runs.added, queue, settings: settings, profile: profileAdded, tracker };
}

/** Everyone's data (members only: the tables' rows must belong to someone in users). */
export async function copyPeople(): Promise<string[]> {
  const members = new Set(await userIds());
  const people = await peopleWithData();
  const totals = { people: 0, workflows: 0, runs: 0, queue: 0, settings: 0, profiles: 0, trackers: 0, cards: 0, dropped: 0 };
  const clashes: string[] = [];
  const notMembers: string[] = [];
  const failed: string[] = [];
  for (const uid of people) {
    if (!members.has(uid)) {
      notMembers.push(uid);
      continue;
    }
    try {
      const c = await copyPersonIn(uid);
      totals.people++;
      totals.workflows += c.workflows;
      totals.runs += c.runs;
      totals.queue += c.queue;
      totals.settings += c.settings.length;
      if (c.profile) totals.profiles++;
      if (c.tracker) {
        totals.trackers++;
        totals.cards += c.tracker.cards;
        totals.dropped += c.tracker.dropped;
      }
      clashes.push(...c.workflowClashes.map((id) => `${uid}:${id}`));
    } catch (err) {
      // One person's damaged data must not stop everyone else's.
      failed.push(`${uid} (${err instanceof Error ? err.message.split("\n")[0].slice(0, 160) : err})`);
    }
  }
  return [
    `people: ${people.length} with data, ${totals.people} copied`,
    `workflows: ${totals.workflows} copied (existing ones kept)` + (clashes.length ? `; not copied — another person's workflow has the same id: ${clashes.join(", ")}` : ""),
    `workflow runs: ${totals.runs} more copied · apply queue: ${totals.queue} more copied`,
    `settings: ${totals.settings} copied (Signal, AI key, last Signal message; keys stay encrypted)`,
    `profiles: ${totals.profiles} copied (skills into skills / user_skills)`,
    `trackers: ${totals.trackers} copied, ${totals.cards} cards` + (totals.dropped ? `, ${totals.dropped} unusable entries left out` : ""),
    ...(notMembers.length ? [`not copied — not a member (their data stays in offerloop_kv): ${notMembers.join(", ")}`] : []),
    ...(failed.length ? [`not copied — couldn't read their data (it stays in offerloop_kv): ${failed.join("; ")}`] : []),
  ];
}

/**
 * Turn on the foreign keys added NOT VALID (runs and queue items → users, runs → workflows) now
 * that the people and workflows are in. Runs whose workflow was deleted lose the link (the run
 * stays). If rows still point to someone not in users, the key stays NOT VALID (new rows are
 * checked anyway) and the step says who — nothing is deleted.
 */
export async function validateKeys(): Promise<string[]> {
  const db = database();
  const unlinked = await db.$executeRaw`
    UPDATE platform.workflow_runs r SET workflow_id = NULL
    WHERE workflow_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM platform.workflows w WHERE w.id = r.workflow_id)`;
  const lines = [`runs of deleted workflows: ${unlinked} unlinked (kept in the history)`];
  const keys: Array<[table: string, name: string]> = [
    ["workflow_runs", "workflow_runs_user_id_fkey"],
    ["workflow_runs", "workflow_runs_workflow_id_fkey"],
    ["apply_queue", "apply_queue_user_id_fkey"],
  ];
  for (const [table, name] of keys) {
    try {
      await db.$executeRawUnsafe(`ALTER TABLE platform."${table}" VALIDATE CONSTRAINT "${name}"`);
      lines.push(`${name}: checked`);
    } catch {
      const orphans = await db.$queryRawUnsafe<Array<{ user_id: string }>>(
        `SELECT DISTINCT user_id FROM platform."${table}" t WHERE NOT EXISTS (SELECT 1 FROM platform.users u WHERE u.id = t.user_id) LIMIT 20`,
      );
      lines.push(`${name}: left unchecked — rows of people not in users: ${orphans.map((o) => o.user_id).join(", ") || "?"} (nothing deleted)`);
    }
  }
  return lines;
}

/* ── Phase 3: Resume Studio, Learn and DSA ────────────────────────────────────────────────── */

export interface StudyCopy {
  resume: WorkspaceCopy | null;
  learning: { items: number; notes: number };
  dsa: number;
}

/**
 * Copy one person's Resume Studio workspace (resume, master profile, tailored versions, run
 * logs, chat), Learn list (with its study notes) and DSA progress from offerloop_kv into the
 * tables. Only fills what's missing, so running it again changes nothing. Reads offerloop_kv,
 * never changes it.
 */
export async function copyStudyIn(uid: string): Promise<StudyCopy> {
  const s = platformStorage();
  const doc = ((await s.get<OldUserData>(`users/${uid}/automations`)) ?? {}) as OldUserData;
  const learning = await importLearning(uid, Array.isArray(doc.learning) ? doc.learning : [], async (key) => {
    try {
      return await s.get<StudyNotes>(`users/${uid}/learn-notes/${key}`);
    } catch {
      return null; // a damaged or odd key: the tool is copied without its notes
    }
  });
  const dsa = await importDsa(uid, (await s.get<{ value?: unknown }>(`users/${uid}/docs/dsa`))?.value ?? null);
  const resume = await copyOldWorkspace(uid, uid);
  return { resume, learning, dsa };
}

/**
 * On a one-person install, Resume Studio kept each browser's workspace under its own random id
 * (not "local"): the most recently changed one with a resume (that isn't a member's own) becomes
 * the local user's, if they have none yet. The others stay in offerloop_kv.
 */
async function adoptBrowserWorkspace(): Promise<{ from: string; copy: WorkspaceCopy } | null> {
  const rows = await database().$queryRaw<Array<{ key: string }>>`
    SELECT key FROM public.offerloop_kv
    WHERE key LIKE 'redline/workspaces/%/current_resume'
      AND split_part(key, '/', 3) NOT IN (SELECT id FROM platform.users)
    ORDER BY updated_at DESC LIMIT 1`;
  const from = rows[0]?.key.split("/")[2];
  if (!from) return null;
  const copy = await copyOldWorkspace(from, LOCAL_USER.id, { onlyIntoEmpty: true });
  return copy?.resume ? { from, copy } : null;
}

/** Everyone's Resume Studio, Learn and DSA data (members only). */
export async function copyStudy(): Promise<string[]> {
  const members = await userIds();
  const totals = { resumes: 0, profiles: 0, versions: 0, runs: 0, chatTurns: 0, learn: 0, notes: 0, dsa: 0, dsaPeople: 0 };
  const addResume = (c: WorkspaceCopy) => {
    totals.resumes += Number(c.resume);
    totals.profiles += Number(c.masterProfile);
    totals.versions += c.versions;
    totals.runs += c.runs;
    totals.chatTurns += c.chatTurns;
    unreadable.push(...c.unreadable);
  };
  const unreadable: string[] = [];
  const failed: string[] = [];
  const reason = (err: unknown) => (err instanceof Error ? err.message.split("\n")[0].slice(0, 160) : String(err));
  for (const uid of members) {
    try {
      const c = await copyStudyIn(uid);
      if (c.resume) addResume(c.resume);
      totals.learn += c.learning.items;
      totals.notes += c.learning.notes;
      totals.dsa += c.dsa;
      if (c.dsa) totals.dsaPeople++;
    } catch (err) {
      failed.push(`${uid} (${reason(err)})`);
    }
  }
  const lines: string[] = [];
  const adopted: string[] = [];
  if (authMode() === "single") {
    try {
      const found = await adoptBrowserWorkspace();
      if (found) {
        addResume(found.copy);
        adopted.push(found.from);
        lines.push(`resume studio: this browser's workspace ${found.from} became the local user's`);
      }
    } catch (err) {
      failed.push(`local browser workspace (${reason(err)})`);
    }
  }
  const workspaces = await database().$queryRaw<Array<{ key: string }>>`
    SELECT key FROM public.offerloop_kv WHERE key LIKE 'redline/workspaces/%/current_resume'`;
  const others = workspaces.map((r) => r.key.split("/")[2]).filter((id) => !members.includes(id) && !adopted.includes(id));
  return [
    ...lines,
    `resume studio: ${totals.resumes} resumes, ${totals.profiles} master profiles, ${totals.versions} tailored versions, ` +
      `${totals.runs} run logs and ${totals.chatTurns} chat turns copied (existing rows kept)`,
    `learn: ${totals.learn} tools copied, ${totals.notes} with study notes · dsa: ${totals.dsa} questions for ${totals.dsaPeople} ${totals.dsaPeople === 1 ? "person" : "people"}`,
    ...(others.length
      ? [`resume studio: ${others.length} workspaces from browsers before accounts stay in offerloop_kv (each comes in when its browser opens Resume Studio)`]
      : []),
    ...(unreadable.length ? [`not copied — damaged, left in offerloop_kv: ${unreadable.join(", ")}`] : []),
    ...(failed.length ? [`not copied — couldn't read their data (it stays in offerloop_kv): ${failed.join("; ")}`] : []),
  ];
}

/**
 * The steps, in order. A name is never reused: a new step gets a new name. (phase1-copy-kv
 * copied runs and the apply queue too when it first ran; those now come with each person's
 * data in phase2-copy-kv, after their workflows, so runs link to them.)
 */
export const STEPS: Array<{ name: string; run: () => Promise<string[]> }> = [
  // Members first, on their own: signing in, and every person's rows, depend on them.
  { name: "phase2-users", run: async () => [await copyMembers()] },
  { name: "phase1-copy-kv", run: async () => [await copySalaries()] },
  { name: "phase2-copy-kv", run: async () => [...(await copyPeople()), ...(await validateKeys())] },
  { name: "phase3-copy-kv", run: copyStudy },
];

/** A step started this long ago and never finished was cut off (a restart): another server may take it over. */
const TAKEOVER_MS = 10 * 60_000;

/**
 * Run every step not done yet, in order. Two servers starting at once (Render runs the old and
 * new side by side during a deploy) can't both run a step: each claims it first. Errors are
 * logged, not thrown — the site still starts, and the step (and the ones after it) run again
 * on the next start.
 */
export async function runDataMigrations(log: (line: string) => void = (l) => console.log(`[data] ${l}`)): Promise<void> {
  if (!databaseConfigured()) return;
  const db = database();
  for (const step of STEPS) {
    try {
      const done = await db.dataMigration.findUnique({ where: { name: step.name } });
      if (done?.finishedAt) continue;
      // Claim it: a new row, or one whose run was cut off long ago.
      const staleBefore = new Date(Date.now() - TAKEOVER_MS);
      const claimed = await db.$executeRaw`
        INSERT INTO platform.data_migrations (name, started_at) VALUES (${step.name}, now())
        ON CONFLICT (name) DO UPDATE SET started_at = now()
        WHERE data_migrations.finished_at IS NULL AND data_migrations.started_at < ${staleBefore}`;
      if (!claimed) {
        // Later steps may need this one: leave them to that server too.
        log(`${step.name}: another server is running it`);
        return;
      }
      log(`${step.name}: copying data in from offerloop_kv (it stays there too)…`);
      const lines = await step.run();
      for (const line of lines) log(`  ${line}`);
      await db.dataMigration.update({ where: { name: step.name }, data: { finishedAt: new Date(), summary: lines.join("\n") } });
      log(`${step.name}: done`);
    } catch (err) {
      console.error(`[data] ${step.name} failed; it runs again on the next start:`, err instanceof Error ? err.message : err);
      // Release the claim, so the next start tries straight away.
      await db.dataMigration.deleteMany({ where: { name: step.name, finishedAt: null } }).catch(() => undefined);
      // Later steps may need this one (people before their data): they wait for the next start.
      return;
    }
  }
}

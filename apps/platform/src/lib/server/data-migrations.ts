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
import type { ApplyItem } from "@/lib/apply-queue";
import type { SalaryObservation } from "@/lib/salary";
import type { WorkflowRun } from "@/lib/workflow-defs";
import { importItems } from "./repos/apply-queue";
import { importRuns } from "./repos/runs";
import { recordObservations } from "./repos/salary";
import { platformStorage } from "./store";

type UserDoc = { uid: string; doc: Record<string, unknown> };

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

/**
 * Every person's automations document, straight from offerloop_kv (key
 * "platform/users/<uid>/automations"). A damaged one is skipped and named (it stays as it is),
 * so one person's broken data doesn't stop everyone else's from moving.
 */
export async function userDocuments(): Promise<{ docs: UserDoc[]; damaged: string[] }> {
  const rows = await database().$queryRaw<Array<{ key: string; value: string }>>`
    SELECT key, value FROM public.offerloop_kv WHERE key LIKE 'platform/users/%/automations'`;
  const docs: UserDoc[] = [];
  const damaged: string[] = [];
  for (const r of rows) {
    const uid = r.key.split("/")[2];
    try {
      docs.push({ uid, doc: JSON.parse(r.value) as Record<string, unknown> });
    } catch {
      damaged.push(uid);
    }
  }
  return { docs, damaged };
}

/** Each person's workflow runs (before the queue, so queue items can link to their run). */
export async function copyRuns(docs: UserDoc[]): Promise<string> {
  let found = 0;
  let copied = 0;
  const clashes: string[] = [];
  for (const { uid, doc } of docs) {
    const runs = Array.isArray(doc.runs) ? (doc.runs as WorkflowRun[]) : [];
    found += runs.length;
    const result = await importRuns(uid, runs);
    copied += result.added;
    clashes.push(...result.clashes.map((id) => `${uid}:${id}`));
  }
  return (
    `workflow runs: ${found} found in ${docs.length} people's data, ${copied} copied (existing ones kept; newest 100 per person)` +
    (clashes.length ? `; not copied — another person's run has the same id: ${clashes.join(", ")}` : "")
  );
}

/** Each person's apply queue. */
export async function copyApplyQueues(docs: UserDoc[]): Promise<string> {
  let found = 0;
  let copied = 0;
  for (const { uid, doc } of docs) {
    const items = Array.isArray(doc.applyQueue) ? (doc.applyQueue as ApplyItem[]) : [];
    found += items.length;
    copied += await importItems(uid, items);
  }
  return `apply queue: ${found} items found in ${docs.length} people's data, ${copied} copied (existing ones kept)`;
}

/** The steps, in order. A name is never reused: a new step gets a new name. */
export const STEPS: Array<{ name: string; run: () => Promise<string[]> }> = [
  {
    name: "phase1-copy-kv",
    run: async () => {
      const salaries = await copySalaries();
      const { docs, damaged } = await userDocuments();
      return [
        salaries,
        await copyRuns(docs),
        await copyApplyQueues(docs),
        ...(damaged.length ? [`skipped (data unreadable, left as it is): ${damaged.join(", ")}`] : []),
      ];
    },
  },
];

/** A step started this long ago and never finished was cut off (a restart): another server may take it over. */
const TAKEOVER_MS = 10 * 60_000;

/**
 * Run every step not done yet. Two servers starting at once (Render runs the old and new side
 * by side during a deploy) can't both run a step: each claims it first. Errors are logged, not
 * thrown — the site still starts, and the step runs again on the next start.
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
        log(`${step.name}: another server is running it`);
        continue;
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
    }
  }
}

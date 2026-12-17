// Copy data saved before the database tables existed (in offerloop_kv) into the tables.
// Run once after deploying, against the same database the site uses:
//
//   cd apps/platform
//   DATABASE_URL="<Supabase session pooler string>" npx tsx scripts/copy-kv-to-tables.ts
//
// Safe to run again: rows already in a table are left as they are, so nothing is copied twice
// and newer data is never overwritten. It only reads offerloop_kv — the old copies stay there
// untouched until you decide to remove them.
import { closeDatabase, database, databaseConfigured } from "@offerloop/database";
import { closeStorage } from "@offerloop/storage";
import type { ApplyItem } from "@/lib/apply-queue";
import type { SalaryObservation } from "@/lib/salary";
import type { WorkflowRun } from "@/lib/workflow-defs";
import { importItems } from "@/lib/server/repos/apply-queue";
import { importRuns } from "@/lib/server/repos/runs";
import { recordObservations } from "@/lib/server/repos/salary";
import { platformStorage } from "@/lib/server/store";

/** Pay data: the shared "market" document (and the document from before accounts, if still there). */
async function copySalaries(): Promise<string> {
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

/** Every person's automations document, straight from offerloop_kv (key "platform/users/<uid>/automations"). */
async function userDocuments(): Promise<Array<{ uid: string; doc: Record<string, unknown> }>> {
  const rows = await database().$queryRaw<Array<{ key: string; value: string }>>`
    SELECT key, value FROM public.offerloop_kv WHERE key LIKE 'platform/users/%/automations'`;
  return rows.map((r) => ({ uid: r.key.split("/")[2], doc: JSON.parse(r.value) as Record<string, unknown> }));
}

/** Each person's workflow runs (before the queue, so queue items can link to their run). */
async function copyRuns(docs: Array<{ uid: string; doc: Record<string, unknown> }>): Promise<string> {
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
    (clashes.length ? `\n  not copied — another person's run has the same id: ${clashes.join(", ")}` : "")
  );
}

/** Each person's apply queue. */
async function copyApplyQueues(docs: Array<{ uid: string; doc: Record<string, unknown> }>): Promise<string> {
  let found = 0;
  let copied = 0;
  for (const { uid, doc } of docs) {
    const items = Array.isArray(doc.applyQueue) ? (doc.applyQueue as ApplyItem[]) : [];
    found += items.length;
    copied += await importItems(uid, items);
  }
  return `apply queue: ${found} items found in ${docs.length} people's data, ${copied} copied (existing ones kept)`;
}

async function main() {
  if (!databaseConfigured()) throw new Error("Set DATABASE_URL to the database the site uses.");
  console.log(await copySalaries());
  const docs = await userDocuments();
  console.log(await copyRuns(docs));
  console.log(await copyApplyQueues(docs));
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
    await closeStorage();
  });

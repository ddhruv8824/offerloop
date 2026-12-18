// Server only. The Hirist apply queue, in the apply_queue table.
//
// The rules (15 a day, oldest first, stale claims offered again, no job twice…) stay the pure
// functions in lib/apply-queue.ts. Each change here runs them inside one transaction that:
//   1. takes a per-user lock (so two agent requests can't both claim, or both pass the daily
//      limit — row locks alone can't protect a count),
//   2. reads only the rows that change can touch (active ones, today's claims, one item…),
//   3. writes back the rows that changed.
// The partial unique index (user_id, hirist_id) is the last guard against queueing a job twice.
import { ApplyStatus as DbStatus, database, transaction, type ApplyQueueItem as Row, type Db, type Tx } from "@offerloop/database";
import {
  claim as claimRule,
  DAILY_APPLY_LIMIT,
  enqueue as enqueueRule,
  hiristIdOf,
  reclaimStale,
  remove as removeRule,
  report as reportRule,
  startedToday,
  type AgentReport,
  type ApplyItem,
  type ApplyStatus,
  type QueueJob,
} from "@/lib/apply-queue";
import { newId } from "./ids";

/** Finished items kept per user, besides everything still active (as before). */
export const MAX_KEPT = 300;

const ACTIVE: ApplyStatus[] = ["queued", "in_progress"];
const RETIRED: ApplyStatus[] = ["failed", "removed"];

const iso = (d: Date | null) => (d ? d.toISOString() : undefined);

export const fromRow = (r: Row): ApplyItem => ({
  id: r.id,
  jobId: r.jobId,
  hiristId: r.hiristId,
  title: r.title,
  company: r.company,
  ...(r.location !== null ? { location: r.location } : {}),
  url: r.url,
  runId: r.runId ?? "",
  workflowName: r.workflowName,
  status: r.status,
  ...(r.message !== null ? { message: r.message } : {}),
  queuedAt: r.queuedAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
  ...(r.claimedAt ? { claimedAt: iso(r.claimedAt) } : {}),
  ...(r.trackerSynced !== null ? { trackerSynced: r.trackerSynced } : {}),
  ...(r.resumeVersionId !== null ? { resumeVersionId: r.resumeVersionId } : {}),
});

const toColumns = (uid: string, item: ApplyItem) => ({
  userId: uid,
  runId: item.runId || null,
  jobId: item.jobId,
  hiristId: item.hiristId,
  title: item.title,
  company: item.company,
  location: item.location ?? null,
  url: item.url,
  workflowName: item.workflowName,
  status: item.status as DbStatus,
  message: item.message ?? null,
  resumeVersionId: item.resumeVersionId ?? null,
  trackerSynced: item.trackerSynced ?? null,
  queuedAt: new Date(item.queuedAt),
  updatedAt: new Date(item.updatedAt),
  claimedAt: item.claimedAt ? new Date(item.claimedAt) : null,
});

/** One user's queue changes run one at a time, across server processes. */
const lockUser = (tx: Tx, uid: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('apply_queue:' || ${uid}))`;

type Where = NonNullable<Parameters<Tx["applyQueueItem"]["findMany"]>[0]>["where"];

/**
 * Run a queue rule on some of one user's items, in a transaction holding their lock, and save
 * what it changed (and the items it added). The items are newest first, as the rules expect.
 */
async function change<T>(uid: string, where: Where, rule: (items: ApplyItem[]) => T, tx?: Tx): Promise<T> {
  const work = async (t: Tx) => {
    await lockUser(t, uid);
    const rows = await t.applyQueueItem.findMany({ where: { userId: uid, ...where }, orderBy: { seq: "desc" } });
    const items = rows.map(fromRow);
    const before = new Map(items.map((i) => [i.id, JSON.stringify(i)]));
    const result = rule(items);
    // New items come first in the list (the rules add newest first): insert oldest first, so
    // insertion order (seq) stays "oldest first".
    const added = items.filter((i) => !before.has(i.id)).reverse();
    // One INSERT for all of them (its rows get seq in this order).
    if (added.length) await t.applyQueueItem.createMany({ data: added.map((item) => ({ id: item.id, ...toColumns(uid, item) })) });
    for (const item of items) {
      const was = before.get(item.id);
      if (was !== undefined && was !== JSON.stringify(item)) await t.applyQueueItem.update({ where: { id: item.id }, data: toColumns(uid, item) });
    }
    if (added.length) await trim(t, uid);
    return result;
  };
  return tx ? work(tx) : transaction(work);
}

/** Items a claim or check-in can touch: active ones, and the last 24 hours' claims (the daily count). */
const claimable = (now: Date): Where => ({
  OR: [{ status: { in: ACTIVE as DbStatus[] } }, { claimedAt: { gt: new Date(now.getTime() - 24 * 3600_000) } }],
});

/** Keep everything active, plus the newest finished items up to MAX_KEPT in all. */
async function trim(db: Db, uid: string) {
  await db.$executeRaw`
    DELETE FROM platform.apply_queue WHERE user_id = ${uid} AND id IN (
      SELECT id FROM platform.apply_queue
      WHERE user_id = ${uid} AND status NOT IN ('queued', 'in_progress')
      ORDER BY updated_at DESC, seq DESC
      OFFSET GREATEST(0, ${MAX_KEPT} - (SELECT count(*) FROM platform.apply_queue WHERE user_id = ${uid} AND status IN ('queued', 'in_progress')))
    )`;
}

/* ── The job agent ────────────────────────────────────── */

/** Check-in: put stale claims back, and say how much is waiting and how many applications are left today. */
export function checkIn(uid: string, now = new Date()) {
  return change(uid, claimable(now), (items) => {
    reclaimStale(items, now);
    return {
      queued: items.filter((q) => q.status === "queued").length,
      remainingToday: Math.max(0, DAILY_APPLY_LIMIT - startedToday(items, now)),
      dailyLimit: DAILY_APPLY_LIMIT,
    };
  });
}

/** The agent takes up to `want` jobs, oldest first, within today's limit. */
export function claimJobs(uid: string, want: number, now = new Date()) {
  return change(uid, claimable(now), (items) => claimRule(items, { want, now }));
}

/** The agent reports one job's outcome; null if that job isn't waiting for a result. */
export function reportResult(uid: string, id: string, status: AgentReport, message: string | undefined, now = new Date()) {
  return change(uid, { id }, (items) => reportRule(items, id, status, message, now));
}

/** One item, for the agent's resume download. */
export async function getItem(uid: string, id: string): Promise<ApplyItem | null> {
  const row = await database().applyQueueItem.findFirst({ where: { id, userId: uid } });
  return row ? fromRow(row) : null;
}

/* ── The user and the engine ──────────────────────────── */

/** The user takes a waiting job back; null if the agent already started on it. */
export function removeItem(uid: string, id: string, now = new Date()) {
  return change(uid, { id }, (items) => removeRule(items, id, now));
}

/** The browser has put these results on the Tracker. */
export async function markSynced(uid: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await database().applyQueueItem.updateMany({ where: { userId: uid, id: { in: ids } }, data: { trackerSynced: true } });
}

/**
 * Queue approved jobs for the agent: Hirist ones only, none already queued or done, at most
 * `max`. Also says where each duplicate already is. Pass `tx` to make it part of a larger
 * transaction (the run step that queues them).
 */
export async function enqueueJobs(uid: string, jobs: QueueJob[], run: { id: string; workflowName: string }, max: number, tx?: Tx, now = new Date()) {
  const hiristIds = jobs.map(hiristIdOf).filter((id): id is string => id !== null);
  // These jobs' existing items, so the rule can spot duplicates.
  let existing: ApplyItem[] = [];
  const result = await change(
    uid,
    { status: { notIn: RETIRED as DbStatus[] }, hiristId: { in: hiristIds } },
    (items) => {
      existing = [...items];
      return enqueueRule(items, jobs, run, { max, now, uid: newId });
    },
    tx,
  );
  const statusOf = new Map(existing.map((i) => [i.hiristId, i.status]));
  return { ...result, statusOf };
}

/** Hirist ids already queued, applying or done (a failed or removed one may be queued again). */
export async function handledHiristIds(uid: string): Promise<Set<string>> {
  const rows = await database().applyQueueItem.findMany({ where: { userId: uid, status: { notIn: RETIRED as DbStatus[] } }, select: { hiristId: true } });
  return new Set(rows.map((r) => r.hiristId));
}

/** The latest items for the Automations page: everything active first, then recent results. */
export async function listQueue(uid: string, limit = 60): Promise<ApplyItem[]> {
  const db = database();
  const active = await db.applyQueueItem.findMany({ where: { userId: uid, status: { in: ACTIVE as DbStatus[] } }, orderBy: { seq: "desc" }, take: limit });
  const done =
    active.length < limit
      ? await db.applyQueueItem.findMany({
          where: { userId: uid, status: { notIn: ACTIVE as DbStatus[] } },
          orderBy: [{ updatedAt: "desc" }, { seq: "desc" }],
          take: limit - active.length,
        })
      : [];
  return [...active, ...done].map(fromRow);
}

/** Add items as they are (copying old data in): ones already in the table are left alone. */
export async function importItems(uid: string, items: ApplyItem[]): Promise<number> {
  if (!items.length) return 0;
  return transaction(async (tx) => {
    await lockUser(tx, uid);
    let added = 0;
    // Oldest first, so insertion order matches the old list (which was newest first).
    for (const item of [...items].reverse()) {
      const exists = await tx.applyQueueItem.findUnique({ where: { id: item.id }, select: { id: true } });
      const clash =
        !RETIRED.includes(item.status) &&
        (await tx.applyQueueItem.findFirst({ where: { userId: uid, hiristId: item.hiristId, status: { notIn: RETIRED as DbStatus[] } }, select: { id: true } }));
      if (exists || clash) continue;
      // Linked to its run only if that run is in the table (old runs may have been trimmed).
      const run = item.runId ? await tx.workflowRun.findFirst({ where: { id: item.runId, userId: uid }, select: { id: true } }) : null;
      await tx.applyQueueItem.create({ data: { id: item.id, ...toColumns(uid, item), runId: run ? item.runId : null } });
      added++;
    }
    await trim(tx, uid);
    return added;
  });
}

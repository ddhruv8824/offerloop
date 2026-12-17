// Server only. Workflow runs, in the workflow_runs table.
//
// A run is read and changed as a whole (its steps and jobs are JSONB snapshots). Changes go
// through withRun(), which locks the run's row for the length of one short transaction, so
// the engine recording a step, the user approving or cancelling, and stuck-run recovery
// happen one after another, never over each other. The slow work of a step happens between
// two such transactions, never inside one.
import { database, isUniqueViolation, Prisma, transaction, type Tx, type WorkflowRun as Row } from "@offerloop/database";
import type { RunJob, RunStep, TailoredResume, WorkflowRun } from "@/lib/workflow-defs";

/** Runs kept per user (the newest), as before. */
export const MAX_RUNS = 100;

const iso = (d: Date) => d.toISOString();
const json = (v: unknown) => (v === undefined ? Prisma.DbNull : (v as Prisma.InputJsonValue));

export const fromRow = (r: Row): WorkflowRun => ({
  id: r.id,
  // "" once the workflow is deleted (the run stays in the history).
  workflowId: r.workflowId ?? "",
  workflowName: r.workflowName,
  startedBy: r.startedBy,
  status: r.status,
  startedAt: iso(r.startedAt),
  ...(r.finishedAt ? { finishedAt: iso(r.finishedAt) } : {}),
  steps: r.steps as unknown as RunStep[],
  ...(r.restarts !== null ? { restarts: r.restarts } : {}),
  cursor: r.cursor,
  ...(r.jobUrl !== null ? { jobUrl: r.jobUrl } : {}),
  jobs: r.jobs as unknown as RunJob[],
  ...(r.approvedJobIds !== null ? { approvedJobIds: r.approvedJobIds as string[] } : {}),
  ...(r.trackerJobIds !== null ? { trackerJobIds: r.trackerJobIds as string[] } : {}),
  ...(r.trackerApplied !== null ? { trackerApplied: r.trackerApplied } : {}),
  ...(r.tailored !== null ? { tailored: r.tailored as unknown as TailoredResume[] } : {}),
  ...(r.error !== null ? { error: r.error } : {}),
});

/** The columns a run's fields fill (everything but id, user and schedule slot, which never change). */
const columns = (run: WorkflowRun) => ({
  workflowId: run.workflowId || null,
  workflowName: run.workflowName,
  startedBy: run.startedBy,
  status: run.status,
  cursor: run.cursor,
  restarts: run.restarts ?? null,
  startedAt: new Date(run.startedAt),
  finishedAt: run.finishedAt ? new Date(run.finishedAt) : null,
  jobUrl: run.jobUrl ?? null,
  error: run.error ?? null,
  // JSON round-trips exactly what the old document stored (undefined fields left out).
  steps: JSON.parse(JSON.stringify(run.steps)) as Prisma.InputJsonValue,
  jobs: JSON.parse(JSON.stringify(run.jobs)) as Prisma.InputJsonValue,
  approvedJobIds: json(run.approvedJobIds),
  trackerJobIds: json(run.trackerJobIds),
  trackerApplied: run.trackerApplied ?? null,
  tailored: run.tailored === undefined ? Prisma.DbNull : (JSON.parse(JSON.stringify(run.tailored)) as Prisma.InputJsonValue),
});

/* ── Reading ──────────────────────────────────────────── */

export async function getRun(uid: string, id: string): Promise<WorkflowRun | null> {
  const row = await database().workflowRun.findFirst({ where: { id, userId: uid } });
  return row ? fromRow(row) : null;
}

/** The newest runs first. */
export async function listRuns(uid: string, limit = 30): Promise<WorkflowRun[]> {
  const rows = await database().workflowRun.findMany({ where: { userId: uid }, orderBy: [{ startedAt: "desc" }, { id: "desc" }], take: limit });
  return rows.map(fromRow);
}

/** Runs still marked running (one person's): what stuck-run checks look at. Uses the partial index. */
export async function runningRuns(uid: string): Promise<WorkflowRun[]> {
  const rows = await database().workflowRun.findMany({ where: { userId: uid, status: "running" } });
  return rows.map(fromRow);
}

/* ── Changing ─────────────────────────────────────────── */

/**
 * Change one run: `change` gets the run (null if it's gone) with its row locked, and whatever it
 * does to the run is saved when it returns. Pass work for the same transaction through `tx`
 * (e.g. queueing the run's approved jobs), so both land or neither does.
 */
export function withRun<T>(uid: string, id: string, change: (run: WorkflowRun | null, tx: Tx) => T | Promise<T>): Promise<T> {
  return transaction(async (tx) => {
    const locked = await tx.$queryRaw<Row[]>`SELECT id FROM platform.workflow_runs WHERE id = ${id} AND user_id = ${uid} FOR UPDATE`;
    const row = locked.length ? await tx.workflowRun.findUnique({ where: { id } }) : null;
    const run = row ? fromRow(row) : null;
    const before = run ? JSON.stringify(run) : null;
    const result = await change(run, tx);
    if (run && JSON.stringify(run) !== before) await tx.workflowRun.update({ where: { id }, data: columns(run) });
    return result;
  });
}

/**
 * Save a new run. Runs of the same workflow still going or waiting are cancelled ("Replaced by
 * a newer run"), and only the newest 100 runs kept — all in one transaction, with `also` (e.g.
 * recording the workflow's schedule slot).
 *
 * For a scheduled run, `scheduledFor` is its slot. If that slot already has a run (another
 * attempt or another server started it), nothing changes and this returns false.
 */
export async function createRun(
  uid: string,
  run: WorkflowRun,
  { scheduledFor, also }: { scheduledFor?: number; also?: (tx: Tx) => Promise<unknown> } = {},
): Promise<boolean> {
  try {
    await transaction(async (tx) => {
      const now = new Date();
      await tx.workflowRun.updateMany({
        where: { userId: uid, workflowId: run.workflowId, status: { in: ["running", "waiting_approval"] } },
        data: { status: "cancelled", finishedAt: now, error: "Replaced by a newer run." },
      });
      await tx.workflowRun.create({
        data: { id: run.id, userId: uid, scheduledFor: scheduledFor === undefined ? null : new Date(scheduledFor), ...columns(run) },
      });
      await trim(tx, uid);
      await also?.(tx);
    });
    return true;
  } catch (err) {
    // The slot's run exists already: the whole transaction (cancellations included) rolled back.
    if (scheduledFor !== undefined && isUniqueViolation(err)) return false;
    throw err;
  }
}

/** Keep the newest MAX_RUNS runs. (Queue items of a removed run keep existing, unlinked.) */
async function trim(tx: Tx, uid: string) {
  await tx.$executeRaw`
    DELETE FROM platform.workflow_runs WHERE user_id = ${uid} AND id IN (
      SELECT id FROM platform.workflow_runs WHERE user_id = ${uid} ORDER BY started_at DESC, id DESC OFFSET ${MAX_RUNS}
    )`;
}

/**
 * Add runs as they are (copying old data in): ones already in the table are left alone, and
 * the newest 100 kept. Returns how many were added, and the ids skipped because another
 * person's run already has that id (old ids were only 8 characters).
 */
export async function importRuns(uid: string, runs: WorkflowRun[]): Promise<{ added: number; clashes: string[] }> {
  if (!runs.length) return { added: 0, clashes: [] };
  return transaction(async (tx) => {
    let added = 0;
    const clashes: string[] = [];
    for (const run of runs) {
      const existing = await tx.workflowRun.findUnique({ where: { id: run.id }, select: { userId: true } });
      if (existing) {
        if (existing.userId !== uid) clashes.push(run.id);
        continue;
      }
      // Linked to its workflow only if that's in the table (it may have been deleted since).
      const workflow = run.workflowId ? await tx.workflow.findFirst({ where: { id: run.workflowId, userId: uid }, select: { id: true } }) : null;
      await tx.workflowRun.create({ data: { id: run.id, userId: uid, scheduledFor: null, ...columns(run), workflowId: workflow ? run.workflowId : null } });
      added++;
    }
    await trim(tx, uid);
    return { added, clashes };
  });
}

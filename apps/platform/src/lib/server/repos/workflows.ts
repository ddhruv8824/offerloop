// Server only. Saved workflows (workflows) and the jobs each one already reported
// (workflow_seen_jobs). A workflow's trigger and steps are JSONB, read and written whole, and
// rebuilt field by field before saving (automations/validate.ts).
//
// The scheduler plans timers from what's saved here: every save or delete tells it (no extra
// read), through schedule-events.ts.
import { database, Prisma, transaction, type Db, type Tx, type Workflow as Row } from "@offerloop/database";
import type { Trigger, Workflow, WorkflowStep } from "@/lib/workflow-defs";
import { normaliseWorkflow } from "@/lib/workflow-defs";
import { workflowsSaved } from "../automations/schedule-events";
import { parseWorkflow } from "../automations/validate";
import { newId } from "./ids";

/** Workflows kept per person (the newest), as before. */
export const MAX_WORKFLOWS = 50;
/** Jobs remembered as seen per workflow (the newest), as before. */
export const MAX_SEEN = 3000;

export const fromRow = (r: Row): Workflow =>
  normaliseWorkflow({
    id: r.id,
    name: r.name,
    trigger: r.trigger as unknown as Trigger,
    steps: r.steps as unknown as WorkflowStep[],
    enabled: r.enabled,
    updatedAt: r.updatedAt.toISOString(),
    ...(r.timezone !== null ? { timezone: r.timezone } : {}),
    ...(r.lastScheduledFor ? { lastScheduledFor: r.lastScheduledFor.toISOString() } : {}),
  });

const columns = (wf: Workflow) => ({
  name: wf.name,
  enabled: wf.enabled,
  trigger: JSON.parse(JSON.stringify(wf.trigger)) as Prisma.InputJsonValue,
  steps: JSON.parse(JSON.stringify(wf.steps)) as Prisma.InputJsonValue,
  timezone: wf.timezone ?? null,
  lastScheduledFor: wf.lastScheduledFor ? new Date(wf.lastScheduledFor) : null,
  updatedAt: new Date(wf.updatedAt),
});

/* ── Reading ──────────────────────────────────────────── */

/** Someone's workflows, newest first. */
export async function listWorkflows(uid: string, db: Db = database()): Promise<Workflow[]> {
  const rows = await db.workflow.findMany({ where: { userId: uid }, orderBy: [{ createdAt: "desc" }, { id: "asc" }] });
  return rows.map(fromRow);
}

export async function getWorkflow(uid: string, id: string, db: Db = database()): Promise<Workflow | null> {
  const row = await db.workflow.findFirst({ where: { id, userId: uid } });
  return row ? fromRow(row) : null;
}

/** Job ids this workflow already reported. */
export async function seenJobIds(workflowId: string, db: Db = database()): Promise<string[]> {
  const rows = await db.workflowSeenJob.findMany({ where: { workflowId }, select: { jobId: true } });
  return rows.map((r) => r.jobId);
}

/* ── Changing ─────────────────────────────────────────── */

/** One person's workflow changes run one at a time, across server processes. */
const lockUser = (tx: Tx, uid: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('workflows:' || ${uid}))`;

/** Keep the newest MAX_WORKFLOWS (a removed one's runs stay, unlinked; its seen jobs go). */
async function trim(tx: Tx, uid: string) {
  await tx.$executeRaw`
    DELETE FROM platform.workflows WHERE user_id = ${uid} AND id IN (
      SELECT id FROM platform.workflows WHERE user_id = ${uid} ORDER BY created_at DESC, id ASC OFFSET ${MAX_WORKFLOWS}
    )`;
}

/**
 * Create or update a workflow from what the browser sent (checked field by field). Returns the
 * saved workflow, or null when it can't be saved. A workflow id another person already uses
 * gets a new id (ids are made in the browser).
 */
export async function saveWorkflow(uid: string, raw: unknown, timezone: unknown): Promise<Workflow | null> {
  const saved = await transaction(async (tx) => {
    await lockUser(tx, uid);
    const id = (raw as { id?: unknown } | null)?.id;
    const existing = typeof id === "string" ? await tx.workflow.findUnique({ where: { id } }) : null;
    const mine = existing?.userId === uid ? existing : null;
    const workflow = parseWorkflow(existing && !mine ? { ...(raw as object), id: newId() } : raw, timezone, mine ? fromRow(mine) : undefined);
    if (!workflow) return null;
    if (mine) await tx.workflow.update({ where: { id: workflow.id }, data: columns(workflow) });
    else await tx.workflow.create({ data: { id: workflow.id, userId: uid, createdAt: new Date(), ...columns(workflow) } });
    await trim(tx, uid);
    return { id: workflow.id, all: await listWorkflows(uid, tx) };
  });
  if (!saved) return null;
  workflowsSaved(uid, saved.all);
  // As saved (it can have been trimmed away only if 50 newer were saved meanwhile).
  return saved.all.find((w) => w.id === saved.id) ?? null;
}

/** Delete a workflow (its runs stay in the history; its seen jobs go with it). */
export async function deleteWorkflow(uid: string, id: string): Promise<void> {
  const all = await transaction(async (tx) => {
    await lockUser(tx, uid);
    await tx.workflow.deleteMany({ where: { id, userId: uid } });
    return listWorkflows(uid, tx);
  });
  workflowsSaved(uid, all);
}

/**
 * Note that a run was created for this schedule slot (only ever moves forward). Called in the
 * same transaction as the run, so the two never disagree.
 */
export async function markScheduled(tx: Tx, uid: string, workflowId: string, slot: number): Promise<void> {
  const at = new Date(slot);
  await tx.workflow.updateMany({ where: { id: workflowId, userId: uid, OR: [{ lastScheduledFor: null }, { lastScheduledFor: { lt: at } }] }, data: { lastScheduledFor: at } });
}

/** Remember jobs as reported by this workflow, keeping the newest MAX_SEEN. */
export async function addSeenJobs(workflowId: string, jobIds: string[], db: Db = database(), now = new Date()): Promise<void> {
  if (!jobIds.length) return;
  // A job seen again moves to the newest; the workflow may have been deleted meanwhile (then nothing to do).
  const rows = [...new Set(jobIds)];
  await db.$executeRaw`
    INSERT INTO platform.workflow_seen_jobs (workflow_id, job_id, seen_at)
    SELECT ${workflowId}, job_id, ${now} FROM unnest(${rows}::text[]) AS job_id
    WHERE EXISTS (SELECT 1 FROM platform.workflows WHERE id = ${workflowId})
    ON CONFLICT (workflow_id, job_id) DO UPDATE SET seen_at = EXCLUDED.seen_at`;
  await db.$executeRaw`
    DELETE FROM platform.workflow_seen_jobs WHERE workflow_id = ${workflowId} AND job_id IN (
      SELECT job_id FROM platform.workflow_seen_jobs WHERE workflow_id = ${workflowId} ORDER BY seen_at DESC, job_id ASC OFFSET ${MAX_SEEN}
    )`;
}

/**
 * Add workflows as they are (copying old data in), newest first as they were listed, with the
 * jobs each had seen. Ones already in the table are left alone; an id another person's
 * workflow has is skipped and reported. Returns { added, clashes }.
 */
export async function importWorkflows(uid: string, workflows: Workflow[], seenJobs: Record<string, string[]>): Promise<{ added: number; clashes: string[] }> {
  if (!workflows.length) return { added: 0, clashes: [] };
  const result = await transaction(async (tx) => {
    await lockUser(tx, uid);
    let added = 0;
    const clashes: string[] = [];
    const base = Date.now();
    for (const [i, raw] of workflows.slice(0, MAX_WORKFLOWS).entries()) {
      const wf = parseWorkflow(raw, raw?.timezone, raw);
      if (!wf) continue;
      const existing = await tx.workflow.findUnique({ where: { id: wf.id }, select: { userId: true } });
      if (existing) {
        if (existing.userId !== uid) clashes.push(wf.id);
        continue;
      }
      // Keep the old order (the list was newest first) and the old save time.
      const valid = (t: unknown) => typeof t === "string" && !Number.isNaN(Date.parse(t));
      const updatedAt = valid(raw.updatedAt) ? new Date(raw.updatedAt).toISOString() : wf.updatedAt;
      const lastScheduledFor = valid(raw.lastScheduledFor) ? new Date(raw.lastScheduledFor!).toISOString() : undefined;
      await tx.workflow.create({ data: { id: wf.id, userId: uid, createdAt: new Date(base - i * 1000), ...columns({ ...wf, updatedAt, lastScheduledFor }) } });
      const seen = (seenJobs[wf.id] ?? []).filter((j) => typeof j === "string").slice(-MAX_SEEN);
      // Oldest first in the old list: give them increasing times so trimming keeps the newest.
      if (seen.length) {
        await tx.workflowSeenJob.createMany({
          data: seen.map((jobId, k) => ({ workflowId: wf.id, jobId, seenAt: new Date(base - (seen.length - k) * 1000) })),
          skipDuplicates: true,
        });
      }
      added++;
    }
    return { added, clashes, all: await listWorkflows(uid, tx) };
  });
  workflowsSaved(uid, result.all);
  return { added: result.added, clashes: result.clashes };
}

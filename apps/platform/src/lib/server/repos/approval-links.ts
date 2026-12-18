// Server only. One-tap approval links (approval_links): one row per link, stored by the sha256
// of its secret, for one of the person's waiting runs. The rules (24 hours, new links retire a
// run's old ones, at most 200 kept) are lib/server/approval-links.ts makeApprovalLinks.
import { database, type ApprovalLink as Row } from "@offerloop/database";
import type { WorkflowRun } from "@/lib/workflow-defs";
import { findApprovalLink, linkHash, makeApprovalLinks, type ApprovalLink, type MadeLinks } from "../approval-links";

const fromRow = (r: Row): ApprovalLink => ({
  hash: r.tokenHash,
  runId: r.runId,
  action: r.action,
  jobIds: r.jobIds.length ? r.jobIds : "all",
  expiresAt: r.expiresAt.toISOString(),
});

const columns = (uid: string, l: ApprovalLink) => ({
  tokenHash: l.hash,
  userId: uid,
  runId: l.runId,
  action: l.action,
  jobIds: l.jobIds === "all" ? [] : l.jobIds,
  expiresAt: new Date(l.expiresAt),
});

/** Make the links for one of this person's waiting runs. Returns the secrets (shown once, in the message). */
export async function makeLinksForRun(uid: string, run: Pick<WorkflowRun, "id" | "jobs">): Promise<MadeLinks> {
  return database().$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('approval_links:' || ${uid}))`;
    const before = (await tx.approvalLink.findMany({ where: { userId: uid }, orderBy: { createdAt: "asc" } })).map(fromRow);
    const { links, made } = makeApprovalLinks(before, run);
    const kept = new Set(links.map((l) => l.hash));
    const had = new Set(before.map((l) => l.hash));
    const gone = before.filter((l) => !kept.has(l.hash)).map((l) => l.hash);
    if (gone.length) await tx.approvalLink.deleteMany({ where: { userId: uid, tokenHash: { in: gone } } });
    const fresh = links.filter((l) => !had.has(l.hash));
    if (fresh.length) await tx.approvalLink.createMany({ data: fresh.map((l) => columns(uid, l)) });
    return made;
  });
}

/** The person and link a token belongs to, if it exists and hasn't expired. */
export async function lookupApprovalLink(token: string): Promise<{ uid: string; link: ApprovalLink } | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  const row = await database().approvalLink.findUnique({ where: { tokenHash: linkHash(token) } });
  if (!row) return null;
  const link = findApprovalLink([fromRow(row)], token);
  return link ? { uid: row.userId, link } : null;
}

/** Retire every link for a run (it was approved or skipped). */
export async function deleteRunLinks(uid: string, runId: string): Promise<void> {
  await database().approvalLink.deleteMany({ where: { userId: uid, runId } });
}

/** Copy links from before this table (only unexpired ones, for runs this person has). Returns how many were added. */
export async function importApprovalLinks(uid: string, links: ApprovalLink[]): Promise<number> {
  const now = Date.now();
  const valid = links.filter(
    (l) => l && /^[0-9a-f]{64}$/.test(l.hash) && typeof l.runId === "string" && (l.action === "approve" || l.action === "skip") && Date.parse(l.expiresAt) > now,
  );
  if (!valid.length) return 0;
  const runs = new Set((await database().workflowRun.findMany({ where: { userId: uid, id: { in: valid.map((l) => l.runId) } }, select: { id: true } })).map((r) => r.id));
  const data = valid
    .filter((l) => runs.has(l.runId) && (l.jobIds === "all" || (Array.isArray(l.jobIds) && l.jobIds.length > 0)))
    .map((l) => ({ ...l, jobIds: l.action === "skip" ? ("all" as const) : Array.isArray(l.jobIds) ? l.jobIds.filter((j) => typeof j === "string") : ("all" as const) }))
    .map((l) => columns(uid, l));
  return data.length ? (await database().approvalLink.createMany({ data, skipDuplicates: true })).count : 0;
}

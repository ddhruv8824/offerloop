// Server only. The job agent's key (agent_keys): one per person, stored only as a sha256 hash
// (unique, so a key finds its owner in one lookup), with the agent's last check-in and what it's
// stuck on.
import { database, type AgentKey } from "@offerloop/database";

export interface AgentStatus {
  createdAt: string;
  lastSeenAt: string | null;
  problem: { message: string; at: string } | null;
}

/** Replace this person's key with a new hash. */
export async function setAgentKey(uid: string, keyHash: string): Promise<void> {
  const data = { keyHash, createdAt: new Date(), lastSeenAt: null, problem: null, problemAt: null };
  await database().agentKey.upsert({ where: { userId: uid }, create: { userId: uid, ...data }, update: data });
}

export async function deleteAgentKey(uid: string): Promise<void> {
  await database().agentKey.deleteMany({ where: { userId: uid } });
}

/** Whose key has this hash, or null. */
export async function agentKeyOwner(keyHash: string): Promise<{ uid: string; keyHash: string } | null> {
  const row = await database().agentKey.findUnique({ where: { keyHash }, select: { userId: true, keyHash: true } });
  return row ? { uid: row.userId, keyHash: row.keyHash } : null;
}

const status = (r: AgentKey): AgentStatus => ({
  createdAt: r.createdAt.toISOString(),
  lastSeenAt: r.lastSeenAt?.toISOString() ?? null,
  problem: r.problem && r.problemAt ? { message: r.problem, at: r.problemAt.toISOString() } : null,
});

/** The agent as the Automations page shows it (never its key), or null when none is connected. */
export async function getAgentStatus(uid: string): Promise<AgentStatus | null> {
  const row = await database().agentKey.findUnique({ where: { userId: uid } });
  return row ? status(row) : null;
}

/** The agent checked in; with `problem`, also what it's stuck on (null: it's fine again). */
export async function agentCheckedIn(uid: string, problem?: string | null): Promise<void> {
  const now = new Date();
  const data = problem === undefined ? { lastSeenAt: now } : { lastSeenAt: now, problem: problem || null, problemAt: problem ? now : null };
  await database().agentKey.updateMany({ where: { userId: uid }, data });
}

const dateOr = (s: unknown, fallback: Date | null) => (typeof s === "string" && !Number.isNaN(Date.parse(s)) ? new Date(s) : fallback);

/**
 * Copy a key from before this table. Kept only if this person has no key yet and no one else
 * has this hash (a key someone made since stays). Returns whether it was added.
 */
export async function importAgentKey(
  uid: string,
  old: { keyHash?: unknown; createdAt?: unknown; lastSeenAt?: unknown; problem?: { message?: unknown; at?: unknown } | null },
): Promise<boolean> {
  if (typeof old.keyHash !== "string" || !/^[0-9a-f]{64}$/.test(old.keyHash)) return false;
  const problemAt = dateOr(old.problem?.at, null);
  const problem = typeof old.problem?.message === "string" && old.problem.message && problemAt ? old.problem.message.slice(0, 500) : null;
  const { count } = await database().agentKey.createMany({
    data: [{ userId: uid, keyHash: old.keyHash, createdAt: dateOr(old.createdAt, new Date())!, lastSeenAt: dateOr(old.lastSeenAt, null), problem, problemAt: problem ? problemAt : null }],
    skipDuplicates: true,
  });
  return count > 0;
}

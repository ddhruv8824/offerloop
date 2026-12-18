// Server only. The job agent on a person's PC proves itself with a key made on their
// Automations page. Only a hash of the key is stored (agent_keys); the key itself is shown once.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { agentCheckedIn, agentKeyOwner, deleteAgentKey, setAgentKey } from "./repos/agent-keys";

const hash = (key: string) => createHash("sha256").update(key, "utf8").digest("hex");

/** Make a new key for this person (replacing their old one). Returns the key — the only time it's visible. */
export async function createAgentKey(uid: string): Promise<string> {
  const key = `olk_${randomBytes(24).toString("base64url")}`;
  await setAgentKey(uid, hash(key));
  return key;
}

export async function revokeAgentKey(uid: string): Promise<void> {
  await deleteAgentKey(uid);
}

/** Whose agent this is ("Authorization: Bearer olk_…"), or null for an unknown or old key. */
export async function agentUser(req: Request): Promise<string | null> {
  const given = /^Bearer\s+(olk_[A-Za-z0-9_-]{20,64})$/.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!given) return null;
  const owner = await agentKeyOwner(hash(given));
  if (!owner) return null;
  const a = Buffer.from(hash(given));
  const b = Buffer.from(owner.keyHash);
  return a.length === b.length && timingSafeEqual(a, b) ? owner.uid : null;
}

export const notAgent = () =>
  Response.json({ error: "Unknown or old agent key. Make a new one on Offerloop's Automations page." }, { status: 401 });

/** Note that the agent checked in (shown on the Automations page). */
export async function agentSeen(uid: string): Promise<void> {
  await agentCheckedIn(uid);
}

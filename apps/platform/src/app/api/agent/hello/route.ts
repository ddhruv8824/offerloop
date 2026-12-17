import { agentSeen, agentUser, notAgent } from "@/lib/server/agent-auth";
import { checkIn } from "@/lib/server/repos/apply-queue";
import { updateStore } from "@/lib/server/store";

export const dynamic = "force-dynamic";

/** The job agent checks in: is its key valid, and how much is waiting? */
export async function GET(req: Request) {
  const uid = await agentUser(req);
  if (!uid) return notAgent();
  await agentSeen(uid);
  const status = await checkIn(uid);
  return Response.json({ ok: true, ...status });
}

/**
 * The agent tells Offerloop whether it's stuck: { problem: "Not logged in to Hirist…" }, or
 * { problem: null } once it applied again. Shown on the Automations page, since a background
 * agent has nobody watching its window.
 */
export async function POST(req: Request) {
  const uid = await agentUser(req);
  if (!uid) return notAgent();
  const body = (await req.json().catch(() => ({}))) as { problem?: unknown };
  const problem = typeof body.problem === "string" && body.problem.trim() ? body.problem.trim().slice(0, 300) : null;
  await updateStore(uid, (data) => {
    if (!data.agent) return;
    data.agent.lastSeenAt = new Date().toISOString();
    if (problem) data.agent.problem = { message: problem, at: data.agent.lastSeenAt };
    else delete data.agent.problem;
  });
  return Response.json({ ok: true });
}

import { FINAL_STATUSES, type AgentReport } from "@/lib/apply-queue";
import { agentSeen, agentUser, notAgent } from "@/lib/server/agent-auth";
import { reportResult } from "@/lib/server/repos/apply-queue";
import { syncAgentResults } from "@/lib/server/repos/tracker";

export const dynamic = "force-dynamic";

const ACCEPTED: AgentReport[] = [...FINAL_STATUSES, "requeue"];

/** The job agent reports what happened with one job it took. */
export async function POST(req: Request) {
  const uid = await agentUser(req);
  if (!uid) return notAgent();
  const body = (await req.json().catch(() => ({}))) as { id?: unknown; status?: unknown; message?: unknown };
  if (typeof body.id !== "string" || !ACCEPTED.includes(body.status as AgentReport)) {
    return Response.json({ error: "Send { id, status, message }." }, { status: 400 });
  }
  await agentSeen(uid);
  const item = await reportResult(uid, body.id, body.status as AgentReport, typeof body.message === "string" ? body.message : undefined);
  if (!item) return Response.json({ error: "That job isn't waiting for a result (already reported, or not taken)." }, { status: 409 });
  // Onto the Tracker now (and marked as done there, in the same transaction). If this fails, the
  // Automations page hands it over again later: the result is saved either way.
  await syncAgentResults(uid, [item.id]).catch((err) => console.error("[tracker] agent result not added yet:", err instanceof Error ? err.message : err));
  return Response.json({ ok: true, status: item.status });
}

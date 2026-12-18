import { NextResponse, type NextRequest } from "next/server";
import { nextRunAt, schedulerStatus } from "@/lib/server/automations/scheduler";
import { listQueue } from "@/lib/server/repos/apply-queue";
import { hasProfile } from "@/lib/server/repos/profiles";
import { listRuns } from "@/lib/server/repos/runs";
import { deleteWorkflow, listWorkflows, saveWorkflow } from "@/lib/server/repos/workflows";
import { getAgentStatus } from "@/lib/server/repos/agent-keys";

import { memberRoute } from "@/lib/server/auth/session";

export const dynamic = "force-dynamic";

/** Saved workflows (with when each runs next) and recent runs. */
export const GET = memberRoute(async (_req, _ctx, user) => {
  const [agent, workflows, runs, profile] = await Promise.all([getAgentStatus(user.id), listWorkflows(user.id), listRuns(user.id, 30), hasProfile(user.id)]);
  return NextResponse.json({
    workflows: workflows.map((wf) => ({ ...wf, nextRunAt: nextRunAt(wf) })),
    runs,
    hasProfile: profile,
    // The latest Hirist applications and whether the job agent is connected (never its key).
    applyQueue: await listQueue(user.id, 60),
    agent: agent ? { connected: true, ...agent } : { connected: false },
    scheduler: schedulerStatus(),
  });
});

/**
 * Create or update a workflow. The browser also sends its timezone (so "09:00" means the
 * user's 09:00). Scheduled runs use the career profile saved in the account.
 */
export const POST = memberRoute<NextRequest>(async (req, _ctx, user) => {
  const body = (await req.json().catch(() => ({}))) as { workflow?: unknown; timezone?: unknown };
  if (body.workflow === undefined) return NextResponse.json({ workflow: null });
  const saved = await saveWorkflow(user.id, body.workflow, body.timezone);
  if (!saved) return NextResponse.json({ error: "That workflow couldn't be saved." }, { status: 400 });
  return NextResponse.json({ workflow: { ...saved, nextRunAt: nextRunAt(saved) } });
});

export const DELETE = memberRoute<NextRequest>(async (req, _ctx, user) => {
  const id = req.nextUrl.searchParams.get("id");
  if (id) await deleteWorkflow(user.id, id);
  return NextResponse.json({ ok: true });
});

import { NextResponse } from "next/server";
import { memberRoute } from "@/lib/server/auth/session";
import { changeTracker, cleanTracker, getTracker, parseOp, startTracker } from "@/lib/server/repos/tracker";
import { applyOp, startingTracker } from "@/lib/tracker-core";

export const dynamic = "force-dynamic";

const MAX_BYTES = 2_000_000;

/** Your Tracker: { state, fresh } — fresh when it has never been started. */
export const GET = memberRoute(async (_req, _ctx, user) => {
  return NextResponse.json(await getTracker(user.id));
});

/** One change you made (see TrackerOp in lib/tracker-core.ts). Answers with the Tracker as saved. */
export const POST = memberRoute(async (req, _ctx, user) => {
  const op = parseOp(await req.json().catch(() => null));
  if (!op) return NextResponse.json({ error: "That change isn't one the Tracker knows." }, { status: 400 });
  const { state } = await changeTracker(user.id, (s) => ({ state: applyOp(s, op) }));
  return NextResponse.json({ state });
});

/**
 * Start a Tracker that has never been started: { state } is this browser's copy from before the
 * Tracker was kept in your account; { state: null } starts with the sample cards. A Tracker
 * already started is left as it is. Answers with the Tracker.
 */
export const PUT = memberRoute(async (req, _ctx, user) => {
  const raw = await req.text();
  if (raw.length > MAX_BYTES) return NextResponse.json({ error: "Too large." }, { status: 413 });
  let body: { state?: unknown };
  try {
    body = JSON.parse(raw) as { state?: unknown };
  } catch {
    return NextResponse.json({ error: "Expected JSON." }, { status: 400 });
  }
  const start = body.state ? cleanTracker(body.state).state : null;
  const { state } = await startTracker(user.id, start, () => startingTracker());
  return NextResponse.json({ state });
});

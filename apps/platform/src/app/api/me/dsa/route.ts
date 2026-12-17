import { NextResponse } from "next/server";
import { memberRoute } from "@/lib/server/auth/session";
import { changeDsa, getDsa, parseDsaOp } from "@/lib/server/repos/dsa";

export const dynamic = "force-dynamic";

/** Your DSA progress: { status: { slug: "solved" | "revisit" }, saved: [slug…] }. */
export const GET = memberRoute(async (_req, _ctx, user) => NextResponse.json(await getDsa(user.id)));

/** One change: { op: "status", slug, status: "solved" | "revisit" | null } or { op: "saved", slug, saved }. */
export const POST = memberRoute(async (req, _ctx, user) => {
  const op = parseDsaOp(await req.json().catch(() => null));
  if (!op) return NextResponse.json({ error: "Send { op: \"status\", slug, status } or { op: \"saved\", slug, saved }." }, { status: 400 });
  await changeDsa(user.id, op);
  return NextResponse.json({ ok: true });
});

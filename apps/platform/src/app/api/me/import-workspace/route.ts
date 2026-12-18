import { NextResponse } from "next/server";
import { copyOldWorkspace } from "@offerloop/resume-studio/server";
import { memberRoute } from "@/lib/server/auth/session";

export const dynamic = "force-dynamic";

/**
 * Bring this browser's Resume Studio workspace (from before accounts, in offerloop_kv, if that's
 * still there) into your account: { workspace: "<old id>" }. Only while your account has no resume
 * yet, once; the old workspace is left as it was.
 */
export const POST = memberRoute(async (req, _ctx, user) => {
  const body = (await req.json().catch(() => ({}))) as { workspace?: unknown };
  const from = typeof body.workspace === "string" ? body.workspace.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(from) || from === user.id) return NextResponse.json({ ok: true, copied: false });
  try {
    const copy = await copyOldWorkspace(from, user.id, { onlyIntoEmpty: true });
    return NextResponse.json({ ok: true, copied: !!copy?.resume });
  } catch (err) {
    console.warn("[resume] couldn't bring an old workspace in:", err instanceof Error ? err.message : err);
    return NextResponse.json({ ok: true, copied: false });
  }
});

import { NextResponse } from "next/server";
import { memberRoute } from "@/lib/server/auth/session";
import { deleteProfile, getProfile, parseCareerProfile, saveProfile } from "@/lib/server/repos/profiles";

export const dynamic = "force-dynamic";

/** Your career profile: { profile } (null when there's none yet). */
export const GET = memberRoute(async (_req, _ctx, user) => {
  return NextResponse.json({ profile: await getProfile(user.id) });
});

/** Save it: { profile }. Answers with the profile as saved (skills spelled as the catalogue does). */
export const PUT = memberRoute(async (req, _ctx, user) => {
  const body = (await req.json().catch(() => ({}))) as { profile?: unknown };
  const profile = parseCareerProfile(body.profile);
  if (!profile) return NextResponse.json({ error: "Add a target role to save your profile." }, { status: 400 });
  return NextResponse.json({ profile: await saveProfile(user.id, profile) });
});

export const DELETE = memberRoute(async (_req, _ctx, user) => {
  await deleteProfile(user.id);
  return NextResponse.json({ profile: null });
});

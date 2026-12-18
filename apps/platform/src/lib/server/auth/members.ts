// Server only. Who may use this Offerloop: members. Signing in (Supabase) proves who you are;
// becoming a member takes an invite code (or open sign-up, or being an admin). Members are rows
// in the users table (repos/users.ts); invite codes are in invite_codes, and a code entered at
// sign-up waits in pending_signups until that email's first sign-in.

import { createHash, randomBytes } from "node:crypto";
import { database, type InviteCode as InviteRow } from "@offerloop/database";
import { getUser, listUsers, saveUser, userIds, type Member } from "../repos/users";
import { adminEmails, signupMode } from "./config";

export type { Member };

export interface InviteCode {
  code: string;
  note: string;
  /** 0 = unlimited. */
  maxUses: number;
  uses: number;
  createdAt: string;
  disabled?: boolean;
}

export const emailKey = (email: string) => createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 40);
export const normalCode = (code: string) => code.trim().toUpperCase().replace(/\s+/g, "");

// Membership is checked on every API call: keep answers for a minute.
const g = globalThis as unknown as { __offerloopMembers?: Map<string, { at: number; member: Member | null }> };
const cache = (g.__offerloopMembers ??= new Map());
const CACHE_MS = 60_000;

export async function getMember(uid: string): Promise<Member | null> {
  const hit = cache.get(uid);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.member;
  const member = await getUser(uid);
  cache.set(uid, { at: Date.now(), member });
  return member;
}

async function saveMember(member: Member): Promise<Member> {
  const saved = await saveUser(member);
  cache.set(saved.uid, { at: Date.now(), member: saved });
  return saved;
}

/** Invite codes from INVITE_CODES (comma-separated) always work and never run out. */
const envCodes = () =>
  (process.env.INVITE_CODES ?? "")
    .split(",")
    .map(normalCode)
    .filter(Boolean);

const fromRow = (r: InviteRow): InviteCode => ({
  code: r.code,
  note: r.note,
  maxUses: r.maxUses,
  uses: r.uses,
  createdAt: r.createdAt.toISOString(),
  ...(r.disabled && { disabled: true }),
});

/** Why a code can't be used, or null. */
function problemWith(found: Pick<InviteRow, "disabled" | "maxUses" | "uses"> | null): string | null {
  if (!found || found.disabled) return "That invite code isn't valid.";
  if (found.maxUses > 0 && found.uses >= found.maxUses) return "That invite code has been used up.";
  return null;
}

/** Whether a code would work right now (doesn't use it). Returns why not, or null. */
export async function checkInvite(raw: string): Promise<string | null> {
  const code = normalCode(raw);
  if (!code) return "Enter your invite code.";
  if (envCodes().includes(code)) return null;
  return problemWith(await database().inviteCode.findUnique({ where: { code } }));
}

/**
 * Use one invite code. Returns why not, or null when it's been counted. One statement, so two
 * people using the last use of a code at once can't both get in.
 */
async function useCode(raw: string): Promise<string | null> {
  const code = normalCode(raw);
  if (!code) return "Enter your invite code.";
  if (envCodes().includes(code)) return null;
  const counted = await database().$executeRaw`
    UPDATE platform.invite_codes SET uses = uses + 1
    WHERE code = ${code} AND NOT disabled AND (max_uses = 0 OR uses < max_uses)`;
  if (counted) return null;
  return problemWith(await database().inviteCode.findUnique({ where: { code } })) ?? "That invite code has been used up.";
}

/**
 * The member record for a signed-in user, creating it when they're allowed in without a code
 * (an admin email, open sign-up, or a code they entered when signing up). Null = needs a code.
 */
export async function ensureMember(user: { id: string; email: string }): Promise<Member | null> {
  const existing = await getMember(user.id);
  if (existing) return existing;
  const email = user.email.toLowerCase();
  const now = new Date().toISOString();
  if (adminEmails().includes(email)) {
    const member = await saveMember({ uid: user.id, email, role: "admin", joinedAt: now });
    // The first admin to sign in inherits the data from before accounts.
    await (await import("../legacy")).adoptLegacyData(user.id);
    return member;
  }
  if (signupMode() === "open") return saveMember({ uid: user.id, email, role: "member", joinedAt: now });
  // A code they entered at sign-up: taken (once) and they're in.
  const [pending] = await database().$queryRaw<Array<{ code: string }>>`
    DELETE FROM platform.pending_signups WHERE email_hash = ${emailKey(email)} RETURNING code`;
  if (pending) return saveMember({ uid: user.id, email, role: "member", joinedAt: now, invite: pending.code });
  return null;
}

/** A signed-in person enters a code. Returns the member, or the reason it didn't work. */
export async function redeemInvite(user: { id: string; email: string }, code: string): Promise<Member | string> {
  const existing = await ensureMember(user);
  if (existing) return existing;
  const problem = await useCode(code);
  if (problem) return problem;
  return saveMember({ uid: user.id, email: user.email.toLowerCase(), role: "member", joinedAt: new Date().toISOString(), invite: normalCode(code) });
}

/**
 * At sign-up, before the account exists: check and use the code, and remember it for this
 * email so the first sign-in (after confirming the email, if that's on) makes them a member.
 */
export async function holdInviteForEmail(email: string, code: string): Promise<string | null> {
  if (signupMode() === "open" || adminEmails().includes(email.toLowerCase())) return null;
  const problem = await useCode(code);
  if (problem) return problem;
  const data = { code: normalCode(code), createdAt: new Date() };
  await database().pendingSignup.upsert({ where: { emailHash: emailKey(email) }, create: { emailHash: emailKey(email), ...data }, update: data });
  return null;
}

/* ── Admin ──────────────────────────────────────────────── */

export async function listInvites(): Promise<InviteCode[]> {
  return (await database().inviteCode.findMany({ orderBy: [{ createdAt: "desc" }, { code: "asc" }] })).map(fromRow);
}

export async function createInvite(note: string, maxUses: number): Promise<InviteCode> {
  const code = `OL-${randomBytes(4).toString("hex").toUpperCase().replace(/(.{4})(.{4})/, "$1-$2")}`;
  const row = await database().inviteCode.create({
    data: { code, note: note.trim().slice(0, 80), maxUses: Math.max(0, Math.min(1000, Math.round(maxUses))) },
  });
  return fromRow(row);
}

export async function setInviteDisabled(code: string, disabled: boolean): Promise<boolean> {
  const { count } = await database().inviteCode.updateMany({ where: { code: normalCode(code) }, data: { disabled } });
  return count > 0;
}

export function listMembers(): Promise<Member[]> {
  return listUsers();
}

/** Every member's id — the scheduler runs each one's workflows. */
export function memberIds(): Promise<string[]> {
  return userIds();
}

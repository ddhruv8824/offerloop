// Server only. Members — the people allowed to use this Offerloop — in the users table. The id
// is the Supabase Auth user id (Supabase keeps passwords and sign-in); "local" on a one-person
// install. Every table holding one person's data points here (ON DELETE CASCADE).
import { database, type Db, type User as Row } from "@offerloop/database";

export interface Member {
  uid: string;
  email: string;
  role: "admin" | "member";
  joinedAt: string;
  invite?: string;
}

const fromRow = (r: Row): Member => ({
  uid: r.id,
  email: r.email,
  role: r.role,
  joinedAt: r.joinedAt.toISOString(),
  ...(r.invite !== null ? { invite: r.invite } : {}),
});

const columns = (m: Member) => ({ email: m.email.toLowerCase(), role: m.role, joinedAt: new Date(m.joinedAt), invite: m.invite ?? null });

export async function getUser(uid: string): Promise<Member | null> {
  const row = await database().user.findUnique({ where: { id: uid } });
  return row ? fromRow(row) : null;
}

/** Add a member (or update one). */
export async function saveUser(member: Member, db: Db = database()): Promise<Member> {
  const row = await db.user.upsert({ where: { id: member.uid }, create: { id: member.uid, ...columns(member) }, update: columns(member) });
  return fromRow(row);
}

/** Add a member unless they're there already (copying old data in): the existing row wins. */
export async function addUserIfMissing(member: Member, db: Db = database()): Promise<boolean> {
  const added = await db.user.createMany({ data: [{ id: member.uid, ...columns(member) }], skipDuplicates: true });
  return added.count > 0;
}

/** Newest first. */
export async function listUsers(): Promise<Member[]> {
  return (await database().user.findMany({ orderBy: [{ joinedAt: "desc" }, { id: "asc" }] })).map(fromRow);
}

export async function userIds(): Promise<string[]> {
  return (await database().user.findMany({ select: { id: true }, orderBy: { id: "asc" } })).map((r) => r.id);
}

// The one user of a one-person install gets their row once per process.
const g = globalThis as unknown as { __offerloopLocalUser?: Promise<unknown> };

/** Make sure the one-person install's user exists (their data points to it). */
export function ensureLocalUser(user: { id: string; email: string }): Promise<unknown> {
  g.__offerloopLocalUser ??= addUserIfMissing({ uid: user.id, email: user.email, role: "admin", joinedAt: new Date().toISOString() }).catch((err) => {
    g.__offerloopLocalUser = undefined;
    throw err;
  });
  return g.__offerloopLocalUser;
}

// Server only. Career profiles (career_profiles) and skills (skills, user_skills).
//
// A skill is one row however many people have it; its key is the name after spelling fixes,
// lower-cased (lib/skills.ts skillKey), so "React", "react" and "ReactJS" are one skill. The
// catalogue's skills are added at startup (seedSkills); ones people type are added as they
// save. A person's skills keep their order (user_skills.position).
import { database, transaction, type CareerProfile as Row, type Db, type Tx } from "@offerloop/database";
import { CATALOGUE_SKILLS, normalizeSkill, skillKey } from "@/lib/skills";
import type { CareerProfile } from "@/lib/types";

/* ── Checking what the browser sends ──────────────────── */

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ").slice(0, max) : "");
const texts = (v: unknown, maxItems: number, max: number) => {
  const out: string[] = [];
  for (const item of Array.isArray(v) ? v : []) {
    const t = text(item, max);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= maxItems) break;
  }
  return out;
};
const num = (v: unknown, min: number, max: number) => {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined;
};

/** A clean profile, or null when it has no usable target role. */
export function parseCareerProfile(raw: unknown): CareerProfile | null {
  const p = (raw ?? {}) as Record<string, unknown>;
  const targetRole = text(p.targetRole, 80);
  if (targetRole.length < 2) return null;
  const createdAt = typeof p.createdAt === "string" && !Number.isNaN(Date.parse(p.createdAt)) ? new Date(p.createdAt).toISOString() : new Date().toISOString();
  const resumeFileName = text(p.resumeFileName, 200);
  return {
    name: text(p.name, 80),
    headline: text(p.headline, 200),
    ...(resumeFileName ? { resumeFileName } : {}),
    targetRole,
    experienceYears: num(p.experienceYears, 0, 50) ?? 0,
    locations: texts(p.locations, 12, 40),
    minSalaryLpa: num(p.minSalaryLpa, 0, 1000),
    currentCtcLpa: num(p.currentCtcLpa, 0, 1000),
    skills: texts(p.skills, 60, 40),
    dealBreakers: texts(p.dealBreakers, 20, 60),
    createdAt,
  };
}

/* ── Skills ───────────────────────────────────────────── */

/**
 * The ids of these skills, adding the ones not in the table yet. Several spellings of one skill
 * collapse to one (first wins). Safe with two people saving the same new skill at once.
 */
export async function skillIds(names: string[], db: Db = database()): Promise<Array<{ id: number; name: string }>> {
  const wanted = new Map<string, string>();
  for (const name of names) {
    const key = skillKey(name);
    if (key && !wanted.has(key)) wanted.set(key, normalizeSkill(name));
  }
  if (!wanted.size) return [];
  await db.skill.createMany({ data: [...wanted].map(([key, name]) => ({ key, name })), skipDuplicates: true });
  const rows = await db.skill.findMany({ where: { key: { in: [...wanted.keys()] } }, select: { id: true, key: true, name: true } });
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return [...wanted.keys()].map((k) => byKey.get(k)!).filter(Boolean);
}

/** Add the catalogue's skills that aren't in the table yet (at startup; cheap when they are). */
export async function seedSkills(): Promise<number> {
  const before = await database().skill.count();
  await skillIds([...CATALOGUE_SKILLS]);
  return (await database().skill.count()) - before;
}

/* ── Profiles ─────────────────────────────────────────── */

const fromRow = (r: Row, skills: string[]): CareerProfile => ({
  name: r.name,
  headline: r.headline,
  ...(r.resumeFileName !== null ? { resumeFileName: r.resumeFileName } : {}),
  targetRole: r.targetRole,
  experienceYears: r.experienceYears,
  locations: r.locations,
  ...(r.minSalaryLpa !== null ? { minSalaryLpa: r.minSalaryLpa } : {}),
  ...(r.currentCtcLpa !== null ? { currentCtcLpa: r.currentCtcLpa } : {}),
  skills,
  dealBreakers: r.dealBreakers,
  createdAt: r.createdAt.toISOString(),
});

export async function getProfile(uid: string, db: Db = database()): Promise<CareerProfile | null> {
  const row = await db.careerProfile.findUnique({ where: { userId: uid } });
  if (!row) return null;
  const skills = await db.userSkill.findMany({ where: { userId: uid }, orderBy: { position: "asc" }, select: { skill: { select: { name: true } } } });
  return fromRow(row, skills.map((s) => s.skill.name));
}

export async function hasProfile(uid: string): Promise<boolean> {
  return (await database().careerProfile.count({ where: { userId: uid } })) > 0;
}

/** One change to a person's profile at a time (two saves can't mix their skills). */
const lockProfile = (tx: Tx, uid: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('profile:' || ${uid}))`;

async function write(tx: Tx, uid: string, profile: CareerProfile) {
  const columns = {
    name: profile.name,
    headline: profile.headline,
    resumeFileName: profile.resumeFileName ?? null,
    targetRole: profile.targetRole,
    experienceYears: profile.experienceYears,
    locations: profile.locations,
    minSalaryLpa: profile.minSalaryLpa ?? null,
    currentCtcLpa: profile.currentCtcLpa ?? null,
    dealBreakers: profile.dealBreakers,
    createdAt: new Date(profile.createdAt),
    updatedAt: new Date(),
  };
  await tx.careerProfile.upsert({ where: { userId: uid }, create: { userId: uid, ...columns }, update: columns });
  const skills = await skillIds(profile.skills, tx);
  await tx.userSkill.deleteMany({ where: { userId: uid } });
  await tx.userSkill.createMany({ data: skills.map((s, position) => ({ userId: uid, skillId: s.id, position })) });
}

/** Save someone's profile and skills (replacing what was there), in one transaction. Returns it as saved. */
export async function saveProfile(uid: string, profile: CareerProfile): Promise<CareerProfile> {
  return transaction(async (tx) => {
    await lockProfile(tx, uid);
    await write(tx, uid, profile);
    return (await getProfile(uid, tx))!;
  });
}

export async function deleteProfile(uid: string): Promise<void> {
  await transaction(async (tx) => {
    await lockProfile(tx, uid);
    await tx.userSkill.deleteMany({ where: { userId: uid } });
    await tx.careerProfile.deleteMany({ where: { userId: uid } });
  });
}

/** Add a profile only if they don't have one (copying old data in). Returns whether it was added. */
export async function importProfile(uid: string, profile: CareerProfile): Promise<boolean> {
  return transaction(async (tx) => {
    await lockProfile(tx, uid);
    if (await tx.careerProfile.findUnique({ where: { userId: uid }, select: { userId: true } })) return false;
    await write(tx, uid, profile);
    return true;
  });
}

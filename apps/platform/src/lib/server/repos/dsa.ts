// Server only. DSA progress (dsa_progress): one row per question someone marked or saved to
// their list. A change touches one row.
import { database } from "@offerloop/database";

export type DsaMark = "solved" | "revisit";

/** What the DSA page shows: each question's mark, and "My list" in the order it was saved. */
export interface DsaProgressState {
  status: Record<string, DsaMark>;
  saved: string[];
}

export type DsaOp = { op: "status"; slug: string; status: DsaMark | null } | { op: "saved"; slug: string; saved: boolean };

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;
const MAX_ROWS = 2_000;

export async function getDsa(uid: string): Promise<DsaProgressState> {
  const rows = await database().dsaProgress.findMany({ where: { userId: uid }, orderBy: [{ savedAt: "asc" }, { slug: "asc" }] });
  const status: Record<string, DsaMark> = {};
  for (const r of rows) if (r.status) status[r.slug] = r.status;
  return { status, saved: rows.filter((r) => r.savedAt).map((r) => r.slug) };
}

/** A change from the browser, checked: null when it isn't one. */
export function parseDsaOp(raw: unknown): DsaOp | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.slug !== "string" || !SLUG_RE.test(o.slug)) return null;
  if (o.op === "status" && (o.status === null || o.status === "solved" || o.status === "revisit")) return { op: "status", slug: o.slug, status: o.status };
  if (o.op === "saved" && typeof o.saved === "boolean") return { op: "saved", slug: o.slug, saved: o.saved };
  return null;
}

/** Apply one change. A question neither marked nor saved has no row. */
export async function changeDsa(uid: string, op: DsaOp): Promise<void> {
  const where = { userId_slug: { userId: uid, slug: op.slug } };
  const row = { userId: uid, slug: op.slug };
  await database().$transaction(async (tx) => {
    if (op.op === "status" && op.status) {
      await tx.dsaProgress.upsert({ where, create: { ...row, status: op.status }, update: { status: op.status } });
    } else if (op.op === "status") {
      // Unmarked: the row goes, unless it's on their list.
      await tx.dsaProgress.deleteMany({ where: { ...row, savedAt: null } });
      await tx.dsaProgress.updateMany({ where: row, data: { status: null } });
    } else if (op.saved) {
      // Saving again keeps its place on the list.
      const now = new Date();
      await tx.dsaProgress.upsert({ where, create: { ...row, savedAt: now }, update: {} });
      await tx.dsaProgress.updateMany({ where: { ...row, savedAt: null }, data: { savedAt: now } });
    } else {
      // Off the list: the row goes, unless it's marked.
      await tx.dsaProgress.deleteMany({ where: { ...row, status: null } });
      await tx.dsaProgress.updateMany({ where: row, data: { savedAt: null } });
    }
  });
}

/**
 * Copy DSA progress from the key/value store (from before this table: { status, saved }).
 * Only into someone with no progress yet, so running it again changes nothing. Returns the rows added.
 */
export async function importDsa(uid: string, old: unknown): Promise<number> {
  const value = (old && typeof old === "object" ? old : {}) as { status?: Record<string, unknown>; saved?: unknown };
  const rows = new Map<string, { status: DsaMark | null; savedAt: Date | null }>();
  for (const [slug, mark] of Object.entries(value.status && typeof value.status === "object" ? value.status : {})) {
    if (SLUG_RE.test(slug) && (mark === "solved" || mark === "revisit")) rows.set(slug, { status: mark, savedAt: null });
  }
  // "My list" order: a millisecond apart, in the order they were saved.
  const base = Date.now() - 60_000;
  (Array.isArray(value.saved) ? value.saved : []).forEach((slug, i) => {
    if (typeof slug !== "string" || !SLUG_RE.test(slug)) return;
    const row = rows.get(slug) ?? { status: null, savedAt: null };
    if (!row.savedAt) rows.set(slug, { ...row, savedAt: new Date(base + i) });
  });
  if (!rows.size) return 0;
  return database().$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('dsa:' || ${uid}))`;
    if (await tx.dsaProgress.count({ where: { userId: uid } })) return 0;
    const data = [...rows].slice(0, MAX_ROWS).map(([slug, r]) => ({ userId: uid, slug, ...r }));
    return (await tx.dsaProgress.createMany({ data, skipDuplicates: true })).count;
  });
}

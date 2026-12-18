// Server only. Pay published in job postings (shared by everyone), in the salary_observations
// table. One row per posting: a newer sighting replaces the older one. Postings older than 120
// days are removed, and at most the newest 4,000 kept.
import { database, Prisma, type SalaryObservation as Row } from "@offerloop/database";
import type { SalaryObservation } from "@/lib/salary";

/** Pay goes stale: postings older than this no longer describe today's market. */
export const OBSERVATION_DAYS = 120;
export const MAX_OBSERVATIONS = 4000;
/** Reads are served from memory this long (the data changes slowly; every search would read it). */
const CACHE_MS = 5 * 60_000;

const cutoff = (now: number) => new Date(now - OBSERVATION_DAYS * 86_400_000);

const fromRow = (r: Row): SalaryObservation => ({
  jobId: r.jobId,
  title: r.title,
  company: r.company,
  location: r.location,
  min: r.minLpa,
  max: r.maxLpa,
  ...(r.minExperience !== null ? { minExperience: r.minExperience } : {}),
  ...(r.maxExperience !== null ? { maxExperience: r.maxExperience } : {}),
  source: r.source,
  seenAt: r.seenAt.toISOString(),
});

// Shared by every copy of this module in the process (see @offerloop/database).
const g = globalThis as unknown as { __offerloopSalaryCache?: { at: number; rows: SalaryObservation[] } | null };

/**
 * Save these sightings (insert, or replace the older sighting of the same posting), then prune.
 * With `keepExisting`, postings already in the table are left as they are (copying old data in).
 */
export async function recordObservations(observations: SalaryObservation[], { now = Date.now(), keepExisting = false } = {}): Promise<number> {
  // One row per posting: the last sighting in the batch wins (one statement can't touch a row twice).
  const byId = new Map(observations.map((o) => [o.jobId, o]));
  const rows = [...byId.values()];
  if (!rows.length) return 0;
  const db = database();
  await db.$executeRaw`
    INSERT INTO platform.salary_observations
      (job_id, title, company, location, min_lpa, max_lpa, min_experience, max_experience, source, seen_at)
    SELECT * FROM unnest(
      ${rows.map((o) => o.jobId)}::text[], ${rows.map((o) => o.title)}::text[], ${rows.map((o) => o.company)}::text[],
      ${rows.map((o) => o.location)}::text[], ${rows.map((o) => o.min)}::float8[], ${rows.map((o) => o.max)}::float8[],
      ${rows.map((o) => o.minExperience ?? null)}::float8[], ${rows.map((o) => o.maxExperience ?? null)}::float8[],
      ${rows.map((o) => o.source)}::text[], ${rows.map((o) => o.seenAt)}::timestamptz[]
    )
    ON CONFLICT (job_id) DO UPDATE SET
      title = excluded.title, company = excluded.company, location = excluded.location,
      min_lpa = excluded.min_lpa, max_lpa = excluded.max_lpa,
      min_experience = excluded.min_experience, max_experience = excluded.max_experience,
      source = excluded.source, seen_at = excluded.seen_at
    WHERE NOT ${keepExisting}`;
  await prune(now);
  g.__offerloopSalaryCache = null;
  return rows.length;
}

/** Drop postings past the age limit, and the oldest beyond the size cap. */
export async function prune(now = Date.now()): Promise<void> {
  const db = database();
  await db.salaryObservation.deleteMany({ where: { seenAt: { lt: cutoff(now) } } });
  await db.$executeRaw`
    DELETE FROM platform.salary_observations WHERE job_id IN (
      SELECT job_id FROM platform.salary_observations ORDER BY seen_at DESC, job_id OFFSET ${MAX_OBSERVATIONS}
    )`;
}

/** Every posting still within the age limit (at most 4,000), newest first. */
export async function listObservations(now = Date.now()): Promise<SalaryObservation[]> {
  const cached = g.__offerloopSalaryCache;
  if (cached && now - cached.at < CACHE_MS) return cached.rows;
  const rows = await database().salaryObservation.findMany({
    where: { seenAt: { gte: cutoff(now) } },
    orderBy: [{ seenAt: Prisma.SortOrder.desc }, { jobId: Prisma.SortOrder.asc }],
    take: MAX_OBSERVATIONS,
  });
  const list = rows.map(fromRow);
  g.__offerloopSalaryCache = { at: now, rows: list };
  return list;
}

/** Forget the in-memory copy (tests). */
export function clearSalaryCache() {
  g.__offerloopSalaryCache = null;
}

// ---- Wide market samples (salary_market_scans): when each role was last sampled. ----

/** When this role (lower-cased) was last sampled, if ever. */
export async function lastMarketScan(role: string): Promise<Date | null> {
  const row = await database().salaryMarketScan.findUnique({ where: { role } });
  return row?.scannedAt ?? null;
}

/** Record a sample for this role (lower-cased). An earlier time never replaces a later one. */
export async function markMarketScanned(role: string, at = new Date()): Promise<void> {
  await database().$executeRaw`
    INSERT INTO platform.salary_market_scans (role, scanned_at) VALUES (${role}, ${at})
    ON CONFLICT (role) DO UPDATE SET scanned_at = GREATEST(platform.salary_market_scans.scanned_at, EXCLUDED.scanned_at)`;
}

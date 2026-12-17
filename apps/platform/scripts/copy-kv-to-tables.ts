// Copy data saved before the database tables existed (in offerloop_kv) into the tables.
// Run once after deploying, against the same database the site uses:
//
//   cd apps/platform
//   DATABASE_URL="<Supabase session pooler string>" npx tsx scripts/copy-kv-to-tables.ts
//
// Safe to run again: rows already in a table are left as they are, so nothing is copied twice
// and newer data is never overwritten. It only reads offerloop_kv — the old copies stay there
// untouched until you decide to remove them.
import { closeDatabase, databaseConfigured } from "@offerloop/database";
import { closeStorage } from "@offerloop/storage";
import type { SalaryObservation } from "@/lib/salary";
import { recordObservations } from "@/lib/server/repos/salary";
import { platformStorage } from "@/lib/server/store";

/** Pay data: the shared "market" document (and the document from before accounts, if still there). */
async function copySalaries(): Promise<string> {
  const s = platformStorage();
  const found: SalaryObservation[] = [];
  for (const key of ["market", "automations"]) {
    const doc = await s.get<{ salaryObservations?: SalaryObservation[] }>(key);
    found.push(...(doc?.salaryObservations ?? []));
  }
  // Older sightings first, so the newest of each posting is the one written.
  found.sort((a, b) => a.seenAt.localeCompare(b.seenAt));
  const copied = found.length ? await recordObservations(found, { keepExisting: true }) : 0;
  return `salary observations: ${found.length} found, ${copied} postings offered to the table (existing rows kept; older than 120 days dropped)`;
}

async function main() {
  if (!databaseConfigured()) throw new Error("Set DATABASE_URL to the database the site uses.");
  console.log(await copySalaries());
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
    await closeStorage();
  });

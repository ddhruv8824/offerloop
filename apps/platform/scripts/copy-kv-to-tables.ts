// Copy data saved before the database tables existed (in offerloop_kv) into the tables, by hand.
// The server does this by itself, once, when it starts (src/lib/server/data-migrations.ts);
// this runs the same copy again, whether or not it was done:
//
//   cd apps/platform
//   DATABASE_URL="<Supabase session pooler string>" npx tsx scripts/copy-kv-to-tables.ts
//
// Safe to run again: rows already in a table are left as they are, so nothing is copied twice
// and newer data is never overwritten. It only reads offerloop_kv — the old copies stay there
// untouched until you decide to remove them.
import { closeDatabase, databaseConfigured } from "@offerloop/database";
import { closeStorage } from "@offerloop/storage";
import { STEPS } from "@/lib/server/data-migrations";

async function main() {
  if (!databaseConfigured()) throw new Error("Set DATABASE_URL to the database the site uses.");
  for (const step of STEPS) for (const line of await step.run()) console.log(line);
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

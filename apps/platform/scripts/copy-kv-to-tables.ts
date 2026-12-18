// Copy data saved before the database tables existed into the tables, by hand. The server does
// this by itself, once, when it starts (src/lib/server/data-migrations.ts); this runs the same
// copy again, whether or not it was done:
//
//   cd apps/platform
//   DATABASE_URL="<Supabase session pooler string>" npx tsx scripts/copy-kv-to-tables.ts
//
// From an install that never had a database (one JSON file per key, in its data folder —
// formerly OFFERLOOP_DATA_DIR, by default apps/platform/.data):
//
//   DATABASE_URL="…" npx tsx scripts/copy-kv-to-tables.ts --from-folder ./.data
//
// Safe to run again: rows already in a table are left as they are, so nothing is copied twice
// and newer data is never overwritten. It only reads offerloop_kv (or the folder) — the old
// copies stay there untouched until you remove them (scripts/offerloop-kv.ts).
import { closeDatabase, databaseConfigured } from "@offerloop/database";
import { useLegacyFolder } from "@offerloop/database/legacy-kv";
import { STEPS } from "@/lib/server/data-migrations";

async function main() {
  if (!databaseConfigured()) throw new Error("Set DATABASE_URL to the database the site uses.");
  const at = process.argv.indexOf("--from-folder");
  if (at !== -1) {
    const folder = process.argv[at + 1];
    if (!folder) throw new Error("--from-folder needs the folder, e.g. --from-folder ./.data");
    useLegacyFolder(folder);
    console.log(`reading the old data from ${folder}`);
  }
  for (const step of STEPS) {
    console.log(`${step.name}:`);
    for (const line of await step.run()) console.log(`  ${line}`);
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => closeDatabase());

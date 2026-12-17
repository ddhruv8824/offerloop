// For tests that need the database. Set TEST_DATABASE_URL to a Postgres you don't mind wiping
// (its "platform" tables are emptied); without it, those tests are skipped.
//
//   TEST_DATABASE_URL=postgresql://postgres@localhost:5432/offerloop_test pnpm test
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TEST_DB = process.env.TEST_DATABASE_URL?.trim() || "";
export const skipWithoutDb = TEST_DB ? false : "set TEST_DATABASE_URL to run the database tests";

const databaseDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../shared/database");
let migrated = false;

/** Point the app at the test database, bring its schema up to date, and empty the platform tables. */
export async function useTestDatabase() {
  if (!TEST_DB) throw new Error("TEST_DATABASE_URL isn't set");
  process.env.DATABASE_URL = TEST_DB;
  if (!migrated) {
    const prisma = createRequire(path.join(databaseDir, "package.json")).resolve("prisma/build/index.js");
    execFileSync(process.execPath, [prisma, "migrate", "deploy"], { cwd: databaseDir, env: { ...process.env, DATABASE_URL: TEST_DB }, stdio: "pipe" });
    migrated = true;
  }
  const { database } = await import("@offerloop/database");
  const tables = await database().$queryRaw`
    SELECT tablename FROM pg_tables WHERE schemaname = 'platform' AND tablename <> '_prisma_migrations'`;
  if (tables.length) await database().$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `platform."${t.tablename}"`).join(", ")} CASCADE`);
}

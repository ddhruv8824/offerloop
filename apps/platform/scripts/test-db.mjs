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

/** Add members (every person's rows point to one). */
export async function addUsers(...ids) {
  const { database } = await import("@offerloop/database");
  await database().user.createMany({
    data: ids.map((id) => ({ id, email: `${id}@example.com`, role: "member", joinedAt: new Date() })),
    skipDuplicates: true,
  });
}

/** Add a workflow (runs point to one). Returns it as the app sees it. */
export async function addWorkflow(uid, id, fields = {}) {
  await addUsers(uid);
  const { database } = await import("@offerloop/database");
  const now = new Date();
  await database().workflow.create({
    data: {
      id,
      userId: uid,
      name: fields.name ?? "W",
      enabled: fields.enabled ?? true,
      trigger: fields.trigger ?? { kind: "manual" },
      steps: fields.steps ?? [],
      timezone: fields.timezone ?? null,
      lastScheduledFor: fields.lastScheduledFor ? new Date(fields.lastScheduledFor) : null,
      createdAt: now,
      updatedAt: fields.updatedAt ? new Date(fields.updatedAt) : now,
    },
  });
}

/**
 * The old key/value table, as earlier versions kept it (public.offerloop_kv), holding exactly
 * these entries ({ "platform/users/u1/automations": {...}, ... }; values are saved as JSON).
 */
export async function setLegacyKv(entries, { updatedAt } = {}) {
  const { database } = await import("@offerloop/database");
  const db = database();
  await db.$executeRawUnsafe(
    "CREATE TABLE IF NOT EXISTS public.offerloop_kv (key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())",
  );
  await db.$executeRawUnsafe("DELETE FROM public.offerloop_kv");
  for (const [key, value] of Object.entries(entries)) {
    await db.$executeRaw`INSERT INTO public.offerloop_kv (key, value, updated_at) VALUES (${key}, ${typeof value === "string" ? value : JSON.stringify(value)}, ${updatedAt?.[key] ?? new Date()})`;
  }
}

/** Remove the old key/value table (as `offerloop-kv.ts drop` does). */
export async function dropLegacyKv() {
  const { database } = await import("@offerloop/database");
  await database().$executeRawUnsafe("DROP TABLE IF EXISTS public.offerloop_kv");
}

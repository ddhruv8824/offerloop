// Prisma's settings for the platform database. Commands (run from shared/database):
//
//   pnpm migrate:deploy   apply pending migrations (what the server does on start)
//   pnpm migrate:dev      create a new migration after editing prisma/schema.prisma (local DB only)
//   pnpm migrate:status   which migrations the database has
//
// DATABASE_URL is the same Supabase "Session pooler" string the app uses. (The direct
// connection is IPv6-only and fails from Render; the session pooler supports migrations.)
import { defineConfig } from "prisma/config";

/** Migrations keep their history (_prisma_migrations) in the platform schema too, apart from any other Prisma project's. */
function migrationUrl(): string {
  const raw = process.env.DATABASE_URL?.trim();
  if (!raw) return "";
  const url = new URL(raw);
  url.searchParams.set("schema", "platform");
  return url.toString();
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  // Not needed to generate the client, so a missing value only fails commands that connect.
  datasource: { url: migrationUrl() },
});

import { databaseConfigured } from "@offerloop/database";

/**
 * Health check for the host (e.g. Render): answers without the site password.
 * `storage` says where data is saved — "database" means DATABASE_URL is set ("none": it isn't,
 * and nothing can be saved).
 */
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ ok: true, storage: databaseConfigured() ? "database" : "none" });
}

// Next.js calls register() once when the server starts (dev and production), and waits for it
// before serving. In the Node.js server process only: first copy any data still waiting to move
// into the database tables (once — see lib/server/data-migrations.ts), then start the
// automations scheduler.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { runDataMigrations } = await import("./lib/server/data-migrations");
  await runDataMigrations();
  const { startScheduler } = await import("./lib/server/automations/scheduler");
  startScheduler();
}

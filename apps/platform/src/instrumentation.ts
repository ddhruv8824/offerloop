// Next.js calls register() once when the server starts (dev and production), and waits for it
// before serving. In the Node.js server process only: first copy any data still waiting to move
// into the database tables (once — see lib/server/data-migrations.ts), add any new catalogue
// skills to the skills table, then start the automations scheduler.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { runDataMigrations } = await import("./lib/server/data-migrations");
  await runDataMigrations();
  const { databaseConfigured } = await import("@offerloop/database");
  if (databaseConfigured()) {
    const { seedSkills } = await import("./lib/server/repos/profiles");
    await seedSkills()
      .then((added) => added && console.log(`[data] skills: ${added} catalogue skills added`))
      .catch((err) => console.error("[data] couldn't add the catalogue skills (tried again next start):", err instanceof Error ? err.message : err));
  }
  const { startScheduler } = await import("./lib/server/automations/scheduler");
  startScheduler();
}

// Saved workflows and the jobs each one has seen: saving tells the scheduler, ids never cross
// accounts, deleting keeps the run history, and a scheduled run and its slot are saved together.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addUsers, skipWithoutDb, useTestDatabase } from "./test-db.mjs";

let repo, events, engine, runs, db;
before(async () => {
  if (skipWithoutDb) return;
  await useTestDatabase();
  repo = await import("../src/lib/server/repos/workflows.ts");
  events = await import("../src/lib/server/automations/schedule-events.ts");
  engine = await import("../src/lib/server/automations/engine.ts");
  runs = await import("../src/lib/server/repos/runs.ts");
  db = (await import("@offerloop/database")).database();
});
after(async () => {
  if (skipWithoutDb) return;
  events.setScheduleListener(null);
  await (await import("@offerloop/storage")).closeStorage();
  await (await import("@offerloop/database")).closeDatabase();
});
const opts = { skip: skipWithoutDb };

const sent = (over = {}) => ({
  id: "wfA",
  name: "  Morning search ",
  trigger: { kind: "daily", time: "09:00" },
  steps: [
    { uid: "s1", actionId: "jobs.find", settings: { minScore: 75, bogus: 1 } },
    { uid: "s2", actionId: "not.a.step", settings: {} },
  ],
  enabled: true,
  ...over,
});

function listen() {
  const saves = [];
  events.setScheduleListener({ saved: (uid, workflows) => saves.push({ uid, ids: workflows.map((w) => w.id) }), runCrashed() {} });
  return saves;
}

test("save checks every field, keeps server-owned ones, and tells the scheduler", opts, async () => {
  await useTestDatabase();
  await addUsers("w1");
  const saves = listen();
  const wf = await repo.saveWorkflow("w1", sent(), "Asia/Kolkata");
  assert.equal(wf.name, "Morning search");
  assert.deepEqual(wf.steps.map((s) => s.actionId), ["jobs.find"], "unknown steps dropped");
  assert.equal(wf.steps[0].settings.minScore, 75);
  assert.equal(wf.steps[0].settings.bogus, undefined);
  assert.equal(wf.timezone, "Asia/Kolkata");
  assert.deepEqual(saves, [{ uid: "w1", ids: ["wfA"] }]);
  assert.deepEqual(await repo.getWorkflow("w1", "wfA"), wf);

  // The scheduler's mark stays across an edit that keeps the schedule, and goes when it changes.
  await db.workflow.update({ where: { id: "wfA" }, data: { lastScheduledFor: new Date("2026-12-01T03:30:00Z") } });
  assert.equal((await repo.saveWorkflow("w1", sent({ name: "Renamed" }), "Asia/Kolkata")).lastScheduledFor, "2026-12-01T03:30:00.000Z");
  assert.equal((await repo.saveWorkflow("w1", sent({ trigger: { kind: "daily", time: "10:00" } }), "Asia/Kolkata")).lastScheduledFor, undefined);
  assert.equal((await repo.listWorkflows("w1")).length, 1, "updated, not added");
  assert.equal(await repo.saveWorkflow("w1", { id: "bad id!" }, "UTC"), null);
});

test("someone else's workflow id is never theirs to change: the save gets a new id", opts, async () => {
  await useTestDatabase();
  await addUsers("w1", "w2");
  await repo.saveWorkflow("w1", sent(), "UTC");
  const other = await repo.saveWorkflow("w2", sent({ name: "Mine" }), "UTC");
  assert.notEqual(other.id, "wfA");
  assert.equal((await repo.getWorkflow("w1", "wfA")).name, "Morning search", "untouched");
  assert.equal(await repo.getWorkflow("w2", "wfA"), null);
  await repo.deleteWorkflow("w2", "wfA");
  assert.ok(await repo.getWorkflow("w1", "wfA"), "can't delete it either");
});

test("newest first, 50 kept; deleting keeps its runs (unlinked) and drops its seen jobs", opts, async () => {
  await useTestDatabase();
  await addUsers("w1");
  for (let i = 0; i < 52; i++) await repo.saveWorkflow("w1", sent({ id: `wf${i}` }), "UTC");
  const list = await repo.listWorkflows("w1");
  assert.equal(list.length, 50);
  assert.equal(list[0].id, "wf51");
  assert.equal(await repo.getWorkflow("w1", "wf0"), null, "oldest dropped");

  await repo.addSeenJobs("wf51", ["Hirist:1", "Hirist:2", "Hirist:1"]);
  assert.deepEqual((await repo.seenJobIds("wf51")).sort(), ["Hirist:1", "Hirist:2"]);
  const run = await engine.startRun("w1", "wf51", "manual").catch(() => null);
  assert.ok(run, "a run of it");
  await repo.deleteWorkflow("w1", "wf51");
  assert.equal((await runs.getRun("w1", run.id)).workflowId, "", "the run stays, unlinked");
  assert.deepEqual(await repo.seenJobIds("wf51"), []);
});

test("seen jobs keep the newest 3,000", opts, async () => {
  await useTestDatabase();
  await addUsers("w1");
  await repo.saveWorkflow("w1", sent(), "UTC");
  const ids = (from, count) => Array.from({ length: count }, (_, i) => `J:${from + i}`);
  await repo.addSeenJobs("wfA", ids(0, 3000), undefined, new Date("2026-12-01T00:00:00Z"));
  await repo.addSeenJobs("wfA", ids(3000, 5), undefined, new Date("2026-12-02T00:00:00Z"));
  const seen = await repo.seenJobIds("wfA");
  assert.equal(seen.length, 3000);
  assert.ok(seen.includes("J:3004"));
});

test("a scheduled run and its slot are saved together, once per slot", opts, async () => {
  await useTestDatabase();
  await addUsers("w1");
  await repo.saveWorkflow("w1", sent(), "UTC");
  const slot = Date.parse("2026-12-10T09:00:00Z");
  const results = await Promise.all([engine.createScheduledRun("w1", "wfA", slot), engine.createScheduledRun("w1", "wfA", slot)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["already", "started"]);
  assert.equal((await repo.getWorkflow("w1", "wfA")).lastScheduledFor, "2026-12-10T09:00:00.000Z");
  assert.equal((await engine.createScheduledRun("w1", "wfA", slot)).status, "already");
  // The mark only moves forward.
  await db.$transaction((tx) => repo.markScheduled(tx, "w1", "wfA", slot - 86_400_000));
  assert.equal((await repo.getWorkflow("w1", "wfA")).lastScheduledFor, "2026-12-10T09:00:00.000Z");
});

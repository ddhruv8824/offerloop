// The one-time copy at startup: runs once, never twice at the same time, retried after a failure.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skipWithoutDb, useTestDatabase } from "./test-db.mjs";

let dm, store, db;
before(async () => {
  if (skipWithoutDb) return;
  await useTestDatabase();
  dm = await import("../src/lib/server/data-migrations.ts");
  store = await import("../src/lib/server/store.ts");
  db = (await import("@offerloop/database")).database();
});
after(async () => {
  if (skipWithoutDb) return;
  await (await import("@offerloop/storage")).closeStorage();
  await (await import("@offerloop/database")).closeDatabase();
});
const opts = { skip: skipWithoutDb };
const now = new Date().toISOString();

async function seed(uid) {
  await store.platformStorage().set(`users/${uid}/automations`, {
    workflows: [], seenJobs: {}, learning: [], approvalLinks: [],
    runs: [{ id: `run-${uid}`, workflowId: "wf", workflowName: "W", startedBy: "manual", status: "completed", startedAt: now, cursor: 1, steps: [], jobs: [] }],
    applyQueue: [{ id: `q-${uid}`, jobId: "Hirist:1", hiristId: "1", title: "T", company: "C", url: "https://www.hirist.tech/j/t-1", runId: `run-${uid}`, workflowName: "W", status: "queued", queuedAt: now, updatedAt: now }],
  });
}

test("copies once at startup, records it, and does nothing on later starts", opts, async () => {
  await useTestDatabase();
  await seed("dm1");
  const lines = [];
  await dm.runDataMigrations((l) => lines.push(l));
  assert.equal(await db.workflowRun.count({ where: { userId: "dm1" } }), 1);
  assert.equal((await db.applyQueueItem.findFirst({ where: { userId: "dm1" } })).runId, "run-dm1", "linked to its run");
  const row = await db.dataMigration.findUnique({ where: { name: "phase1-copy-kv" } });
  assert.ok(row.finishedAt);
  assert.match(row.summary, /workflow runs: \d+ found/);

  const again = [];
  await dm.runDataMigrations((l) => again.push(l));
  assert.deepEqual(again, [], "nothing to do");
  // The old data is still in offerloop_kv.
  const doc = await store.platformStorage().get("users/dm1/automations");
  assert.equal(doc.runs.length, 1);
});

test("two servers starting at once: only one runs the copy", opts, async () => {
  await useTestDatabase();
  await seed("dm2");
  const a = [];
  const b = [];
  await Promise.all([dm.runDataMigrations((l) => a.push(l)), dm.runDataMigrations((l) => b.push(l))]);
  const ran = [a, b].filter((lines) => lines.some((l) => l.endsWith(": done")));
  assert.equal(ran.length, 1);
  assert.equal(await db.workflowRun.count({ where: { userId: "dm2" } }), 1);
});

test("a failed copy isn't marked done, and the next start runs it again", opts, async () => {
  await useTestDatabase();
  await seed("dm3");
  const real = dm.STEPS[0].run;
  dm.STEPS[0].run = async () => {
    throw new Error("database hiccup");
  };
  try {
    await dm.runDataMigrations(() => {});
  } finally {
    dm.STEPS[0].run = real;
  }
  assert.equal(await db.dataMigration.count(), 0, "claim released");
  await dm.runDataMigrations(() => {});
  assert.equal(await db.workflowRun.count({ where: { userId: "dm3" } }), 1);
});

test("one person's damaged data is skipped and named; everyone else's is copied", opts, async () => {
  await useTestDatabase();
  await seed("dm4");
  await seed("dm5");
  await db.$executeRaw`UPDATE public.offerloop_kv SET value = '{not json' WHERE key = 'platform/users/dm5/automations'`;
  const lines = [];
  await dm.runDataMigrations((l) => lines.push(l));
  assert.equal(await db.workflowRun.count({ where: { userId: "dm4" } }), 1);
  assert.ok(lines.some((l) => /skipped .*dm5/.test(l)));
  assert.ok((await db.dataMigration.findUnique({ where: { name: "phase1-copy-kv" } })).finishedAt);
});

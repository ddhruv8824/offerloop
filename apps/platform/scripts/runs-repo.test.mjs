// The workflow_runs table, and the engine on top of it: runs read back exactly, one run per
// schedule slot, no lost updates, the newest 100 kept, and a run going from "waiting for
// approval" to queued Hirist applications with the queue and the run saved together.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addUsers, addWorkflow, skipWithoutDb, useTestDatabase } from "./test-db.mjs";

let runs, engine, store, queue;
before(async () => {
  if (skipWithoutDb) return;
  await useTestDatabase();
  runs = await import("../src/lib/server/repos/runs.ts");
  engine = await import("../src/lib/server/automations/engine.ts");
  store = await import("../src/lib/server/store.ts");
  queue = await import("../src/lib/server/repos/apply-queue.ts");
});
after(async () => {
  if (skipWithoutDb) return;
  await (await import("@offerloop/storage")).closeStorage();
  await (await import("@offerloop/database")).closeDatabase();
});
const opts = { skip: skipWithoutDb };

let n = 0;
const uid = () => `r${process.pid}x${n++}`;
const run = (over = {}) => ({
  id: `run${n++}`,
  workflowId: "wf1",
  workflowName: "Daily",
  startedBy: "manual",
  status: "running",
  startedAt: new Date(Date.UTC(2026, 11, 1, 9, 0, n)).toISOString(),
  steps: [{ uid: "s1", actionId: "workflow.summary", status: "pending" }],
  cursor: 0,
  jobs: [],
  ...over,
});
const hiristJob = (k) => ({ id: `Hirist:${k}`, title: `Job ${k}`, company: "Acme", location: "Pune", url: `https://www.hirist.tech/j/job-${k}`, score: 80, source: "Hirist", isNew: true, flags: [], missing: ["Rust"] });

/** A member with these workflows (runs point to both). */
async function person(u, ...workflowIds) {
  await addUsers(u);
  for (const id of workflowIds) await addWorkflow(u, id, { name: "Daily" });
  return u;
}

/** Wait until the run stops moving (the engine works in the background). */
async function settled(u, id) {
  for (let i = 0; i < 100; i++) {
    const r = await runs.getRun(u, id);
    if (r.status !== "running") return r;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error("the run never finished");
}

test("a run reads back exactly as it was saved, optional fields included", opts, async () => {
  await useTestDatabase();
  const u = await person(uid(), "wf1", "wf2", "wf3");
  const full = run({
    status: "waiting_approval",
    finishedAt: new Date().toISOString(),
    restarts: 1,
    jobUrl: "https://example.com/job",
    jobs: [hiristJob(1)],
    approvedJobIds: [], // "approved none" — not the same as not approved yet
    trackerJobIds: ["Hirist:1"],
    trackerApplied: false,
    tailored: [{ jobId: "Hirist:1", title: "t", company: "c", url: "u", at: new Date().toISOString(), status: "done", versionId: "v1" }],
    error: "x",
  });
  const bare = run();
  await runs.importRuns(u, [full, bare]);
  assert.deepEqual(await runs.getRun(u, full.id), full);
  assert.deepEqual(await runs.getRun(u, bare.id), bare);
  assert.equal(await runs.getRun("someone-else", full.id), null, "only the owner's");
});

test("a new run replaces the workflow's run still going, and only the newest 100 are kept", opts, async () => {
  await useTestDatabase();
  const u = await person(uid(), "wf1", "wf2", "wf3");
  const first = run({ status: "waiting_approval" });
  await runs.createRun(u, first);
  const second = run({ startedAt: new Date(Date.parse(first.startedAt) + 1000).toISOString() });
  await runs.createRun(u, second);
  const old = await runs.getRun(u, first.id);
  assert.equal(old.status, "cancelled");
  assert.equal(old.error, "Replaced by a newer run.");

  const many = Array.from({ length: 105 }, (_, i) => run({ workflowId: `w${i}`, status: "completed", startedAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() }));
  await runs.importRuns(u, many);
  const left = await runs.listRuns(u, 200);
  assert.equal(left.length, 100);
  assert.equal(left[0].id, second.id, "newest first");
});

test("one schedule slot gets one run, even from two servers at the same moment", opts, async () => {
  await useTestDatabase();
  const u = await person(uid(), "wf1", "wf2", "wf3");
  const slot = Date.UTC(2026, 11, 2, 3, 30);
  const earlier = run({ status: "waiting_approval" });
  await runs.createRun(u, earlier);
  const results = await Promise.all([runs.createRun(u, run({ startedBy: "schedule" }), { scheduledFor: slot }), runs.createRun(u, run({ startedBy: "schedule" }), { scheduledFor: slot })]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal((await runs.listRuns(u, 10)).filter((r) => r.startedBy === "schedule").length, 1);
  // The next slot is a new run.
  assert.equal(await runs.createRun(u, run({ startedBy: "schedule" }), { scheduledFor: slot + 86_400_000 }), true);
});

test("changes to one run at the same moment are all kept (the row is locked)", opts, async () => {
  await useTestDatabase();
  const u = await person(uid(), "wf1", "wf2", "wf3");
  const r = run();
  await runs.createRun(u, r);
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      runs.withRun(u, r.id, async (x) => {
        await new Promise((res) => setTimeout(res, 5));
        x.jobs.push(hiristJob(i));
      }),
    ),
  );
  assert.equal((await runs.getRun(u, r.id)).jobs.length, 10);
});

test("approve → the Hirist step queues the jobs with the run → summary → completed", opts, async () => {
  await useTestDatabase();
  const u = await person(uid(), "wf1", "wf2", "wf3");
  const r = run({
    status: "waiting_approval",
    jobs: [hiristJob(1), hiristJob(2), hiristJob(3)],
    steps: [
      { uid: "a", actionId: "workflow.approval", status: "waiting" },
      { uid: "b", actionId: "hirist.apply", status: "pending" },
      { uid: "c", actionId: "workflow.summary", status: "pending" },
    ],
  });
  await runs.createRun(u, r);
  await engine.approveRun(u, r.id, ["Hirist:1", "Hirist:3"]);
  await assert.rejects(engine.approveRun(u, r.id, ["Hirist:2"]), /isn't waiting/, "approved once");

  const done = await settled(u, r.id);
  assert.equal(done.status, "completed");
  assert.deepEqual(done.approvedJobIds, ["Hirist:1", "Hirist:3"]);
  assert.match(done.steps[1].message, /2 Hirist jobs queued/);
  const items = await queue.listQueue(u);
  assert.deepEqual(items.map((i) => i.hiristId).sort(), ["1", "3"]);
  assert.ok(items.every((i) => i.runId === r.id), "linked to the run");
  // The tools the approved jobs ask for went on the Learn list, with the run.
  const learning = await import("../src/lib/server/repos/learning.ts");
  assert.ok((await learning.listLearning(u)).some((l) => /rust/i.test(JSON.stringify(l))));
});

test("cancel while waiting; a cancelled run can't be approved", opts, async () => {
  await useTestDatabase();
  const u = await person(uid(), "wf1", "wf2", "wf3");
  const r = run({ status: "waiting_approval", jobs: [hiristJob(1)], steps: [{ uid: "a", actionId: "workflow.approval", status: "waiting" }] });
  await runs.createRun(u, r);
  await engine.cancelRun(u, r.id);
  assert.equal((await runs.getRun(u, r.id)).status, "cancelled");
  await assert.rejects(engine.approveRun(u, r.id, ["Hirist:1"]), /isn't waiting/);
});

test("a run cut off by a restart is picked up once, then failed if cut off again", opts, async () => {
  await useTestDatabase();
  const u = await person(uid(), "wf1", "wf2", "wf3");
  const longAgo = new Date(Date.now() - 10 * 60_000).toISOString();
  const r = run({ startedAt: longAgo, steps: [{ uid: "s1", actionId: "workflow.summary", status: "running", startedAt: longAgo }] });
  await runs.createRun(u, r);
  assert.equal(await engine.recoverStuckRuns(u), 1);
  const resumed = await settled(u, r.id);
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.restarts, 1);

  const again = run({ restarts: 1, startedAt: longAgo, steps: [{ uid: "s1", actionId: "workflow.summary", status: "running", startedAt: longAgo }] });
  await runs.createRun(u, { ...again, workflowId: "wf2" });
  assert.equal(await engine.recoverStuckRuns(u), 0);
  const failed = await runs.getRun(u, again.id);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /restarts/);
  // A run that's still moving isn't touched.
  const fresh = run({ workflowId: "wf3", steps: [{ uid: "s1", actionId: "workflow.summary", status: "running", startedAt: new Date().toISOString() }] });
  await runs.createRun(u, fresh);
  assert.equal(await engine.recoverStuckRuns(u), 0);
  assert.equal((await runs.getRun(u, fresh.id)).status, "running");
});

test("copying old runs in is safe to repeat, and never takes another person's run id", opts, async () => {
  await useTestDatabase();
  const a = await person(uid(), "wf1");
  const b = await person(uid());
  const shared = run();
  assert.deepEqual(await runs.importRuns(a, [shared, run()]), { added: 2, clashes: [] });
  assert.deepEqual(await runs.importRuns(a, [shared]), { added: 0, clashes: [] });
  assert.deepEqual(await runs.importRuns(b, [{ ...shared }]), { added: 0, clashes: [shared.id] });
  assert.equal((await runs.getRun(a, shared.id)).id, shared.id);
});

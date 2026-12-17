// The apply_queue table. The rules themselves are tested in apply-queue.test.mjs; this checks
// the table keeps them under concurrency: one claim at a time, 15 a day, no job queued twice.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addUsers, skipWithoutDb, useTestDatabase } from "./test-db.mjs";

let repo;
let runs;
before(async () => {
  if (skipWithoutDb) return;
  await useTestDatabase();
  repo = await import("../src/lib/server/repos/apply-queue.ts");
  runs = await import("../src/lib/server/repos/runs.ts");
});

/** An empty database with the runs the items are queued from (items link to their run). */
async function fresh() {
  await useTestDatabase();
  await addUsers("u1", "u2");
  const r = (id, uid) => ({ id, workflowId: "wf", workflowName: "Daily", startedBy: "manual", status: "running", startedAt: new Date().toISOString(), steps: [], cursor: 0, jobs: [] });
  await runs.importRuns("u1", [r("run1"), r("run2")]);
  await runs.importRuns("u2", [r("run3")]);
}
after(async () => {
  if (!skipWithoutDb) await (await import("@offerloop/database")).closeDatabase();
});

const job = (n, over = {}) => ({ id: `Hirist:${n}`, title: `Job ${n}`, company: "Acme", location: "Pune", url: `https://www.hirist.tech/j/job-${n}`, source: "Hirist", ...over });
const run = { id: "run1", workflowName: "Daily" };
const jobs = (from, count) => Array.from({ length: count }, (_, i) => job(from + i));
const opts = { skip: skipWithoutDb };

test("queue, list, claim (oldest first), report — read back exactly as before", opts, async () => {
  await fresh();
  const added = await repo.enqueueJobs("u1", [job(1), job(2, { resumeVersionId: "v9" }), job(3, { url: "https://acme.com/careers/1", id: "Acme:1" })], run, 15);
  assert.equal(added.added.length, 2);
  assert.equal(added.notHirist.length, 1, "career-page jobs aren't queued");
  assert.equal(added.added[0].id.length, 36, "full UUID ids");

  const list = await repo.listQueue("u1");
  assert.deepEqual(list.map((i) => i.hiristId), ["2", "1"], "newest first");
  assert.equal(list[0].resumeVersionId, "v9");
  assert.equal(list[0].runId, "run1");

  const { items, remainingToday } = await repo.claimJobs("u1", 1);
  assert.deepEqual(items.map((i) => i.hiristId), ["1"], "approved first, applied first");
  assert.equal(remainingToday, 14);
  assert.equal((await repo.reportResult("u1", items[0].id, "applied", "Done")).status, "applied");
  assert.equal(await repo.reportResult("u1", items[0].id, "applied", "again"), null, "reported once");
  const status = await repo.checkIn("u1");
  assert.deepEqual(status, { queued: 1, remainingToday: 14, dailyLimit: 15 });
});

test("two agent requests at the same moment never get the same job, nor more than 15 in a day", opts, async () => {
  await fresh();
  await repo.enqueueJobs("u1", jobs(1, 15), run, 15);
  await repo.enqueueJobs("u1", jobs(100, 15), run, 15);
  const results = await Promise.all(Array.from({ length: 6 }, () => repo.claimJobs("u1", 5)));
  const ids = results.flatMap((r) => r.items.map((i) => i.id));
  assert.equal(ids.length, 15, "15 a day");
  assert.equal(new Set(ids).size, 15, "never the same job twice");
});

test("a Hirist job is never queued twice, even by two runs at once; a removed one can be again", opts, async () => {
  await fresh();
  const [a, b] = await Promise.all([repo.enqueueJobs("u1", [job(7)], run, 15), repo.enqueueJobs("u1", [job(7)], { id: "run2", workflowName: "Other" }, 15)]);
  assert.equal(a.added.length + b.added.length, 1);
  assert.equal(a.duplicates.length + b.duplicates.length, 1);
  const dup = a.duplicates.length ? a : b;
  assert.equal(dup.statusOf.get("7"), "queued", "says where the duplicate is");

  const [item] = await repo.listQueue("u1");
  assert.ok(await repo.removeItem("u1", item.id));
  assert.equal((await repo.enqueueJobs("u1", [job(7)], run, 15)).added.length, 1, "queued again after removal");
  // Another person may queue the same job.
  assert.equal((await repo.enqueueJobs("u2", [job(7)], { id: "run3", workflowName: "Daily" }, 15)).added.length, 1);
  // The database itself refuses a second active item for the same job.
  const { database } = await import("@offerloop/database");
  await assert.rejects(
    database().$executeRaw`INSERT INTO platform.apply_queue (id, user_id, job_id, hirist_id, title, company, url, workflow_name, status, queued_at, updated_at)
      VALUES ('x', 'u1', 'Hirist:7', '7', 't', 'c', 'u', 'w', 'queued', now(), now())`,
  );
});

test("the agent can't take a job the user removed, and a taken one can't be removed", opts, async () => {
  await fresh();
  await repo.enqueueJobs("u1", [job(1), job(2)], run, 15);
  const [second, first] = await repo.listQueue("u1");
  assert.ok(await repo.removeItem("u1", first.id));
  const { items } = await repo.claimJobs("u1", 5);
  assert.deepEqual(items.map((i) => i.id), [second.id]);
  assert.equal(await repo.removeItem("u1", second.id), null, "too late");
});

test("a claim with no result for 30 minutes is offered again on the next check-in", opts, async () => {
  await fresh();
  await repo.enqueueJobs("u1", [job(1)], run, 15);
  const t0 = new Date();
  await repo.claimJobs("u1", 1, t0);
  const later = new Date(t0.getTime() + 31 * 60_000);
  assert.equal((await repo.checkIn("u1", later)).queued, 1);
  assert.equal((await repo.listQueue("u1"))[0].status, "queued");
});

test("keeps everything active plus the newest finished items, 300 in all", opts, async () => {
  await fresh();
  const { database } = await import("@offerloop/database");
  // 305 finished items, written straight in (oldest first).
  for (let i = 0; i < 305; i++) {
    await database().applyQueueItem.create({
      data: { id: `done${i}`, userId: "u1", jobId: `Hirist:${i}`, hiristId: `${i}`, title: "t", company: "c", url: "u", workflowName: "w", status: "applied", queuedAt: new Date(), updatedAt: new Date(Date.now() - (305 - i) * 1000) },
    });
  }
  await repo.enqueueJobs("u1", [job(1000), job(1001)], run, 15);
  const count = await database().applyQueueItem.count({ where: { userId: "u1" } });
  assert.equal(count, 300);
  assert.equal(await database().applyQueueItem.count({ where: { userId: "u1", status: "queued" } }), 2, "active ones always kept");
  assert.equal(await database().applyQueueItem.count({ where: { id: "done0" } }), 0, "oldest finished dropped");
});

test("copying old data in is exact and safe to repeat", opts, async () => {
  await useTestDatabase();
  await addUsers("u1");
  const old = [
    { id: "ab12cd34", jobId: "Hirist:5", hiristId: "5", title: "B", company: "C", url: "https://www.hirist.tech/j/b-5", runId: "r0", workflowName: "W", status: "queued", queuedAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z" },
    { id: "ef56ab78", jobId: "Hirist:4", hiristId: "4", title: "A", company: "C", location: "Pune", url: "https://www.hirist.tech/j/a-4", runId: "r0", workflowName: "W", status: "applied", message: "ok", queuedAt: "2026-11-30T10:00:00.000Z", updatedAt: "2026-12-01T09:00:00.000Z", claimedAt: "2026-12-01T08:00:00.000Z", trackerSynced: true },
  ];
  assert.equal(await repo.importItems("u1", old), 2);
  assert.equal(await repo.importItems("u1", old), 0, "again: nothing new");
  const list = await repo.listQueue("u1");
  // Run r0 isn't in the table (trimmed long ago, say): the items stay, unlinked.
  assert.deepEqual(list, old.map((i) => ({ ...i, runId: "" })));
});

test("a run removed by trimming leaves its queue items in place, unlinked", opts, async () => {
  await fresh();
  await repo.enqueueJobs("u1", [job(1)], run, 15);
  const { database } = await import("@offerloop/database");
  await database().workflowRun.delete({ where: { id: "run1" } });
  const [item] = await repo.listQueue("u1");
  assert.equal(item.hiristId, "1");
  assert.equal(item.runId, "");
});

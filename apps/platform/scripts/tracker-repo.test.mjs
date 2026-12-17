// The Tracker in tables: changes read back exactly as the shared rules make them, changes at the
// same moment are all kept, a scan and the job agent's results land once, and one person's
// Tracker is never another's.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addUsers, addWorkflow, skipWithoutDb, useTestDatabase } from "./test-db.mjs";

let repo, core, db, engine, runs;
before(async () => {
  if (skipWithoutDb) return;
  await useTestDatabase();
  repo = await import("../src/lib/server/repos/tracker.ts");
  core = await import("../src/lib/tracker-core.ts");
  engine = await import("../src/lib/server/automations/engine.ts");
  runs = await import("../src/lib/server/repos/runs.ts");
  db = (await import("@offerloop/database")).database();
});
after(async () => {
  if (skipWithoutDb) return;
  await (await import("@offerloop/storage")).closeStorage();
  await (await import("@offerloop/database")).closeDatabase();
});
const opts = { skip: skipWithoutDb };

/** As the browser gets it (JSON leaves out undefined fields). */
const plain = (x) => JSON.parse(JSON.stringify(x));
const op = (uid, o) => repo.changeTracker(uid, (s) => ({ state: core.applyOp(s, o) }));

test("a new Tracker starts once, with the sample cards; the same card ids in two accounts never mix", opts, async () => {
  await useTestDatabase();
  await addUsers("t1", "t2");
  assert.equal((await repo.getTracker("t1")).fresh, true);
  const a = await repo.startTracker("t1", null, () => core.startingTracker());
  assert.equal(a.started, true);
  assert.ok(a.state.cards.length > 0 && a.state.cards.every((c) => c.sample));
  assert.equal((await repo.startTracker("t1", null, () => core.startingTracker())).started, false, "only once");
  await repo.startTracker("t2", null, () => core.startingTracker());
  // Both have "sample-…" cards; clearing one person's leaves the other's.
  await op("t1", { op: "clear-samples" });
  assert.equal((await repo.getTracker("t1")).state.cards.length, 0);
  assert.equal((await repo.getTracker("t1")).fresh, false, "cleared, not fresh: samples don't come back");
  assert.ok((await repo.getTracker("t2")).state.cards.length > 0);
});

test("every change reads back exactly as the rules made it", opts, async () => {
  await useTestDatabase();
  await addUsers("t1");
  await repo.startTracker("t1", core.emptyTracker(), () => core.startingTracker());
  const steps = [
    { op: "add", card: { id: "c1", title: "Backend Engineer", company: "Acme", status: "saved", url: "https://acme.example/1", matchScore: 82 } },
    { op: "add", card: { id: "c2", title: "Data Engineer", company: "Globex", status: "applied" } },
    { op: "move", cardId: "c1", to: "applied" },
    { op: "notes", cardId: "c1", notes: "Referral from Ravi" },
  ];
  let expected = (await repo.getTracker("t1")).state;
  for (const o of steps) {
    const { state } = await op("t1", o);
    const read = (await repo.getTracker("t1")).state;
    assert.deepEqual(read, plain(state), `after ${o.op}`);
    expected = state;
  }
  assert.deepEqual(expected.cards.map((c) => c.id), ["c2", "c1"], "newest first");
  // Undo a move: the line is marked undone and a new one added.
  const moveLine = expected.cards[1].events.find((e) => e.to === "applied" && e.from === "saved");
  const { state } = await op("t1", { op: "undo", cardId: "c1", eventId: moveLine.id });
  assert.equal(state.cards[1].status, "saved");
  assert.deepEqual((await repo.getTracker("t1")).state, plain(state));
  await op("t1", { op: "remove", cardId: "c2" });
  assert.equal(await db.applicationEvent.count({ where: { userId: "t1", applicationId: "c2" } }), 0, "its timeline went with it");
});

test("changes at the same moment are all kept", opts, async () => {
  await useTestDatabase();
  await addUsers("t1");
  await repo.startTracker("t1", core.emptyTracker(), () => core.startingTracker());
  await Promise.all(Array.from({ length: 10 }, (_, i) => op("t1", { op: "add", card: { id: `c${i}`, title: `Job ${i}`, company: "Acme", status: "saved" } })));
  assert.equal((await repo.getTracker("t1")).state.cards.length, 10);
});

test("a Gmail scan moves cards, suggests the rest, and never handles an email twice", opts, async () => {
  await useTestDatabase();
  await addUsers("t1");
  await repo.startTracker("t1", core.emptyTracker(), () => core.startingTracker());
  await op("t1", { op: "add", card: { id: "c1", title: "Backend Engineer", company: "Acme", status: "applied" } });
  const det = (messageId, over = {}) => ({ messageId, date: "Mon, 1 Dec", from: "Acme Careers <jobs@acme.example>", subject: "Interview invitation — Backend Engineer", kind: "interview", confidence: "high", evidence: "schedule an interview", ...over });
  const first = await repo.applyScan("t1", [det("m1"), det("m2", { confidence: "low", kind: "rejected" }), det("m3", { from: "x@nowhere.example", subject: "Hello from Initech" })], ["m1", "m2", "m3", "m4"]);
  assert.deepEqual(first.summary, { moved: 1, suggested: 2, logged: 0 });
  assert.equal(first.state.cards[0].status, "interview");
  assert.deepEqual((await repo.getTracker("t1")).state, plain(first.state));
  assert.deepEqual((await repo.processedEmailIds("t1")).sort(), ["m1", "m2", "m3", "m4"]);

  const again = await repo.applyScan("t1", [det("m1")], ["m1"]);
  assert.deepEqual(again.summary, { moved: 0, suggested: 0, logged: 0 }, "already handled");

  // Accept one suggestion, dismiss the other.
  await op("t1", { op: "accept", messageId: "m2", cardId: "c1" });
  const { state } = await op("t1", { op: "dismiss", messageId: "m3" });
  assert.equal(state.suggestions.length, 0);
  assert.equal(state.cards[0].status, "rejected");
  assert.deepEqual((await repo.getTracker("t1")).state, plain(state));
  assert.equal(await db.emailDetection.count({ where: { userId: "t1", state: "dismissed" } }), 2);
});

test("the job agent's results land on the Tracker once, even if handed over twice", opts, async () => {
  await useTestDatabase();
  await addUsers("t1");
  const queue = await import("../src/lib/server/repos/apply-queue.ts");
  const job = { id: "Hirist:7", title: "SDE 2", company: "Initech", location: "Pune", url: "https://www.hirist.tech/j/sde-7", source: "Hirist" };
  await queue.enqueueJobs("t1", [job], { id: "", workflowName: "Daily" }, 15);
  const [item] = (await queue.claimJobs("t1", 1)).items;
  await queue.reportResult("t1", item.id, "applied", "Done");
  await Promise.all([repo.syncAgentResults("t1", [item.id]), repo.syncAgentResults("t1", [item.id])]);
  const { state } = await repo.getTracker("t1");
  assert.equal(state.cards.length, 1);
  assert.equal(state.cards[0].status, "applied");
  assert.match(state.cards[0].events[0].text, /Applied on Hirist/);
  assert.equal((await queue.listQueue("t1"))[0].trackerSynced, true);
});

test("a workflow's 'Add to my tracker' step puts its jobs on the Tracker with the run", opts, async () => {
  await useTestDatabase();
  await addWorkflow("t1", "wfT", { name: "Daily" });
  const job = (k) => ({ id: `J:${k}`, title: `Job ${k}`, company: "Acme", location: "Pune", url: `https://acme.example/${k}`, score: 80, source: "Greenhouse", isNew: true, flags: [] });
  const run = { id: "runT", workflowId: "wfT", workflowName: "Daily", startedBy: "manual", status: "running", startedAt: new Date().toISOString(), cursor: 0, jobs: [job(1), job(2)], steps: [{ uid: "s1", actionId: "tracker.add", status: "pending" }] };
  await op("t1", { op: "add", card: { id: "c1", title: "Job 1", company: "Acme", status: "saved", url: "https://acme.example/1" } });
  await runs.createRun("t1", run);
  await engine.recoverStuckRuns("t1", Date.now()); // not stuck: nothing
  // Run the steps (as "Run now" does).
  await runs.withRun("t1", "runT", (r) => void (r.steps[0].startedAt = new Date(Date.now() - 60 * 60_000).toISOString()));
  await runs.withRun("t1", "runT", (r) => void (r.steps[0].status = "running"));
  await engine.recoverStuckRuns("t1", Date.now());
  for (let i = 0; i < 100 && (await runs.getRun("t1", "runT")).status === "running"; i++) await new Promise((r) => setTimeout(r, 50));
  const done = await runs.getRun("t1", "runT");
  assert.equal(done.status, "completed");
  assert.equal(done.trackerApplied, true);
  assert.match(done.steps[0].message, /1 job added to your Tracker \(1 was on it already\)/);
  const { state } = await repo.getTracker("t1");
  assert.deepEqual(state.cards.map((c) => c.url).sort(), ["https://acme.example/1", "https://acme.example/2"]);
  // Handing it over again (an older browser) adds nothing.
  await engine.markTrackerApplied("t1", "runT");
  assert.equal((await repo.getTracker("t1")).state.cards.length, 2);
});

test("what the browser sends is checked", opts, () => {
  assert.equal(repo.parseOp({ op: "move", cardId: "c1", to: "hired" }), null);
  assert.equal(repo.parseOp({ op: "add", card: { id: "c 1", title: "x", company: "y", status: "saved" } }), null);
  assert.equal(repo.parseOp({ op: "drop-table" }), null);
  assert.deepEqual(repo.parseOp({ op: "notes", cardId: "c1", notes: "hi" }), { op: "notes", cardId: "c1", notes: "hi" });
  const { state, dropped } = repo.cleanTracker({
    cards: [
      { id: "a", title: "T", company: "C", status: "saved", events: [{ id: "e", text: "x", source: "you" }, { id: "e", text: "y", source: "you" }, { text: "z", source: "hacker" }] },
      { id: "a", title: "T2", company: "C", status: "applied", events: [] },
      { title: "no company", status: "saved" },
    ],
  });
  assert.equal(dropped, 2);
  assert.equal(new Set(state.cards.map((c) => c.id)).size, 2, "card ids made unique");
  assert.equal(new Set(state.cards[0].events.map((e) => e.id)).size, 2, "line ids made unique");
});

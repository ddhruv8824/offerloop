// Run: node --import tsx --test scripts/scheduler.test.mjs            (file storage)
//      DATABASE_URL=postgres://… node --import tsx --test scripts/scheduler.test.mjs   (Postgres)
//
// The scheduler's index: due workflows are found without reading documents, slots are never
// lost (a claim is a lease) or started twice, and syncs can't undo a claim.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.OFFERLOOP_DATA_DIR = mkdtempSync(path.join(tmpdir(), "offerloop-scheduler-"));
const PG = Boolean(process.env.DATABASE_URL);

const storage = await import("@offerloop/storage");
const store = await import("../src/lib/server/store.ts");
const engine = await import("../src/lib/server/automations/engine.ts");
const idx = await import("../src/lib/server/automations/schedule-index.ts");
const sched = await import("../src/lib/server/automations/scheduler.ts");
const { previousOccurrence, nextOccurrence } = await import("../src/lib/schedule.ts");

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const IST = "Asia/Kolkata";
const daily9 = { kind: "daily", time: "09:00" };
let n = 0;
const uid = () => `t${process.pid}x${n++}`;

const workflow = (over = {}) => ({
  id: `wf${n++}`,
  name: "Daily search",
  trigger: daily9,
  steps: [{ uid: "s1", actionId: "find_jobs", config: {} }],
  enabled: true,
  timezone: IST,
  updatedAt: new Date(Date.now() - 3 * DAY).toISOString(),
  ...over,
});

async function setup(workflows, runs = []) {
  const user = uid();
  await store.updateStore(user, (d) => {
    d.workflows = workflows;
    d.runs = runs;
  });
  return user;
}

const rowOf = async (user, wfId) => (await idx.scheduleIndex().all()).find((r) => r.userId === user && r.workflowId === wfId);

/** Fake engine edges: the real document logic, but no background steps (they'd search the web). */
function deps(users, over = {}) {
  const starts = [];
  const recovered = [];
  const loads = [];
  return {
    starts,
    recovered,
    loads,
    deps: {
      index: idx.scheduleIndex(),
      userIds: async () => users,
      loadUser: async (u) => {
        loads.push(u);
        return store.readStore(u);
      },
      startScheduled: async (u, wfId, slot) => {
        const result = await store.updateStore(u, (d) => engine.addScheduledRun(d, wfId, slot));
        // Only count the people this test is about (rows of earlier tests may come due too).
        if (result.status === "started" && users.includes(u)) starts.push({ u, wfId, slot });
        return result;
      },
      recover: async (u) => {
        recovered.push(u);
        return 0;
      },
      ...over,
    },
  };
}

/* ── Rows from documents ───────────────────────────────── */

test("rows: next_run_at follows the same rules as dueSlot (time zone, save time, last slot)", () => {
  const now = Date.parse("2026-10-10T08:00:00Z"); // 13:30 IST
  const saved = workflow({ updatedAt: "2026-10-10T04:30:00Z" }); // 10:00 IST: today's 09:00 is before the save
  const [row] = idx.rowsFor("u", { workflows: [saved], runs: [] });
  assert.equal(new Date(row.nextRunAt).toISOString(), "2026-10-11T03:30:00.000Z", "saving at 10:00 waits until tomorrow 09:00 IST");

  const ny = workflow({ timezone: "America/New_York", trigger: { kind: "weekly", day: "Monday", time: "08:00" }, updatedAt: "2026-10-01T00:00:00Z" });
  const [nyRow] = idx.rowsFor("u", { workflows: [ny], runs: [] });
  assert.equal(nyRow.nextRunAt, nextOccurrence(ny.trigger, Date.parse(ny.updatedAt), "America/New_York"));
  assert.equal(new Date(nyRow.nextRunAt).toISOString(), "2026-10-05T12:00:00.000Z", "Monday 08:00 in New York (EDT)");

  const ran = workflow({ updatedAt: "2026-10-01T00:00:00Z", lastScheduledFor: new Date(previousOccurrence(daily9, now, IST)).toISOString() });
  assert.equal(idx.rowsFor("u", { workflows: [ran], runs: [] })[0].nextRunAt, nextOccurrence(daily9, now, IST), "after a claimed slot, the next one");

  for (const off of [workflow({ enabled: false }), workflow({ trigger: { kind: "manual" } }), workflow({ steps: [] })]) {
    const [r] = idx.rowsFor("u", { workflows: [off], runs: [] });
    assert.equal(r.enabled, false);
    assert.equal(r.nextRunAt, null);
  }
});

test("rows: a running run marks the workflow for stuck-run checks", () => {
  const wf = workflow();
  const startedAt = new Date(Date.now() - 10 * MIN).toISOString();
  const runs = [{ id: "r1", workflowId: wf.id, status: "running", startedAt, cursor: 0, steps: [{ status: "running", startedAt }], jobs: [] }];
  assert.equal(idx.rowsFor("u", { workflows: [wf], runs })[0].runningSince, Date.parse(startedAt));
  assert.equal(idx.rowsFor("u", { workflows: [wf], runs: [{ ...runs[0], status: "done" }] })[0].runningSince, null);
});

/* ── Kept in step with every save ──────────────────────── */

test("sync: create, edit, disable and delete all update the index through the normal save", async () => {
  const wf = workflow();
  const user = await setup([wf]);
  assert.ok((await rowOf(user, wf.id)).enabled, "created");

  await store.updateStore(user, (d) => void (d.workflows[0].trigger = { kind: "daily", time: "18:00" }));
  assert.deepEqual((await rowOf(user, wf.id)).trigger, { kind: "daily", time: "18:00" }, "edited");

  await store.updateStore(user, (d) => void (d.workflows[0].enabled = false));
  const off = await rowOf(user, wf.id);
  assert.equal(off.enabled, false);
  assert.equal(off.nextRunAt, null, "disabled");

  await store.updateStore(user, (d) => void (d.workflows = []));
  assert.equal(await rowOf(user, wf.id), undefined, "deleted");
});

/* ── Ticks ─────────────────────────────────────────────── */

test("tick: a due workflow starts once, then the next slot is tomorrow; quiet ticks read no documents", async () => {
  const wf = workflow();
  const user = await setup([wf]);
  const now = Date.now();
  const { deps: d, starts, loads } = deps([user]);
  storage.takeReadStats();

  assert.deepEqual((await sched.runTick(d, now)).started, ["Daily search"]);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].slot, previousOccurrence(daily9, now, IST), "after 3 days away: only the latest slot, once");

  const doc = await store.readStore(user);
  assert.equal(doc.runs.length, 1);
  assert.equal(Date.parse(doc.workflows[0].lastScheduledFor), starts[0].slot);
  const row = await rowOf(user, wf.id);
  assert.equal(row.nextRunAt, nextOccurrence(daily9, now, IST), "next slot");
  assert.equal(row.lastScheduledFor, starts[0].slot);

  storage.takeReadStats();
  assert.deepEqual((await sched.runTick(d, now + 1000)).started, []);
  assert.equal(starts.length, 1, "no second start");
  assert.deepEqual(loads, [], "the scheduler itself never loaded a document");
  if (PG) assert.equal(storage.takeReadStats().reads, 0, "a quiet tick reads no documents from offerloop_kv");
});

test("tick: not due before its slot", async () => {
  const now = Date.now();
  const next = nextOccurrence(daily9, now, IST);
  const user = await setup([workflow({ updatedAt: new Date(now - 1000).toISOString() })]);
  const { deps: d, starts } = deps([user]);
  await sched.runTick(d, next - 1000);
  assert.equal(starts.filter((s) => s.u === user).length, 0, "a second early: nothing");
  await sched.runTick(d, next);
  assert.equal(starts.filter((s) => s.u === user).length, 1, "at the slot: starts");
});

test("recovery: only people with a run stuck past 7 minutes are checked", async () => {
  const now = Date.now();
  const old = new Date(now - 10 * MIN).toISOString();
  const fresh = new Date(now - 1 * MIN).toISOString();
  const run = (wfId, at) => ({ id: `r${n++}`, workflowId: wfId, workflowName: "x", startedBy: "schedule", status: "running", startedAt: at, cursor: 0, steps: [{ uid: "s1", actionId: "find_jobs", status: "running", startedAt: at }], jobs: [] });
  const a = workflow({ enabled: false });
  const b = workflow({ enabled: false });
  const stuck = await setup([a], [run(a.id, old)]);
  const busy = await setup([b], [run(b.id, fresh)]);
  const { deps: d, recovered } = deps([stuck, busy]);
  await sched.runTick(d, now);
  assert.ok(recovered.includes(stuck), "stuck run checked");
  assert.ok(!recovered.includes(busy), "a run still moving is left alone");

  // Once recovery has dealt with it (the run is no longer "running"), it isn't checked again.
  await store.updateStore(stuck, (doc) => void (doc.runs[0].status = "failed"));
  recovered.length = 0;
  await sched.runTick(d, now);
  assert.ok(!recovered.includes(stuck));
});

/* ── Crashes: a claimed slot is never lost, never doubled ── */

test("crash after claiming, before starting: the claim runs out and the slot still runs, once", async () => {
  const wf = workflow();
  const user = await setup([wf]);
  const now = Date.now();
  const slot = previousOccurrence(daily9, now, IST);
  // A server claims the slot, then dies before starting it.
  assert.ok(await idx.scheduleIndex().claim(user, wf.id, slot, now));

  const { deps: d, starts } = deps([user]);
  await sched.runTick(d, now + 1 * MIN);
  assert.equal(starts.length, 0, "the claim still holds");
  await sched.runTick(d, now + idx.CLAIM_TTL_MS + 1 * MIN);
  assert.equal(starts.length, 1, "taken over and started");
  assert.equal(starts[0].slot, slot);
  await sched.runTick(d, now + 2 * idx.CLAIM_TTL_MS);
  assert.equal(starts.length, 1, "and only once");
});

test("crash after starting, before recording it in the index: the retry sees the run and doesn't start another", async () => {
  const wf = workflow();
  const user = await setup([wf]);
  const now = Date.now();
  const slot = previousOccurrence(daily9, now, IST);
  // A server claims, starts the run (document written), then dies before settling the claim.
  const claim = await idx.scheduleIndex().claim(user, wf.id, slot, now);
  assert.ok(claim);
  assert.equal((await store.updateStore(user, (doc) => engine.addScheduledRun(doc, wf.id, slot))).status, "started");

  const { deps: d, starts } = deps([user]);
  await sched.runTick(d, now + idx.CLAIM_TTL_MS + 1 * MIN);
  assert.equal(starts.length, 0, "no second run");
  assert.equal((await store.readStore(user)).runs.length, 1);
  const row = await rowOf(user, wf.id);
  assert.equal(row.lastScheduledFor, slot, "slot recorded");
  assert.equal(row.nextRunAt, nextOccurrence(daily9, now, IST), "next slot scheduled");
});

test("a start that keeps failing is retried after the claim runs out, then given up", async () => {
  const wf = workflow();
  const user = await setup([wf]);
  const now = Date.now();
  let calls = 0;
  const { deps: d } = deps([user], {
    startScheduled: async () => {
      calls += 1;
      throw new Error("database hiccup");
    },
  });
  for (let i = 0; i <= sched.MAX_CLAIM_ATTEMPTS + 1; i++) await sched.runTick(d, now + i * (idx.CLAIM_TTL_MS + MIN));
  assert.equal(calls, sched.MAX_CLAIM_ATTEMPTS, "tried MAX_CLAIM_ATTEMPTS times");
  const row = await rowOf(user, wf.id);
  assert.equal(row.lastScheduledFor, previousOccurrence(daily9, now, IST), "then the slot is given up");
  assert.ok(row.nextRunAt > now, "and the workflow waits for its next slot");
});

test("a transient start failure is retried and then succeeds", async () => {
  const wf = workflow();
  const user = await setup([wf]);
  const now = Date.now();
  const { deps: d, starts } = deps([user]);
  const real = d.startScheduled;
  let first = true;
  d.startScheduled = async (...args) => {
    if (first) {
      first = false;
      throw new Error("timeout");
    }
    return real(...args);
  };
  await sched.runTick(d, now);
  assert.equal(starts.length, 0);
  await sched.runTick(d, now + idx.CLAIM_TTL_MS + MIN);
  assert.equal(starts.length, 1);
});

/* ── Concurrency ───────────────────────────────────────── */

test("two ticks at once start the slot exactly once", async () => {
  const wf = workflow();
  const user = await setup([wf]);
  const now = Date.now();
  const { deps: d, starts } = deps([user]);
  await Promise.all([sched.runTick(d, now), sched.runTick(d, now), sched.runTick(d, now)]);
  assert.equal(starts.length, 1);
  assert.equal((await store.readStore(user)).runs.length, 1);
});

test("two servers (two index clients on one database) claim a slot only once", { skip: !PG && "needs Postgres" }, async () => {
  const wf = workflow();
  const user = await setup([wf]);
  const now = Date.now();
  const slot = previousOccurrence(daily9, now, IST);
  const other = idx.postgresScheduleIndex(async () => storage.sqlClient());
  const claims = await Promise.all([idx.scheduleIndex().claim(user, wf.id, slot, now), other.claim(user, wf.id, slot, now), other.claim(user, wf.id, slot, now)]);
  assert.equal(claims.filter(Boolean).length, 1);
});

test("a manual run during a scheduled one keeps the usual 'newer run replaces it' rule", async () => {
  const wf = workflow();
  const user = await setup([wf]);
  const { deps: d } = deps([user]);
  await sched.runTick(d, Date.now());
  await store.updateStore(user, (doc) => {
    // engine.startRun minus the background steps
    for (const old of doc.runs) if (old.status === "running") old.status = "cancelled";
    doc.runs.unshift({ id: "manual", workflowId: wf.id, workflowName: wf.name, startedBy: "manual", status: "running", startedAt: new Date().toISOString(), cursor: 0, steps: [], jobs: [] });
  });
  const runs = (await store.readStore(user)).runs;
  assert.deepEqual(runs.map((r) => r.status), ["running", "cancelled"]);
});

/* ── Syncs never undo a claim ──────────────────────────── */

test("a sync during a claim keeps the claim; settling uses the newest settings", async () => {
  const wf = workflow();
  const user = await setup([wf]);
  const index = idx.scheduleIndex();
  const now = Date.now();
  const slot = previousOccurrence(daily9, now, IST);
  const claim = await index.claim(user, wf.id, slot, now);
  assert.ok(claim);

  // A stale snapshot (taken before the claim, older lastScheduledFor) arrives late.
  const before = await rowOf(user, wf.id);
  await index.sync(user, idx.rowsFor(user, { workflows: [wf], runs: [] }), now - 10 * MIN);
  const afterStale = await rowOf(user, wf.id);
  assert.equal(afterStale.claimedSlot, slot, "claim kept");
  assert.equal(afterStale.nextRunAt, before.nextRunAt, "next_run_at untouched");

  // The user edits the time while the claim is live.
  const edited = { ...wf, trigger: { kind: "daily", time: "18:00" } };
  await index.sync(user, idx.rowsFor(user, { workflows: [edited], runs: [] }), Date.now());
  const afterEdit = await rowOf(user, wf.id);
  assert.equal(afterEdit.claimedSlot, slot, "claim kept");
  assert.deepEqual(afterEdit.trigger, edited.trigger, "settings updated");
  assert.equal(await index.claim(user, wf.id, slot, now), null, "nobody else can take it");

  await index.settle(user, wf.id, slot, claim);
  const settled = await rowOf(user, wf.id);
  assert.equal(settled.lastScheduledFor, slot);
  assert.equal(settled.claimedSlot, null);
  assert.equal(settled.nextRunAt, nextOccurrence(edited.trigger, slot, IST), "next run from the edited time");

  // A stale snapshot can't move last_scheduled_for backwards afterwards either.
  await index.sync(user, idx.rowsFor(user, { workflows: [wf], runs: [] }), now - 20 * MIN);
  assert.equal((await rowOf(user, wf.id)).lastScheduledFor, slot);
});

test("a stale snapshot can't delete a workflow created after it", async () => {
  const a = workflow();
  const user = await setup([a]);
  const index = idx.scheduleIndex();
  const b = workflow();
  await store.updateStore(user, (d) => void d.workflows.push(b));
  await index.sync(user, idx.rowsFor(user, { workflows: [a], runs: [] }), Date.now() - 60_000);
  assert.ok(await rowOf(user, b.id), "kept");
});

/* ── Failures ──────────────────────────────────────────── */

test("an index failure doesn't lose the save; the person is synced again on the next tick", async () => {
  const real = idx.scheduleIndex();
  const user = uid();
  const wf = workflow();
  idx.setScheduleIndex({ ...real, sync: async () => Promise.reject(new Error("index down")) });
  await store.updateStore(user, (d) => void (d.workflows = [wf]));
  idx.setScheduleIndex(real);
  assert.equal((await store.readStore(user)).workflows.length, 1, "document saved");
  assert.equal(await rowOf(user, wf.id), undefined, "index missed it");

  const { deps: d, starts } = deps([user]);
  await sched.runTick(d, Date.now());
  assert.ok(await rowOf(user, wf.id), "re-synced");
  assert.equal(starts.length, 1, "and run, since it was due");
});

test("one person's damaged document doesn't stop anyone else's workflows", async () => {
  const good = await setup([workflow()]);
  const badWf = workflow();
  const bad = await setup([badWf]);
  // Damage the bad person's document behind the store's back.
  if (PG) {
    const sql = await storage.sqlClient();
    await sql`update offerloop_kv set value = '{not json' where key = ${`platform/users/${bad}/automations`}`;
  } else {
    const dir = path.join(process.env.OFFERLOOP_DATA_DIR, "users", bad);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "automations.json"), "{not json");
  }
  const { deps: d, starts } = deps([good, bad]);
  await sched.runTick(d, Date.now(), { reconcileNow: true });
  assert.deepEqual(starts.map((s) => s.u), [good]);
});

test("a stale row says due but the document says off: nothing runs and the row is corrected", async () => {
  const wf = workflow();
  const user = await setup([wf]);
  const index = idx.scheduleIndex();
  // Turn it off in the document only (as if that sync were lost).
  idx.setScheduleIndex({ ...index, sync: async () => {} });
  await store.updateStore(user, (d) => void (d.workflows[0].enabled = false));
  idx.setScheduleIndex(index);
  idx.takeDirty();

  const { deps: d, starts } = deps([user]);
  await sched.runTick(d, Date.now());
  assert.equal(starts.length, 0);
  assert.equal((await store.readStore(user)).runs.length, 0);
  const row = await rowOf(user, wf.id);
  assert.equal(row.claimedSlot, null, "claim released");
  assert.equal(row.enabled, false, "the skipped start's save corrected the row");
  assert.equal(row.nextRunAt, null, "not due again");
});

test("reconcile rebuilds a wiped index and drops people who left", async () => {
  const wf = workflow();
  const stays = await setup([wf]);
  const left = await setup([workflow()]);
  if (PG) {
    const sql = await storage.sqlClient();
    await sql`delete from workflow_schedules where user_id = ${stays}`;
  } else {
    await idx.scheduleIndex().sync(stays, [], Date.now() + DAY); // a "newer" empty snapshot wipes the rows
  }
  assert.equal(await rowOf(stays, wf.id), undefined);
  const { deps: d } = deps([stays]);
  await sched.reconcile(d);
  assert.ok(await rowOf(stays, wf.id), "rebuilt");
  assert.equal((await idx.scheduleIndex().all()).filter((r) => r.userId === left).length, 0, "removed member's rows dropped");
});

test.after(async () => {
  await storage.closeStorage();
});

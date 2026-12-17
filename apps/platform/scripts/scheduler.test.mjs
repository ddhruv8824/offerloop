// Run: TEST_DATABASE_URL=postgres://… node --import tsx --test scripts/scheduler.test.mjs
// (runs live in the workflow_runs table, so these need a database; skipped without one)
//
// The timer scheduler, on a fake clock: runs at the workflow's time (not before), retries
// once 30 minutes later, catches up after downtime, follows edits without reads, finds
// stuck runs, never starts a slot twice, and reads documents only when it has to.
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { addUsers, addWorkflow, skipWithoutDb, TEST_DB, useTestDatabase } from "./test-db.mjs";

// Every test here needs the database.
const test = skipWithoutDb ? (name) => nodeTest(name, { skip: skipWithoutDb }, () => {}) : nodeTest;
if (TEST_DB) await useTestDatabase();

const storage = await import("@offerloop/storage");
const workflowsRepo = await import("../src/lib/server/repos/workflows.ts");
const runsRepo = await import("../src/lib/server/repos/runs.ts");
const engine = await import("../src/lib/server/automations/engine.ts");
const events = await import("../src/lib/server/automations/schedule-events.ts");
const S = await import("../src/lib/server/automations/scheduler.ts");
const { previousOccurrence, nextOccurrence } = await import("../src/lib/schedule.ts");

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const IST = "Asia/Kolkata";
const daily9 = { kind: "daily", time: "09:00" };
const at = (iso) => Date.parse(iso);
const iso = (t) => new Date(t).toISOString();
// 07:30 IST on 10 Oct 2026. Today's 09:00 IST is 03:30 UTC.
const T0 = at("2026-10-10T02:00:00Z");
const NINE = at("2026-10-10T03:30:00Z");

let n = 0;
const uid = () => `t${process.pid}x${n++}`;
const workflow = (over = {}) => ({
  id: `wf${n++}`,
  name: "Daily search",
  trigger: daily9,
  steps: [{ uid: "s1", actionId: "jobs.find", settings: {} }],
  enabled: true,
  timezone: IST,
  updatedAt: iso(T0 - MIN), // saved just before "now": the next slot is today 09:00
  ...over,
});

/** A clock whose time only moves when told to, running due timers in order. */
function fakeClock(start) {
  let now = start;
  let id = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, wait) {
      timers.set(++id, { at: now + wait, fn });
      return id;
    },
    clearTimeout(h) {
      timers.delete(h);
    },
    /** Move to `t`, running every timer due on the way (and waiting for its work). */
    async advanceTo(t, sch) {
      for (;;) {
        await sch.idle();
        let next = null;
        for (const [h, x] of timers) if (x.at <= t && (!next || x.at < next[1].at)) next = [h, x];
        if (!next) break;
        timers.delete(next[0]);
        now = Math.max(now, next[1].at);
        next[1].fn();
      }
      now = t;
      await sch.idle();
    },
    /** Move without running timers (the process was paused). */
    jump(t) {
      now = t;
    },
  };
}

let current = null;
/** A scheduler on a fake clock, with the real store and document logic but no background steps. */
async function scheduler(users, { start = T0, failStarts = 0, active = () => false, unreadable = new Set() } = {}) {
  current?.stop();
  const clock = fakeClock(start);
  const calls = { loads: [], starts: [], tries: 0, recovered: [] };
  let failures = failStarts;
  const deps = {
    userIds: async () => users,
    loadUser: async (u) => {
      calls.loads.push(u);
      if (unreadable.has(u)) throw new Error("couldn't read this person's workflows");
      return load(u);
    },
    startScheduled: async (u, wfId, slot) => {
      calls.tries += 1;
      if (failures > 0) {
        failures -= 1;
        throw new Error("database hiccup");
      }
      const result = await engine.createScheduledRun(u, wfId, slot);
      if (result.status === "started") calls.starts.push({ u, wfId, slot });
      return result;
    },
    recover: async (u, now) => {
      calls.recovered.push({ u, now });
      // Like recoverStuckRuns: a run cut off by a restart is failed here (no background steps in tests).
      for (const run of await runsRepo.runningRuns(u)) await runsRepo.withRun(u, run.id, (r) => void (r.status = "failed"));
      return 1;
    },
    isRunActive: active,
  };
  const sch = S.createScheduler(deps, clock);
  current = sch;
  await sch.start();
  await clock.advanceTo(clock.now(), sch);
  return { sch, clock, calls };
}

/** What the server's scheduler loads for one person: their workflows and running runs (the tables). */
const load = async (u) => ({ workflows: await workflowsRepo.listWorkflows(u), runs: await runsRepo.runningRuns(u) });

async function user(workflows, runs = []) {
  const u = uid();
  events.setScheduleListener(null); // set up quietly; the scheduler reads it at start
  await addUsers(u);
  for (const wf of workflows) await addWorkflow(u, wf.id, wf);
  await runsRepo.importRuns(u, runs);
  return u;
}

/**
 * Change someone's workflows as a save would: written to the table exactly as given (test times
 * included), then the save's event — which the scheduler re-plans from without reading.
 * (That saveWorkflow and deleteWorkflow send the event is checked in workflows-repo.test.mjs.)
 */
async function edit(u, change) {
  const { database } = await import("@offerloop/database");
  const list = await workflowsRepo.listWorkflows(u);
  change(list);
  await database().workflow.deleteMany({ where: { userId: u, id: { notIn: list.map((w) => w.id) } } });
  for (const wf of list) {
    const data = { name: wf.name, enabled: wf.enabled, trigger: wf.trigger, steps: wf.steps, timezone: wf.timezone ?? null, updatedAt: new Date(wf.updatedAt) };
    if (await database().workflow.findUnique({ where: { id: wf.id } })) await database().workflow.update({ where: { id: wf.id }, data });
    else await addWorkflow(u, wf.id, wf);
  }
  events.workflowsSaved(u, await workflowsRepo.listWorkflows(u));
}

/* ── At the right time, not before ─────────────────────── */

test("fires at 09:00 in the workflow's time zone, not a second before, then plans tomorrow", async () => {
  const wf = workflow();
  const u = await user([wf]);
  const { sch, clock, calls } = await scheduler([u]);
  assert.equal(sch.planned()[0].at, NINE, "timer set for 09:00 IST");

  await clock.advanceTo(NINE - 1000, sch);
  assert.equal(calls.starts.length, 0, "not before");
  await clock.advanceTo(NINE, sch);
  assert.equal(calls.starts.length, 1, "at 09:00");
  assert.equal(calls.starts[0].slot, NINE);

  assert.equal((await runsRepo.listRuns(u, 100)).length, 1);
  assert.equal((await workflowsRepo.getWorkflow(u, wf.id)).lastScheduledFor, iso(NINE), "the 'done' flag, saved with the run");
  assert.equal(sch.planned()[0].at, NINE + DAY, "tomorrow 09:00");
  assert.equal(sch.planned()[0].retryAt, null, "no retry after a success");
});

test("weekly in another time zone", async () => {
  const wf = workflow({ trigger: { kind: "weekly", day: "Monday", time: "08:00" }, timezone: "America/New_York" });
  const u = await user([wf]);
  const { sch, clock, calls } = await scheduler([u]);
  const monday = at("2026-10-12T12:00:00Z"); // 08:00 EDT
  assert.equal(sch.planned()[0].at, monday);
  await clock.advanceTo(monday, sch);
  assert.equal(calls.starts.length, 1);
  assert.equal(sch.planned()[0].at, monday + 7 * DAY, "next Monday");
});

test("a workflow saved after today's slot waits until tomorrow", async () => {
  const wf = workflow({ updatedAt: iso(NINE + 30 * MIN) }); // saved at 09:30
  const u = await user([wf]);
  const { sch } = await scheduler([u], { start: NINE + 31 * MIN });
  assert.equal(sch.planned()[0].at, NINE + DAY);
});

/* ── Reads: only when something has to happen ──────────── */

test("three days of a daily workflow: three runs, and documents read only at startup and refreshes", async () => {
  const u = await user([workflow()]);
  const { sch, clock, calls } = await scheduler([u]);
  assert.equal(calls.loads.length, 1, "one read at startup");
  await clock.advanceTo(T0 + 3 * DAY, sch);
  assert.equal(calls.starts.length, 3);
  // The scheduler itself: 1 startup read + one per 6-hour refresh (12 in 3 days). The old one: ~17,000.
  assert.equal(calls.loads.length, 1 + 12);
});

test("the pinger's tick reads nothing when nothing is overdue, and fires what is", async () => {
  const u = await user([workflow()]);
  const { sch, clock, calls } = await scheduler([u]);
  calls.loads.length = 0;
  assert.deepEqual(await sch.tick(), { started: [] });
  assert.equal(calls.loads.length, 0, "no reads");
  assert.equal(calls.tries, 0);

  clock.jump(NINE + 5 * MIN); // the process was paused over 09:00: the timer didn't run
  assert.deepEqual(await sch.tick(), { started: ["Daily search"] });
  assert.equal(calls.starts.length, 1);
  await clock.advanceTo(NINE + 10 * MIN, sch); // the late timer finds it done
  assert.equal(calls.starts.length, 1, "not twice");
});

/* ── The 09:30 retry ───────────────────────────────────── */

test("start fails at 09:00 → retried at 09:30 → runs once, for the 09:00 slot", async () => {
  const u = await user([workflow()]);
  const { sch, clock, calls } = await scheduler([u], { failStarts: 1 });
  await clock.advanceTo(NINE, sch);
  assert.equal(calls.starts.length, 0);
  assert.equal(sch.planned()[0].retryAt, NINE + 30 * MIN, "retry planned for 09:30");
  assert.equal(sch.planned()[0].at, NINE + DAY, "and the main timer moved on to tomorrow");

  await clock.advanceTo(NINE + 30 * MIN - 1000, sch);
  assert.equal(calls.starts.length, 0);
  await clock.advanceTo(NINE + 30 * MIN, sch);
  assert.equal(calls.starts.length, 1);
  assert.equal(calls.starts[0].slot, NINE, "recorded as the 09:00 run");
  assert.equal(sch.planned()[0].retryAt, null);
});

test("fails at 09:00 and at 09:30 → nothing more today; tomorrow runs as usual", async () => {
  const u = await user([workflow()]);
  const { sch, clock, calls } = await scheduler([u], { failStarts: 2 });
  await clock.advanceTo(NINE + 31 * MIN, sch);
  assert.equal(calls.tries, 2);
  assert.equal(calls.starts.length, 0);
  await clock.advanceTo(NINE + DAY - MIN, sch);
  assert.equal(calls.tries, 2, "no more tries today");
  await clock.advanceTo(NINE + DAY, sch);
  assert.equal(calls.starts.length, 1);
  assert.equal(calls.starts[0].slot, NINE + DAY);
});

test("disabling the workflow cancels a pending 09:30 retry", async () => {
  const u = await user([workflow()]);
  const { sch, clock, calls } = await scheduler([u], { failStarts: 1 });
  await clock.advanceTo(NINE, sch);
  assert.ok(sch.planned()[0].retryAt);
  await edit(u, (list) => void (list[0].enabled = false));
  assert.deepEqual(sch.planned(), [], "no timers at all");
  await clock.advanceTo(NINE + 2 * HOUR, sch);
  assert.equal(calls.tries, 1);
});

/* ── Edits re-plan from the save, with no reads ────────── */

test("create, edit, disable and delete re-plan timers from the save itself", async () => {
  const u = await user([]);
  const { sch, calls } = await scheduler([u]);
  calls.loads.length = 0;

  const wf = workflow();
  await edit(u, (list) => void list.push(wf));
  assert.equal(sch.planned()[0].at, NINE, "created");

  await edit(u, (list) => void (list[0].trigger = { kind: "daily", time: "18:00" }));
  assert.equal(sch.planned()[0].at, at("2026-10-10T12:30:00Z"), "edited: 18:00 IST");

  await edit(u, (list) => void (list[0].enabled = false));
  assert.deepEqual(sch.planned(), [], "disabled");
  await edit(u, (list) => void (list[0].enabled = true));
  assert.equal(sch.planned().length, 1, "enabled again");
  await edit(u, (list) => void list.splice(0));
  assert.deepEqual(sch.planned(), [], "deleted");

  assert.equal(calls.loads.length, 0, "no reads for any of it");
});

test("manual workflows and workflows without steps get no timer", async () => {
  const u = await user([workflow({ trigger: { kind: "manual" } }), workflow({ steps: [] })]);
  const { sch } = await scheduler([u]);
  assert.deepEqual(sch.planned(), []);
});

/* ── Restarts, downtime and two servers ────────────────── */

test("server down over 09:00 (even for days): the missed run starts once at startup", async () => {
  const u = await user([workflow({ updatedAt: iso(NINE - 3 * DAY - HOUR) })]);
  const { sch, calls } = await scheduler([u], { start: NINE + 2 * HOUR });
  assert.equal(calls.starts.length, 1, "once, not once per missed day");
  assert.equal(calls.starts[0].slot, NINE, "the latest missed slot");
  assert.equal(sch.planned()[0].at, NINE + DAY);
});

test("restart right after a run started: the new server doesn't start it again", async () => {
  const u = await user([workflow()]);
  const first = await scheduler([u]);
  await first.clock.advanceTo(NINE, first.sch);
  assert.equal(first.calls.starts.length, 1);
  first.sch.stop(); // the server dies

  const second = await scheduler([u], { start: NINE + 5 * MIN });
  assert.equal(second.calls.starts.length, 0);
  assert.equal(second.sch.planned()[0].at, NINE + DAY);
});

test("two servers (old and new, during a deploy) firing the same slot start it once", async () => {
  const u = await user([workflow()]);
  const a = await scheduler([u]);
  const bClock = fakeClock(T0);
  const b = S.createScheduler(
    { userIds: async () => [u], loadUser: load, startScheduled: engine.createScheduledRun, recover: async () => 0, isRunActive: () => false },
    bClock,
  );
  await b.start();
  // Both were paused over 09:00 and wake at the same moment.
  a.clock.jump(NINE + 5 * MIN);
  bClock.jump(NINE + 5 * MIN);
  const [ra, rb] = await Promise.all([a.sch.tick(), b.tick()]);
  b.stop();
  events.setScheduleListener(null);
  const runs = await runsRepo.listRuns(u, 100);
  assert.equal(runs.length, 1, "one run");
  assert.equal(ra.started.length + rb.started.length, 1);
});

/* ── Stuck runs: checked only when one could be stuck ──── */

test("a run left 'running' by a dead server is checked once it could be stuck, and only then", async () => {
  const wf = workflow({ enabled: false });
  const stepStart = iso(T0 - 2 * MIN);
  const run = { id: `r${n++}`, workflowId: wf.id, workflowName: "x", startedBy: "schedule", status: "running", startedAt: stepStart, cursor: 0, steps: [{ uid: "s1", actionId: "jobs.find", status: "running", startedAt: stepStart }], jobs: [] };
  const u = await user([wf], [run]);
  const { sch, clock, calls } = await scheduler([u]);
  const due = T0 - 2 * MIN + S.STUCK_CHECK_MS;
  assert.deepEqual(sch.stuckChecks(), [{ uid: u, at: due }]);
  await clock.advanceTo(due - 1000, sch);
  assert.equal(calls.recovered.length, 0);
  await clock.advanceTo(due, sch);
  assert.equal(calls.recovered.length, 1);
  assert.deepEqual(sch.stuckChecks(), [], "nothing left to check");
  await clock.advanceTo(T0 + DAY, sch);
  assert.equal(calls.recovered.length, 1, "never again without reason");
});

test("a run this server is working on isn't checked; one that crashed here is, 7½ minutes later", async () => {
  const wf = workflow({ enabled: false });
  const mine = `mine${n++}`;
  const run = { id: mine, workflowId: wf.id, workflowName: "x", startedBy: "manual", status: "running", startedAt: iso(T0), cursor: 0, steps: [], jobs: [] };
  const u = await user([wf], [run]);
  const { sch, clock, calls } = await scheduler([u], { active: (id) => id === mine });
  assert.deepEqual(sch.stuckChecks(), [], "active here: not stuck");
  events.runCrashed(u);
  assert.deepEqual(sch.stuckChecks(), [{ uid: u, at: T0 + S.STUCK_CHECK_MS }]);
  await clock.advanceTo(T0 + S.STUCK_CHECK_MS, sch);
  assert.equal(calls.recovered.length, 1);
});

/* ── Failures ──────────────────────────────────────────── */

test("one person's workflows failing to load doesn't stop the others; they're read again 5 minutes later", async () => {
  const good = await user([workflow()]);
  const bad = await user([workflow()]);
  const { sch, clock, calls } = await scheduler([good, bad], { unreadable: new Set([bad]) });
  assert.deepEqual(sch.planned().map((p) => p.uid), [good]);
  await clock.advanceTo(T0 + S.LOAD_RETRY_MS, sch);
  assert.equal(calls.loads.filter((x) => x === bad).length, 2, "tried again");
  await clock.advanceTo(NINE, sch);
  assert.deepEqual(calls.starts.map((s) => s.u), [good]);
});

test("people who left lose their timers at the next refresh", async () => {
  const stays = await user([workflow()]);
  const leaves = await user([workflow()]);
  const users = [stays, leaves];
  const { sch, clock } = await scheduler(users);
  assert.equal(sch.planned().length, 2);
  users.pop();
  await clock.advanceTo(T0 + S.REFRESH_MS, sch);
  assert.deepEqual(sch.planned().map((p) => p.uid), [stays]);
});

nodeTest.after(async () => {
  current?.stop();
  await storage.closeStorage();
  await (await import("@offerloop/database")).closeDatabase();
});

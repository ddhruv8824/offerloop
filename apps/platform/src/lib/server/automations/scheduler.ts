// Server only. Starts scheduled workflows at their time, with in-memory timers.
//
// No polling: each enabled workflow has one timer for its next slot (e.g. tomorrow 09:00).
//   • Startup: read each person's workflows once, then plan their timers. A slot missed
//     while the server was down is due straight away (once, for the latest missed slot).
//   • At the slot: start the run in one transaction (creates the run and records the
//     workflow's lastScheduledFor; one run per slot, guaranteed by a unique key). If that fails, try once more RETRY_AFTER_MS later (09:30); if that
//     fails too, wait for the next slot.
//   • Every save of a person's workflows re-plans their timers from the saved data, so
//     creating, editing, disabling and deleting workflows need no extra reads.
//   • Stuck runs (a restart cut one off) are only possible after a restart or a crash, so
//     they're checked just then: STUCK_CHECK_MS after a "running" run's step started.
//   • Every REFRESH_MS everything is re-read and re-planned (repairs drift, e.g. an edit
//     that reached the old server during a deploy).
//
// POST /api/automations/tick (the outside pinger that keeps a sleeping host awake) calls
// tick(), which only fires timers that are overdue. It reads nothing otherwise.
import { dueSlot, nextOccurrence, isValidTimeZone, type Schedule } from "@/lib/schedule";
import type { Workflow, WorkflowRun } from "@/lib/workflow-defs";
import { takeReadStats } from "@offerloop/storage";
import { listWorkflows } from "../repos/workflows";
import { allUserIds } from "../users";
import { isRunActive, recoverStuckRuns, startScheduledRun, STUCK_AFTER_MS, type ScheduledStart } from "./engine";
import { runningRuns } from "../repos/runs";
import { setScheduleListener } from "./schedule-events";

export const DEFAULT_TIME_ZONE = "Asia/Kolkata";
const MIN = 60_000;
/** After a failed start, try once more this much later (09:00 → 09:30). */
export const RETRY_AFTER_MS = 30 * MIN;
/** Check a possibly-stuck run once it has been still for longer than the engine's limit. */
export const STUCK_CHECK_MS = STUCK_AFTER_MS + 30_000;
/** Re-read everyone and re-plan this often. */
export const REFRESH_MS = 6 * 60 * MIN;
/** Timers never wait longer than this before re-checking the clock (setTimeout limits, clock changes). */
export const MAX_TIMER_MS = 6 * 60 * MIN;
/** A person whose data couldn't be read is tried again after this. */
export const LOAD_RETRY_MS = 5 * MIN;
/** The pinger fires timers this late (the process was paused or busy). */
const OVERDUE_MS = MIN;
const STATS_MS = 60 * MIN;

export const timeZoneOf = (wf: Pick<Workflow, "timezone">) => (isValidTimeZone(wf.timezone) ? wf.timezone : DEFAULT_TIME_ZONE);

export function nextRunAt(wf: Workflow, now = Date.now()): string | null {
  if (!wf.enabled || wf.trigger.kind === "manual") return null;
  return new Date(nextOccurrence(wf.trigger as Schedule, now, timeZoneOf(wf))).toISOString();
}

/* ── The scheduler (a factory, so tests can give it a fake clock and fake engine) ── */

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface SchedulerDeps {
  userIds: () => Promise<string[]>;
  loadUser: (uid: string) => Promise<{ workflows: Workflow[]; runs: WorkflowRun[] }>;
  startScheduled: (uid: string, workflowId: string, slot: number) => Promise<ScheduledStart>;
  recover: (uid: string, now: number) => Promise<number>;
  isRunActive: (runId: string) => boolean;
}

/** What one workflow's timers need, copied from the document when it was last seen. */
interface Plan {
  uid: string;
  workflowId: string;
  name: string;
  trigger: Schedule;
  timeZone: string;
  savedAt: number;
  /** The last slot recorded in the document (lastScheduledFor). */
  last: number | null;
  /** A slot this process is done with without recording it (its retry is pending or it was given up). */
  handled: number | null;
}

interface Entry {
  plan: Plan;
  mainAt: number;
  main?: unknown;
  retry?: { slot: number; at: number; handle: unknown };
}

const ms = (iso: string | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : null;
};
const maxOf = (...v: (number | null)[]) => Math.max(...v.map((x) => x ?? -Infinity));
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createScheduler(deps: SchedulerDeps, clock: Clock) {
  const entries = new Map<string, Entry>();
  const stuck = new Map<string, { at: number; handle: unknown }>();
  const firing = new Set<string>();
  const inFlight = new Set<Promise<unknown>>();
  let refresh: unknown;
  let started = false;
  const key = (uid: string, wf: string) => `${uid}\u0000${wf}`;

  /** Run async work from a timer, keeping track of it (tests wait for it with idle()). */
  function track<T>(p: Promise<T>): Promise<T> {
    inFlight.add(p);
    void p.finally(() => inFlight.delete(p)).catch(() => {});
    return p;
  }

  const nextFor = (p: Plan) => nextOccurrence(p.trigger, maxOf(p.savedAt, p.last, p.handled), p.timeZone);

  function armMain(k: string) {
    const e = entries.get(k);
    if (!e) return;
    if (e.main !== undefined) clock.clearTimeout(e.main);
    e.mainAt = nextFor(e.plan);
    const wait = Math.min(Math.max(0, e.mainAt - clock.now()), MAX_TIMER_MS);
    e.main = clock.setTimeout(() => void track(wake(k)), wait);
  }

  function dropEntry(k: string) {
    const e = entries.get(k);
    if (!e) return;
    if (e.main !== undefined) clock.clearTimeout(e.main);
    if (e.retry) clock.clearTimeout(e.retry.handle);
    entries.delete(k);
  }

  function scheduleStuckCheck(uid: string, at: number) {
    const old = stuck.get(uid);
    if (old && old.at <= at) return; // an earlier check already covers it
    if (old) clock.clearTimeout(old.handle);
    const handle = clock.setTimeout(() => void track(checkStuck(uid)), Math.max(0, at - clock.now()));
    stuck.set(uid, { at, handle });
  }

  /** (Re)plan one person's timers from their data. Pure bookkeeping: reads nothing. */
  function planUser(uid: string, data: { workflows: Workflow[]; runs: WorkflowRun[] }, minStuckWait = 30_000) {
    const now = clock.now();
    const seen = new Set<string>();
    for (const wf of data.workflows) {
      const k = key(uid, wf.id);
      if (!wf.enabled || wf.trigger.kind === "manual" || !wf.steps.length) {
        dropEntry(k); // off, manual or empty: no timers, and no pending retry either
        continue;
      }
      seen.add(k);
      const old = entries.get(k);
      const plan: Plan = {
        uid,
        workflowId: wf.id,
        name: wf.name,
        trigger: wf.trigger as Schedule,
        timeZone: timeZoneOf(wf),
        savedAt: ms(wf.updatedAt) ?? 0,
        last: ms(wf.lastScheduledFor),
        handled: old?.plan.handled ?? null,
      };
      if (old) old.plan = plan;
      else entries.set(k, { plan, mainAt: 0 });
      if (!firing.has(k)) armMain(k); // a firing re-arms when it's done
    }
    for (const k of [...entries.keys()]) if (k.startsWith(`${uid}\u0000`) && !seen.has(k)) dropEntry(k);

    // Runs marked "running" that no live process here is working on: check them once they
    // could count as stuck (the old server may still be finishing them during a deploy).
    for (const run of data.runs) {
      if (run.status !== "running" || deps.isRunActive(run.id)) continue;
      const since = ms(run.steps[run.cursor]?.startedAt) ?? ms(run.startedAt) ?? now;
      scheduleStuckCheck(uid, Math.max(since + STUCK_CHECK_MS, now + minStuckWait));
    }
  }

  async function wake(k: string) {
    const e = entries.get(k);
    if (!e) return;
    if (clock.now() < e.mainAt) return armMain(k); // a long wait in hops: not time yet
    await fire(k, "main");
  }

  /** Start the due slot of one workflow. Returns the workflow's name if a run started. */
  async function fire(k: string, kind: "main" | "retry"): Promise<string | null> {
    const e = entries.get(k);
    if (!e || firing.has(k)) return null;
    const now = clock.now();
    const p = e.plan;
    let slot: number | null;
    if (kind === "retry") {
      slot = e.retry?.slot ?? null;
      e.retry = undefined;
      if (slot === null || (p.last !== null && p.last >= slot)) return null; // done meanwhile
    } else {
      slot = dueSlot(p.trigger, { now, timeZone: p.timeZone, savedAt: p.savedAt, lastScheduledFor: maxOf(p.last, p.handled) === -Infinity ? undefined : maxOf(p.last, p.handled) });
      if (slot === null) {
        armMain(k);
        return null;
      }
    }
    firing.add(k);
    let name: string | null = null;
    try {
      const result = await deps.startScheduled(p.uid, p.workflowId, slot);
      // Started, already started, or nothing to run: either way this slot is dealt with.
      const cur = entries.get(k);
      if (cur) {
        cur.plan.last = maxOf(cur.plan.last, slot);
        if (cur.retry) {
          clock.clearTimeout(cur.retry.handle);
          cur.retry = undefined;
        }
      }
      if (result.status === "started") {
        name = result.run.workflowName;
        console.log(`[automations] started "${name}" (${p.uid}) for its ${new Date(slot).toISOString()} slot`);
      }
    } catch (err) {
      const cur = entries.get(k);
      if (kind === "main" && cur) {
        // Try once more in 30 minutes; meanwhile the main timer moves on to the next slot.
        cur.plan.handled = maxOf(cur.plan.handled, slot);
        const at = clock.now() + RETRY_AFTER_MS;
        cur.retry = { slot, at, handle: clock.setTimeout(() => void track(fire(k, "retry")), RETRY_AFTER_MS) };
        console.error(`[automations] couldn't start ${p.workflowId} (${p.uid}); trying again at ${new Date(at).toISOString()}:`, message(err));
      } else {
        if (cur) cur.plan.handled = maxOf(cur.plan.handled, slot);
        console.error(`[automations] couldn't start ${p.workflowId} (${p.uid}) on the retry either; waiting for its next slot:`, message(err));
      }
    } finally {
      firing.delete(k);
      armMain(k);
    }
    return name;
  }

  async function checkStuck(uid: string) {
    stuck.delete(uid);
    try {
      await deps.recover(uid, clock.now());
      // Runs that weren't stuck yet (another server's, say) get a later check from here.
      planUser(uid, await deps.loadUser(uid), LOAD_RETRY_MS);
    } catch (err) {
      console.error(`[automations] couldn't check ${uid}'s runs; trying again later:`, message(err));
      scheduleStuckCheck(uid, clock.now() + LOAD_RETRY_MS);
    }
  }

  async function loadOne(uid: string) {
    try {
      planUser(uid, await deps.loadUser(uid));
    } catch (err) {
      // One person's damaged data must not stop everyone else's workflows.
      console.error(`[automations] couldn't read ${uid}'s workflows; trying again later:`, message(err));
      clock.setTimeout(() => void track(loadOne(uid)), LOAD_RETRY_MS);
    }
  }

  /** Read everyone once and plan their timers. */
  async function loadAll() {
    let ids: string[];
    try {
      ids = await deps.userIds();
    } catch (err) {
      console.error("[automations] couldn't list people; trying again in a minute:", message(err));
      clock.setTimeout(() => void track(loadAll()), MIN);
      return;
    }
    for (const uid of ids) await loadOne(uid);
    // People who left: no more timers.
    const keep = new Set(ids);
    for (const [k, e] of [...entries]) if (!keep.has(e.plan.uid)) dropEntry(k);
  }

  function scheduleRefresh() {
    refresh = clock.setTimeout(() => {
      void track(loadAll());
      scheduleRefresh();
    }, REFRESH_MS);
  }

  return {
    /** Read everyone, plan timers, catch up on missed slots, and follow saves from now on. */
    async start() {
      if (started) return;
      started = true;
      setScheduleListener({
        // A save carries the workflows; runs live in their own table (stuck checks don't change here).
        saved: (uid, workflows) => planUser(uid, { workflows, runs: [] }),
        runCrashed: (uid) => scheduleStuckCheck(uid, clock.now() + STUCK_CHECK_MS),
      });
      await track(loadAll());
      scheduleRefresh();
    },

    /** The pinger's check: fire anything overdue (the process was paused). Reads nothing otherwise. */
    async tick(): Promise<{ started: string[] }> {
      const now = clock.now();
      const names: string[] = [];
      for (const [k, e] of [...entries]) {
        if (e.retry && e.retry.at <= now - OVERDUE_MS) {
          clock.clearTimeout(e.retry.handle);
          const name = await track(fire(k, "retry"));
          if (name) names.push(name);
        }
        if (e.mainAt <= now - OVERDUE_MS && !firing.has(k)) {
          const name = await track(fire(k, "main"));
          if (name) names.push(name);
        }
      }
      for (const [uid, s] of [...stuck]) {
        if (s.at <= now - OVERDUE_MS) {
          clock.clearTimeout(s.handle);
          await track(checkStuck(uid));
        }
      }
      return { started: names };
    },

    stop() {
      for (const k of [...entries.keys()]) dropEntry(k);
      for (const s of stuck.values()) clock.clearTimeout(s.handle);
      stuck.clear();
      if (refresh !== undefined) clock.clearTimeout(refresh);
      started = false;
      setScheduleListener(null);
    },

    /** Wait until no timer work is in progress (tests). */
    async idle() {
      while (inFlight.size) await Promise.allSettled([...inFlight]);
    },

    /** What's planned (tests, diagnostics). */
    planned() {
      return [...entries.values()].map((e) => ({ uid: e.plan.uid, workflowId: e.plan.workflowId, at: e.mainAt, retryAt: e.retry?.at ?? null }));
    },
    stuckChecks() {
      return [...stuck].map(([uid, s]) => ({ uid, at: s.at }));
    },
    get running() {
      return started;
    },
  };
}

export type Scheduler = ReturnType<typeof createScheduler>;

/* ── The server's scheduler ────────────────────────────── */

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, wait) => {
    const t = setTimeout(fn, wait);
    t.unref?.(); // never keep the process alive just for this
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

// On globalThis so a dev hot-reload (or a second copy of this module) never starts a second one.
const g = globalThis as unknown as { __offerloopScheduler?: { scheduler?: Scheduler; startedAt?: string; lastTickAt?: string; stats?: ReturnType<typeof setInterval> } };
const state = (g.__offerloopScheduler ??= {});

/** What planning one person's timers needs: their workflows, and their runs still marked running. */
async function loadForScheduler(uid: string) {
  const [workflows, runs] = await Promise.all([listWorkflows(uid), runningRuns(uid)]);
  return { workflows, runs };
}

function server(): Scheduler {
  return (state.scheduler ??= createScheduler(
    { userIds: allUserIds, loadUser: loadForScheduler, startScheduled: startScheduledRun, recover: recoverStuckRuns, isRunActive },
    realClock,
  ));
}

export function startScheduler() {
  if (state.startedAt) return;
  state.startedAt = new Date().toISOString();
  void server()
    .start()
    .catch((err) => console.error("[automations] scheduler failed to start:", message(err)));
  // Once an hour: how much document data this server read, to see the database use.
  let since = Date.now();
  state.stats = setInterval(() => {
    const { reads, bytes } = takeReadStats();
    console.log(`[db] last ${Math.round((Date.now() - since) / MIN)} min: ${reads} document reads, ${Math.round(bytes / 1024)} KB`);
    since = Date.now();
  }, STATS_MS);
  state.stats.unref?.();
  console.log("[automations] scheduler started (timers at each workflow's time; no polling)");
}

/** For the outside pinger: make sure the scheduler runs, and fire anything overdue. */
export async function tick(): Promise<{ started: string[] }> {
  if (!state.startedAt) startScheduler();
  try {
    return await server().tick();
  } catch (err) {
    console.error("[automations] tick failed:", message(err));
    return { started: [] };
  } finally {
    state.lastTickAt = new Date().toISOString();
  }
}

export const schedulerStatus = () => ({ running: Boolean(state.startedAt), startedAt: state.startedAt ?? null, lastTickAt: state.lastTickAt ?? null });

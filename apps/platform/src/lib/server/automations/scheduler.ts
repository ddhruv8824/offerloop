// Server only. The built-in "cron": every 30 seconds, start any workflow whose schedule is due.
//
// Runs inside the one always-on server process, so there is nothing extra to deploy or pay
// for. Hosts that put the server to sleep can call POST /api/automations/tick from an
// outside timer instead — it runs the same check.
//
// A tick asks the small schedule index (schedule-index.ts) what is due and what may be stuck,
// and reads a person's full automations document only when one of theirs actually is. The
// index is rebuilt from the documents at startup and every RECONCILE_MS, which also fills it
// the first time and repairs anything a failed sync missed.
import { dueSlot, nextOccurrence, type Schedule } from "@/lib/schedule";
import type { Workflow } from "@/lib/workflow-defs";
import { takeReadStats } from "@offerloop/storage";
import { readStore } from "../store";
import { allUserIds } from "../users";
import { recoverStuckRuns, startScheduledRun, STUCK_AFTER_MS, type ScheduledStart } from "./engine";
import { rowsFor, scheduleIndex, takeDirty, markDirty, timeZoneOf, type ScheduleIndex } from "./schedule-index";

export { DEFAULT_TIME_ZONE, timeZoneOf } from "./schedule-index";

const TICK_MS = 30_000;
/** Rebuild the index from every document this often (and at startup). */
export const RECONCILE_MS = 6 * 60 * 60_000;
/** A slot whose start keeps failing is given up after this many claims (each CLAIM_TTL_MS apart). */
export const MAX_CLAIM_ATTEMPTS = 3;
const DUE_BATCH = 50;
const STATS_MS = 60 * 60_000;

// On globalThis so a dev hot-reload (or a second copy of this module) never starts a second timer.
const g = globalThis as unknown as {
  __offerloopScheduler?: { timer?: ReturnType<typeof setInterval>; ticking: boolean; startedAt?: string; lastTickAt?: string; reconciledAt?: number; statsAt?: number };
};
const state = (g.__offerloopScheduler ??= { ticking: false });

export function nextRunAt(wf: Workflow, now = Date.now()): string | null {
  if (!wf.enabled || wf.trigger.kind === "manual") return null;
  return new Date(nextOccurrence(wf.trigger as Schedule, now, timeZoneOf(wf))).toISOString();
}

/** What a tick works with. Tests pass fakes; the server uses the real ones. */
export interface SchedulerDeps {
  index: ScheduleIndex;
  userIds: () => Promise<string[]>;
  /** One person's workflows and runs (only read when reconciling or syncing a dirty person). */
  loadUser: (uid: string) => Promise<Parameters<typeof rowsFor>[1]>;
  startScheduled: (uid: string, workflowId: string, slot: number) => Promise<ScheduledStart>;
  recover: (uid: string, now: number) => Promise<number>;
}

const realDeps = (): SchedulerDeps => ({
  index: scheduleIndex(),
  userIds: allUserIds,
  loadUser: readStore,
  startScheduled: startScheduledRun,
  recover: recoverStuckRuns,
});

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Rebuild every person's rows from their document, and drop people who left. */
export async function reconcile(deps: SchedulerDeps): Promise<void> {
  const ids = await deps.userIds();
  for (const uid of ids) {
    try {
      const snapshotAt = Date.now();
      await deps.index.sync(uid, rowsFor(uid, await deps.loadUser(uid)), snapshotAt);
    } catch (err) {
      // One person's damaged data must not stop everyone else's workflows. Try them again next tick.
      markDirty(uid);
      console.error(`[automations] couldn't index ${uid}'s workflows:`, message(err));
    }
  }
  await deps.index.keepOnly(ids);
}

/** One schedule slot of one workflow: claim it, start it, then record it as done. */
async function runDue(deps: SchedulerDeps, row: Awaited<ReturnType<ScheduleIndex["due"]>>[number], now: number): Promise<string | null> {
  const { index } = deps;
  if (row.trigger.kind === "manual") return null;
  const slot = dueSlot(row.trigger, { now, timeZone: row.timezone, savedAt: row.savedAt, lastScheduledFor: row.lastScheduledFor ?? undefined });
  if (slot === null) {
    // The row's next_run_at was out of date (e.g. a stale sync): just correct it.
    await index.settle(row.userId, row.workflowId, null, undefined, now);
    return null;
  }
  const claim = await index.claim(row.userId, row.workflowId, slot, now);
  if (!claim) return null; // another tick or server has it, or it's already done
  if (claim.attempts > MAX_CLAIM_ATTEMPTS) {
    console.error(`[automations] giving up on ${row.workflowId} (${row.userId}) for its ${new Date(slot).toISOString()} slot after ${MAX_CLAIM_ATTEMPTS} failed starts`);
    await index.settle(row.userId, row.workflowId, slot, claim, now);
    return null;
  }
  let result: ScheduledStart;
  try {
    result = await deps.startScheduled(row.userId, row.workflowId, slot);
  } catch (err) {
    // Leave the claim: when it runs out (CLAIM_TTL_MS) the slot is tried again, up to MAX_CLAIM_ATTEMPTS.
    console.error(`[automations] couldn't start ${row.workflowId} (${row.userId}), will retry:`, message(err));
    return null;
  }
  // The document now says this slot is handled (or that there's nothing to run): mark it done here.
  // If this fails, the claim runs out and the retry finds the run already started ("already").
  await index.settle(row.userId, row.workflowId, slot, claim, now);
  if (result.status !== "started") return null;
  console.log(`[automations] started "${result.run.workflowName}" (${row.userId}) for its ${new Date(slot).toISOString()} slot`);
  return result.run.workflowName;
}

/** One tick, without the "already ticking" guard (tests run two at once on purpose). */
export async function runTick(deps: SchedulerDeps, now: number, { reconcileNow = false } = {}): Promise<{ started: string[]; reconciled: boolean }> {
  const started: string[] = [];
  let reconciled = false;
  if (reconcileNow) {
    try {
      await reconcile(deps);
      reconciled = true;
    } catch (err) {
      console.error("[automations] couldn't rebuild the schedule index (will retry next tick):", message(err));
    }
  }
  for (const uid of takeDirty()) {
    try {
      await deps.index.sync(uid, rowsFor(uid, await deps.loadUser(uid)), Date.now());
    } catch (err) {
      markDirty(uid);
      console.error(`[automations] still couldn't index ${uid}'s workflows:`, message(err));
    }
  }
  try {
    for (const uid of await deps.index.stuckUsers(now - STUCK_AFTER_MS)) {
      await deps.recover(uid, now).catch((err) => console.error("[automations] couldn't check for stuck runs:", message(err)));
    }
  } catch (err) {
    console.error("[automations] couldn't look for stuck runs:", message(err));
  }
  let due: Awaited<ReturnType<ScheduleIndex["due"]>> = [];
  try {
    due = await deps.index.due(now, DUE_BATCH);
  } catch (err) {
    console.error("[automations] couldn't read the schedule index:", message(err));
  }
  for (const row of due) {
    try {
      const name = await runDue(deps, row, now);
      if (name) started.push(name);
    } catch (err) {
      console.error(`[automations] tick for ${row.userId} failed:`, message(err));
    }
  }
  return { started, reconciled };
}

/** Start every workflow that is due. Safe to call as often as you like. */
export async function tick(now = Date.now()): Promise<{ started: string[] }> {
  if (state.ticking) return { started: [] };
  state.ticking = true;
  try {
    const reconcileNow = !state.reconciledAt || now - state.reconciledAt >= RECONCILE_MS;
    const { started, reconciled } = await runTick(realDeps(), now, { reconcileNow });
    if (reconciled) state.reconciledAt = now; // a failed rebuild is tried again on the next tick
    logStats(now);
    return { started };
  } catch (err) {
    console.error("[automations] tick failed:", message(err));
    return { started: [] };
  } finally {
    state.ticking = false;
    state.lastTickAt = new Date().toISOString();
  }
}

/** Once an hour: how much document data this server read, to see the database use. */
function logStats(now: number) {
  state.statsAt ??= now;
  if (now - state.statsAt < STATS_MS) return;
  const { reads, bytes } = takeReadStats();
  console.log(`[db] last ${Math.round((now - state.statsAt) / 60_000)} min: ${reads} document reads, ${Math.round(bytes / 1024)} KB`);
  state.statsAt = now;
}

export function startScheduler() {
  if (state.timer) return;
  state.startedAt = new Date().toISOString();
  state.timer = setInterval(() => void tick(), TICK_MS);
  state.timer.unref?.(); // never keep the process alive just for this
  // Build the index, catch up on missed slots and pick up runs a restart cut off straight away.
  void tick();
  console.log("[automations] scheduler started (checks every 30s)");
}

export const schedulerStatus = () => ({ running: Boolean(state.timer), startedAt: state.startedAt ?? null, lastTickAt: state.lastTickAt ?? null });

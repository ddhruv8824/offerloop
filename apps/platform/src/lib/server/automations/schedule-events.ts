// Server only. How the workflows repository and the engine tell the scheduler about changes,
// without importing it (the scheduler imports both, so the other way round would be a cycle).
import type { Workflow } from "@/lib/workflow-defs";

interface Listener {
  /** A person's workflows were just saved: re-plan their timers from these (no reads). */
  saved(uid: string, workflows: Workflow[]): void;
  /** A run crashed in this process and may be left "running": check it for being stuck later. */
  runCrashed(uid: string): void;
}

const g = globalThis as unknown as { __offerloopScheduleListener?: Listener | null };

export function setScheduleListener(listener: Listener | null) {
  g.__offerloopScheduleListener = listener;
}

export function workflowsSaved(uid: string, workflows: Workflow[]) {
  try {
    g.__offerloopScheduleListener?.saved(uid, workflows);
  } catch (err) {
    console.error("[automations] couldn't re-plan timers:", err instanceof Error ? err.message : err);
  }
}

export function runCrashed(uid: string) {
  g.__offerloopScheduleListener?.runCrashed(uid);
}

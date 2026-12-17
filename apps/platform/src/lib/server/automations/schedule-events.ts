// Server only. How the store and the engine tell the scheduler about changes, without
// importing it (the scheduler imports both, so the other way round would be a cycle).
import type { StoreData } from "../store";

interface Listener {
  /** A person's automations were just saved: re-plan their timers from this data (no reads). */
  saved(uid: string, data: StoreData): void;
  /** A run crashed in this process and may be left "running": check it for being stuck later. */
  runCrashed(uid: string): void;
}

const g = globalThis as unknown as { __offerloopScheduleListener?: Listener | null };

export function setScheduleListener(listener: Listener | null) {
  g.__offerloopScheduleListener = listener;
}

export function storeSaved(uid: string, data: StoreData) {
  try {
    g.__offerloopScheduleListener?.saved(uid, data);
  } catch (err) {
    console.error("[automations] couldn't re-plan timers:", err instanceof Error ? err.message : err);
  }
}

export function runCrashed(uid: string) {
  g.__offerloopScheduleListener?.runCrashed(uid);
}

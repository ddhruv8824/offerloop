// Server only. The shapes of what Offerloop kept in offerloop_kv before its tables, for the
// one-time copy (data-migrations.ts, legacy.ts). Nothing writes these any more.
import type { ApprovalLink } from "./approval-links";

/** One person's document, "platform/users/<uid>/automations" ("platform/automations" before accounts). */
export interface OldUserData {
  profile?: import("@/lib/jobs").SearchProfile;
  workflows?: import("@/lib/workflow-defs").Workflow[];
  seenJobs?: Record<string, string[]>;
  signal?: { phone: string; keyBox: string; savedAt: string };
  ai?: { provider: string; model: string; keyBox: string; savedAt: string };
  signalLast?: import("./notify/signal").SignalResult;
  runs?: import("@/lib/workflow-defs").WorkflowRun[];
  applyQueue?: import("@/lib/apply-queue").ApplyItem[];
  /** The Learn list (its study notes were under users/<uid>/learn-notes/<key>). */
  learning?: import("@/lib/learn").LearnItem[];
  /** One-tap approve/skip links sent in Signal messages (hashes only). */
  approvalLinks?: ApprovalLink[];
  /** The job agent's key, as a hash. */
  agent?: { keyHash: string; createdAt: string; lastSeenAt?: string; problem?: { message: string; at: string } };
  /** Before the shared "market" document (only in the document from before accounts). */
  salaryObservations?: import("@/lib/salary").SalaryObservation[];
  marketScans?: Record<string, string>;
}

/** The shared "platform/market" document. */
export interface OldMarket {
  salaryObservations?: import("@/lib/salary").SalaryObservation[];
  marketScans?: Record<string, string>;
}

/** "accounts/invites". */
export interface OldInvites {
  codes?: Array<{ code: string; note?: string; maxUses?: number; uses?: number; createdAt?: string; disabled?: boolean }>;
}

/** Where one person's old data is: their own keys, or (before accounts) the shared ones. */
export interface OldSource {
  /** The automations document's key. */
  automations: string;
  /** The folder of study notes, ending in "/". */
  notes: string;
  /** The folder of synced browser documents (profile, tracker, dsa), or null if there was none. */
  docs: string | null;
}

export const personSource = (uid: string): OldSource => ({
  automations: `users/${uid}/automations`,
  notes: `users/${uid}/learn-notes/`,
  docs: `users/${uid}/docs/`,
});

/** The data from before accounts: one shared document. */
export const preAccountsSource: OldSource = { automations: "automations", notes: "learn-notes/", docs: null };

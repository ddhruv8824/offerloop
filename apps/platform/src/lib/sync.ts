"use client";
import { syncDsa } from "./dsa";
import { syncProfile } from "./profile";
import { syncTracker } from "./tracker";

/**
 * Keeps your data in your account, not just this browser.
 *
 * The profile, the Tracker and DSA progress are kept by the server (profile.ts, tracker.ts,
 * dsa.ts); this browser keeps copies to show them instantly. At sign-in they're refreshed from
 * the server. If this browser last belonged to another account, its copies (and the caches of
 * that person's job searches) are cleared first, so nobody sees someone else's data.
 */

/** Copies of what the server keeps: cleared on account switch. */
const SERVER_COPIES = ["offerloop.profile.v1", "offerloop.tracker.v1", "offerloop.dsa.v1"];
const META_KEY = "offerloop.sync.v1";
/** Caches that belong to one person too (job search results, seen jobs): cleared on account switch. */
const PERSONAL_CACHES = ["offerloop.jobs.result.v1", "offerloop.jobs.seen.v1", "offerloop.jobs.market.v1", "offerloop.agent.synced"];

interface Meta {
  owner?: string;
}

function readMeta(): Meta {
  try {
    return JSON.parse(localStorage.getItem(META_KEY) ?? "{}") as Meta;
  } catch {
    return {};
  }
}

/** Refresh this browser's copies for this account. Resolves when done or after `timeoutMs`. */
export async function startSync(accountId: string, timeoutMs = 4000): Promise<void> {
  try {
    const meta = readMeta();
    if (meta.owner && meta.owner !== accountId) {
      // Another account used this browser: don't carry its data over.
      for (const key of SERVER_COPIES) localStorage.removeItem(key);
      for (const key of PERSONAL_CACHES) {
        localStorage.removeItem(key);
        sessionStorage.removeItem(key);
      }
    }
    if (meta.owner !== accountId) localStorage.setItem(META_KEY, JSON.stringify({ ...meta, owner: accountId }));
  } catch {
    // Storage blocked: nothing kept here to clear.
  }

  const warn = (what: string) => (err: unknown) => console.warn(`[sync] ${what}:`, err instanceof Error ? err.message : err);
  const work = Promise.all([syncProfile().catch(warn("profile")), syncTracker().catch(warn("tracker")), syncDsa().catch(warn("dsa"))]);
  await Promise.race([work, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
}

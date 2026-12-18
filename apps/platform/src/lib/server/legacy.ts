// Server only. Gives the data from before accounts (one shared document in offerloop_kv) to its
// owner, once:
//   one-person install → the local user (at startup: data-migrations.ts, phase4-copy-kv);
//   accounts           → the first admin (ADMIN_EMAILS) who signs in (auth/members.ts) — from
//                        the old shared keys, or from the local user's old keys if the site ran
//                        as a one-person install before.
//
// The data is copied into that person's rows (only what they don't have yet); offerloop_kv is
// only read. Who got it is recorded in data_migrations, as the row "legacy-owner" (summary = the
// person's id; finished_at once the copy is done), so it moves exactly once. Installs that moved
// it before this table kept the record in offerloop_kv ("platform/legacy-migrated"): it's read
// once and recorded here.

import { database, databaseConfigured } from "@offerloop/database";
import { legacyKv } from "@offerloop/database/legacy-kv";
import { authMode } from "./auth/config";
import { personSource, preAccountsSource, type OldUserData } from "./legacy-types";
import { markMarketScanned, recordObservations } from "./repos/salary";
import { seal } from "./secret-box";

export const LEGACY_OWNER = "legacy-owner";

type Owner = { uid: string; finished: boolean };

/** Who has the data from before accounts, if anyone yet. */
export async function legacyOwner(): Promise<Owner | null> {
  const row = await database().dataMigration.findUnique({ where: { name: LEGACY_OWNER } });
  if (row?.summary) return { uid: row.summary, finished: Boolean(row.finishedAt) };
  // Recorded in offerloop_kv by an older version: record it here.
  const old = await legacyKv("platform")
    .get<{ to?: string; at?: string }>("legacy-migrated")
    .catch(() => null);
  if (!old?.to) return null;
  const at = old.at && !Number.isNaN(Date.parse(old.at)) ? new Date(old.at) : new Date();
  await database().$executeRaw`
    INSERT INTO platform.data_migrations (name, started_at, finished_at, summary)
    VALUES (${LEGACY_OWNER}, ${at}, ${at}, ${old.to}) ON CONFLICT (name) DO NOTHING`;
  return legacyOwner();
}

let running: Promise<void> | null = null;

/** Give the old data to `uid`, if nobody has it yet (or only the local user does). Throws if the copy fails. */
export function moveLegacyData(uid: string): Promise<void> {
  if (!databaseConfigured()) return Promise.resolve();
  const next = (running ?? Promise.resolve()).catch(() => undefined).then(() => migrate(uid));
  running = next;
  return next;
}

/** moveLegacyData, with errors logged (signing in still works; it's tried again on the next sign-in). */
export function adoptLegacyData(uid: string): Promise<void> {
  return moveLegacyData(uid).catch((err) => console.error("[legacy] the move of the data from before accounts failed (tried again next time):", err));
}

/** Claim the data for `uid`. False if someone else (not the local user) has it. */
async function claim(uid: string, owner: Owner | null): Promise<boolean> {
  const db = database();
  if (!owner) {
    const made = await db.$executeRaw`
      INSERT INTO platform.data_migrations (name, started_at, summary) VALUES (${LEGACY_OWNER}, now(), ${uid})
      ON CONFLICT (name) DO NOTHING`;
    return made > 0 || (await legacyOwner())?.uid === uid;
  }
  if (owner.uid === uid) return true;
  if (owner.uid !== "local") return false;
  // From the local user to the first admin: only if nobody else took it meanwhile.
  const moved = await db.$executeRaw`
    UPDATE platform.data_migrations SET summary = ${uid}, started_at = now(), finished_at = NULL
    WHERE name = ${LEGACY_OWNER} AND summary = 'local'`;
  return moved > 0;
}

async function migrate(uid: string): Promise<void> {
  const owner = await legacyOwner();
  if (owner?.uid === uid && owner.finished) return;
  if (owner && owner.uid !== uid && (owner.uid !== "local" || uid === "local")) return;
  const fromLocal = owner?.uid === "local" && uid !== "local";
  if (!(await claim(uid, owner))) return;

  const kv = legacyKv("platform");
  const source = fromLocal ? personSource("local") : preAccountsSource;
  const old = await kv.get<OldUserData>(source.automations);
  if (old) {
    // Pay data from postings belongs to everyone.
    if (!fromLocal) {
      if (old.salaryObservations?.length) await recordObservations(old.salaryObservations, { keepExisting: true });
      for (const [role, at] of Object.entries(old.marketScans ?? {})) {
        if (!Number.isNaN(Date.parse(at))) await markMarketScanned(role, new Date(at));
      }
    }

    // Signal settings that lived in the environment become this person's own (key encrypted).
    const extra: Partial<OldUserData> = {};
    if (!old.signal && authMode() === "accounts" && uid !== "local") {
      const phone = process.env.SIGNAL_PHONE?.trim();
      const apikey = process.env.SIGNAL_CALLMEBOT_KEY?.trim();
      if (phone && apikey) {
        try {
          extra.signal = { phone, keyBox: seal(apikey), savedAt: new Date().toISOString() };
        } catch (err) {
          console.warn("[legacy] couldn't move the Signal settings:", err instanceof Error ? err.message : err);
        }
      }
    }

    // Into the tables: workflows, runs, settings, the profile, the Tracker, Learn, DSA, the job
    // agent's key and its approval links. Needs the person's users row — which they have: this
    // runs once they're a member, or for the one-person install's user.
    if (uid === "local") await (await import("./repos/users")).ensureLocalUser({ id: "local", email: "you@localhost" });
    const copy = await import("./data-migrations");
    await copy.copyPersonIn(uid, source, extra);
    await copy.copyStudyIn(uid, source);
    await copy.copyAgentIn(uid, source);
  }

  await database().dataMigration.updateMany({ where: { name: LEGACY_OWNER, summary: uid }, data: { finishedAt: new Date() } });
  if (old) console.log(`[legacy] copied the data from before accounts to ${uid}${fromLocal ? " (from the local user)" : ""}`);
}

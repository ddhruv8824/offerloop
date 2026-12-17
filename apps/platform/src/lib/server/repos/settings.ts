// Server only. One person's settings, in the user_settings table: Signal alerts and the AI key
// (both keys encrypted with secret-box.ts, never sent back to the browser), how the last Signal
// message went, and the Tracker's Gmail and start-up flags.
import { database, Prisma, type Db, type UserSettings as Row } from "@offerloop/database";
import type { SignalResult } from "../notify/signal";

export interface Settings {
  /** Signal alerts: CallMeBot account id and key (the key encrypted). */
  signal?: { phone: string; keyBox: string; savedAt: string };
  /** The AI key automations tailor resumes with (encrypted). */
  ai?: { provider: string; model: string; keyBox: string; savedAt: string };
  /** How the last Signal message went (shown on the Automations page). */
  signalLast?: SignalResult;
  gmailLastScanAt?: string;
  trackerSeeded: boolean;
}

const iso = (d: Date | null) => (d ?? new Date(0)).toISOString();

export const fromRow = (r: Row | null): Settings => ({
  ...(r?.signalPhone && r.signalKeyBox ? { signal: { phone: r.signalPhone, keyBox: r.signalKeyBox, savedAt: iso(r.signalSavedAt) } } : {}),
  ...(r?.aiProvider && r.aiKeyBox ? { ai: { provider: r.aiProvider, model: r.aiModel ?? "", keyBox: r.aiKeyBox, savedAt: iso(r.aiSavedAt) } } : {}),
  ...(r?.signalLast ? { signalLast: r.signalLast as unknown as SignalResult } : {}),
  ...(r?.gmailLastScanAt ? { gmailLastScanAt: r.gmailLastScanAt.toISOString() } : {}),
  trackerSeeded: r?.trackerSeeded ?? false,
});

export async function getSettings(uid: string, db: Db = database()): Promise<Settings> {
  return fromRow(await db.userSettings.findUnique({ where: { userId: uid } }));
}

type Changes = Prisma.UserSettingsUncheckedUpdateInput;

/** Change some settings (the row is made on first use). */
async function change(uid: string, data: Changes, db: Db = database()) {
  await db.userSettings.upsert({ where: { userId: uid }, create: { ...(data as Prisma.UserSettingsUncheckedCreateInput), userId: uid }, update: data });
}

export const signalColumns = (signal: Settings["signal"] | null): Changes =>
  signal
    ? { signalPhone: signal.phone, signalKeyBox: signal.keyBox, signalSavedAt: new Date(signal.savedAt) }
    : { signalPhone: null, signalKeyBox: null, signalSavedAt: null };

export const aiColumns = (ai: Settings["ai"] | null): Changes =>
  ai
    ? { aiProvider: ai.provider, aiModel: ai.model || null, aiKeyBox: ai.keyBox, aiSavedAt: new Date(ai.savedAt) }
    : { aiProvider: null, aiModel: null, aiKeyBox: null, aiSavedAt: null };

/** Save (or with null, remove) the Signal settings. Removing them also forgets the last message. */
export function setSignal(uid: string, signal: Settings["signal"] | null) {
  return change(uid, { ...signalColumns(signal), ...(signal ? {} : { signalLast: Prisma.DbNull }) });
}

export function setSignalLast(uid: string, result: SignalResult) {
  return change(uid, { signalLast: JSON.parse(JSON.stringify(result)) as Prisma.InputJsonValue });
}

/** Save (or with null, remove) the AI key. */
export function setAi(uid: string, ai: Settings["ai"] | null) {
  return change(uid, aiColumns(ai));
}

/** The Tracker's flags: when Gmail was last checked, and that it has started. */
export function setTrackerFlags(uid: string, flags: { gmailLastScanAt?: string; trackerSeeded?: boolean }, db: Db = database()) {
  return change(
    uid,
    {
      ...(flags.gmailLastScanAt ? { gmailLastScanAt: new Date(flags.gmailLastScanAt) } : {}),
      ...(flags.trackerSeeded !== undefined ? { trackerSeeded: flags.trackerSeeded } : {}),
    },
    db,
  );
}

/**
 * Settings from the old document (copying old data in): only ones not set here already are
 * filled, so nothing saved since is overwritten.
 */
export async function importSettings(uid: string, old: Partial<Pick<Settings, "signal" | "ai" | "signalLast">>, db: Db = database()): Promise<string[]> {
  const now = fromRow(await db.userSettings.findUnique({ where: { userId: uid } }));
  const data: Changes = {};
  const copied: string[] = [];
  if (old.signal?.phone && old.signal.keyBox && !now.signal) {
    Object.assign(data, signalColumns(old.signal));
    copied.push("signal");
  }
  if (old.ai?.provider && old.ai.keyBox && !now.ai) {
    Object.assign(data, aiColumns(old.ai));
    copied.push("ai");
  }
  if (old.signalLast && !now.signalLast) {
    data.signalLast = JSON.parse(JSON.stringify(old.signalLast)) as Prisma.InputJsonValue;
    copied.push("signalLast");
  }
  if (copied.length) await change(uid, data, db);
  return copied;
}

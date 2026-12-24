// Server only. The Tracker, in tables: applications (one row per card), application_events (one
// row per timeline line) and email_detections (every Gmail message a scan looked at; the ones
// waiting for the person are the suggestions). The Gmail and start-up flags are in user_settings.
//
// Every change runs in one transaction holding a per-user lock: read the person's Tracker,
// apply the rule (lib/tracker-core.ts — the same code the browser runs), write back only the
// rows that changed. So a scan, the job agent's result, a workflow and the person's own clicks
// never overwrite each other.
import {
  database,
  transaction,
  type Application as AppRow,
  type ApplicationEvent as EventRow,
  type ApplicationStatus as DbStatus,
  type ApplyStatus,
  type Db,
  type EmailDetection as DetRow,
  type Tx,
} from "@offerloop/database";
import type { Confidence, EmailKind } from "@/lib/email-classifier";
import {
  addWorkflowJobs,
  applyDetections,
  emptyTracker,
  MAX_PROCESSED,
  recordAgentResult,
  type AgentApplyResult,
  type InboxDetection,
  type ScanSummary,
  type Suggestion,
  type TrackerCard,
  type TrackerEvent,
  type TrackerOp,
  type TrackerState,
} from "@/lib/tracker-core";
import { STATUS_ORDER, type ApplicationStatus } from "@/lib/types";
import { getSettings, setTrackerFlags } from "./settings";

/* ── Rows ⇄ the Tracker ───────────────────────────────── */

const iso = (d: Date) => d.toISOString();

const eventFromRow = (r: EventRow): TrackerEvent => ({
  id: r.id,
  at: iso(r.at),
  text: r.text,
  source: r.source,
  ...(r.fromStatus ? { from: r.fromStatus } : {}),
  ...(r.toStatus ? { to: r.toStatus } : {}),
  ...(r.evidence !== null ? { evidence: r.evidence } : {}),
  ...(r.messageId !== null ? { messageId: r.messageId } : {}),
  ...(r.undone ? { undone: true } : {}),
});

const cardFromRow = (r: AppRow, events: TrackerEvent[]): TrackerCard => ({
  id: r.id,
  title: r.title,
  company: r.company,
  ...(r.companySlug !== null ? { companySlug: r.companySlug } : {}),
  ...(r.jobId !== null ? { jobId: r.jobId } : {}),
  ...(r.url !== null ? { url: r.url } : {}),
  ...(r.source !== null ? { source: r.source } : {}),
  status: r.status,
  createdAt: iso(r.createdAt),
  updatedAt: iso(r.updatedAt),
  ...(r.matchScore !== null ? { matchScore: r.matchScore } : {}),
  ...(r.resumeVersion !== null ? { resumeVersion: r.resumeVersion } : {}),
  ...(r.practiceScore !== null ? { practiceScore: r.practiceScore } : {}),
  ...(r.nextStep !== null ? { nextStep: r.nextStep } : {}),
  ...(r.notes !== null ? { notes: r.notes } : {}),
  ...(r.sample ? { sample: true } : {}),
  events,
});

const suggestionFromRow = (r: DetRow): Suggestion => ({
  detection: {
    messageId: r.messageId,
    date: r.sentAt ?? "",
    from: r.sender ?? "",
    subject: r.subject ?? "",
    kind: (r.kind ?? "applied") as EmailKind,
    confidence: (r.confidence ?? "low") as Confidence,
    evidence: r.evidence ?? "",
  },
  ...(r.cardId !== null ? { cardId: r.cardId } : {}),
  reason: r.reason === "low-confidence" ? "low-confidence" : "no-match",
});

const cardColumns = (c: TrackerCard) => ({
  title: c.title,
  company: c.company,
  companySlug: c.companySlug ?? null,
  jobId: c.jobId ?? null,
  url: c.url ?? null,
  source: c.source ?? null,
  status: c.status as DbStatus,
  matchScore: c.matchScore ?? null,
  resumeVersion: c.resumeVersion ?? null,
  practiceScore: c.practiceScore ?? null,
  nextStep: c.nextStep ?? null,
  notes: c.notes ?? null,
  sample: c.sample === true,
  createdAt: new Date(c.createdAt),
  updatedAt: new Date(c.updatedAt),
});

const eventColumns = (e: TrackerEvent) => ({
  at: new Date(e.at),
  text: e.text,
  source: e.source,
  fromStatus: (e.from ?? null) as DbStatus | null,
  toStatus: (e.to ?? null) as DbStatus | null,
  evidence: e.evidence ?? null,
  messageId: e.messageId ?? null,
  undone: e.undone === true,
});

interface Loaded {
  state: TrackerState;
  /** Each card's board position (higher = newer). */
  positions: Map<string, number>;
}

async function load(db: Db, uid: string): Promise<Loaded> {
  const [apps, events, suggested, processed, settings] = await Promise.all([
    db.application.findMany({ where: { userId: uid }, orderBy: [{ position: "desc" }] }),
    db.applicationEvent.findMany({ where: { userId: uid }, orderBy: { seq: "asc" } }),
    db.emailDetection.findMany({ where: { userId: uid, state: "suggested" }, orderBy: { seq: "asc" } }),
    db.emailDetection.findMany({ where: { userId: uid }, orderBy: { seq: "desc" }, take: MAX_PROCESSED, select: { messageId: true } }),
    getSettings(uid, db),
  ]);
  const byCard = new Map<string, TrackerEvent[]>();
  for (const e of events) {
    const list = byCard.get(e.applicationId) ?? [];
    list.push(eventFromRow(e));
    byCard.set(e.applicationId, list);
  }
  return {
    state: {
      cards: apps.map((a) => cardFromRow(a, byCard.get(a.id) ?? [])),
      processedEmails: processed.map((p) => p.messageId).reverse(),
      suggestions: suggested.map(suggestionFromRow),
      ...(settings.gmailLastScanAt ? { lastScanAt: settings.gmailLastScanAt } : {}),
      ...(settings.trackerSeeded ? { seeded: true } : {}),
    },
    positions: new Map(apps.map((a) => [a.id, a.position])),
  };
}

/** Write what changed between `before` and `after` (both the whole Tracker). */
async function write(tx: Tx, uid: string, { state: before, positions }: Loaded, after: TrackerState) {
  const old = new Map(before.cards.map((c) => [c.id, c]));
  const kept = new Set(after.cards.map((c) => c.id));

  // Cards removed (their timelines go with them: ON DELETE CASCADE).
  const removed = before.cards.filter((c) => !kept.has(c.id)).map((c) => c.id);
  if (removed.length) await tx.application.deleteMany({ where: { userId: uid, id: { in: removed } } });

  // New cards (they're added at the top: the newest gets the highest position).
  let top = Math.max(0, ...positions.values());
  const added = [...after.cards].reverse().filter((c) => !old.has(c.id));
  if (added.length) {
    await tx.application.createMany({ data: added.map((c) => ({ userId: uid, id: c.id, ...cardColumns(c), position: ++top })) });
  }

  // Changed cards and timelines.
  const newEvents: Array<{ cardId: string; event: TrackerEvent }> = [];
  for (const card of after.cards) {
    const was = old.get(card.id);
    if (was) {
      const { events: _a, ...now } = card;
      const { events: _b, ...then } = was;
      if (JSON.stringify(cardColumns(now as TrackerCard)) !== JSON.stringify(cardColumns(then as TrackerCard))) {
        await tx.application.update({ where: { userId_id: { userId: uid, id: card.id } }, data: cardColumns(card) });
      }
    }
    const oldEvents = new Map((was?.events ?? []).map((e) => [e.id, e]));
    for (const event of card.events) {
      const prior = oldEvents.get(event.id);
      if (!prior) newEvents.push({ cardId: card.id, event });
      else if (JSON.stringify(eventColumns(prior)) !== JSON.stringify(eventColumns(event))) {
        await tx.applicationEvent.update({ where: { userId_id: { userId: uid, id: event.id } }, data: eventColumns(event) });
      }
    }
  }
  // In timeline order, in one INSERT (seq follows the order of its rows).
  if (newEvents.length) {
    await tx.applicationEvent.createMany({ data: newEvents.map(({ cardId, event }) => ({ userId: uid, id: event.id, applicationId: cardId, ...eventColumns(event) })) });
  }

  // Emails looked at, and suggestions.
  const seen = new Set([...before.processedEmails, ...before.suggestions.map((s) => s.detection.messageId)]);
  const suggestedNow = new Map(after.suggestions.map((s) => [s.detection.messageId, s]));
  const at = new Date();
  const fresh = [...new Set([...after.processedEmails, ...suggestedNow.keys()])].filter((id) => !seen.has(id));
  if (fresh.length) {
    await tx.emailDetection.createMany({
      data: fresh.map((messageId) => {
        const s = suggestedNow.get(messageId);
        return s
          ? {
              userId: uid,
              messageId,
              state: "suggested" as const,
              kind: s.detection.kind,
              confidence: s.detection.confidence,
              sender: s.detection.from,
              subject: s.detection.subject,
              sentAt: s.detection.date,
              evidence: s.detection.evidence,
              cardId: s.cardId ?? null,
              reason: s.reason,
              checkedAt: at,
            }
          : { userId: uid, messageId, state: "checked" as const, checkedAt: at };
      }),
      skipDuplicates: true,
    });
  }
  const settled = before.suggestions.map((s) => s.detection.messageId).filter((id) => !suggestedNow.has(id));
  if (settled.length) await tx.emailDetection.updateMany({ where: { userId: uid, messageId: { in: settled } }, data: { state: "dismissed" } });
  // Keep the newest emails looked at (and every suggestion still waiting).
  if (fresh.length) {
    await tx.$executeRaw`
      DELETE FROM platform.email_detections WHERE user_id = ${uid} AND state <> 'suggested' AND seq IN (
        SELECT seq FROM platform.email_detections WHERE user_id = ${uid} ORDER BY seq DESC OFFSET ${MAX_PROCESSED}
      )`;
  }

  if (after.lastScanAt !== before.lastScanAt || Boolean(after.seeded) !== Boolean(before.seeded)) {
    await setTrackerFlags(uid, { gmailLastScanAt: after.lastScanAt, trackerSeeded: Boolean(after.seeded) }, tx);
  }
}

/* ── Reading and changing ─────────────────────────────── */

/** One person's Tracker changes run one at a time, across server processes. */
const lockUser = (tx: Tx, uid: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('tracker:' || ${uid}))`;

/** Someone's Tracker, and whether it has never been started (no cards, never seeded). */
export async function getTracker(uid: string): Promise<{ state: TrackerState; fresh: boolean }> {
  const { state } = await load(database(), uid);
  return { state, fresh: !state.seeded && state.cards.length === 0 };
}

/**
 * Change someone's Tracker: `change` gets it (a copy) and returns the new one, plus anything
 * else to hand back. Pass `tx` to make it part of a larger transaction.
 */
export async function changeTracker<T = undefined>(
  uid: string,
  change: (state: TrackerState) => { state: TrackerState; result?: T } | Promise<{ state: TrackerState; result?: T }>,
  tx?: Tx,
): Promise<{ state: TrackerState; result?: T }> {
  const work = async (t: Tx) => {
    await lockUser(t, uid);
    const loaded = await load(t, uid);
    const out = await change(structuredClone(loaded.state));
    await write(t, uid, loaded, out.state);
    return out;
  };
  return tx ? work(tx) : transaction(work);
}

/**
 * Start a Tracker that has never been started: with `start` (this browser's copy from before
 * the Tracker lived in the account, or old data being copied in), or else the sample cards.
 * Does nothing to a Tracker already started. Returns the Tracker and whether it started it.
 */
export async function startTracker(uid: string, start: TrackerState | null, samples: () => TrackerState): Promise<{ state: TrackerState; started: boolean }> {
  const out = await changeTracker<boolean>(uid, (state) => {
    if (state.seeded || state.cards.length) return { state, result: false };
    return { state: { ...(start ?? samples()), seeded: true }, result: true };
  });
  return { state: out.state, started: out.result === true };
}

/** Put a workflow run's jobs on the Tracker (as Saved cards; ones already there by link are skipped). */
export async function addRunJobs(
  uid: string,
  jobs: Array<{ title: string; company: string; url: string; source?: string; score?: number }>,
  workflowName: string,
  tx?: Tx,
): Promise<number> {
  const out = await changeTracker<number>(
    uid,
    (state) => {
      const { state: next, added } = addWorkflowJobs(state, jobs, workflowName);
      return { state: next, result: added };
    },
    tx,
  );
  return out.result ?? 0;
}

const FINISHED: ApplyStatus[] = ["applied", "already_applied", "needs_input", "skipped", "failed"];

/**
 * Put the job agent's results on the Tracker, and mark them done there — both in one
 * transaction, so a result is never added twice or lost. Only finished, not yet synced items.
 */
export async function syncAgentResults(uid: string, itemIds?: string[]): Promise<number> {
  return transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('apply_queue:' || ${uid}))`;
    const rows = await tx.applyQueueItem.findMany({
      where: { userId: uid, ...(itemIds ? { id: { in: itemIds } } : {}), status: { in: FINISHED }, OR: [{ trackerSynced: null }, { trackerSynced: false }] },
      orderBy: { seq: "asc" },
    });
    if (!rows.length) return 0;
    await changeTracker(
      uid,
      (state) => ({
        state: rows.reduce(
          (s, r) =>
            recordAgentResult(s, { title: r.title, company: r.company, url: r.url, status: r.status as AgentApplyResult["status"], message: r.message ?? undefined, workflowName: r.workflowName }),
          state,
        ),
      }),
      tx,
    );
    await tx.applyQueueItem.updateMany({ where: { userId: uid, id: { in: rows.map((r) => r.id) } }, data: { trackerSynced: true } });
    return rows.length;
  });
}

/** Apply a Gmail scan's findings. Returns the Tracker and what the scan did. */
export async function applyScan(uid: string, detections: InboxDetection[], checkedIds: string[]): Promise<{ state: TrackerState; summary: ScanSummary }> {
  const out = await changeTracker<ScanSummary>(uid, (state) => {
    const { state: next, summary } = applyDetections(state, detections, checkedIds);
    return { state: next, result: summary };
  });
  return { state: out.state, summary: out.result ?? { moved: 0, suggested: 0, logged: 0 } };
}

/** Emails a scan has already looked at (so they aren't fetched again). */
export async function processedEmailIds(uid: string): Promise<string[]> {
  const rows = await database().emailDetection.findMany({ where: { userId: uid }, select: { messageId: true } });
  return rows.map((r) => r.messageId);
}

/* ── Checking what the browser sends ──────────────────── */

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const STATUSES = new Set<string>(STATUS_ORDER);
const SOURCES = new Set(["you", "email", "workflow", "sample"]);
const EMAIL_KINDS = new Set<string>(["applied", "in_review", "assessment", "interview", "offer", "rejected"] satisfies EmailKind[]);
const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : undefined);
const reqText = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.min(1000, Math.max(0, v)) : undefined);
const when = (v: unknown, fallback: string) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : fallback);
const status = (v: unknown): ApplicationStatus | null => (typeof v === "string" && STATUSES.has(v) ? (v as ApplicationStatus) : null);
const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** A change the person made, checked field by field; null if it isn't one. */
export function parseOp(raw: unknown): TrackerOp | null {
  const o = (raw ?? {}) as Record<string, unknown>;
  const id = (v: unknown) => (typeof v === "string" && ID.test(v) ? v : null);
  const msg = (v: unknown) => (typeof v === "string" && v.length > 0 && v.length <= 200 ? v : null);
  switch (o.op) {
    case "add": {
      const c = (o.card ?? {}) as Record<string, unknown>;
      const cardId = id(c.id);
      const title = reqText(c.title, 200);
      const company = reqText(c.company, 120);
      const s = status(c.status);
      if (!cardId || !title || !company || !s) return null;
      return { op: "add", card: defined({ id: cardId, title, company, status: s, url: text(c.url, 2000), jobId: text(c.jobId, 120), source: text(c.source, 40), matchScore: num(c.matchScore) }) };
    }
    case "move": {
      const cardId = id(o.cardId);
      const to = status(o.to);
      return cardId && to ? { op: "move", cardId, to } : null;
    }
    case "notes": {
      const cardId = id(o.cardId);
      return cardId && typeof o.notes === "string" ? { op: "notes", cardId, notes: o.notes.slice(0, 10_000) } : null;
    }
    case "remove":
      return id(o.cardId) ? { op: "remove", cardId: o.cardId as string } : null;
    case "clear-samples":
      return { op: "clear-samples" };
    case "undo":
      return id(o.cardId) && id(o.eventId) ? { op: "undo", cardId: o.cardId as string, eventId: o.eventId as string } : null;
    case "accept":
      return msg(o.messageId) && id(o.cardId) ? { op: "accept", messageId: o.messageId as string, cardId: o.cardId as string } : null;
    case "dismiss":
      return msg(o.messageId) ? { op: "dismiss", messageId: o.messageId as string } : null;
    default:
      return null;
  }
}

/**
 * A whole Tracker as a browser (or an old saved document) had it, made safe to save: unusable
 * cards and lines dropped, ids made unique, text cut to size. Returns it and what was dropped.
 */
export function cleanTracker(raw: unknown): { state: TrackerState; dropped: number } {
  const r = (raw ?? {}) as Record<string, unknown>;
  const now = new Date().toISOString();
  let dropped = 0;
  const cardIds = new Set<string>();
  const eventIds = new Set<string>();
  const unique = (wanted: unknown, used: Set<string>) => {
    let id = typeof wanted === "string" && ID.test(wanted) ? wanted : `x${used.size}`;
    while (used.has(id)) id = `${id.slice(0, 56)}-${used.size}`;
    used.add(id);
    return id;
  };
  const cards: TrackerCard[] = [];
  for (const item of Array.isArray(r.cards) ? r.cards.slice(0, 2000) : []) {
    const c = (item ?? {}) as Record<string, unknown>;
    const title = reqText(c.title, 200);
    const company = reqText(c.company, 120);
    const s = status(c.status);
    if (!title || !company || !s) {
      dropped++;
      continue;
    }
    const createdAt = when(c.createdAt, now);
    const events: TrackerEvent[] = [];
    for (const ev of Array.isArray(c.events) ? c.events.slice(0, 500) : []) {
      const e = (ev ?? {}) as Record<string, unknown>;
      const line = reqText(e.text, 1000);
      if (!line || !SOURCES.has(e.source as string)) {
        dropped++;
        continue;
      }
      events.push(
        defined({
          id: unique(e.id, eventIds),
          at: when(e.at, createdAt),
          text: line,
          source: e.source as TrackerEvent["source"],
          from: status(e.from) ?? undefined,
          to: status(e.to) ?? undefined,
          evidence: text(e.evidence, 1000),
          messageId: text(e.messageId, 200),
          undone: e.undone === true ? true : undefined,
        }),
      );
    }
    cards.push(
      defined({
        id: unique(c.id, cardIds),
        title,
        company,
        companySlug: text(c.companySlug, 120),
        jobId: text(c.jobId, 120),
        url: text(c.url, 2000),
        source: text(c.source, 40),
        status: s,
        createdAt,
        updatedAt: when(c.updatedAt, createdAt),
        matchScore: num(c.matchScore),
        resumeVersion: text(c.resumeVersion, 200),
        practiceScore: num(c.practiceScore),
        nextStep: text(c.nextStep, 300),
        notes: text(c.notes, 10_000),
        sample: c.sample === true ? true : undefined,
        events,
      }),
    );
  }
  const processed = new Set<string>();
  for (const id of Array.isArray(r.processedEmails) ? r.processedEmails : []) if (typeof id === "string" && id && id.length <= 200) processed.add(id);
  const suggestions: Suggestion[] = [];
  const suggestedIds = new Set<string>();
  for (const item of Array.isArray(r.suggestions) ? r.suggestions.slice(0, 500) : []) {
    const s = (item ?? {}) as Record<string, unknown>;
    const d = (s.detection ?? {}) as Record<string, unknown>;
    const messageId = text(d.messageId, 200);
    if (!messageId || suggestedIds.has(messageId) || !EMAIL_KINDS.has(d.kind as string)) {
      dropped++;
      continue;
    }
    suggestedIds.add(messageId);
    suggestions.push({
      detection: {
        messageId,
        date: text(d.date, 100) ?? "",
        from: text(d.from, 300) ?? "",
        subject: text(d.subject, 500) ?? "",
        kind: d.kind as EmailKind,
        confidence: d.confidence === "high" ? "high" : "low",
        evidence: text(d.evidence, 1000) ?? "",
      },
      ...(typeof s.cardId === "string" && cardIds.has(s.cardId) ? { cardId: s.cardId } : {}),
      reason: s.reason === "low-confidence" ? "low-confidence" : "no-match",
    });
  }
  return {
    state: {
      ...emptyTracker(),
      cards,
      processedEmails: [...processed].slice(-MAX_PROCESSED),
      suggestions,
      ...(typeof r.lastScanAt === "string" && !Number.isNaN(Date.parse(r.lastScanAt)) ? { lastScanAt: new Date(r.lastScanAt).toISOString() } : {}),
      seeded: true,
    },
    dropped,
  };
}

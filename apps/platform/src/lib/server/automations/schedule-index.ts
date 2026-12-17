// Server only. A small index of when each workflow runs next, so the scheduler can find due
// workflows without reading every person's automations document every 30 seconds.
//
// The document (users/<uid>/automations) stays the source of truth. This index is a summary
// kept in step with it: every document save re-syncs that person's rows (store.ts), and the
// scheduler rebuilds the whole index at startup and every few hours (scheduler.ts).
//
// Postgres (DATABASE_URL set): a real table next to offerloop_kv. Files: one small JSON
// document (index/schedules) beside the others. Both follow the same rules:
//
//   • Claims are leases. A claim marks a slot as being started, with a token and a time.
//     Only `settle` (after the run exists in the document) records the slot as done. If the
//     server dies in between, the lease runs out (CLAIM_TTL_MS) and the slot is claimed again,
//     so a slot is never lost. Starting is idempotent (the document says whether this slot's
//     run already exists), so a second claim never starts a second run.
//   • Syncs never undo a claim: they never touch the claim columns, never move
//     last_scheduled_for backwards, ignore snapshots older than the row's, and leave
//     next_run_at alone while a claim is live (settle recomputes it from the latest row).
import { nextOccurrence, isValidTimeZone, type Schedule } from "@/lib/schedule";
import type { Workflow, WorkflowRun } from "@/lib/workflow-defs";
import { openStorage, sqlClient } from "@offerloop/storage";
import path from "node:path";

export const DEFAULT_TIME_ZONE = "Asia/Kolkata";
/** How long a claim holds before another tick may take the slot over (the holder must have died). */
export const CLAIM_TTL_MS = 5 * 60_000;

export const timeZoneOf = (wf: Pick<Workflow, "timezone">) => (isValidTimeZone(wf.timezone) ? wf.timezone : DEFAULT_TIME_ZONE);

/** One workflow's schedule, as the scheduler needs it. Times are epoch ms. */
export interface ScheduleRow {
  userId: string;
  workflowId: string;
  /** False when the workflow is off, manual, or has no steps: never due. */
  enabled: boolean;
  trigger: Schedule | { kind: "manual" };
  timezone: string;
  /** workflow.updatedAt: slots at or before it don't run ("saving a 09:00 workflow at 10:00 waits until tomorrow"). */
  savedAt: number;
  lastScheduledFor: number | null;
  /** First slot after max(savedAt, lastScheduledFor); null when not scheduled. */
  nextRunAt: number | null;
  /** When the step of a "running" run of this workflow started: a hint for stuck-run recovery. */
  runningSince: number | null;
}

/** A row the scheduler found due, with how many times its current slot was claimed. */
export interface DueRow extends ScheduleRow {
  claimAttempts: number;
  claimedSlot: number | null;
}

export interface Claim {
  userId: string;
  workflowId: string;
  slot: number;
  token: string;
  /** How many times this slot has been claimed, this one included. */
  attempts: number;
}

export interface ScheduleIndex {
  readonly kind: "postgres" | "files";
  /** Replace one person's rows with those from a document snapshot taken at `snapshotAt`. */
  sync(userId: string, rows: ScheduleRow[], snapshotAt: number): Promise<void>;
  /** Drop the rows of everyone not in `userIds` (people who left). */
  keepOnly(userIds: string[]): Promise<void>;
  /** Rows due at `now` that aren't held by a live claim, earliest first. */
  due(now: number, limit: number): Promise<DueRow[]>;
  /** People with a run whose step started before `cutoff` (maybe cut off by a restart). */
  stuckUsers(cutoff: number): Promise<string[]>;
  /** Take the slot, unless a live claim holds it or it's already done. Null when not taken. */
  claim(userId: string, workflowId: string, slot: number, now: number): Promise<Claim | null>;
  /**
   * Record `slot` as done and recompute next_run_at from the row's latest settings. With a
   * claim, only if that claim still holds the row (a takeover means someone else settles it).
   */
  settle(userId: string, workflowId: string, slot: number | null, claim?: Claim, now?: number): Promise<void>;
  /** Every row (tests, diagnostics). */
  all(): Promise<DueRow[]>;
}

/* ── From a document to rows ───────────────────────────── */

const ms = (iso: string | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : null;
};

/** The first scheduled instant after everything already handled (saving, the last claimed slot). */
export function nextRunFor(row: Pick<ScheduleRow, "enabled" | "trigger" | "timezone" | "savedAt" | "lastScheduledFor">): number | null {
  if (!row.enabled || row.trigger.kind === "manual") return null;
  const after = Math.max(row.savedAt, row.lastScheduledFor ?? -Infinity);
  return nextOccurrence(row.trigger, after, row.timezone);
}

/** One person's schedule rows, worked out from their automations document. */
export function rowsFor(userId: string, data: { workflows: Workflow[]; runs: WorkflowRun[] }): ScheduleRow[] {
  return data.workflows.map((wf) => {
    const enabled = wf.enabled && wf.trigger.kind !== "manual" && wf.steps.length > 0;
    const running = data.runs
      .filter((r) => r.workflowId === wf.id && r.status === "running")
      .map((r) => ms(r.steps[r.cursor]?.startedAt) ?? ms(r.startedAt))
      .filter((t): t is number => t !== null);
    const row = {
      userId,
      workflowId: wf.id,
      enabled,
      trigger: wf.trigger as ScheduleRow["trigger"],
      timezone: timeZoneOf(wf),
      savedAt: ms(wf.updatedAt) ?? 0,
      lastScheduledFor: ms(wf.lastScheduledFor),
    };
    return { ...row, nextRunAt: nextRunFor(row), runningSince: running.length ? Math.min(...running) : null };
  });
}

const newToken = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const maxOf = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b));

/* ── Files ─────────────────────────────────────────────── */

interface StoredRow extends ScheduleRow {
  syncedAt: number;
  claimToken: string | null;
  claimedAt: number | null;
  claimedSlot: number | null;
  claimAttempts: number;
}

const liveClaim = (r: StoredRow, now: number) => r.claimToken !== null && r.claimedAt !== null && r.claimedAt > now - CLAIM_TTL_MS;
const publicRow = (r: StoredRow): DueRow => ({
  userId: r.userId,
  workflowId: r.workflowId,
  enabled: r.enabled,
  trigger: r.trigger,
  timezone: r.timezone,
  savedAt: r.savedAt,
  lastScheduledFor: r.lastScheduledFor,
  nextRunAt: r.nextRunAt,
  runningSince: r.runningSince,
  claimAttempts: r.claimAttempts,
  claimedSlot: r.claimedSlot,
});

/** The same rules as the Postgres table, over one JSON document. One process, so one queue. */
export function fileScheduleIndex(fileRoot: string): ScheduleIndex {
  const storage = openStorage({ fileRoot, namespace: "platform" });
  const KEY = "index/schedules";
  let chain: Promise<unknown> = Promise.resolve();
  const key = (u: string, w: string) => `${u}\u0000${w}`;

  // Read-modify-write, one at a time. The file is small: a few rows per person.
  function locked<T>(work: (rows: Map<string, StoredRow>) => T, write: boolean): Promise<T> {
    const run = chain.then(async () => {
      const saved = (await storage.get<{ rows: StoredRow[] }>(KEY))?.rows ?? [];
      const rows = new Map(saved.map((r) => [key(r.userId, r.workflowId), r]));
      const result = work(rows);
      if (write) await storage.set(KEY, { rows: [...rows.values()] });
      return result;
    });
    chain = run.catch(() => undefined);
    return run;
  }

  return {
    kind: "files",
    sync: (userId, incoming, snapshotAt) =>
      locked((rows) => {
        const now = Date.now();
        const ids = new Set(incoming.map((r) => r.workflowId));
        for (const [k, r] of rows) {
          // Only a newer snapshot may drop a row (a stale one doesn't know about new workflows).
          if (r.userId === userId && !ids.has(r.workflowId) && r.syncedAt <= snapshotAt) rows.delete(k);
        }
        for (const row of incoming) {
          const k = key(userId, row.workflowId);
          const old = rows.get(k);
          if (!old) {
            rows.set(k, { ...row, syncedAt: snapshotAt, claimToken: null, claimedAt: null, claimedSlot: null, claimAttempts: 0 });
            continue;
          }
          const lastScheduledFor = maxOf(old.lastScheduledFor, row.lastScheduledFor);
          if (snapshotAt < old.syncedAt) {
            old.lastScheduledFor = lastScheduledFor; // never backwards; nothing else from a stale snapshot
            continue;
          }
          Object.assign(old, {
            enabled: row.enabled,
            trigger: row.trigger,
            timezone: row.timezone,
            savedAt: row.savedAt,
            runningSince: row.runningSince,
            lastScheduledFor,
            syncedAt: snapshotAt,
          });
          // A live claim owns next_run_at; settle recomputes it from these settings.
          if (!liveClaim(old, now)) old.nextRunAt = row.nextRunAt;
        }
      }, true),
    keepOnly: (userIds) =>
      locked((rows) => {
        const keep = new Set(userIds);
        for (const [k, r] of rows) if (!keep.has(r.userId)) rows.delete(k);
      }, true),
    due: (now, limit) =>
      locked(
        (rows) =>
          [...rows.values()]
            .filter((r) => r.enabled && r.nextRunAt !== null && r.nextRunAt <= now && !liveClaim(r, now))
            .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0))
            .slice(0, limit)
            .map(publicRow),
        false,
      ),
    stuckUsers: (cutoff) =>
      locked((rows) => [...new Set([...rows.values()].filter((r) => r.runningSince !== null && r.runningSince < cutoff).map((r) => r.userId))], false),
    claim: (userId, workflowId, slot, now) =>
      locked((rows) => {
        const r = rows.get(key(userId, workflowId));
        if (!r || liveClaim(r, now)) return null;
        if (r.lastScheduledFor !== null && r.lastScheduledFor >= slot) return null;
        r.claimAttempts = r.claimedSlot === slot ? r.claimAttempts + 1 : 1;
        r.claimToken = newToken();
        r.claimedAt = now;
        r.claimedSlot = slot;
        return { userId, workflowId, slot, token: r.claimToken, attempts: r.claimAttempts };
      }, true),
    settle: (userId, workflowId, slot, claim, now = Date.now()) =>
      locked((rows) => {
        const r = rows.get(key(userId, workflowId));
        if (!r) return;
        if (claim && r.claimToken !== claim.token) return; // taken over: the new holder settles
        r.lastScheduledFor = maxOf(r.lastScheduledFor, slot);
        if (!claim && liveClaim(r, now)) return; // someone holds it: leave next_run_at to them
        // Our own claim, or one whose holder died: clear it.
        r.claimToken = null;
        r.claimedAt = null;
        r.claimedSlot = null;
        r.claimAttempts = 0;
        r.nextRunAt = nextRunFor(r);
      }, true),
    all: () => locked((rows) => [...rows.values()].map(publicRow), false),
  };
}

/* ── Postgres ──────────────────────────────────────────── */

type Sql = NonNullable<Awaited<ReturnType<typeof sqlClient>>>;

interface DbRow {
  user_id: string;
  workflow_id: string;
  enabled: boolean;
  trigger: ScheduleRow["trigger"];
  timezone: string;
  saved_at: Date;
  last_scheduled_for: Date | null;
  next_run_at: Date | null;
  running_since: Date | null;
  claim_attempts: number;
  claimed_slot: Date | null;
}

const t = (d: Date | null) => (d ? d.getTime() : null);
const d = (ms: number | null) => (ms === null ? null : new Date(ms));
const fromDb = (r: DbRow): DueRow => ({
  userId: r.user_id,
  workflowId: r.workflow_id,
  enabled: r.enabled,
  trigger: r.trigger,
  timezone: r.timezone,
  savedAt: r.saved_at.getTime(),
  lastScheduledFor: t(r.last_scheduled_for),
  nextRunAt: t(r.next_run_at),
  runningSince: t(r.running_since),
  claimAttempts: r.claim_attempts,
  claimedSlot: t(r.claimed_slot),
});

const COLUMNS = "user_id, workflow_id, enabled, trigger, timezone, saved_at, last_scheduled_for, next_run_at, running_since, claim_attempts, claimed_slot";

export function postgresScheduleIndex(getSql: () => Promise<Sql>): ScheduleIndex {
  let ready: Promise<Sql> | null = null;
  const db = () =>
    (ready ??= (async () => {
      const sql = await getSql();
      await sql`
        create table if not exists workflow_schedules (
          user_id            text        not null,
          workflow_id        text        not null,
          enabled            boolean     not null,
          trigger            jsonb       not null,
          timezone           text        not null,
          saved_at           timestamptz not null,
          last_scheduled_for timestamptz,
          next_run_at        timestamptz,
          running_since      timestamptz,
          synced_at          timestamptz not null,
          claim_token        text,
          claimed_at         timestamptz,
          claimed_slot       timestamptz,
          claim_attempts     integer     not null default 0,
          updated_at         timestamptz not null default now(),
          primary key (user_id, workflow_id)
        )`;
      await sql`create index if not exists workflow_schedules_due on workflow_schedules (next_run_at) where enabled and next_run_at is not null`;
      await sql`create index if not exists workflow_schedules_running on workflow_schedules (running_since) where running_since is not null`;
      return sql;
    })().catch((err) => {
      ready = null; // try again next time instead of failing forever
      throw err;
    }));
  const ttl = `${CLAIM_TTL_MS} milliseconds`;

  return {
    kind: "postgres",
    async sync(userId, rows, snapshotAt) {
      const sql = await db();
      const at = new Date(snapshotAt);
      await sql.begin(async (tx) => {
        for (const r of rows) {
          await tx`
            insert into workflow_schedules as ws
              (user_id, workflow_id, enabled, trigger, timezone, saved_at, last_scheduled_for, next_run_at, running_since, synced_at)
            values (${userId}, ${r.workflowId}, ${r.enabled}, ${tx.json(r.trigger as never)}, ${r.timezone}, ${new Date(r.savedAt)},
                    ${d(r.lastScheduledFor)}, ${d(r.nextRunAt)}, ${d(r.runningSince)}, ${at})
            on conflict (user_id, workflow_id) do update set
              -- never backwards, whatever the snapshot
              last_scheduled_for = greatest(ws.last_scheduled_for, excluded.last_scheduled_for),
              -- the rest only from a snapshot at least as new as the row's
              enabled       = case when excluded.synced_at >= ws.synced_at then excluded.enabled       else ws.enabled end,
              trigger       = case when excluded.synced_at >= ws.synced_at then excluded.trigger       else ws.trigger end,
              timezone      = case when excluded.synced_at >= ws.synced_at then excluded.timezone      else ws.timezone end,
              saved_at      = case when excluded.synced_at >= ws.synced_at then excluded.saved_at      else ws.saved_at end,
              running_since = case when excluded.synced_at >= ws.synced_at then excluded.running_since else ws.running_since end,
              -- a live claim owns next_run_at; settle recomputes it from the latest settings
              next_run_at   = case when excluded.synced_at >= ws.synced_at
                                    and not (ws.claim_token is not null and ws.claimed_at > now() - ${ttl}::interval)
                                   then excluded.next_run_at else ws.next_run_at end,
              synced_at     = greatest(ws.synced_at, excluded.synced_at),
              updated_at    = now()`;
        }
        // Only a newer snapshot may drop a row (a stale one doesn't know about new workflows).
        await tx`
          delete from workflow_schedules
          where user_id = ${userId} and not (workflow_id = any(${rows.map((r) => r.workflowId)}::text[])) and synced_at <= ${at}`;
      });
    },
    async keepOnly(userIds) {
      const sql = await db();
      await sql`delete from workflow_schedules where not (user_id = any(${userIds}::text[]))`;
    },
    async due(now, limit) {
      const sql = await db();
      const at = new Date(now);
      const rows = await sql<DbRow[]>`
        select ${sql.unsafe(COLUMNS)} from workflow_schedules
        where enabled and next_run_at is not null and next_run_at <= ${at}
          and (claim_token is null or claimed_at <= ${at}::timestamptz - ${ttl}::interval)
        order by next_run_at
        limit ${limit}`;
      return rows.map(fromDb);
    },
    async stuckUsers(cutoff) {
      const sql = await db();
      const rows = await sql<{ user_id: string }[]>`
        select distinct user_id from workflow_schedules where running_since is not null and running_since < ${new Date(cutoff)}`;
      return rows.map((r) => r.user_id);
    },
    async claim(userId, workflowId, slot, now) {
      const sql = await db();
      const token = newToken();
      const at = new Date(now);
      const s = new Date(slot);
      // One statement: the row lock makes the check-and-take atomic across servers.
      const rows = await sql<{ claim_attempts: number }[]>`
        update workflow_schedules set
          claim_token = ${token}, claimed_at = ${at}, claimed_slot = ${s},
          claim_attempts = case when claimed_slot = ${s} then claim_attempts + 1 else 1 end,
          updated_at = now()
        where user_id = ${userId} and workflow_id = ${workflowId}
          and (claim_token is null or claimed_at <= ${at}::timestamptz - ${ttl}::interval)
          and (last_scheduled_for is null or last_scheduled_for < ${s})
        returning claim_attempts`;
      return rows.length ? { userId, workflowId, slot, token, attempts: rows[0].claim_attempts } : null;
    },
    async settle(userId, workflowId, slot, claim, now = Date.now()) {
      const sql = await db();
      await sql.begin(async (tx) => {
        const [r] = await tx<(DbRow & { claim_token: string | null; claimed_at: Date | null })[]>`
          select ${tx.unsafe(COLUMNS)}, claim_token, claimed_at from workflow_schedules
          where user_id = ${userId} and workflow_id = ${workflowId} for update`;
        if (!r) return;
        if (claim && r.claim_token !== claim.token) return; // taken over: the new holder settles
        const row = fromDb(r);
        const last = maxOf(row.lastScheduledFor, slot);
        const live = r.claim_token !== null && r.claimed_at !== null && r.claimed_at.getTime() > now - CLAIM_TTL_MS;
        if (!claim && live) {
          // Someone holds it: record the slot, leave next_run_at and the claim to them.
          await tx`update workflow_schedules set last_scheduled_for = ${d(last)}, updated_at = now()
                   where user_id = ${userId} and workflow_id = ${workflowId}`;
          return;
        }
        // Our own claim, or one whose holder died: clear it and schedule the next slot.
        await tx`
          update workflow_schedules set last_scheduled_for = ${d(last)}, next_run_at = ${d(nextRunFor({ ...row, lastScheduledFor: last }))},
            claim_token = null, claimed_at = null, claimed_slot = null, claim_attempts = 0, updated_at = now()
          where user_id = ${userId} and workflow_id = ${workflowId}`;
      });
    },
    async all() {
      const sql = await db();
      return (await sql<DbRow[]>`select ${sql.unsafe(COLUMNS)} from workflow_schedules order by user_id, workflow_id`).map(fromDb);
    },
  };
}

/* ── The one in use ────────────────────────────────────── */

const g = globalThis as unknown as { __offerloopScheduleIndex?: ScheduleIndex };

const dataDir = () => process.env.OFFERLOOP_DATA_DIR || process.env.JOBSWITCH_DATA_DIR || path.join(process.cwd(), ".data");

/** Postgres when DATABASE_URL is set, otherwise the file version. Shared by the whole process. */
export function scheduleIndex(): ScheduleIndex {
  return (g.__offerloopScheduleIndex ??= process.env.DATABASE_URL
    ? postgresScheduleIndex(async () => {
        const sql = await sqlClient();
        if (!sql) throw new Error("DATABASE_URL isn't set.");
        return sql;
      })
    : fileScheduleIndex(dataDir()));
}

/** Tests: use another index (or the default again, with undefined). */
export function setScheduleIndex(index: ScheduleIndex | undefined) {
  g.__offerloopScheduleIndex = index;
}

/* ── Keeping it in step with the documents ─────────────── */

const dirty = ((globalThis as unknown as { __offerloopScheduleDirty?: Set<string> }).__offerloopScheduleDirty ??= new Set<string>());

/**
 * After a document save: bring this person's rows up to date. A failure doesn't undo the
 * save; the person is marked dirty and the scheduler syncs them again on its next tick.
 */
export async function syncAfterSave(userId: string, data: { workflows: Workflow[]; runs: WorkflowRun[] }, snapshotAt: number): Promise<void> {
  try {
    await scheduleIndex().sync(userId, rowsFor(userId, data), snapshotAt);
    dirty.delete(userId);
  } catch (err) {
    dirty.add(userId);
    console.error(`[automations] couldn't update the schedule index for ${userId} (will retry):`, err instanceof Error ? err.message : err);
  }
}

/** People whose last sync failed. The scheduler takes them and syncs them again. */
export function takeDirty(): string[] {
  const ids = [...dirty];
  dirty.clear();
  return ids;
}

export function markDirty(userId: string) {
  dirty.add(userId);
}

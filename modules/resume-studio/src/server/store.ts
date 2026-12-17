// Resume Studio's saved data, in the platform database (see shared/database), per person:
//
//   resume_workspaces   the uploaded resume and the master profile (one row)
//   resume_versions     one tailored resume per job description
//   resume_ai_runs      the step log of each tailoring run, and each chat turn (the chat's memory)
//
// A "workspace" is the person's user id: the host pins every request to it (see handler.ts
// pinWorkspace), so it must be a row in the users table.
//
// Still in the key/value store (@offerloop/storage, namespace "redline"):
//   jd_cache/<sha256 of JD>      the shared JD-analysis cache (moves in phase 4)
//   workspaces/<workspace>/...   the data from before these tables, left as it was: read only
//                                by copyOldWorkspace (startup copy, and a browser's old workspace)

import { createHash } from "node:crypto";
import path from "node:path";
import { database, Prisma, type Db, type ResumeVersion as VersionRow } from "@offerloop/database";
import { openStorage } from "@offerloop/storage";
import type { MasterProfile, Resume, ResumeVersion, VersionMeta, Workspace } from "../lib/tailor/types";

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_RUN_LOGS = 30;
const MAX_CHAT_TURNS = 100;
/** Steps the chat's history shows (as before: its newest 300). */
const MAX_CHAT_LOG = 300;

export function dataDir(): string {
  const env = process.env;
  if (env.REDLINE_DATA_DIR || env.RESUME_TAILOR_DATA_DIR) return (env.REDLINE_DATA_DIR || env.RESUME_TAILOR_DATA_DIR)!;
  return path.join(env.OFFERLOOP_DATA_DIR || path.join(process.cwd(), ".data"), "redline");
}

const storage = () => openStorage({ fileRoot: dataDir(), namespace: "redline" });

export const isValidId = (value: string) => ID_RE.test(value ?? "");

/** The person a workspace belongs to. Bad ids are a RangeError (the API answers 400). */
function owner(workspace: string): string {
  const ws = (workspace ?? "").trim();
  if (!ID_RE.test(ws)) throw new RangeError("workspace must be 1–64 letters, digits, '-' or '_'");
  return ws;
}

const json = (value: unknown) => value as Prisma.InputJsonValue;

// ── JD analysis cache (key/value store until phase 4) ────────────────────────

const jdMemoryCache = new Map<string, unknown>();

export function jdHash(jdText: string): string {
  const normalized = jdText.trim().toLowerCase().replace(/\s+/g, " ");
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export async function getCachedJdAnalysis<T>(key: string): Promise<T | null> {
  if (jdMemoryCache.has(key)) return jdMemoryCache.get(key) as T;
  let data: T | null = null;
  try {
    data = await storage().get<T>(`jd_cache/${key}`);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err; // a damaged entry counts as none
  }
  if (data !== null) jdMemoryCache.set(key, data);
  return data;
}

export async function cacheJdAnalysis(key: string, analysis: unknown): Promise<void> {
  jdMemoryCache.set(key, analysis);
  await storage().set(`jd_cache/${key}`, analysis);
}

// ── workspace ─────────────────────────────────────────────────────────────────

export async function saveResumeAndProfile(workspace: string, resume: Resume, master: MasterProfile): Promise<void> {
  const userId = owner(workspace);
  const data = { resume: json(resume), masterProfile: json(master) };
  await database().resumeWorkspace.upsert({ where: { userId }, create: { userId, ...data }, update: data });
}

export async function saveMasterProfile(workspace: string, master: MasterProfile): Promise<void> {
  const userId = owner(workspace);
  await database().resumeWorkspace.upsert({
    where: { userId },
    create: { userId, masterProfile: json(master) },
    update: { masterProfile: json(master) },
  });
}

export async function loadWorkspace(workspace: string): Promise<Workspace> {
  const userId = owner(workspace);
  const [row, versions] = await Promise.all([database().resumeWorkspace.findUnique({ where: { userId } }), listVersions(workspace)]);
  return {
    current_resume: (row?.resume as Resume | null | undefined) ?? null,
    master_profile: (row?.masterProfile as MasterProfile | null | undefined) ?? null,
    versions,
  };
}

// ── versions ──────────────────────────────────────────────────────────────────

/** Fields kept in their own columns; everything else is the `content` JSON. */
const COLUMNS = ["id", "label", "company", "role_title", "created_at", "updated_at", "jd_hash", "origin", "job_url"] as const;
/** A tailoring run's thread id: "<workspace>:tailor:<run id>". */
const TAILOR_THREAD_RE = /^[A-Za-z0-9_-]{1,64}:tailor:([a-f0-9]{8,32})$/;

const text = (v: unknown) => (typeof v === "string" && v ? v : null);
const date = (v: unknown, fallback: Date) => {
  const d = typeof v === "string" ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : fallback;
};

/** A version (as Resume Studio sends it) as a row. Its thread id is kept as the run's id. */
function toRow(userId: string, version: Partial<ResumeVersion>, now = new Date()) {
  const content: Record<string, unknown> = { ...version };
  for (const k of COLUMNS) delete content[k];
  const thread = TAILOR_THREAD_RE.exec(String(version.thread_id ?? ""));
  if (thread) delete content.thread_id;
  const createdAt = date(version.created_at, now);
  return {
    userId,
    id: String(version.id),
    label: typeof version.label === "string" ? version.label : "",
    company: text(version.company),
    roleTitle: text(version.role_title),
    jdHash: text(version.jd_hash),
    origin: text(version.origin),
    jobUrl: text(version.job_url),
    runId: thread?.[1] ?? null,
    content: json(content),
    createdAt,
    updatedAt: date(version.updated_at, createdAt),
  };
}

const iso = (d: Date) => d.toISOString();

function metaFromRow(r: Pick<VersionRow, "id" | "label" | "company" | "roleTitle" | "createdAt" | "updatedAt">): VersionMeta {
  return { id: r.id, label: r.label, company: r.company, role_title: r.roleTitle, created_at: iso(r.createdAt), updated_at: iso(r.updatedAt) } as VersionMeta;
}

function fromRow(r: VersionRow): ResumeVersion {
  const content = (r.content ?? {}) as Record<string, unknown>;
  return {
    ...content,
    ...metaFromRow(r),
    ...(r.jdHash !== null && { jd_hash: r.jdHash }),
    ...(r.origin !== null && { origin: r.origin }),
    ...(r.jobUrl !== null && { job_url: r.jobUrl }),
    ...(r.runId !== null && { thread_id: `${r.userId}:tailor:${r.runId}` }),
  } as ResumeVersion;
}

const versionMeta = (v: Partial<ResumeVersion>): VersionMeta =>
  Object.fromEntries(
    (["id", "label", "company", "role_title", "created_at", "updated_at"] as const).map((k) => [k, v[k] ?? null]),
  ) as unknown as VersionMeta;

/** The list Resume Studio's dropdown shows, newest first: the small columns only. */
export async function listVersions(workspace: string): Promise<VersionMeta[]> {
  const rows = await database().resumeVersion.findMany({
    where: { userId: owner(workspace) },
    select: { id: true, label: true, company: true, roleTitle: true, createdAt: true, updatedAt: true },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
  });
  return rows.map(metaFromRow);
}

export async function saveVersion(workspace: string, version: Partial<ResumeVersion>): Promise<VersionMeta> {
  const userId = owner(workspace);
  const id = String(version.id ?? "");
  if (!ID_RE.test(id)) throw new RangeError("invalid version id");
  const { userId: _u, id: _i, ...data } = toRow(userId, version);
  await database().resumeVersion.upsert({ where: { userId_id: { userId, id } }, create: { userId, id, ...data }, update: data });
  return versionMeta(version);
}

export async function getVersion(workspace: string, versionId: string): Promise<ResumeVersion | null> {
  if (!ID_RE.test(versionId)) return null;
  const row = await database().resumeVersion.findUnique({ where: { userId_id: { userId: owner(workspace), id: versionId } } });
  return row ? fromRow(row) : null;
}

// ── step logs and chat memory ─────────────────────────────────────────────────

/** One step of a tailoring run or chat turn, with the data it produced. */
export interface LogStep {
  step: number;
  node: string;
  created_at: string;
  state: unknown;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

/** A new run id: the time in hex first, so ids sort oldest → newest. */
export function newRunId(at = Date.now()): string {
  return at.toString(16).padStart(12, "0") + Math.floor(Math.random() * 0x10000).toString(16).padStart(4, "0");
}

/** Keep the newest `keep` runs of one kind (ids sort by time). */
async function trimRuns(db: Db, userId: string, kind: "tailor" | "chat", keep: number) {
  await db.$executeRaw`
    DELETE FROM platform.resume_ai_runs
    WHERE user_id = ${userId} AND kind = ${kind}::platform.resume_ai_run_kind AND id < (
      SELECT id FROM platform.resume_ai_runs WHERE user_id = ${userId} AND kind = ${kind}::platform.resume_ai_run_kind
      ORDER BY id DESC OFFSET ${keep - 1} LIMIT 1)`;
}

/** The last `limit` chat messages, oldest first: what the chat remembers. */
export async function loadChatMessages(workspace: string, limit: number): Promise<ChatMessage[]> {
  const turns = await database().resumeAiRun.findMany({
    where: { userId: owner(workspace), kind: "chat" },
    select: { message: true, reply: true },
    orderBy: { id: "desc" },
    take: Math.ceil(limit / 2),
  });
  return turns
    .reverse()
    .flatMap((t): ChatMessage[] => [
      { role: "user", content: t.message ?? "" },
      { role: "assistant", content: t.reply ?? "" },
    ])
    .slice(-limit);
}

/** The chat's step log: its newest steps, oldest first. */
export async function loadChatLog(workspace: string): Promise<LogStep[]> {
  const turns = await database().resumeAiRun.findMany({
    where: { userId: owner(workspace), kind: "chat" },
    select: { steps: true },
    orderBy: { id: "asc" },
  });
  return turns.flatMap((t) => t.steps as unknown as LogStep[]).slice(-MAX_CHAT_LOG);
}

/** Save one chat turn: what was asked, the reply and its steps. The newest 100 turns are kept. */
export async function appendChatTurn(workspace: string, turn: { message: string; reply: string }, steps: LogStep[]): Promise<void> {
  const userId = owner(workspace);
  await database().$transaction(async (tx) => {
    await tx.resumeAiRun.create({ data: { userId, id: newRunId(), kind: "chat", message: turn.message, reply: turn.reply, steps: json(steps) } });
    await trimRuns(tx, userId, "chat", MAX_CHAT_TURNS);
  });
}

export async function saveRunLog(workspace: string, runId: string, steps: LogStep[]): Promise<void> {
  const userId = owner(workspace);
  if (!ID_RE.test(runId)) throw new RangeError("invalid run id");
  await database().$transaction(async (tx) => {
    await tx.resumeAiRun.upsert({
      where: { userId_id: { userId, id: runId } },
      create: { userId, id: runId, kind: "tailor", steps: json(steps) },
      update: { steps: json(steps) },
    });
    await trimRuns(tx, userId, "tailor", MAX_RUN_LOGS);
  });
}

export async function loadRunLog(workspace: string, runId: string): Promise<LogStep[] | null> {
  if (!ID_RE.test(runId)) return null;
  const run = await database().resumeAiRun.findFirst({ where: { userId: owner(workspace), id: runId, kind: "tailor" }, select: { steps: true } });
  return (run?.steps as unknown as LogStep[] | undefined) ?? null;
}

// ── data from before the tables ───────────────────────────────────────────────

export interface WorkspaceCopy {
  resume: boolean;
  masterProfile: boolean;
  versions: number;
  runs: number;
  chatTurns: number;
  /** Saved values that couldn't be read (damaged), left where they are. */
  unreadable: string[];
}

/**
 * Copy a workspace from the key/value store (as Resume Studio kept it before these tables)
 * into a person's rows. Fills only what they don't have yet, so running it again changes
 * nothing; the old keys are left as they are.
 *
 *   - from === to: the startup copy of a person's own workspace;
 *   - a browser's workspace from before accounts (onlyIntoEmpty): copied only while the
 *     person has no resume yet, as before.
 *
 * Returns null when there was nothing to copy (or the person already has a resume, with onlyIntoEmpty).
 */
export async function copyOldWorkspace(from: string, to: string, { onlyIntoEmpty = false } = {}): Promise<WorkspaceCopy | null> {
  const src = `workspaces/${owner(from)}`;
  const userId = owner(to);
  const s = storage();
  const unreadable: string[] = [];
  const get = async <T>(key: string): Promise<T | null> => {
    try {
      return await s.get<T>(key);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      unreadable.push(key);
      return null;
    }
  };
  const all = async <T>(dir: string) => {
    const out: { id: string; value: T }[] = [];
    for (const key of (await s.keys(`${src}/${dir}/`)).sort()) {
      const value = await get<T>(key);
      if (value && typeof value === "object" && !Array.isArray(value)) out.push({ id: key.split("/").pop()!, value });
    }
    return out;
  };

  const resume = await get<Resume>(`${src}/current_resume`);
  const master = await get<MasterProfile>(`${src}/master_profile`);
  const versions = await all<Partial<ResumeVersion>>("versions");
  const runs = (await all<{ steps?: LogStep[]; created_at?: string }>("runs")).filter((r) => ID_RE.test(r.id) && Array.isArray(r.value.steps));
  const chat = await get<{ messages?: ChatMessage[]; log?: LogStep[] }>(`${src}/chat`);
  if (!resume && !master && !versions.length && !runs.length && !chat?.messages?.length) return unreadable.length ? { ...none(), unreadable } : null;

  return database().$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('resume:' || ${userId}))`;
      const mine = await tx.resumeWorkspace.findUnique({ where: { userId } });
      if (onlyIntoEmpty && mine?.resume) return null;
      const copy: WorkspaceCopy = { ...none(), unreadable };

      // The resume and profile: whichever this person doesn't have yet.
      const data: { resume?: Prisma.InputJsonValue; masterProfile?: Prisma.InputJsonValue } = {};
      if (resume && !mine?.resume) data.resume = json(resume);
      if (master && !mine?.masterProfile) data.masterProfile = json(master);
      if (data.resume || data.masterProfile) {
        await tx.resumeWorkspace.upsert({ where: { userId }, create: { userId, ...data }, update: data });
        copy.resume = !!data.resume;
        copy.masterProfile = !!data.masterProfile;
      }

      const rows = versions.filter((v) => ID_RE.test(String(v.value.id ?? v.id))).map((v) => toRow(userId, { ...v.value, id: String(v.value.id ?? v.id) }));
      if (rows.length) copy.versions = (await tx.resumeVersion.createMany({ data: rows, skipDuplicates: true })).count;

      const newest = runs.slice(-MAX_RUN_LOGS);
      if (newest.length) {
        copy.runs = (
          await tx.resumeAiRun.createMany({
            data: newest.map((r) => ({ userId, id: r.id, kind: "tailor" as const, steps: json(r.value.steps), createdAt: date(r.value.created_at, new Date()) })),
            skipDuplicates: true,
          })
        ).count;
      }

      // The chat: only into a person with no chat yet (turns get new ids, so a second copy would repeat them).
      const turns = chatTurns(chat ?? {});
      if (turns.length && !(await tx.resumeAiRun.count({ where: { userId, kind: "chat" } }))) {
        copy.chatTurns = (
          await tx.resumeAiRun.createMany({
            data: turns.slice(-MAX_CHAT_TURNS).map((t) => ({ userId, id: newRunId(t.at.getTime()), kind: "chat" as const, ...t.text, steps: json(t.steps), createdAt: t.at })),
          })
        ).count;
      }
      return copy;
    },
    { timeout: 30_000 },
  );
}

const none = (): WorkspaceCopy => ({ resume: false, masterProfile: false, versions: 0, runs: 0, chatTurns: 0, unreadable: [] });

/**
 * The old chat document as turns. It kept the messages (in pairs: what was asked, the reply)
 * and the steps of every turn in one list (a turn's steps start again at 0), each trimmed on
 * its own, so they're matched from the newest back; older turns whose steps were trimmed get
 * none. Each turn gets a time: its first step's, else just before the turn after it.
 */
export function chatTurns({ messages = [], log = [] }: { messages?: ChatMessage[]; log?: LogStep[] }) {
  const pairs: { message: string; reply: string }[] = [];
  for (let i = 0; i + 1 < messages.length; i++) {
    if (messages[i]?.role === "user" && messages[i + 1]?.role === "assistant") {
      pairs.push({ message: String(messages[i].content ?? ""), reply: String(messages[i + 1].content ?? "") });
      i++;
    }
  }
  const stepTurns: LogStep[][] = [];
  for (const step of Array.isArray(log) ? log : []) {
    if (!step || typeof step !== "object") continue;
    if (step.step === 0 || !stepTurns.length) stepTurns.push([]);
    stepTurns[stepTurns.length - 1].push(step);
  }
  const out: { text: { message: string; reply: string }; steps: LogStep[]; at: Date }[] = [];
  let next = Date.now();
  for (let p = pairs.length - 1, s = stepTurns.length - 1; p >= 0; p--, s--) {
    const steps = s >= 0 ? stepTurns[s] : [];
    const own = Date.parse(steps[0]?.created_at ?? "");
    const at = Number.isNaN(own) ? next - 1 : Math.min(own, next - 1);
    out.unshift({ text: pairs[p], steps, at: new Date(at) });
    next = at;
  }
  return out;
}

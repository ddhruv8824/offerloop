// Server only. Read-only access to where Offerloop kept its data before these tables: the
// `public.offerloop_kv` table (one JSON value per "/"-separated key, each feature under its own
// namespace), or, for an install that never had a database, one JSON file per key in a folder.
//
// Only the one-time copy into the tables uses this (the platform's data-migrations.ts, the
// legacy move, and Resume Studio bringing in a browser's old workspace). Nothing writes here
// any more. Once offerloop_kv is dropped, every read finds nothing.
//
//   import { legacyKv } from "@offerloop/database/legacy-kv";
//   const invites = await legacyKv("accounts").get<{ codes: unknown[] }>("invites");
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { database, databaseConfigured, Prisma } from "./index";

export type LegacyNamespace = "platform" | "accounts" | "redline";

export interface LegacyEntry<T = unknown> {
  key: string;
  value: T;
}

export interface LegacyStore {
  /** The value at `key`, or null. Throws a SyntaxError for a damaged value. */
  get<T>(key: string): Promise<T | null>;
  /** The keys directly under `prefix` (which ends with "/"), not deeper ones, sorted. */
  keys(prefix: string): Promise<string[]>;
  /** The entries `keys` names. A damaged value throws a SyntaxError. */
  list<T>(prefix: string): Promise<Array<LegacyEntry<T>>>;
  /** Every key under `prefix`, at any depth, with when it last changed (values not read), sorted by key. */
  allKeys(prefix: string): Promise<Array<{ key: string; updatedAt: Date }>>;
}

const KEY_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

function checkKey(key: string) {
  if (!KEY_RE.test(key) || key.split("/").some((s) => s === "." || s === "..")) throw new RangeError(`invalid key: ${key}`);
}
function checkPrefix(prefix: string) {
  if (prefix !== "" && (!prefix.endsWith("/") || (checkKey(prefix.slice(0, -1)), false))) throw new RangeError(`invalid prefix: ${prefix}`);
}

// A folder to read instead of the database table (the copy script's --from-folder).
const g = globalThis as unknown as { __offerloopLegacyFolder?: string | null };

/** Read the old data from this folder (an install without a database) instead of offerloop_kv. */
export function useLegacyFolder(folder: string | null): void {
  g.__offerloopLegacyFolder = folder ? path.resolve(folder) : null;
}

/** Whether there's old data to read: the offerloop_kv table exists (or a folder was given). */
export async function legacyKvExists(): Promise<boolean> {
  if (g.__offerloopLegacyFolder) return true;
  if (!databaseConfigured()) return false;
  const rows = await database().$queryRaw<Array<{ t: string | null }>>`SELECT to_regclass('public.offerloop_kv')::text AS t`;
  return Boolean(rows[0]?.t);
}

/** How many old entries there are (all namespaces); 0 when the table is gone. */
export async function legacyKvCount(): Promise<number> {
  if (!(await legacyKvExists()) || g.__offerloopLegacyFolder) return 0;
  const rows = await database().$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM public.offerloop_kv`;
  return rows[0]?.n ?? 0;
}

export function legacyKv(namespace: LegacyNamespace): LegacyStore {
  const folder = g.__offerloopLegacyFolder;
  return folder ? folderStore(namespace === "redline" ? path.join(folder, "redline") : folder) : tableStore(`${namespace}/`);
}

/** Postgres error "relation does not exist": the table was dropped (or never made). */
const missingTable = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && /42P01|does not exist/.test(JSON.stringify(err.meta ?? {}) + err.message);

async function rows<T>(query: () => Promise<T[]>): Promise<T[]> {
  try {
    return await query();
  } catch (err) {
    if (missingTable(err)) return [];
    throw err;
  }
}

const like = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`) + "%";

function tableStore(ns: string): LegacyStore {
  const direct = (prefix: string, key: string) => !key.slice(ns.length + prefix.length).includes("/");
  return {
    async get<T>(key: string) {
      checkKey(key);
      const found = await rows(() => database().$queryRaw<Array<{ value: string }>>`SELECT value FROM public.offerloop_kv WHERE key = ${ns + key}`);
      return found.length ? (JSON.parse(found[0].value) as T) : null;
    },
    async keys(prefix: string) {
      checkPrefix(prefix);
      const found = await rows(() => database().$queryRaw<Array<{ key: string }>>`SELECT key FROM public.offerloop_kv WHERE key LIKE ${like(ns + prefix)} ESCAPE '\\'`);
      return found.filter((r) => direct(prefix, r.key)).map((r) => r.key.slice(ns.length)).sort();
    },
    async list<T>(prefix: string) {
      checkPrefix(prefix);
      const found = await rows(() =>
        database().$queryRaw<Array<{ key: string; value: string }>>`SELECT key, value FROM public.offerloop_kv WHERE key LIKE ${like(ns + prefix)} ESCAPE '\\'`,
      );
      return found
        .filter((r) => direct(prefix, r.key))
        .sort((a, b) => a.key.localeCompare(b.key))
        .map((r) => ({ key: r.key.slice(ns.length), value: JSON.parse(r.value) as T }));
    },
    async allKeys(prefix: string) {
      checkPrefix(prefix);
      const found = await rows(() =>
        database().$queryRaw<Array<{ key: string; updated_at: Date }>>`SELECT key, updated_at FROM public.offerloop_kv WHERE key LIKE ${like(ns + prefix)} ESCAPE '\\' ORDER BY key`,
      );
      return found.map((r) => ({ key: r.key.slice(ns.length), updatedAt: r.updated_at }));
    },
  };
}

function folderStore(root: string): LegacyStore {
  const file = (key: string) => path.join(root, ...key.split("/")) + ".json";
  const read = async <T>(key: string): Promise<T | null> => {
    try {
      return JSON.parse(await readFile(file(key), "utf8")) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  };
  const keys = async (prefix: string) => {
    try {
      const dir = path.join(root, ...prefix.split("/").filter(Boolean));
      const names = await readdir(dir, { withFileTypes: true });
      return names.filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => prefix + e.name.slice(0, -5)).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  };
  return {
    async get<T>(key: string) {
      checkKey(key);
      return read<T>(key);
    },
    async keys(prefix: string) {
      checkPrefix(prefix);
      return keys(prefix);
    },
    async list<T>(prefix: string) {
      checkPrefix(prefix);
      const out: Array<LegacyEntry<T>> = [];
      for (const key of await keys(prefix)) {
        const value = await read<T>(key);
        if (value !== null) out.push({ key, value });
      }
      return out;
    },
    async allKeys(prefix: string) {
      checkPrefix(prefix);
      const out: Array<{ key: string; updatedAt: Date }> = [];
      const walk = async (rel: string) => {
        let names;
        try {
          names = await readdir(path.join(root, ...rel.split("/").filter(Boolean)), { withFileTypes: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
          throw err;
        }
        for (const e of names) {
          if (e.isDirectory()) await walk(`${rel}${e.name}/`);
          else if (e.isFile() && e.name.endsWith(".json")) {
            const key = rel + e.name.slice(0, -5);
            if (KEY_RE.test(key)) out.push({ key, updatedAt: (await stat(file(key))).mtime });
          }
        }
      };
      await walk(prefix);
      return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    },
  };
}

// Server only. Offerloop's database (Postgres, through Prisma): every table the platform and
// Resume Studio keep their data in. One client — one small connection pool — per server
// process, made on first use: requests never open their own. (Reading the data from before
// these tables, for the one-time copy: ./legacy-kv.ts.)
//
//   import { database } from "@offerloop/database";
//   const rows = await database().salaryObservation.findMany();
//
// DATABASE_URL is required: these tables have no JSON-file version. Without it, database()
// throws DatabaseNotConfigured, which the app shows as "this needs the database".
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "./generated/client";

export { Prisma, PrismaClient };
// One line per model.
export type {
  AgentKey,
  Application,
  ApplicationEvent,
  ApplyQueueItem,
  ApprovalLink,
  CareerProfile,
  DataMigration,
  DsaProgress,
  EmailDetection,
  InviteCode,
  JdAnalysisCache,
  LearningItem,
  PendingSignup,
  ResumeAiRun,
  ResumeVersion,
  ResumeWorkspace,
  SalaryMarketScan,
  SalaryObservation,
  Skill,
  User,
  UserSettings,
  UserSkill,
  Workflow,
  WorkflowRun,
  WorkflowSeenJob,
} from "./generated/client";
export * from "./generated/enums";

/** A transaction's client: what `database().$transaction(async (tx) => …)` hands over. */
export type Tx = Prisma.TransactionClient;
/** The client or a transaction's client: repository methods take either. */
export type Db = PrismaClient | Tx;

export class DatabaseNotConfigured extends Error {
  constructor() {
    super("This needs the database: set DATABASE_URL (a Postgres connection string). See shared/database/README.md.");
    this.name = "DatabaseNotConfigured";
  }
}

/** Connections this process may hold. */
const POOL_MAX = Math.max(1, Number(process.env.DATABASE_POOL_MAX) || 3);

// Kept on globalThis: Next.js can load this module more than once in one process (route
// handlers and instrumentation are bundled separately), and each copy must share the pool.
const g = globalThis as unknown as { __offerloopPrisma?: { url: string; client: PrismaClient } };

export const databaseConfigured = () => Boolean(process.env.DATABASE_URL?.trim());

/** The shared client. Throws DatabaseNotConfigured without DATABASE_URL. */
export function database(): PrismaClient {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new DatabaseNotConfigured();
  if (g.__offerloopPrisma?.url === url) return g.__offerloopPrisma.client;
  const adapter = new PrismaPg(
    // A request waits at most 10 s for a free connection, then fails (instead of hanging).
    { connectionString: url, max: POOL_MAX, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000 },
    { schema: "platform" },
  );
  const client = new PrismaClient({ adapter });
  g.__offerloopPrisma = { url, client };
  return client;
}

/** Close the pool (tests and scripts; the server keeps it open). */
export async function closeDatabase(): Promise<void> {
  const current = g.__offerloopPrisma;
  g.__offerloopPrisma = undefined;
  await current?.client.$disconnect();
}

/** Did a write fail because a unique constraint already has that value (Prisma's P2002, or Postgres 23505 from raw SQL)? */
export function isUniqueViolation(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === "P2002") return true;
    // Raw queries report the database's own error code.
    if (err.code === "P2010" && /23505|unique/i.test(JSON.stringify(err.meta ?? {}) + err.message)) return true;
  }
  return false;
}

/**
 * Run `work` in one transaction. Short by design: do slow work (job searches, AI calls) before
 * or after, never inside, so row locks are held for milliseconds.
 */
export function transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
  return database().$transaction(work, { maxWait: 10_000, timeout: 20_000 });
}

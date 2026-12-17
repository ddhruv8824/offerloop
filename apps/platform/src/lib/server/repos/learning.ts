// Server only. The Learn list (learning_items): one row per tool, with its AI study notes in
// the same row once written. Every query is for one person. The list (≤ 200 rows) is read
// without the notes; a change writes only the rows it touched.
import { database, Prisma, type Db, type LearningItem as Row, type Tx } from "@offerloop/database";
import { addToLearn, learnKey, type LearnItem, type LearnStatus, type StudyNotes } from "@/lib/learn";

const LIST = { key: true, skill: true, status: true, jobs: true, notesAt: true, firstSeenAt: true, updatedAt: true } as const;
type ListRow = Pick<Row, keyof typeof LIST>;

const iso = (d: Date) => d.toISOString();

function fromRow(r: ListRow): LearnItem {
  return {
    key: r.key,
    skill: r.skill,
    status: r.status as LearnStatus,
    jobs: Array.isArray(r.jobs) ? (r.jobs as unknown as LearnItem["jobs"]) : [],
    firstSeenAt: iso(r.firstSeenAt),
    updatedAt: iso(r.updatedAt),
    ...(r.notesAt && { notesAt: iso(r.notesAt) }),
  };
}

const date = (v: unknown, fallback: Date) => {
  const d = typeof v === "string" ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : fallback;
};

function columns(item: LearnItem, now = new Date()) {
  const firstSeenAt = date(item.firstSeenAt, now);
  return {
    key: item.key,
    skill: item.skill,
    status: item.status,
    jobs: (Array.isArray(item.jobs) ? item.jobs : []) as unknown as Prisma.InputJsonValue,
    firstSeenAt,
    updatedAt: date(item.updatedAt, firstSeenAt),
  };
}

/** One person's Learn list (no notes), in no particular order. */
export async function listLearning(uid: string, db: Db = database()): Promise<LearnItem[]> {
  return (await db.learningItem.findMany({ where: { userId: uid }, select: LIST })).map(fromRow);
}

export async function getLearnItem(uid: string, key: string): Promise<LearnItem | null> {
  const row = await database().learningItem.findUnique({ where: { userId_key: { userId: uid, key } }, select: LIST });
  return row ? fromRow(row) : null;
}

/** Add a tool by hand (nothing changes if it's on the list already). Returns its key. */
export async function addLearnTool(uid: string, skill: string): Promise<string> {
  const now = new Date();
  const key = learnKey(skill);
  await database().learningItem.createMany({
    data: [{ userId: uid, key, skill, status: "new", jobs: [], firstSeenAt: now, updatedAt: now }],
    skipDuplicates: true,
  });
  return key;
}

/** Mark one. False when it isn't on the list. */
export async function setLearnStatus(uid: string, key: string, status: LearnStatus): Promise<boolean> {
  const { count } = await database().learningItem.updateMany({ where: { userId: uid, key }, data: { status, updatedAt: new Date() } });
  return count > 0;
}

/** Remove one, with its notes. */
export async function removeLearnItem(uid: string, key: string): Promise<void> {
  await database().learningItem.deleteMany({ where: { userId: uid, key } });
}

export async function getStudyNotes(uid: string, key: string): Promise<StudyNotes | null> {
  const row = await database().learningItem.findUnique({ where: { userId_key: { userId: uid, key } }, select: { studyNotes: true } });
  return (row?.studyNotes as StudyNotes | null | undefined) ?? null;
}

/** Save notes for a tool on the list; a new one becomes "learning". False when it isn't on the list. */
export async function saveStudyNotes(uid: string, key: string, notes: StudyNotes): Promise<boolean> {
  const notesAt = date(notes.writtenAt, new Date());
  const count = await database().$executeRaw`
    UPDATE platform.learning_items
    SET study_notes = ${JSON.stringify(notes)}::jsonb, notes_at = ${notesAt},
        status = CASE WHEN status = 'new' THEN 'learning'::platform.learn_status ELSE status END
    WHERE user_id = ${uid} AND key = ${key}`;
  return count > 0;
}

const lockUser = (tx: Tx, uid: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('learn:' || ${uid}))`;

/**
 * The tools the jobs just approved ask for and that aren't on the list yet go on it (lib/learn.ts
 * addToLearn: a tool already there gains the job). Returns the tools added. Pass the run's
 * transaction so the list and the run change together.
 */
export async function addJobsToLearn(
  uid: string,
  jobs: { title: string; company: string; url: string; missing?: string[] }[],
  tx?: Tx,
): Promise<string[]> {
  if (!jobs.some((j) => j.missing?.length)) return [];
  const work = async (t: Tx) => {
    await lockUser(t, uid);
    const before = await listLearning(uid, t);
    const was = new Map(before.map((i) => [i.key, JSON.stringify(i)]));
    const list = before.map((i) => structuredClone(i));
    const added = addToLearn(list, jobs);
    const kept = new Set(list.map((i) => i.key));

    const gone = [...was.keys()].filter((k) => !kept.has(k));
    if (gone.length) await t.learningItem.deleteMany({ where: { userId: uid, key: { in: gone } } });
    const fresh = list.filter((i) => !was.has(i.key));
    if (fresh.length) await t.learningItem.createMany({ data: fresh.map((i) => ({ userId: uid, ...columns(i) })), skipDuplicates: true });
    for (const item of list) {
      if (!was.has(item.key) || was.get(item.key) === JSON.stringify(item)) continue;
      const { jobs: j, updatedAt } = columns(item);
      await t.learningItem.update({ where: { userId_key: { userId: uid, key: item.key } }, data: { jobs: j, updatedAt } });
    }
    return added;
  };
  return tx ? work(tx) : database().$transaction(work);
}

/**
 * Copy a Learn list from the key/value store (from before this table), with the notes found
 * for its tools. Adds only the tools this person doesn't have, and notes only where there are
 * none, so running it again changes nothing.
 */
export async function importLearning(
  uid: string,
  items: LearnItem[],
  notesFor: (key: string) => Promise<StudyNotes | null>,
): Promise<{ items: number; notes: number }> {
  const valid = items.filter((i) => i && typeof i.key === "string" && i.key && typeof i.skill === "string" && ["new", "learning", "known"].includes(i.status));
  const unique = [...new Map(valid.map((i) => [i.key, i])).values()];
  const notes = new Map<string, StudyNotes>();
  for (const item of unique) {
    const n = await notesFor(item.key);
    if (n && typeof n === "object") notes.set(item.key, n);
  }
  return database().$transaction(async (tx) => {
    await lockUser(tx, uid);
    const { count } = await tx.learningItem.createMany({ data: unique.map((i) => ({ userId: uid, ...columns(i) })), skipDuplicates: true });
    let withNotes = 0;
    for (const [key, n] of notes) {
      const item = unique.find((i) => i.key === key)!;
      const notesAt = date(item.notesAt ?? n.writtenAt, new Date());
      withNotes += (
        await tx.learningItem.updateMany({
          where: { userId: uid, key, studyNotes: { equals: Prisma.DbNull } },
          data: { studyNotes: n as unknown as Prisma.InputJsonValue, notesAt },
        })
      ).count;
    }
    return { items: count, notes: withNotes };
  });
}

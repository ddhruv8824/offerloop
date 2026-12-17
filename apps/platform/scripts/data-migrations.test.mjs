// The one-time copy at startup: runs once, never twice at the same time, retried after a
// failure; copies members, workflows (with seen jobs), runs, the apply queue, settings, the
// profile (with skills) and the Tracker exactly — and leaves offerloop_kv as it was.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skipWithoutDb, useTestDatabase } from "./test-db.mjs";

let dm, store, db, accounts, tracker, profiles, settings, workflows, runs;
before(async () => {
  if (skipWithoutDb) return;
  process.env.SECRET_KEY ??= "test-secret-for-data-migrations-0123456789";
  await useTestDatabase();
  dm = await import("../src/lib/server/data-migrations.ts");
  store = await import("../src/lib/server/store.ts");
  tracker = await import("../src/lib/server/repos/tracker.ts");
  profiles = await import("../src/lib/server/repos/profiles.ts");
  settings = await import("../src/lib/server/repos/settings.ts");
  workflows = await import("../src/lib/server/repos/workflows.ts");
  runs = await import("../src/lib/server/repos/runs.ts");
  db = (await import("@offerloop/database")).database();
  const { openStorage } = await import("@offerloop/storage");
  accounts = openStorage({ fileRoot: ".data", namespace: "accounts" });
});
after(async () => {
  if (skipWithoutDb) return;
  await (await import("@offerloop/storage")).closeStorage();
  await (await import("@offerloop/database")).closeDatabase();
});
const opts = { skip: skipWithoutDb };
const now = new Date().toISOString();
let n = 0;
const person = () => `dm${process.pid}x${n++}`;

const workflow = (id) => ({
  id,
  name: "Daily",
  trigger: { kind: "daily", time: "09:00" },
  steps: [{ uid: "s1", actionId: "jobs.find", settings: { minScore: 70 } }, { uid: "s2", actionId: "practice.problems", settings: {} }],
  enabled: true,
  updatedAt: "2026-11-01T10:00:00.000Z",
  timezone: "Asia/Kolkata",
  lastScheduledFor: "2026-12-01T03:30:00.000Z",
});

const card = (id, over = {}) => ({
  id,
  title: "Backend Engineer",
  company: "Acme",
  url: `https://acme.example/${id}`,
  status: "applied",
  createdAt: "2026-11-02T10:00:00.000Z",
  updatedAt: "2026-11-03T10:00:00.000Z",
  notes: "Ask about on-call",
  events: [
    { id: `${id}-e1`, at: "2026-11-02T10:00:00.000Z", text: "Added as Saved", source: "you", to: "saved" },
    { id: `${id}-e2`, at: "2026-11-03T10:00:00.000Z", text: "Moved to Applied", source: "email", from: "saved", to: "applied", evidence: "thanks for applying", messageId: "m1", undone: true },
  ],
  ...over,
});

/** Everything one person had in offerloop_kv before the tables. */
async function seed(uid, { member = true } = {}) {
  const { seal } = await import("../src/lib/server/secret-box.ts");
  if (member) await accounts.set(`members/${uid}`, { uid, email: `${uid}@example.com`, role: "member", joinedAt: "2026-10-01T00:00:00.000Z", invite: "OL-1" });
  const wfId = `wf-${uid}`;
  await store.platformStorage().set(`users/${uid}/automations`, {
    learning: [],
    approvalLinks: [],
    workflows: [workflow(wfId)],
    seenJobs: { [wfId]: ["Hirist:1", "Hirist:2"] },
    profile: { targetRole: "Old role", skills: ["go"], locations: [], experienceYears: 1, dealBreakers: [] },
    signal: { phone: "+919800000000", keyBox: seal("signal-key"), savedAt: "2026-10-05T00:00:00.000Z" },
    ai: { provider: "gemini", model: "gemini-2.5-flash", keyBox: seal("ai-key-123456"), savedAt: "2026-10-06T00:00:00.000Z" },
    signalLast: { ok: true, at: "2026-10-07T00:00:00.000Z", kind: "test", detail: "Sent." },
    runs: [{ id: `run-${uid}`, workflowId: wfId, workflowName: "Daily", startedBy: "manual", status: "completed", startedAt: now, cursor: 1, steps: [], jobs: [] }],
    applyQueue: [{ id: `q-${uid}`, jobId: "Hirist:1", hiristId: "1", title: "T", company: "C", url: "https://www.hirist.tech/j/t-1", runId: `run-${uid}`, workflowName: "W", status: "queued", queuedAt: now, updatedAt: now }],
  });
  await store.platformStorage().set(`users/${uid}/docs/profile`, {
    updatedAt: now,
    value: { name: "Asha", headline: "Backend dev", targetRole: "Backend Engineer", experienceYears: 4, locations: ["Pune", "Remote"], minSalaryLpa: 20, skills: ["react", "ReactJS", "Golang", "Kafka Streams"], dealBreakers: ["Night shifts"], createdAt: "2026-09-01T00:00:00.000Z" },
  });
  await store.platformStorage().set(`users/${uid}/docs/tracker`, {
    updatedAt: now,
    value: {
      cards: [card("c2"), card("c1", { status: "saved", events: [], notes: undefined, sample: true })],
      processedEmails: ["m1", "m2"],
      suggestions: [{ detection: { messageId: "m3", date: "Mon", from: "hr@acme.example", subject: "Interview", kind: "interview", confidence: "low", evidence: "schedule" }, cardId: "c2", reason: "low-confidence" }],
      lastScanAt: "2026-11-04T00:00:00.000Z",
      seeded: true,
    },
  });
  return uid;
}

test("copies everything once at startup, exactly, records it, and does nothing on later starts", opts, async () => {
  await useTestDatabase();
  const uid = await seed(person());
  const lines = [];
  await dm.runDataMigrations((l) => lines.push(l));
  for (const step of dm.STEPS) assert.ok((await db.dataMigration.findUnique({ where: { name: step.name } }))?.finishedAt, step.name);

  // The member.
  const user = await db.user.findUnique({ where: { id: uid } });
  assert.equal(user.email, `${uid}@example.com`);
  assert.equal(user.invite, "OL-1");

  // Workflows with their seen jobs; the run linked to its workflow; the queue item to its run.
  const [wf] = await workflows.listWorkflows(uid);
  assert.equal(wf.id, `wf-${uid}`);
  assert.deepEqual(wf.trigger, { kind: "daily", time: "09:00" });
  assert.equal(wf.updatedAt, "2026-11-01T10:00:00.000Z");
  assert.equal(wf.lastScheduledFor, "2026-12-01T03:30:00.000Z");
  assert.deepEqual(wf.steps.map((s) => s.actionId), ["jobs.find", "dsa.questions"], "old step names updated");
  assert.deepEqual((await workflows.seenJobIds(wf.id)).sort(), ["Hirist:1", "Hirist:2"]);
  assert.equal((await runs.getRun(uid, `run-${uid}`)).workflowId, wf.id);
  assert.equal((await db.applyQueueItem.findFirst({ where: { userId: uid } })).runId, `run-${uid}`);

  // Settings: keys still encrypted, and still opening.
  const s = await settings.getSettings(uid);
  const { open } = await import("../src/lib/server/secret-box.ts");
  assert.equal(open(s.signal.keyBox), "signal-key");
  assert.equal(open(s.ai.keyBox), "ai-key-123456");
  assert.equal(s.ai.model, "gemini-2.5-flash");
  assert.equal(s.signalLast.detail, "Sent.");
  const raw = await db.userSettings.findUnique({ where: { userId: uid } });
  assert.ok(!JSON.stringify(raw).includes("signal-key"), "no plain key stored");

  // The synced profile (not the older partial one), skills one row each, in order.
  const p = await profiles.getProfile(uid);
  assert.equal(p.name, "Asha");
  assert.equal(p.targetRole, "Backend Engineer");
  assert.deepEqual(p.skills, ["React", "Go", "Kafka Streams"], "spelling fixed, duplicates merged");
  assert.deepEqual(p.locations, ["Pune", "Remote"]);
  assert.equal(p.minSalaryLpa, 20);
  assert.equal(await db.skill.count({ where: { key: "react" } }), 1);

  // The Tracker, as it was.
  const { state, fresh } = await tracker.getTracker(uid);
  assert.equal(fresh, false);
  assert.deepEqual(state.cards.map((c) => c.id), ["c2", "c1"], "board order kept");
  const c2 = state.cards[0];
  assert.equal(c2.notes, "Ask about on-call");
  assert.deepEqual(c2.events, card("c2").events, "timeline exact, undone included");
  assert.equal(state.cards[1].sample, true);
  assert.deepEqual(state.processedEmails.sort(), ["m1", "m2", "m3"]);
  assert.equal(state.suggestions.length, 1);
  assert.equal(state.suggestions[0].cardId, "c2");
  assert.equal(state.lastScanAt, "2026-11-04T00:00:00.000Z");

  // Again: nothing to do. The old data is still in offerloop_kv.
  const again = [];
  await dm.runDataMigrations((l) => again.push(l));
  assert.deepEqual(again, [], "nothing to do");
  const doc = await store.platformStorage().get(`users/${uid}/automations`);
  assert.equal(doc.workflows.length, 1);
  assert.ok(await store.platformStorage().get(`users/${uid}/docs/tracker`));
  assert.ok(await accounts.get(`members/${uid}`));
});

test("copying again never overwrites newer data", opts, async () => {
  await useTestDatabase();
  const uid = await seed(person());
  await dm.copyMembers();
  await dm.copyPersonIn(uid);
  // The person changes things after the copy…
  await profiles.saveProfile(uid, { ...(await profiles.getProfile(uid)), name: "Asha K", skills: ["Rust"] });
  await tracker.changeTracker(uid, (s) => ({ state: { ...s, cards: s.cards.filter((c) => c.id !== "c1") } }));
  // …and the copy runs again (by hand, say).
  const again = await dm.copyPersonIn(uid);
  assert.deepEqual([again.workflows, again.runs, again.queue, again.settings.length, again.profile, again.tracker], [0, 0, 0, 0, false, null]);
  assert.equal((await profiles.getProfile(uid)).name, "Asha K");
  assert.deepEqual((await profiles.getProfile(uid)).skills, ["Rust"]);
  assert.deepEqual((await tracker.getTracker(uid)).state.cards.map((c) => c.id), ["c2"]);
});

test("someone who isn't a member is left out and named; the keys are checked", opts, async () => {
  await useTestDatabase();
  const member = await seed(person());
  const stranger = await seed(person(), { member: false });
  const lines = [];
  await dm.runDataMigrations((l) => lines.push(l));
  assert.equal(await db.workflow.count({ where: { userId: member } }), 1);
  assert.equal(await db.workflow.count({ where: { userId: stranger } }), 0);
  assert.ok(lines.some((l) => l.includes("not a member") && l.includes(stranger)));
  assert.ok(lines.some((l) => /workflow_runs_user_id_fkey: checked/.test(l)));
  const valid = await db.$queryRaw`SELECT conname, convalidated FROM pg_constraint WHERE conname IN ('workflow_runs_user_id_fkey', 'workflow_runs_workflow_id_fkey', 'apply_queue_user_id_fkey')`;
  assert.ok(valid.every((c) => c.convalidated), "all three keys checked");
});

test("two servers starting at once: only one runs the copy", opts, async () => {
  await useTestDatabase();
  const uid = await seed(person());
  const a = [];
  const b = [];
  await Promise.all([dm.runDataMigrations((l) => a.push(l)), dm.runDataMigrations((l) => b.push(l))]);
  const done = (lines) => lines.filter((l) => l.endsWith(": done")).length;
  assert.equal(done(a) + done(b), dm.STEPS.length, "each step once");
  assert.equal(await db.workflowRun.count({ where: { userId: uid } }), 1);
});

test("a failed step isn't marked done, later steps wait, and the next start runs them", opts, async () => {
  await useTestDatabase();
  const uid = await seed(person());
  const real = dm.STEPS[0].run;
  dm.STEPS[0].run = async () => {
    throw new Error("database hiccup");
  };
  try {
    await dm.runDataMigrations(() => {});
  } finally {
    dm.STEPS[0].run = real;
  }
  assert.equal(await db.dataMigration.count(), 0, "claim released, nothing after it ran");
  await dm.runDataMigrations(() => {});
  assert.equal(await db.workflowRun.count({ where: { userId: uid } }), 1);
});

test("one person's damaged data is skipped and named; everyone else's is copied", opts, async () => {
  await useTestDatabase();
  const good = await seed(person());
  const bad = await seed(person());
  await db.$executeRaw`UPDATE public.offerloop_kv SET value = '{not json' WHERE key = ${`platform/users/${bad}/automations`}`;
  const lines = [];
  await dm.runDataMigrations((l) => lines.push(l));
  assert.equal(await db.workflowRun.count({ where: { userId: good } }), 1);
  assert.ok(lines.some((l) => l.includes("couldn't read their data") && l.includes(bad)));
  assert.ok((await db.dataMigration.findUnique({ where: { name: "phase2-copy-kv" } })).finishedAt);
});

// The one-time copy at startup: runs once, never twice at the same time, retried after a
// failure; copies members, workflows (with seen jobs), runs, the apply queue, settings, the
// profile (with skills), the Tracker, Resume Studio (resume, master profile, versions, run logs,
// chat), the Learn list (with study notes) and DSA progress exactly — and leaves offerloop_kv
// as it was.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skipWithoutDb, useTestDatabase } from "./test-db.mjs";

let dm, store, db, accounts, redline, tracker, profiles, settings, workflows, runs, resumes, learning, dsa;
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
  redline = openStorage({ fileRoot: ".data", namespace: "redline" });
  resumes = await import("@offerloop/resume-studio/server");
  learning = await import("../src/lib/server/repos/learning.ts");
  dsa = await import("../src/lib/server/repos/dsa.ts");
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
    learning: [
      { key: "crewai", skill: "CrewAI", status: "learning", jobs: [{ title: "AI Eng", company: "Acme", url: "https://acme.example/ai", at: "2026-11-05T00:00:00.000Z" }], firstSeenAt: "2026-11-05T00:00:00.000Z", updatedAt: "2026-11-06T00:00:00.000Z", notesAt: "2026-11-06T00:00:00.000Z" },
      { key: "kafka", skill: "Kafka", status: "new", jobs: [], firstSeenAt: "2026-11-05T00:00:00.000Z", updatedAt: "2026-11-05T00:00:00.000Z" },
    ],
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
  // Learn notes, DSA progress and Resume Studio, each where it was kept.
  await store.platformStorage().set(`users/${uid}/learn-notes/crewai`, NOTES);
  await store.platformStorage().set(`users/${uid}/docs/dsa`, { updatedAt: now, value: { status: { "two-sum": "solved", "lru-cache": "revisit" }, saved: ["lru-cache", "two-sum", "3sum"] } });
  await seedWorkspace(uid, uid);
  return uid;
}

const NOTES = { skill: "CrewAI", category: "Agents", summary: "Multi-agent framework", writtenAt: "2026-11-06T00:00:00.000Z" };
const RESUME = { contact: { name: "Asha" }, summary: { id: "summary", text: "Backend dev" }, experience: [], projects: [], skills: ["Go"], education: [], certifications: [] };
const RUN_ID = "0000019a00000001";
const step = (n, node, at) => ({ step: n, node, created_at: at, state: { n } });

/** A Resume Studio workspace as it was kept in offerloop_kv. */
async function seedWorkspace(ws, owner) {
  await redline.set(`workspaces/${ws}/current_resume`, RESUME);
  await redline.set(`workspaces/${ws}/master_profile`, { notes: "Led the billing team", confirmed_skills: ["Go"] });
  await redline.set(`workspaces/${ws}/versions/v1abc`, {
    id: "v1abc", label: "Acme — Backend", company: "Acme", role_title: "Backend", created_at: "2026-11-01T00:00:00.000Z", updated_at: "2026-11-02T00:00:00.000Z",
    jd_text: "We need Go", jd_hash: "abc", jd_analysis: { company: "Acme" }, base_resume: RESUME, changes: [{ id: "c1", op: "rewrite_summary" }], statuses: { c1: "accepted" },
    rejected: [], gaps: [], gap_answers: {}, thread_id: `${owner}:tailor:${RUN_ID}`,
  });
  await redline.set(`workspaces/${ws}/versions/v2old`, { id: "v2old", label: "Old", created_at: "2026-10-01T00:00:00.000Z", updated_at: "2026-10-01T00:00:00.000Z", origin: "automation", job_url: "https://x.example/j" });
  await redline.set(`workspaces/${ws}/runs/${RUN_ID}`, { steps: [step(0, "input", "2026-11-01T00:00:00.000Z"), step(1, "score", "2026-11-01T00:00:01.000Z")], created_at: "2026-11-01T00:00:00.000Z" });
  await redline.set(`workspaces/${ws}/chat`, {
    messages: [
      { role: "user", content: "first?" }, { role: "assistant", content: "one" },
      { role: "user", content: "second?" }, { role: "assistant", content: "two" },
      { role: "user", content: "third?" }, { role: "assistant", content: "three" },
    ],
    // The oldest turn's steps were trimmed away.
    log: [step(0, "input", "2026-11-03T00:00:00.000Z"), step(1, "decide", "2026-11-03T00:00:01.000Z"), step(0, "input", "2026-11-04T00:00:00.000Z"), step(1, "decide", "2026-11-04T00:00:01.000Z")],
  });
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

  // Resume Studio: resume, profile, versions (newest first, thread linked to its run), logs, chat.
  const ws = await resumes.loadWorkspace(uid);
  assert.deepEqual(ws.current_resume, RESUME);
  assert.equal(ws.master_profile.notes, "Led the billing team");
  assert.deepEqual(ws.versions.map((v) => v.id), ["v1abc", "v2old"]);
  const { version } = await resumes.readTailoredVersion(uid, "v1abc");
  assert.equal(version.thread_id, `${uid}:tailor:${RUN_ID}`);
  assert.deepEqual(version.statuses, { c1: "accepted" });
  assert.equal(version.jd_text, "We need Go");
  assert.equal(version.created_at, "2026-11-01T00:00:00.000Z");
  const old = await db.resumeVersion.findFirst({ where: { userId: uid, id: "v2old" } });
  assert.deepEqual([old.origin, old.jobUrl, old.runId], ["automation", "https://x.example/j", null]);
  const runRow = await db.resumeAiRun.findFirst({ where: { userId: uid, kind: "tailor" } });
  assert.equal(runRow.id, RUN_ID);
  assert.equal(runRow.steps.length, 2);
  const turns = await db.resumeAiRun.findMany({ where: { userId: uid, kind: "chat" }, orderBy: { id: "asc" } });
  assert.deepEqual(turns.map((t) => [t.message, t.reply, t.steps.length]), [["first?", "one", 0], ["second?", "two", 2], ["third?", "three", 2]]);
  assert.equal(turns[2].createdAt.toISOString(), "2026-11-04T00:00:00.000Z", "a turn's time is its first step's");

  // Learn, with the notes in the tool's row; DSA in "My list" order.
  const items = await learning.listLearning(uid);
  assert.deepEqual(items.map((i) => i.key).sort(), ["crewai", "kafka"]);
  assert.equal(items.find((i) => i.key === "crewai").jobs[0].company, "Acme");
  assert.deepEqual(await learning.getStudyNotes(uid, "crewai"), NOTES);
  assert.equal(await learning.getStudyNotes(uid, "kafka"), null);
  assert.deepEqual(await dsa.getDsa(uid), { status: { "two-sum": "solved", "lru-cache": "revisit" }, saved: ["lru-cache", "two-sum", "3sum"] });

  // Again: nothing to do. The old data is still in offerloop_kv.
  const again = [];
  await dm.runDataMigrations((l) => again.push(l));
  assert.deepEqual(again, [], "nothing to do");
  const doc = await store.platformStorage().get(`users/${uid}/automations`);
  assert.equal(doc.workflows.length, 1);
  assert.ok(await store.platformStorage().get(`users/${uid}/docs/tracker`));
  assert.ok(await accounts.get(`members/${uid}`));
  assert.equal(doc.learning.length, 2);
  assert.deepEqual(await store.platformStorage().get(`users/${uid}/learn-notes/crewai`), NOTES);
  assert.ok(await store.platformStorage().get(`users/${uid}/docs/dsa`));
  assert.deepEqual(await redline.get(`workspaces/${uid}/current_resume`), RESUME);
  assert.equal((await redline.keys(`workspaces/${uid}/versions/`)).length, 2);
  assert.ok(await redline.get(`workspaces/${uid}/chat`));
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

test("copying Resume Studio, Learn and DSA again never overwrites newer data", opts, async () => {
  await useTestDatabase();
  const uid = await seed(person());
  await dm.copyMembers();
  const first = await dm.copyStudyIn(uid);
  assert.deepEqual([first.resume.resume, first.resume.versions, first.resume.runs, first.resume.chatTurns, first.learning.items, first.learning.notes, first.dsa], [true, 2, 1, 3, 2, 1, 3]);
  // The person changes things after the copy…
  await resumes.loadWorkspace(uid);
  await db.resumeWorkspace.update({ where: { userId: uid }, data: { resume: { ...RESUME, skills: ["Rust"] } } });
  await db.resumeVersion.delete({ where: { userId_id: { userId: uid, id: "v2old" } } });
  await learning.setLearnStatus(uid, "kafka", "known");
  await learning.removeLearnItem(uid, "crewai");
  await dsa.changeDsa(uid, { op: "status", slug: "two-sum", status: null });
  // …and the copy runs again.
  const again = await dm.copyStudyIn(uid);
  assert.equal((await resumes.loadWorkspace(uid)).current_resume.skills[0], "Rust", "a newer resume is kept");
  assert.equal(again.resume.chatTurns, 0, "the chat isn't copied twice");
  assert.equal(await db.resumeAiRun.count({ where: { userId: uid, kind: "chat" } }), 3);
  assert.equal((await learning.listLearning(uid)).find((i) => i.key === "kafka").status, "known");
  assert.equal(again.dsa, 0, "DSA progress isn't copied over newer progress");
  assert.deepEqual((await dsa.getDsa(uid)).status, { "lru-cache": "revisit" });
  // (A tool removed after the copy comes back with its notes: the copy only adds what's missing.)
  assert.equal(again.learning.items, 1);
});

test("a browser's workspace from before accounts: brought in once, only into an empty account", opts, async () => {
  await useTestDatabase();
  const uid = await seed(person());
  await dm.copyMembers();
  const browser = `browser${process.pid}x${n++}`;
  await seedWorkspace(browser, browser);
  // The account already has a resume: nothing is brought in.
  await dm.copyStudyIn(uid);
  assert.equal(await resumes.copyOldWorkspace(browser, uid, { onlyIntoEmpty: true }), null);
  // An empty account gets it, with the run logs linked to it.
  const empty = person();
  await (await import("./test-db.mjs")).addUsers(empty);
  const copy = await resumes.copyOldWorkspace(browser, empty, { onlyIntoEmpty: true });
  assert.equal(copy.resume, true);
  const { version } = await resumes.readTailoredVersion(empty, "v1abc");
  assert.equal(version.thread_id, `${empty}:tailor:${RUN_ID}`, "its history opens from the new account");
  assert.equal(await resumes.copyOldWorkspace(browser, empty, { onlyIntoEmpty: true }), null, "once");
  assert.deepEqual(await redline.get(`workspaces/${browser}/current_resume`), RESUME, "left in offerloop_kv");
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

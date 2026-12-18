// The Learn list in learning_items: each person sees only their own tools, notes live in the
// tool's row (and go with it), and approved jobs change the list exactly as lib/learn.ts says.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addUsers, skipWithoutDb, useTestDatabase } from "./test-db.mjs";

let repo, learn, db;
before(async () => {
  if (skipWithoutDb) return;
  await useTestDatabase();
  repo = await import("../src/lib/server/repos/learning.ts");
  learn = await import("../src/lib/learn.ts");
  db = (await import("@offerloop/database")).database();
});
after(async () => {
  if (!skipWithoutDb) await (await import("@offerloop/database")).closeDatabase();
});
const opts = { skip: skipWithoutDb };
const notes = (skill) => ({ skill, category: "c", summary: "s", whyCompaniesUseIt: [], connectsTo: "", keyConcepts: [], diagram: "", diagramCaption: "", quickStart: { language: "", code: "", explanation: "" }, interviewQuestions: [], studyPlan: [], similarTo: [], writtenAt: "2026-12-01T00:00:00.000Z" });
const job = (url, missing) => ({ title: "Engineer", company: "Acme", url, missing });

test("add, mark and remove tools; each person sees only their own", opts, async () => {
  await useTestDatabase();
  await addUsers("a", "b");
  assert.equal(await repo.addLearnTool("a", "CrewAI"), "crewai");
  await repo.addLearnTool("a", "CrewAI"); // twice: still one
  await repo.addLearnTool("b", "Kafka");
  assert.deepEqual((await repo.listLearning("a")).map((i) => [i.key, i.skill, i.status]), [["crewai", "CrewAI", "new"]]);
  assert.equal(await repo.setLearnStatus("a", "crewai", "known"), true);
  assert.equal(await repo.setLearnStatus("b", "crewai", "known"), false, "not b's");
  assert.equal(await repo.setLearnStatus("a", "nope", "known"), false);
  assert.equal((await repo.getLearnItem("a", "crewai")).status, "known");
  assert.equal(await repo.getLearnItem("b", "crewai"), null);
  await repo.removeLearnItem("b", "crewai"); // not b's: nothing happens
  assert.equal((await repo.listLearning("a")).length, 1);
  await repo.removeLearnItem("a", "crewai");
  assert.deepEqual(await repo.listLearning("a"), []);
  assert.deepEqual((await repo.listLearning("b")).map((i) => i.key), ["kafka"]);
});

test("study notes: saved with the tool, start it, private, and removed with it", opts, async () => {
  await useTestDatabase();
  await addUsers("a", "b");
  await repo.addLearnTool("a", "CrewAI");
  assert.equal(await repo.saveStudyNotes("a", "crewai", notes("CrewAI")), true);
  assert.equal(await repo.saveStudyNotes("b", "crewai", notes("CrewAI")), false, "b has no such tool");
  assert.deepEqual(await repo.getStudyNotes("a", "crewai"), notes("CrewAI"));
  assert.equal(await repo.getStudyNotes("b", "crewai"), null);
  const item = await repo.getLearnItem("a", "crewai");
  assert.equal(item.status, "learning", "a new tool with notes is being learned");
  assert.equal(item.notesAt, "2026-12-01T00:00:00.000Z");
  assert.ok(!("studyNotes" in item), "the list never carries the notes");
  await repo.setLearnStatus("a", "crewai", "known");
  await repo.saveStudyNotes("a", "crewai", notes("CrewAI"));
  assert.equal((await repo.getLearnItem("a", "crewai")).status, "known", "a known tool stays known");
  await repo.removeLearnItem("a", "crewai");
  assert.equal(await repo.getStudyNotes("a", "crewai"), null);
});

test("approved jobs change the list exactly as addToLearn does, touching only changed rows", opts, async () => {
  await useTestDatabase();
  await addUsers("a");
  await repo.addLearnTool("a", "Kafka");
  await repo.setLearnStatus("a", "kafka", "known");
  await repo.addLearnTool("a", "Docker");
  const dockerBefore = await repo.getLearnItem("a", "docker");

  const jobs = [job("https://x/1", ["Kafka", "CrewAI"]), job("https://x/2", ["CrewAI", "LangGraph"])];
  const expected = await repo.listLearning("a");
  const expectedAdded = learn.addToLearn(expected, jobs);
  const added = await repo.addJobsToLearn("a", jobs);
  assert.deepEqual(added, expectedAdded);
  assert.deepEqual(added, ["CrewAI", "LangGraph"]);

  const byKey = (list) => Object.fromEntries(list.map((i) => [i.key, { status: i.status, urls: i.jobs.map((j) => j.url) }]));
  assert.deepEqual(byKey(await repo.listLearning("a")), byKey(expected));
  assert.equal((await repo.getLearnItem("a", "kafka")).status, "known", "known stays known, gains the job");
  assert.deepEqual(await repo.getLearnItem("a", "docker"), dockerBefore, "untouched row unchanged");
  assert.deepEqual(await repo.addJobsToLearn("a", [job("https://x/3", [])]), [], "nothing to add");
});

test("the list stays at 200 tools: the oldest known ones go first", opts, async () => {
  await useTestDatabase();
  await addUsers("a");
  const skills = Array.from({ length: 200 }, (_, i) => `Tool${i}`);
  await repo.addJobsToLearn("a", [job("https://x/1", skills)]);
  await repo.setLearnStatus("a", "tool0", "known");
  await repo.saveStudyNotes("a", "tool0", notes("Tool0"));
  await repo.addJobsToLearn("a", [job("https://x/2", ["Brand New"])]);
  const keys = (await repo.listLearning("a")).map((i) => i.key);
  assert.equal(keys.length, 200);
  assert.ok(keys.includes("brand-new"));
  assert.ok(!keys.includes("tool0"), "the known tool made room");
  assert.equal(await db.learningItem.count({ where: { userId: "a" } }), 200);
});

test("importing an old list: only missing tools, notes only where there are none", opts, async () => {
  await useTestDatabase();
  await addUsers("a");
  const old = [
    { key: "crewai", skill: "CrewAI", status: "learning", jobs: [], firstSeenAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z", notesAt: "2026-11-02T00:00:00.000Z" },
    { key: "bad", skill: "Bad", status: "weird", jobs: [] },
  ];
  const found = async (key) => (key === "crewai" ? notes("CrewAI") : null);
  assert.deepEqual(await repo.importLearning("a", old, found), { items: 1, notes: 1 });
  assert.equal((await repo.getLearnItem("a", "crewai")).firstSeenAt, "2026-11-01T00:00:00.000Z");
  assert.deepEqual(await repo.importLearning("a", old, found), { items: 0, notes: 0 }, "again: nothing");
});

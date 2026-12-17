// Career profiles and skills: a profile reads back as saved, each skill is one row however it's
// spelled or however many people have it, and two saves at once never mix.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addUsers, skipWithoutDb, useTestDatabase } from "./test-db.mjs";

let repo, db;
before(async () => {
  if (skipWithoutDb) return;
  await useTestDatabase();
  repo = await import("../src/lib/server/repos/profiles.ts");
  db = (await import("@offerloop/database")).database();
});
after(async () => {
  if (!skipWithoutDb) await (await import("@offerloop/database")).closeDatabase();
});
const opts = { skip: skipWithoutDb };

const profile = (over = {}) => ({
  name: "Asha",
  headline: "Backend developer",
  resumeFileName: "asha.pdf",
  targetRole: "Backend Engineer",
  experienceYears: 4.5,
  locations: ["Pune", "Remote"],
  minSalaryLpa: 18,
  currentCtcLpa: 14.5,
  skills: ["Go", "PostgreSQL", "Kafka"],
  dealBreakers: ["Night shifts"],
  createdAt: "2026-09-01T00:00:00.000Z",
  ...over,
});

test("a profile reads back exactly as saved; optional fields stay optional", opts, async () => {
  await useTestDatabase();
  await addUsers("p1", "p2");
  assert.equal(await repo.getProfile("p1"), null);
  assert.deepEqual(await repo.saveProfile("p1", profile()), profile());
  const bare = profile({ resumeFileName: undefined, minSalaryLpa: undefined, currentCtcLpa: undefined, locations: [], dealBreakers: [] });
  for (const k of ["resumeFileName", "minSalaryLpa", "currentCtcLpa"]) delete bare[k];
  assert.deepEqual(await repo.saveProfile("p2", bare), bare);
  assert.equal(await repo.hasProfile("p1"), true);
  await repo.deleteProfile("p1");
  assert.equal(await repo.getProfile("p1"), null);
  assert.equal(await db.userSkill.count({ where: { userId: "p1" } }), 0);
  assert.ok(await repo.getProfile("p2"), "only theirs");
});

test("skills: one row per skill, spelling fixed, order kept, shared by everyone", opts, async () => {
  await useTestDatabase();
  await addUsers("p1", "p2");
  const a = await repo.saveProfile("p1", profile({ skills: ["react", "Golang", "ReactJS", "My Own Tool"] }));
  assert.deepEqual(a.skills, ["React", "Go", "My Own Tool"]);
  const b = await repo.saveProfile("p2", profile({ skills: ["my own tool", "React"] }));
  assert.deepEqual(b.skills, ["My Own Tool", "React"], "the first spelling of a new skill is kept");
  assert.equal(await db.skill.count({ where: { key: { in: ["react", "my own tool"] } } }), 2, "one row each");
  // Saving again replaces the list (no leftovers).
  assert.deepEqual((await repo.saveProfile("p1", profile({ skills: ["Kafka"] }))).skills, ["Kafka"]);
  // The database refuses two spellings of one key.
  await assert.rejects(db.skill.create({ data: { key: "React", name: "React" } }));
});

test("the catalogue is seeded once; seeding again adds nothing", opts, async () => {
  await useTestDatabase();
  const first = await repo.seedSkills();
  assert.ok(first > 100, `seeded ${first}`);
  assert.equal(await repo.seedSkills(), 0);
});

test("saves at the same moment never mix two skill lists", opts, async () => {
  await useTestDatabase();
  await addUsers("p1");
  const lists = Array.from({ length: 8 }, (_, i) => [`Tool ${i}a`, `Tool ${i}b`]);
  await Promise.all(lists.map((skills) => repo.saveProfile("p1", profile({ skills }))));
  const saved = (await repo.getProfile("p1")).skills;
  assert.ok(lists.some((l) => JSON.stringify(l) === JSON.stringify(saved)), `one whole list: ${saved}`);
});

test("what the browser sends is checked", opts, async () => {
  assert.equal(repo.parseCareerProfile({ name: "x" }), null, "needs a target role");
  const p = repo.parseCareerProfile({ targetRole: "  Data   Engineer ", experienceYears: "3", skills: ["SQL", "SQL", 5, ""], locations: "Pune", minSalaryLpa: -4 });
  assert.equal(p.targetRole, "Data Engineer");
  assert.equal(p.experienceYears, 3);
  assert.deepEqual(p.skills, ["SQL"]);
  assert.deepEqual(p.locations, []);
  assert.equal(p.minSalaryLpa, 0);
});

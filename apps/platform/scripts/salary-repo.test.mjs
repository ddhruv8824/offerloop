// The salary_observations table: one row per posting, newest sighting wins, 120 days, 4,000 rows.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skipWithoutDb, useTestDatabase } from "./test-db.mjs";

const DAY = 86_400_000;
let repo;

before(async () => {
  if (skipWithoutDb) return;
  await useTestDatabase();
  repo = await import("../src/lib/server/repos/salary.ts");
});
after(async () => {
  if (!skipWithoutDb) await (await import("@offerloop/database")).closeDatabase();
});

const obs = (jobId, over = {}) => ({ jobId, title: "Frontend Developer", company: "Acme", location: "Bangalore", min: 10, max: 18, source: "Hirist", seenAt: new Date().toISOString(), ...over });

test("saves sightings and reads them back exactly", { skip: skipWithoutDb }, async () => {
  await useTestDatabase();
  repo.clearSalaryCache();
  const a = obs("Hirist:1", { minExperience: 2, maxExperience: 5 });
  const b = obs("Hirist:2", { min: 0, max: 30 }); // "up to 30 LPA": no experience given
  assert.equal(await repo.recordObservations([a, b]), 2);
  const list = await repo.listObservations();
  assert.deepEqual(list.sort((x, y) => x.jobId.localeCompare(y.jobId)), [a, b]);
});

test("a newer sighting of the same posting replaces it; copying old data never does", { skip: skipWithoutDb }, async () => {
  await useTestDatabase();
  repo.clearSalaryCache();
  await repo.recordObservations([obs("Hirist:1", { max: 18 })]);
  // The same posting twice in one batch: the last one wins, without a database error.
  await repo.recordObservations([obs("Hirist:1", { max: 20 }), obs("Hirist:1", { max: 22 })]);
  repo.clearSalaryCache();
  assert.equal((await repo.listObservations())[0].max, 22);
  await repo.recordObservations([obs("Hirist:1", { max: 99 })], { keepExisting: true });
  repo.clearSalaryCache();
  assert.equal((await repo.listObservations())[0].max, 22, "kept");
});

test("postings older than 120 days are removed, and at most 4,000 kept (the newest)", { skip: skipWithoutDb }, async () => {
  await useTestDatabase();
  repo.clearSalaryCache();
  const now = Date.now();
  const at = (daysAgo) => new Date(now - daysAgo * DAY).toISOString();
  await repo.recordObservations([obs("old", { seenAt: at(121) }), obs("fresh", { seenAt: at(119) })], { now });
  repo.clearSalaryCache();
  assert.deepEqual((await repo.listObservations(now)).map((o) => o.jobId), ["fresh"]);

  const many = Array.from({ length: repo.MAX_OBSERVATIONS + 5 }, (_, i) => obs(`n${i}`, { seenAt: new Date(now - i * 1000).toISOString() }));
  await repo.recordObservations(many, { now });
  repo.clearSalaryCache();
  const kept = await repo.listObservations(now);
  assert.equal(kept.length, repo.MAX_OBSERVATIONS);
  assert.equal(kept[0].jobId, "n0", "newest kept");
  assert.ok(!kept.some((o) => o.jobId === `n${repo.MAX_OBSERVATIONS + 4}`), "oldest dropped");
});

test("reads are served from memory until something is recorded", { skip: skipWithoutDb }, async () => {
  await useTestDatabase();
  repo.clearSalaryCache();
  await repo.recordObservations([obs("Hirist:1")]);
  assert.equal((await repo.listObservations()).length, 1);
  const { database } = await import("@offerloop/database");
  await database().$executeRaw`DELETE FROM platform.salary_observations`;
  assert.equal((await repo.listObservations()).length, 1, "cached");
  await repo.recordObservations([obs("Hirist:2")]);
  assert.equal((await repo.listObservations()).length, 1, "recording refreshes it");
});

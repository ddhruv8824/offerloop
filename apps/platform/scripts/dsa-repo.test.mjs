// DSA progress in dsa_progress: one row per question while it's marked or saved, "My list" in
// the order questions were saved, each person's progress their own.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { addUsers, skipWithoutDb, useTestDatabase } from "./test-db.mjs";

let repo, db;
before(async () => {
  if (skipWithoutDb) return;
  await useTestDatabase();
  repo = await import("../src/lib/server/repos/dsa.ts");
  db = (await import("@offerloop/database")).database();
});
after(async () => {
  if (!skipWithoutDb) await (await import("@offerloop/database")).closeDatabase();
});
const opts = { skip: skipWithoutDb };
const mark = (slug, status) => ({ op: "status", slug, status });
const save = (slug, saved = true) => ({ op: "saved", slug, saved });

test("marks and the saved list, in order; a question with neither has no row", opts, async () => {
  await useTestDatabase();
  await addUsers("a", "b");
  for (const op of [mark("two-sum", "solved"), save("lru-cache"), save("two-sum"), mark("3sum", "revisit"), save("3sum"), save("lru-cache")]) {
    await repo.changeDsa("a", op);
  }
  assert.deepEqual(await repo.getDsa("a"), { status: { "two-sum": "solved", "3sum": "revisit" }, saved: ["lru-cache", "two-sum", "3sum"] }, "saving again keeps its place");
  assert.deepEqual(await repo.getDsa("b"), { status: {}, saved: [] });

  await repo.changeDsa("a", save("lru-cache", false));
  await repo.changeDsa("a", mark("two-sum", null));
  await repo.changeDsa("a", mark("3sum", "solved"));
  assert.deepEqual(await repo.getDsa("a"), { status: { "3sum": "solved" }, saved: ["two-sum", "3sum"] });
  assert.equal(await db.dsaProgress.count({ where: { userId: "a" } }), 2, "lru-cache's row is gone");
  await repo.changeDsa("b", mark("3sum", null)); // nothing to clear
  assert.equal(await db.dsaProgress.count({ where: { userId: "b" } }), 0);
});

test("bad changes are refused", opts, () => {
  for (const bad of [null, {}, { op: "status", slug: "../x", status: "solved" }, { op: "status", slug: "a", status: "done" }, { op: "saved", slug: "a", saved: "yes" }, { op: "drop", slug: "a" }]) {
    assert.equal(repo.parseDsaOp(bad), null, JSON.stringify(bad));
  }
  assert.deepEqual(repo.parseDsaOp({ op: "saved", slug: "two-sum", saved: false, extra: 1 }), { op: "saved", slug: "two-sum", saved: false });
});

test("importing old progress: only into someone with none, saved order kept", opts, async () => {
  await useTestDatabase();
  await addUsers("a");
  const old = { status: { "two-sum": "solved", "x/../y": "solved", "lru-cache": "nope" }, saved: ["lru-cache", "two-sum", 7] };
  assert.equal(await repo.importDsa("a", old), 2);
  assert.deepEqual(await repo.getDsa("a"), { status: { "two-sum": "solved" }, saved: ["lru-cache", "two-sum"] });
  assert.equal(await repo.importDsa("a", old), 0, "again: nothing");
  assert.equal(await repo.importDsa("a", null), 0);
});

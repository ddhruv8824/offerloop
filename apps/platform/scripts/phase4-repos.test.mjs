// Run: TEST_DATABASE_URL=postgres://… node --import tsx --test scripts/phase4-repos.test.mjs
//
// The tables that replaced the last key/value documents: approval links (one row per link,
// by hash; expiry, a run's new links retire its old ones, each person's own, removed with the
// run), the job agent's key (by hash; one per person), salary sample times, and the
// offerloop-kv.ts script that backs up and removes the old table (only when it's safe).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { addWorkflow, dropLegacyKv, setLegacyKv, skipWithoutDb, TEST_DB, useTestDatabase } from "./test-db.mjs";

let links, helpers, agents, salary, db;
before(async () => {
  if (skipWithoutDb) return;
  await useTestDatabase();
  links = await import("../src/lib/server/repos/approval-links.ts");
  helpers = await import("../src/lib/server/approval-links.ts");
  agents = await import("../src/lib/server/repos/agent-keys.ts");
  salary = await import("../src/lib/server/repos/salary.ts");
  db = (await import("@offerloop/database")).database();
});
after(async () => {
  if (skipWithoutDb) return;
  await (await import("@offerloop/database")).closeDatabase();
});
const opts = { skip: skipWithoutDb };

const job = (id, score) => ({ id, score, title: id, company: "C", url: `https://x.example/${id}` });

async function waitingRun(uid, id, jobs = [job("j1", 90), job("j2", 80), job("j3", 70), job("j4", 60)]) {
  await addWorkflow(uid, `wf-${id}`);
  const now = new Date();
  await db.workflowRun.create({
    data: { id, userId: uid, workflowId: `wf-${id}`, workflowName: "W", startedBy: "manual", status: "waiting_approval", startedAt: now, cursor: 0, steps: [], jobs },
  });
  return { id, jobs };
}

test("approval links: made per run, found by token, a run's new links retire its old ones", opts, async () => {
  await useTestDatabase();
  const run = await waitingRun("al-1", "run-al-1");
  const made = await links.makeLinksForRun("al-1", run);
  assert.equal(made.single.length, helpers.MAX_SINGLE_LINKS);
  assert.deepEqual(made.single.map((s) => s.jobId), ["j1", "j2", "j3"], "best first");
  assert.equal(await db.approvalLink.count({ where: { userId: "al-1" } }), 5);
  const rows = await db.approvalLink.findMany();
  assert.ok(!JSON.stringify(rows).includes(made.all), "only hashes are stored");

  const all = await links.lookupApprovalLink(made.all);
  assert.deepEqual([all.uid, all.link.runId, all.link.action, all.link.jobIds], ["al-1", run.id, "approve", "all"]);
  assert.deepEqual((await links.lookupApprovalLink(made.single[1].token)).link.jobIds, ["j2"]);
  assert.equal((await links.lookupApprovalLink(made.skip)).link.action, "skip");
  assert.equal(await links.lookupApprovalLink("not-a-real-token-xyz"), null);
  assert.equal(await links.lookupApprovalLink("../../etc"), null);

  // Sent again: the old links stop working.
  const again = await links.makeLinksForRun("al-1", run);
  assert.equal(await links.lookupApprovalLink(made.all), null);
  assert.ok(await links.lookupApprovalLink(again.all));
  assert.equal(await db.approvalLink.count({ where: { userId: "al-1" } }), 5);

  // Approved: every link for the run goes.
  await links.deleteRunLinks("al-1", run.id);
  assert.equal(await links.lookupApprovalLink(again.all), null);
  assert.equal(await db.approvalLink.count(), 0);
});

test("approval links: expired ones don't work and are cleared; deleting the run removes them", opts, async () => {
  await useTestDatabase();
  const a = await waitingRun("al-2", "run-al-2a");
  const b = await waitingRun("al-2", "run-al-2b");
  const made = await links.makeLinksForRun("al-2", a);
  await db.approvalLink.updateMany({ where: { runId: a.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal(await links.lookupApprovalLink(made.all), null, "expired");
  await links.makeLinksForRun("al-2", b);
  assert.equal(await db.approvalLink.count({ where: { runId: a.id } }), 0, "expired links cleared when new ones are made");
  await db.workflowRun.delete({ where: { id: b.id } });
  assert.equal(await db.approvalLink.count(), 0, "removed with their run");
});

test("approval links: each person's own — a link can't point to another person's run", opts, async () => {
  await useTestDatabase();
  const theirs = await waitingRun("al-3", "run-al-3");
  await waitingRun("al-4", "run-al-4");
  await assert.rejects(links.makeLinksForRun("al-4", theirs), "a run of someone else's is refused by the database");
  assert.equal(await db.approvalLink.count(), 0);
  // Two waiting runs at once for one person: both sets of links work.
  const [x, y] = await Promise.all([links.makeLinksForRun("al-3", theirs), links.makeLinksForRun("al-4", { id: "run-al-4", jobs: [job("k", 1)] })]);
  assert.ok((await links.lookupApprovalLink(x.all)) && (await links.lookupApprovalLink(y.all)));
});

test("approval links: making a run's links twice at once leaves one working set", opts, async () => {
  await useTestDatabase();
  const run = await waitingRun("al-5", "run-al-5");
  await Promise.all([links.makeLinksForRun("al-5", run), links.makeLinksForRun("al-5", run)]);
  assert.equal(await db.approvalLink.count({ where: { userId: "al-5" } }), 5);
});

test("the job agent's key: one per person, found by hash, check-ins and problems", opts, async () => {
  await useTestDatabase();
  await addWorkflow("ak-1", "wf-ak-1");
  await addWorkflow("ak-2", "wf-ak-2");
  const auth = await import("../src/lib/server/agent-auth.ts");
  const key = await auth.createAgentKey("ak-1");
  assert.match(key, /\S{20,}/);
  const row = await db.agentKey.findUnique({ where: { userId: "ak-1" } });
  assert.ok(!JSON.stringify(row).includes(key), "only the hash is stored");
  assert.equal(await agents.getAgentStatus("ak-2"), null);
  const req = (k) => new Request("http://x/api/agent/hello", { headers: { authorization: `Bearer ${k}` } });
  assert.equal(await auth.agentUser(req(key)), "ak-1");
  assert.equal(await auth.agentUser(req("wrong-key-0000000000000000")), null);

  await agents.agentCheckedIn("ak-1", "Logged out of Hirist");
  const status = await agents.getAgentStatus("ak-1");
  assert.equal(status.problem.message, "Logged out of Hirist");
  assert.ok(status.lastSeenAt);
  await agents.agentCheckedIn("ak-1", null);
  assert.equal((await agents.getAgentStatus("ak-1")).problem, null);

  // A new key replaces the old one; the old stops working.
  const second = await auth.createAgentKey("ak-1");
  assert.equal(await auth.agentUser(req(key)), null);
  assert.equal(await auth.agentUser(req(second)), "ak-1");
  assert.equal(await db.agentKey.count(), 1);
  await auth.revokeAgentKey("ak-1");
  assert.equal(await auth.agentUser(req(second)), null);
});

test("salary samples: the later time always wins", opts, async () => {
  await useTestDatabase();
  assert.equal(await salary.lastMarketScan("backend"), null);
  await salary.markMarketScanned("backend", new Date("2026-12-02T00:00:00.000Z"));
  await salary.markMarketScanned("backend", new Date("2026-12-01T00:00:00.000Z"));
  assert.equal((await salary.lastMarketScan("backend")).toISOString(), "2026-12-02T00:00:00.000Z");
  await salary.markMarketScanned("backend");
  assert.ok((await salary.lastMarketScan("backend")).getTime() > Date.parse("2026-12-02T00:00:00.000Z"));
});

/* ── scripts/offerloop-kv.ts ── */

const platformDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function kvScript(...args) {
  try {
    const out = execFileSync(process.execPath, ["--import", "tsx", "--no-warnings", "scripts/offerloop-kv.ts", ...args], {
      cwd: platformDir,
      env: { ...process.env, DATABASE_URL: TEST_DB },
      encoding: "utf8",
      stdio: "pipe",
    });
    return { code: 0, out };
  } catch (err) {
    return { code: err.status, out: `${err.stdout}${err.stderr}` };
  }
}

test("offerloop-kv.ts: verify, back up, refuse an unsafe drop, drop, restore", { ...opts, timeout: 120_000 }, async () => {
  await useTestDatabase();
  const dir = mkdtempSync(path.join(tmpdir(), "offerloop-kv-"));
  await setLegacyKv({
    "accounts/invites": { codes: [{ code: "OL-KEEP-0001", maxUses: 0, uses: 0, createdAt: "2026-10-01T00:00:00.000Z" }] },
    ["redline/jd_cache/v2-" + "a".repeat(64)]: { company: "Acme" },
  });
  const dm = await import("../src/lib/server/data-migrations.ts");

  // Before the copy: steps unfinished, invite missing → verify fails, drop refuses.
  let r = kvScript("verify");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /copy steps not finished/);
  const file = path.join(dir, "kv.jsonl");
  r = kvScript("backup", "--out", file);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Backed up 2 rows/);
  r = kvScript("drop", "--backup", file, "--yes-drop-offerloop-kv");
  assert.equal(r.code, 1);
  assert.match(r.out, /copy steps not finished/);

  // After the copy: verify passes.
  await dm.runDataMigrations(() => {});
  r = kvScript("verify");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Everything in offerloop_kv is in the tables/);

  // Without the confirmation flag, or with a backup that no longer matches: refused.
  r = kvScript("drop", "--backup", file);
  assert.equal(r.code, 1);
  await db.$executeRaw`UPDATE public.offerloop_kv SET value = '{"codes":[]}' WHERE key = 'accounts/invites'`;
  r = kvScript("drop", "--backup", file, "--yes-drop-offerloop-kv");
  assert.equal(r.code, 1);
  assert.match(r.out, /doesn't match/);
  const lines = readFileSync(file, "utf8").trim().split("\n");
  writeFileSync(path.join(dir, "short.jsonl"), lines.slice(0, 2).join("\n") + "\n");
  r = kvScript("drop", "--backup", path.join(dir, "short.jsonl"), "--yes-drop-offerloop-kv");
  assert.equal(r.code, 1);
  assert.equal((await db.$queryRaw`SELECT to_regclass('public.offerloop_kv')::text AS t`)[0].t, "offerloop_kv", "still there");

  // A fresh backup, then the drop goes through; the site's tables are untouched.
  const fresh = path.join(dir, "fresh.jsonl");
  assert.equal(kvScript("backup", "--out", fresh).code, 0);
  assert.equal(kvScript("backup", "--out", fresh).code, 1, "never overwrites a backup");
  r = kvScript("drop", "--backup", fresh, "--yes-drop-offerloop-kv");
  assert.equal(r.code, 0, r.out);
  assert.equal((await db.$queryRaw`SELECT to_regclass('public.offerloop_kv')::text AS t`)[0].t, null);
  assert.equal(await db.inviteCode.count({ where: { code: "OL-KEEP-0001" } }), 1);
  assert.match(kvScript("verify").out, /already removed/);

  // And back, if ever needed.
  r = kvScript("restore", "--backup", fresh);
  assert.equal(r.code, 0, r.out);
  const back = await db.$queryRaw`SELECT key, value FROM public.offerloop_kv ORDER BY key`;
  assert.deepEqual(back.map((b) => b.key), ["accounts/invites", "redline/jd_cache/v2-" + "a".repeat(64)]);
  assert.equal(back[0].value, '{"codes":[]}');
});

test("the site works without offerloop_kv", opts, async () => {
  await useTestDatabase();
  await dropLegacyKv();
  try {
    const members = await import("../src/lib/server/auth/members.ts");
    const invite = await members.createInvite("x", 0);
    assert.ok((await members.listInvites()).some((c) => c.code === invite.code));
    await waitingRun("nokv", "run-nokv");
    const made = await links.makeLinksForRun("nokv", { id: "run-nokv", jobs: [job("a", 1)] });
    assert.ok(await links.lookupApprovalLink(made.all));
    const legacy = await import("../src/lib/server/legacy.ts");
    await legacy.moveLegacyData("nokv");
    assert.equal((await legacy.legacyOwner()).uid, "nokv");
  } finally {
    await setLegacyKv({});
  }
});

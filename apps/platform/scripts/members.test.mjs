// Members are rows in the users table; invite codes in invite_codes, codes entered at sign-up
// in pending_signups.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skipWithoutDb, useTestDatabase } from "./test-db.mjs";

process.env.ADMIN_EMAILS = "Owner@Example.com";
process.env.INVITE_CODES = "FRIENDS2026";
delete process.env.SIGNUP_MODE;

let m;
before(async () => {
  if (skipWithoutDb) return;
  await useTestDatabase();
  m = await import("../src/lib/server/auth/members.ts");
});
after(async () => {
  if (skipWithoutDb) return;
  await (await import("@offerloop/database")).closeDatabase();
});
const user = (id, email) => ({ id, email });
const opts = { skip: skipWithoutDb };

test("admins get in without a code; others need one", opts, async () => {
  assert.equal((await m.ensureMember(user("u-admin", "owner@example.com")))?.role, "admin");
  assert.equal(await m.ensureMember(user("u-1", "someone@example.com")), null);
});

test("a code from the admin page works the set number of times, and can be turned off", opts, async () => {
  const invite = await m.createInvite("for Priya", 1);
  assert.match(invite.code, /^OL-[0-9A-F]{4}-[0-9A-F]{4}$/);
  const joined = await m.redeemInvite(user("u-2", "priya@example.com"), invite.code.toLowerCase());
  assert.equal(typeof joined === "object" && joined.role, "member");
  assert.equal(await m.redeemInvite(user("u-3", "other@example.com"), invite.code), "That invite code has been used up.");
  const many = await m.createInvite("group", 0);
  await m.setInviteDisabled(many.code, true);
  assert.equal(await m.redeemInvite(user("u-4", "x@example.com"), many.code), "That invite code isn't valid.");
  assert.equal(await m.redeemInvite(user("u-4", "x@example.com"), "nope"), "That invite code isn't valid.");
});

test("codes from INVITE_CODES never run out", opts, async () => {
  for (const id of ["u-5", "u-6"]) assert.equal(typeof (await m.redeemInvite(user(id, `${id}@example.com`), " friends2026 ")), "object");
});

test("a code entered at sign-up makes the first sign-in a member", opts, async () => {
  assert.equal(await m.holdInviteForEmail("New@Example.com", "FRIENDS2026"), null);
  assert.equal(await m.holdInviteForEmail("bad@example.com", "WRONG"), "That invite code isn't valid.");
  assert.equal((await m.ensureMember(user("u-7", "new@example.com")))?.invite, "FRIENDS2026");
  assert.equal(await m.ensureMember(user("u-8", "bad@example.com")), null);
});

test("member list and ids", opts, async () => {
  const ids = await m.memberIds();
  for (const id of ["u-admin", "u-2", "u-5", "u-6", "u-7"]) assert.ok(ids.includes(id), id);
  assert.ok(!ids.includes("u-1"));
  const list = await m.listMembers();
  assert.equal(list.find((x) => x.uid === "u-admin")?.email, "owner@example.com");
});

test("the last use of a code goes to exactly one of two people redeeming at once", opts, async () => {
  const invite = await m.createInvite("one seat", 1);
  const results = await Promise.all([
    m.redeemInvite(user("u-race-1", "race1@example.com"), invite.code),
    m.redeemInvite(user("u-race-2", "race2@example.com"), invite.code),
  ]);
  assert.equal(results.filter((r) => typeof r === "object").length, 1);
  assert.deepEqual(results.filter((r) => typeof r === "string"), ["That invite code has been used up."]);
  const { database } = await import("@offerloop/database");
  const row = await database().inviteCode.findUnique({ where: { code: invite.code } });
  assert.equal(row.uses, 1);
  assert.equal((await m.listInvites()).find((c) => c.code === invite.code)?.uses, 1);
});

test("a code held for an email is taken once, and stored only by the email's hash", opts, async () => {
  assert.equal(await m.holdInviteForEmail("twice@example.com", "FRIENDS2026"), null);
  const { database } = await import("@offerloop/database");
  const rows = await database().pendingSignup.findMany();
  assert.ok(rows.every((r) => /^[0-9a-f]{40}$/.test(r.emailHash)));
  assert.ok(!JSON.stringify(rows).includes("twice@"));
  const [a, b] = await Promise.all([m.ensureMember(user("u-t1", "twice@example.com")), m.ensureMember(user("u-t2", "twice@example.com"))]);
  assert.equal([a, b].filter(Boolean).length, 1);
});

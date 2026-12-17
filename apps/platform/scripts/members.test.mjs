// Members are rows in the users table (invite codes are still in the key/value store).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { skipWithoutDb, useTestDatabase } from "./test-db.mjs";

process.env.OFFERLOOP_DATA_DIR = mkdtempSync(path.join(tmpdir(), "offerloop-members-"));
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
  await (await import("@offerloop/storage")).closeStorage();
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

test("a member kept where members were before the users table still gets in (and is moved)", opts, async () => {
  const { openStorage } = await import("@offerloop/storage");
  const accounts = openStorage({ fileRoot: process.env.OFFERLOOP_DATA_DIR, namespace: "accounts" });
  await accounts.set("members/u-old", { uid: "u-old", email: "old@example.com", role: "member", joinedAt: "2026-01-02T03:04:05.000Z", invite: "X" });
  const member = await m.getMember("u-old");
  assert.equal(member?.email, "old@example.com");
  const { database } = await import("@offerloop/database");
  const row = await database().user.findUnique({ where: { id: "u-old" } });
  assert.equal(row?.joinedAt.toISOString(), "2026-01-02T03:04:05.000Z");
  // The old record is left where it was.
  assert.ok(await accounts.get("members/u-old"));
});

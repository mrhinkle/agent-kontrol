import { test } from "node:test";
import assert from "node:assert/strict";
import { pushSender, staleP0s, type P0Candidate } from "../src/lib/p0-alert";

const now = new Date("2026-12-25T12:00:00Z");
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
const task = (over: Partial<P0Candidate>): P0Candidate => ({
  id: 1, title: "x", status: "queued", priority: 0, claimed_at: null, created_at: ago(10), ...over,
});
const ids = (tasks: P0Candidate[]) => staleP0s(tasks, now).map((s) => s.id);

test("priority 0, or priority 1 with the word P0", () => {
  assert.deepEqual(ids([
    task({ id: 1 }),
    task({ id: 2, priority: 1, title: "P0: outage" }),
    task({ id: 3, priority: 1, title: "outage" }),
    task({ id: 4, priority: 1, title: "XP01 cleanup" }),
    task({ id: 5, priority: 2, title: "P0 later" }),
  ]), ["1", "2"]);
});

test("only queued and unclaimed tasks count", () => {
  assert.deepEqual(ids([task({ status: "in_progress" }), task({ claimed_at: ago(1) })]), []);
});

test("must be older than five minutes", () => {
  assert.deepEqual(ids([task({ id: 1, created_at: ago(5) }), task({ id: 2, created_at: ago(5.1) })]), ["2"]);
});

test("unparseable or missing creation time counts", () => {
  const found = staleP0s([task({ id: 1, created_at: "soon" }), task({ id: 2, created_at: null })], now);
  assert.deepEqual(found.map((s) => [s.id, s.ageMinutes]), [["1", null], ["2", null]]);
});

test("push is off until a channel is fully configured", () => {
  assert.equal(pushSender({}), null);
  assert.equal(pushSender({ WATCH_SLACK_WEBHOOK: "https://example.com/hook" }), null);
  assert.equal(pushSender({ WATCH_TELEGRAM_TOKEN: "1:abc" }), null);
  assert.notEqual(pushSender({ WATCH_TELEGRAM_TOKEN: "1:abc", WATCH_TELEGRAM_CHAT: "-5" }), null);
});

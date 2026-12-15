import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWatch, checkWatch, matchesAgent } from "../../src/lib/fleet-monitor";
import { demoFleet } from "../../src/lib/demo-data";

test("watch by exact ID and distinguish overdue, on time and never seen", () => {
  const rules = parseWatch("build-a 60\nbuild-b 5\n\nnightly 1440");
  const latest = "2026-12-14T00:00:00Z";
  const rows = checkWatch(rules, ["build-a", "build-b"].map(id => ({ id, last_seen_at: latest })), Date.parse(latest) + 3600_000);
  assert.deepEqual(rows.map(r => r.state), ["current", "overdue", "missing"]);
  assert.deepEqual(parseWatch("   "), []);
  for (const text of ["bad_id 5", "ok 0", "ok 1.5", "ok 99 more", "ok 5\nok 6", "ok 10081", "secret=never"]) {
    assert.throws(() => parseWatch(text), /Line/);
  }
});

test("watch rules reject invalid times and do not hide future reports", () => {
  for (const last_seen_at of [null, "invalid", "2099-01-01"]) {
    assert.equal(checkWatch(parseWatch("build 30"), [{id:"build", last_seen_at}], 1234)[0].state, "unknown");
  }
});

test("search and health filters preserve failures even when offline or reporting heartbeats", () => {
  const agent = demoFleet().agents.find(a => a.derived_status === "offline")!;
  assert.equal(matchesAgent(agent, "issues", "Hermes", { failed: 1, errors: 0 }), true);
  assert.equal(matchesAgent(agent, "issues", "", { failed: 0, errors: 0 }), false);
  assert.equal(matchesAgent(agent, "issues", "other", { failed: 1, errors: 0 }), false);
  assert.equal(matchesAgent(agent, "offline", agent.machine!, undefined), true);
  assert.equal(matchesAgent({ ...agent, derived_status:"done" }, "issues", "", { failed: 0, errors: 1 }), true);
});

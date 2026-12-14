import assert from "node:assert/strict";
import { test } from "node:test";
import { dayStart, summarizeDay, type RunRow } from "../../src/lib/fleet-today";
import { GET } from "../../src/app/api/fleet/today/route";

test("New York calendar day includes both fall hours and excludes the previous evening", () => {
  for (const [now, want] of [
    ["2026-03-09T03:59:59Z", "2026-03-08T05:00:00.000Z"],
    ["2026-03-09T04:00:00Z", "2026-03-09T04:00:00.000Z"],
    ["2026-11-02T04:59:59Z", "2026-11-01T04:00:00.000Z"],
    ["2026-11-02T05:00:00Z", "2026-11-02T05:00:00.000Z"],
  ]) assert.equal(dayStart(new Date(now)), want);
});

const now = new Date("2026-06-01T15:00:00Z");
const run = {
  schema: "mc.run.v2", role: "worker", run_id: "11111111-1111-4111-8111-111111111111",
  started_at: "2026-06-01T13:00:00Z", ended_at: "2026-06-01T13:01:00Z", duration_ms: 60000,
  outcome: "completed", usage_scope: "run", usage_complete: true,
  model_usage: [{ model: "gpt-example", input_tokens: 150, output_tokens: 20, cache_read_tokens: 50 }],
};
const row: RunRow = { id: 1, kind: "run_complete", agent_id: "ci", created_at: now, detail: run, project: "org/service" };

test("count outcomes by completion, scoped to agent and run, without double counting cached tokens", () => {
  const day = summarizeDay(now, [row, row, { ...row, agent_id: "second" },
    { ...row, detail: { ...run, run_id: "22222222-2222-4222-8222-222222222222",
      started_at: "2026-06-01T03:00:00Z", ended_at: "2026-06-01T03:01:00Z" } },
    { ...row, detail: { ...run, run_id: "33333333-3333-4333-8333-333333333333",
      started_at: "2026-06-01T16:00:00Z", ended_at: "2026-06-01T16:01:00Z" } },
  ], [], []);
  assert.equal(day.agents.length, 2);
  assert.equal(day.agents[0].completed, 1);
  assert.equal(day.agents[0].tokens, 170);
  assert.equal(day.agents[0].project, "org/service");
  assert.equal(day.agents[0].cost, null);
});

test("errors stay visible without a session and are different from reported run failures", () => {
  const wrapper = { ...row, kind: "error", agent_id: "fleet-dispatch-runner", detail: { outcome: "timeout", event_id: "e1" } };
  const day = summarizeDay(now, [wrapper, wrapper, { ...row, detail: null }],
    [{ agent_id: "runner", errors: "1", activity: "0" }],
    [{ agent_id: "runner", tasks: "2", priced: "1", cost: "0.00" }]);
  const failure = day.agents.find(a => a.id === wrapper.agent_id)!;
  assert.equal(failure.failed, 1);
  assert.equal(failure.tokens, null);
  assert.equal(day.invalid, 1);
  const agent = day.agents.find(a => a.id === "runner")!;
  assert.equal(agent.errors, 1);
  assert.equal(agent.failed, 0);
  assert.equal(agent.cost, 0);
  assert.equal(agent.priced, 1);
  assert.equal(agent.tasks, 2);
});

test("operator-only counts refuse agent and legacy authorization headers even in demo", async () => {
  const req = new Request("https://example.invalid/api/fleet/today", { headers: { authorization: "Bearer invalid" } });
  assert.equal((await GET(req)).status, 401);
});

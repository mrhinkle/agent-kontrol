import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LegendPanel } from "../../src/components/gibson/hud";
import {
  DOCK_MIN_ARC,
  aggregate,
  deriveBanner,
  deriveCounts,
  layoutDocks,
  normalizeAgentStatus,
  shortLabel,
} from "../../src/lib/gibson-derive";
import { AGENT_STATUS_COLORS, platformShape, STATUS_COLORS } from "../../src/lib/gibson-types";
import type { Event, FleetAgent, FleetResponse, Task } from "../../src/lib/types";

// Synthetic data only — ids, sessions and costs are made up.
const NOW = Date.parse("2026-10-05T20:00:00Z");
const ago = (m: number) => new Date(NOW - m * 60_000).toISOString();

function agent(id: string, platform: string, machine: string | null, status: FleetAgent["derived_status"], project: string | null, name?: string): FleetAgent {
  const open = status === "active" || status === "waiting";
  const session = { id: `s-${id}`, agent_id: id, project, status, summary: open ? `working on ${project}` : null, started_at: ago(30), ended_at: open ? null : ago(5), updated_at: ago(2) };
  return {
    id, platform, machine, display_name: name ?? null, last_seen_at: ago(1), derived_status: status, pending_messages: 0, unread_replies: 0,
    current_session: open ? session : null, recent_sessions: [session],
  };
}

function task(id: number, project: string | null, status: Task["status"], extra: Partial<Task> = {}): Task {
  return {
    id, title: `task ${id}`, description: null, project, platform: "codex", machine: null, priority: 2, status,
    reviewer_platform: null, assigned_agent: null, session_id: null, result: null, cost_usd: null, created_by: "test",
    actor_type: null, actor_id: null,
    created_at: ago(120), claimed_at: null, updated_at: ago(10), completed_at: status === "done" ? ago(10) : null, ...extra,
  };
}

// Mirrors the shape of the live fleet the review found (9 agents, 3 machines).
const NINE: FleetAgent[] = [
  agent("hermes-carmack", "hermes", "mini", "active", "mission-control", "Carmack (mini)"),
  agent("hermes-mini", "hermes", "mini", "done", null, "Hermes (mini)"),
  agent("grok-mini", "grok", "mini", "active", "site", "Grok (mini)"),
  agent("codex-mini", "codex", "mini", "done", null, "Codex (mini)"),
  agent("claude-mini", "claude-code", "mini", "failed", "conf", "Claude Code (mini)"),
  agent("codex-mbp", "codex", "mbp", "active", "mission-control", "Codex (mbp)"),
  agent("claude-mbp", "claude-code", "mbp", "active", "Claude Cowork", "Claude Code (mbp)"),
  agent("grok-mbp", "grok", "mbp", "done", null),
  agent("merge-captain", "hermes", null, "active", "fleet", "Hermes Merge Captain"),
];

function fleet(agents: FleetAgent[], events: Event[] = []): FleetResponse {
  return { demo: false, agents, events, generated_at: ago(0) };
}

let eventId = 0;
function taskEvent(agentId: string, taskId: number, minutesAgo: number, detail: Record<string, unknown> = {}): Event {
  return { id: ++eventId, agent_id: agentId, session_id: null, kind: "status", title: null, detail: { task_id: taskId, ...detail }, created_at: ago(minutesAgo) };
}

describe("aggregate: every agent Fleet knows is drawn", () => {
  it("draws all nine agents, including idle ones with no project or tower", () => {
    const m = aggregate({ fleet: fleet(NINE), tasks: { tasks: [] }, progress: { alerts: [] }, now: NOW });
    assert.equal(m.orbs.length, 9);
    assert.deepEqual(new Set(m.orbs.map((o) => o.id)), new Set(NINE.map((a) => a.id)));
    assert.equal(m.counts.agents, 9);
  });

  it("draws agents on platforms with no known shape and agents with no machine", () => {
    const m = aggregate({ fleet: fleet([agent("x", "mystery-bot", null, "done", null)]), tasks: { tasks: [] }, progress: { alerts: [] }, now: NOW });
    assert.equal(m.orbs.length, 1);
    assert.equal(m.orbs[0].shape, "hex");
    assert.equal(m.orbs[0].machine, "unassigned");
  });

  it("only attaches active/waiting agents to a tower", () => {
    const m = aggregate({ fleet: fleet(NINE), tasks: { tasks: [] }, progress: { alerts: [] }, now: NOW });
    const byId = new Map(m.orbs.map((o) => [o.id, o]));
    assert.equal(byId.get("codex-mbp")?.towerId, "mission-control");
    assert.equal(byId.get("claude-mini")?.towerId, null);
    assert.equal(byId.get("grok-mbp")?.towerId, null);
  });

  it("links an agent to its open assigned task", () => {
    const m = aggregate({ fleet: fleet(NINE), tasks: { tasks: [task(7, "mission-control", "running", { assigned_agent: "codex-mbp" })] }, progress: null, now: NOW });
    assert.deepEqual(m.orbs.find((o) => o.id === "codex-mbp")?.currentTask, { id: 7, title: "task 7", status: "running" });
  });

  it("an idle agent keeps a stale assignment as assigned, not current", () => {
    const m = aggregate({ fleet: fleet(NINE), tasks: { tasks: [task(8, "app-server", "claimed", { assigned_agent: "grok-mbp" })] }, progress: null, now: NOW });
    const grok = m.orbs.find((o) => o.id === "grok-mbp");
    assert.equal(grok?.status, "done");
    assert.equal(grok?.currentTask, null);
    assert.deepEqual(grok?.assignedTask, { id: 8, title: "task 8", status: "claimed" });
  });
});

describe("counts are derived from drawn data", () => {
  it("tower count equals towers drawn (projects from tasks + active sessions)", () => {
    const m = aggregate({ fleet: fleet(NINE), tasks: { tasks: [task(1, "site", "queued"), task(2, "conf", "failed")] }, progress: { alerts: [] }, now: NOW });
    assert.equal(m.counts.towers, m.towers.length);
    assert.deepEqual(m.towers.map((t) => t.label).sort(), ["Claude Cowork", "conf", "fleet", "mission-control", "site"]);
    assert.equal(m.counts.openFloors, 2);
    assert.equal(m.counts.failedTasks, 1);
  });

  it("ignores failed tasks older than 24h and done tasks older than 7d", () => {
    const m = aggregate({
      fleet: fleet([]),
      tasks: { tasks: [task(1, "p", "failed", { updated_at: ago(60 * 30) }), task(2, "p", "done", { completed_at: ago(60 * 24 * 8) })] },
      progress: { alerts: [] },
      now: NOW,
    });
    assert.equal(m.counts.towers, 0);
    assert.equal(m.counts.failedTasks, 0);
  });

  it("a reviewer platform alone draws no stream, whoever is online (#225)", () => {
    const tasks = { tasks: [task(1, "mission-control", "review", { reviewer_platform: "grok" }), task(2, "mission-control", "review", { reviewer_platform: "nobody" })] };
    const m = aggregate({ fleet: fleet(NINE), tasks, progress: { alerts: [] }, now: NOW });
    assert.equal(m.streams.length, 0);
    assert.equal(m.counts.streams, 0);
    assert.deepEqual(m.reviewDemand.map((d) => [d.taskId, d.platform]), [[1, "grok"], [2, "nobody"]]);
    assert.equal(m.counts.reviewTasks, 2);
  });

  it("counts agents by status", () => {
    const m = aggregate({ fleet: fleet(NINE), tasks: { tasks: [] }, progress: { alerts: [] }, now: NOW });
    assert.deepEqual(m.counts.byStatus, { active: 5, waiting: 0, failed: 1, done: 3, offline: 0 });
    assert.equal(m.counts.machines, 3);
  });
});

// #225: reviewer_platform is a request. Only an agent's own report makes a handoff.
describe("review demand is not a review handoff", () => {
  const inReview = (extra: Partial<Task> = {}) => task(5, "site", "review", { reviewer_platform: "codex", assigned_agent: "claude-a", ...extra });
  const scene = (agents: FleetAgent[], events: Event[] = [], t: Task = inReview()) =>
    aggregate({ fleet: fleet(agents, events), tasks: { tasks: [t] }, progress: { alerts: [] }, now: NOW });
  const waiting = [{ taskId: 5, title: "task 5", towerId: "site", platform: "codex" }];
  const codexA = agent("codex-a", "codex", "mini", "active", "other");
  const codexB = agent("codex-b", "codex", "mbp", "active", "other");

  it("zero candidates: the task waits for a reviewer and stays discoverable", () => {
    const m = scene([agent("claude-a", "claude-code", "mini", "active", "site")]);
    assert.deepEqual(m.streams, []);
    assert.deepEqual(m.reviewDemand, waiting);
    assert.equal(m.counts.reviewTasks, 1);
  });

  it("one offline candidate: no edge to an agent that never accepted the task", () => {
    const m = scene([agent("codex-a", "codex", "mini", "offline", null)]);
    assert.deepEqual(m.streams, []);
    assert.equal(m.counts.streams, 0);
    assert.deepEqual(m.reviewDemand, waiting);
  });

  it("two active candidates: neither is chosen by ordering", () => {
    const m = scene([codexA, codexB]);
    assert.deepEqual(m.streams, []);
    assert.deepEqual(m.reviewDemand, waiting);
  });

  it("an identified reviewer gets the handoff, counted apart from demand", () => {
    // codex-b sorts first (machine "mbp"), so only the report can name codex-a.
    const m = scene([codexA, codexB], [taskEvent("codex-a", 5, 3, { role: "review" })]);
    assert.deepEqual(m.streams, [{ id: "stream-5", fromTowerId: "site", toPlatform: "codex", toAgentId: "codex-a", taskId: 5, engaged: true }]);
    assert.equal(m.counts.streams, 1);
    assert.deepEqual(m.reviewDemand, []);
  });

  it("a confirmed reviewer who is not active keeps the assignment but is not engaged", () => {
    for (const status of ["offline", "done", "waiting", "failed"] as const) {
      const m = scene([codexA, agent("codex-b", "codex", "mbp", status, null)], [taskEvent("codex-b", 5, 3, { role: "review" })]);
      assert.equal(m.streams.length, 1, status);
      assert.equal(m.streams[0].toAgentId, "codex-b", status);
      assert.equal(m.streams[0].engaged, false, status);
      assert.deepEqual(m.reviewDemand, [], status);
    }
  });

  it("a superseded revision: a review of an older head is not a handoff for the current one", () => {
    const stale = [taskEvent("codex-b", 5, 9, { role: "review", head_sha: "aaa111" }), taskEvent("claude-a", 5, 4, { head_sha: "bbb222" })];
    const m = scene([codexA, codexB], stale);
    assert.deepEqual(m.streams, []);
    assert.deepEqual(m.reviewDemand, waiting);
    // A review with no revision cannot be tied to the current head either.
    const blind = scene([codexA, codexB], [taskEvent("claude-a", 5, 9, { head_sha: "bbb222" }), taskEvent("codex-b", 5, 4, { role: "review" })]);
    assert.deepEqual(blind.streams, []);
    const current = scene([codexA, codexB], [...stale, taskEvent("codex-b", 5, 2, { role: "review", head_sha: "bbb222" })]);
    assert.equal(current.streams[0]?.toAgentId, "codex-b");
    assert.deepEqual(current.reviewDemand, []);
  });

  it("evidence for another task, platform, agent or attempt identifies nobody", () => {
    const fleetAgents = [codexA, agent("grok-a", "grok", "mini", "active", "other")];
    const cases: Array<[string, Event[], Task?]> = [
      ["another task", [taskEvent("codex-a", 6, 3, { role: "review" })]],
      ["not a review report", [taskEvent("codex-a", 5, 3)]],
      ["another platform", [taskEvent("grok-a", 5, 3, { role: "review" })]],
      ["unknown agent", [taskEvent("codex-z", 5, 3, { role: "review" })]],
      ["an earlier attempt", [taskEvent("codex-a", 5, 50, { role: "review" })], inReview({ claimed_at: ago(20) })],
    ];
    for (const [name, events, t] of cases) {
      const m = scene(fleetAgents, events, t);
      assert.deepEqual(m.streams, [], name);
      assert.deepEqual(m.reviewDemand, waiting, name);
    }
  });

  it("run telemetry is not a review report: a run_* event confirms nobody, whatever its outcome", () => {
    for (const outcome of ["completed", "failed", "timeout", "unavailable"]) {
      const run = { ...taskEvent("codex-a", 5, 3, { schema: "mc.run.v2", role: "review", outcome }), kind: "run_complete" };
      const m = scene([codexA, codexB], [run]);
      assert.deepEqual(m.streams, [], outcome);
      assert.deepEqual(m.reviewDemand, waiting, outcome);
    }
    const started = scene([codexA], [{ ...taskEvent("codex-a", 5, 3, { role: "review" }), kind: "run_start" }]);
    assert.deepEqual(started.streams, []);
    // The agent's own report still counts, and newer run telemetry does not displace it.
    const own = scene([codexA, codexB], [taskEvent("codex-a", 5, 6, { role: "review" }), { ...taskEvent("codex-b", 5, 2, { role: "review", outcome: "failed" }), kind: "run_complete" }]);
    assert.equal(own.streams[0]?.toAgentId, "codex-a");
  });

  it("a newer report from an agent that cannot be the reviewer does not hide a valid one", () => {
    const valid = taskEvent("codex-a", 5, 10, { role: "review" });
    for (const other of ["grok-a", "codex-z"]) {
      const m = scene([codexA, codexB, agent("grok-a", "grok", "mini", "active", "other")], [valid, taskEvent(other, 5, 3, { role: "review" })]);
      assert.equal(m.streams[0]?.toAgentId, "codex-a", other);
      assert.deepEqual(m.reviewDemand, [], other);
    }
    // Among agents on the requested platform the newest report still wins.
    const m = scene([codexA, codexB], [valid, taskEvent("codex-b", 5, 3, { role: "review" })]);
    assert.equal(m.streams[0]?.toAgentId, "codex-b");
  });

  it("a late review of an older head does not make that head the current one", () => {
    // The author names bbb222 first; the reviewer, still on aaa111, reports after it.
    const late = [taskEvent("claude-a", 5, 4, { head_sha: "bbb222" }), taskEvent("codex-b", 5, 2, { role: "review", head_sha: "aaa111" })];
    const m = scene([codexA, codexB], late);
    assert.deepEqual(m.streams, []);
    assert.deepEqual(m.reviewDemand, waiting);
    // Run telemetry for a review is a reviewer-side statement too.
    const run = { ...taskEvent("codex-b", 5, 1, { role: "review", head_sha: "aaa111" }), kind: "run_complete" };
    assert.deepEqual(scene([codexA, codexB], [...late, run]).streams, []);
    // With no head named outside a review, the report stands as before.
    assert.equal(scene([codexA, codexB], [late[1]]).streams[0]?.toAgentId, "codex-b");
  });

  it("a report that names the task id as text confirms the reviewer", () => {
    const m = scene([codexA, codexB], [taskEvent("codex-a", 5, 3, { role: "review", task_id: "5" })]);
    assert.equal(m.streams[0]?.toAgentId, "codex-a");
    assert.deepEqual(m.reviewDemand, []);
    for (const id of ["05", "5.0", " 5", "", null, 5.5]) {
      assert.deepEqual(scene([codexA], [taskEvent("codex-a", 5, 3, { role: "review", task_id: id })]).streams, [], String(id));
    }
  });

  it("an unclaimed task: a report from before the task existed confirms nobody", () => {
    const early = scene([codexA], [taskEvent("codex-a", 5, 200, { role: "review" })], inReview({ claimed_at: null, created_at: ago(120) }));
    assert.deepEqual(early.streams, []);
    assert.deepEqual(early.reviewDemand, waiting);
    const after = scene([codexA], [taskEvent("codex-a", 5, 100, { role: "review" })], inReview({ claimed_at: null, created_at: ago(120) }));
    assert.equal(after.streams[0]?.toAgentId, "codex-a");
  });

  it("counts carry review demand and unknown reviewers, apart from confirmed handoffs", () => {
    const m = scene([codexA], [], inReview());
    assert.deepEqual([m.counts.streams, m.counts.reviewDemand, m.counts.reviewUnknown], [0, 1, 0]);
    const unknown = scene([codexA], [], inReview({ claimed_at: ago(15 * 1440) }));
    assert.deepEqual([unknown.counts.reviewDemand, unknown.counts.reviewUnknown], [0, 1]);
    const confirmed = scene([codexA], [taskEvent("codex-a", 5, 3, { role: "review" })]);
    assert.deepEqual([confirmed.counts.streams, confirmed.counts.reviewDemand, confirmed.counts.reviewUnknown], [1, 0, 0]);
  });

  it("events that do not reach back to the claim: the reviewer is unknown, not known to be missing", () => {
    const noise = (n: number, kind = "status") => Array.from({ length: n }, (_, i) => ({ ...taskEvent("claude-a", 99, 1 + i / 10), kind }));
    const claimed = inReview({ claimed_at: ago(60) });
    const full = scene([codexA], noise(120), claimed);
    assert.deepEqual(full.streams, []);
    assert.deepEqual(full.reviewDemand, []);
    assert.deepEqual(full.reviewUnknown, waiting);
    // One short of the cap, or a cap reached only by background events: the window is whole.
    for (const events of [noise(119), [...noise(119), ...noise(40, "heartbeat")]]) {
      const m = scene([codexA], events, claimed);
      assert.deepEqual(m.reviewDemand, waiting);
      assert.deepEqual(m.reviewUnknown, []);
    }
    // A full window that still starts before the claim would hold any report.
    assert.deepEqual(scene([codexA], noise(120), inReview({ claimed_at: ago(5) })).reviewDemand, waiting);
    // Fleet keeps 14 days of events; with no claim time the task's creation bounds the search.
    assert.deepEqual(scene([codexA], [], inReview({ claimed_at: ago(15 * 1440) })).reviewUnknown, waiting);
    assert.deepEqual(scene([codexA], [], inReview({ created_at: ago(15 * 1440) })).reviewUnknown, waiting);
    // A report inside the window still confirms.
    assert.equal(scene([codexA], [...noise(120), taskEvent("codex-a", 5, 2, { role: "review" })], claimed).streams.length, 1);
  });

  it("Reviews rows in the key are plain buttons, not toggles (filters keep aria-pressed)", () => {
    const model = scene([codexA], [taskEvent("codex-a", 5, 3, { role: "review" })], inReview());
    const other = scene([codexA], [], inReview());
    const noop = () => {};
    (globalThis as { React?: unknown }).React = React; // tsx compiles hud.tsx with the classic JSX runtime
    for (const m of [model, other]) {
      const html = renderToStaticMarkup(createElement(LegendPanel, { model: m, statusFilter: [], platformFilter: [], onToggleStatus: noop, onTogglePlatforms: noop, onClear: noop, onSelectTask: noop }));
      const reviews = html.slice(html.indexOf("Reviews ("), html.indexOf("</section>", html.indexOf("Reviews (")));
      assert.match(reviews, /<button[^>]*>.*task #5/);
      assert.doesNotMatch(reviews, /aria-pressed/);
      assert.match(html, /aria-pressed="false"/);
    }
  });
});

describe("status mapping", () => {
  it("normalises unknown statuses to offline", () => {
    assert.equal(normalizeAgentStatus("active"), "active");
    assert.equal(normalizeAgentStatus("bogus"), "offline");
    assert.equal(normalizeAgentStatus(undefined), "offline");
  });

  it("status hues are distinct and never reused for platforms", () => {
    const hues = Object.values(AGENT_STATUS_COLORS);
    assert.equal(new Set(hues).size, hues.length);
    assert.equal(AGENT_STATUS_COLORS.active, STATUS_COLORS.running);
    assert.equal(AGENT_STATUS_COLORS.failed, STATUS_COLORS.failed);
  });

  it("maps platforms to shapes", () => {
    assert.equal(platformShape("claude-code"), "diamond");
    assert.equal(platformShape("cowork-cloud"), "diamond");
    assert.equal(platformShape("codex"), "cube");
    assert.equal(platformShape("grok"), "pyramid");
    assert.equal(platformShape("hermes"), "sphere");
    assert.equal(platformShape("other"), "hex");
  });
});

describe("banner", () => {
  const base = deriveCounts({ towers: [], orbs: [], streams: [], machines: [] }, 0);

  it("is NOMINAL only when nothing failed, nobody waits, and Progress has 0 needs-you", () => {
    assert.equal(deriveBanner(base).level, "nominal");
    assert.equal(deriveBanner(base).headline, "All systems nominal");
  });

  it("is critical when an agent failed", () => {
    const b = deriveBanner({ ...base, byStatus: { ...base.byStatus, failed: 1 } });
    assert.equal(b.level, "critical");
    assert.ok(b.items.some((i) => i.key === "failed-agents" && i.count === 1));
  });

  it("is critical when a task failed even if every agent is fine", () => {
    assert.equal(deriveBanner({ ...base, failedTasks: 2 }).level, "critical");
  });

  it("is attention when Progress has needs-you items", () => {
    const b = deriveBanner({ ...base, needsYou: 12 });
    assert.equal(b.level, "attention");
    assert.ok(b.items.some((i) => i.key === "needs-you" && i.label === "12 need you"));
    assert.ok(deriveBanner({ ...base, needsYou: 1 }).items.some((i) => i.key === "needs-you" && i.label === "1 needs you"));
  });

  it("is attention when an agent is waiting", () => {
    assert.equal(deriveBanner({ ...base, byStatus: { ...base.byStatus, waiting: 1 } }).level, "attention");
  });

  it("refuses to say NOMINAL when the progress feed is unavailable", () => {
    const b = deriveBanner({ ...base, needsYou: null });
    assert.equal(b.level, "unknown");
    assert.doesNotMatch(b.headline, /nominal/i);
  });

  it("the live-review scenario (1 failed agent, 1 failed task, 12 needs-you) is not nominal", () => {
    const m = aggregate({ fleet: fleet(NINE), tasks: { tasks: [task(2, "conf", "failed")] }, progress: { alerts: new Array(12).fill({}) }, now: NOW });
    assert.equal(m.banner.level, "critical");
    assert.deepEqual(m.banner.items.map((i) => i.key), ["failed-agents", "failed-tasks", "needs-you"]);
  });
});

describe("labels and docks never collide", () => {
  it("shortLabel drops the machine suffix, then truncates", () => {
    assert.equal(shortLabel("Codex (macbook-pro-4)", "macbook-pro-4"), "Codex");
    assert.equal(shortLabel("grok-macbook-pro-4", "macbook-pro-4"), "grok");
    assert.equal(shortLabel("Hermes Merge Captain", null), "Hermes Merge Capt…");
    assert.ok(shortLabel("x".repeat(60)).length <= 18);
  });

  it("neighbouring docks are at least DOCK_MIN_ARC apart, for any fleet size", () => {
    for (const n of [1, 3, 9, 24, 60]) {
      const agents = Array.from({ length: n }, (_, i) => ({ id: `a${i}`, machine: `m${i % 4}` }));
      const { docks, ringRadius } = layoutDocks(agents, 8);
      const pts = [...docks.values()];
      assert.equal(pts.length, n);
      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
          const d = Math.hypot(pts[i].x - pts[j].x, pts[i].z - pts[j].z);
          assert.ok(d >= DOCK_MIN_ARC * 0.95, `n=${n} docks ${i},${j} only ${d.toFixed(2)} apart (r=${ringRadius})`);
        }
      }
    }
  });

  it("the dock ring clears the towers and machine labels sit outside it", () => {
    const { ringRadius, machines } = layoutDocks([{ id: "a", machine: "m" }, { id: "b", machine: "n" }], 14);
    assert.ok(ringRadius >= 14 + 4.5);
    for (const m of machines) assert.ok(Math.hypot(m.x, m.z) >= ringRadius, `${m.machine} label inside the ring`);
  });

  it("groups docks by machine with machine labels", () => {
    const m = aggregate({ fleet: fleet(NINE), tasks: { tasks: [] }, progress: { alerts: [] }, now: NOW });
    assert.deepEqual(m.machines.map((x) => [x.machine, x.count]), [["mbp", 3], ["mini", 5], ["unassigned", 1]]);
  });
});

// #224: health is computed from every eligible task, not from the floors that fit the drawing budget.
describe("health is computed before the floor limit", () => {
  const empty = fleet([]);
  // Task 1 is the oldest and failed one minute ago; the rest are newer and queued.
  const queue = (n: number, oldest: Partial<Task> = { status: "failed", updated_at: ago(1) }): Task[] =>
    Array.from({ length: n }, (_, i) =>
      task(i + 1, "p", "queued", { created_at: ago(1000 - i), ...(i === 0 ? oldest : {}) }));
  const run = (tasks: Task[], extra: { partial?: boolean; progress?: { alerts: unknown[] } | null } = {}) =>
    aggregate({ fleet: empty, tasks: { tasks, partial: extra.partial }, progress: extra.progress === undefined ? { alerts: [] } : extra.progress, now: NOW });

  it("24 tasks: the failure is drawn and nothing is hidden", () => {
    const m = run(queue(24));
    assert.equal(m.counts.openFloors, 24);
    assert.equal(m.counts.openTasks, 24);
    assert.equal(m.counts.hiddenFloors, 0);
    assert.equal(m.counts.failedTasks, 1);
    assert.equal(m.banner.level, "critical");
    assert.deepEqual(m.towers[0].hidden, []);
  });

  it("25 tasks: the failure pushed past the floor limit still makes the banner critical", () => {
    const m = run(queue(25));
    assert.equal(m.towers[0].floors.length, 24);
    assert.ok(m.towers[0].floors.every((f) => f.status === "queued"));
    assert.equal(m.counts.openFloors, 24);
    assert.equal(m.counts.openTasks, 25);
    assert.equal(m.counts.hiddenFloors, 1);
    assert.equal(m.counts.failedTasks, 1);
    assert.equal(m.banner.level, "critical");
    assert.doesNotMatch(m.banner.headline, /nominal/i);
    assert.ok(m.banner.items.some((i) => i.key === "failed-tasks" && i.count === 1));
    // The omitted task stays inspectable as data, never as geometry.
    assert.deepEqual(m.towers[0].hidden.map((f) => [f.taskId, f.status]), [[1, "failed"]]);
  });

  it("a failure beyond the 24h window is not counted, drawn or hidden", () => {
    const m = run(queue(25, { status: "failed", updated_at: ago(60 * 24 + 1) }));
    assert.equal(m.counts.failedTasks, 0);
    assert.equal(m.counts.openTasks, 24);
    assert.equal(m.counts.hiddenFloors, 0);
    assert.equal(m.banner.level, "nominal");
  });

  it("hidden review and done tasks are counted and disclosed without being drawn", () => {
    const done = Array.from({ length: 25 }, (_, i) => task(100 + i, "p", "done", { completed_at: ago(i + 1) }));
    const m = run([...queue(25, { status: "review" }), ...done]);
    assert.equal(m.counts.reviewTasks, 1);
    assert.equal(m.towers[0].floors.length, 48);
    assert.equal(m.counts.hiddenFloors, 2);
    assert.deepEqual(m.towers[0].hidden.map((f) => f.status).sort(), ["done", "review"]);
  });

  it("partial task coverage is never nominal, and known failures keep priority", () => {
    const clean = run(queue(24, {}), { partial: true });
    assert.equal(clean.counts.tasksPartial, true);
    assert.equal(clean.banner.level, "unknown");
    assert.doesNotMatch(clean.banner.headline, /nominal/i);
    assert.ok(clean.banner.items.some((i) => i.key === "partial-tasks"));
    const failed = run(queue(25), { partial: true });
    assert.equal(failed.banner.level, "critical");
    assert.deepEqual(failed.banner.items.map((i) => i.key), ["failed-tasks", "partial-tasks"]);
    assert.equal(run(queue(24, {})).banner.level, "nominal");
  });

  it("an unavailable progress feed does not hide a failure beyond the floor limit", () => {
    assert.equal(run(queue(25), { progress: null }).banner.level, "critical");
    const quiet = run(queue(25, {}), { progress: null });
    assert.equal(quiet.banner.level, "unknown");
    assert.equal(quiet.counts.needsYou, null);
  });
});

import type { Agent, FleetAgent } from "./types";
import type { AgentDay } from "./fleet-today";

type Rule = { id: string; minutes: number };
export function parseWatch(input: string): Rule[] {
  const rules = new Map<string, Rule>();
  input.split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    const [id, value, extra] = line.trim().split(/\s+/);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id.length > 64 || !/^\d{1,5}$/.test(value) ||
        Number(value) < 1 || Number(value) > 10080 || extra || rules.has(id) || rules.size >= 200) {
      throw new Error("Line " + (i + 1) + " needs a unique agent slug and 1–10080 minutes. Limit 200 agents.");
    }
    rules.set(id, { id, minutes: Number(value) });
  });
  return [...rules.values()];
}

export function checkWatch(rules: Rule[], agents: Pick<Agent, "id" | "last_seen_at">[], now: number) {
  const seen = new Map(agents.map(a => [a.id, a.last_seen_at]));
  return rules.map(rule => {
    const last = seen.get(rule.id);
    const elapsed = now - Date.parse(last ?? "");
    const state = !seen.has(rule.id) ? "missing" :
      !Number.isFinite(elapsed) || elapsed < 0 ? "unknown" :
      elapsed > rule.minutes * 60000 ? "overdue" : "current";
    return { ...rule, state, last };
  });
}

export const FILTERS = { all: "All", issues: "Needs attention", active: "Working", offline: "Offline" };
export type Filter = keyof typeof FILTERS;

export function matchesAgent(a: FleetAgent, filter: Filter, query: string, today?: Pick<AgentDay, "failed" | "errors"> & { project?: string | null }) {
  const issue = a.derived_status === "failed" || a.derived_status === "waiting" || !!today?.failed || !!today?.errors;
  const text = [a.id, a.display_name, a.machine, a.platform, a.current_session?.project,
    a.recent_sessions[0]?.project, today?.project].join(" ").toLowerCase();
  return (filter === "all" || (filter === "issues" ? issue : filter === a.derived_status)) &&
    text.includes(query.trim().toLowerCase());
}

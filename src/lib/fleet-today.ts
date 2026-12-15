import { parseRunTelemetry } from "./run-telemetry";
import { wrapperRunView } from "./wrapper-runs";

export const ZONE = "America/New_York";
export const RUN_LIMIT = 2000;
const date = new Intl.DateTimeFormat("en-US", { dateStyle: "short", timeZone: ZONE });

// First millisecond of this local day, including the 23- and 25-hour days.
// Search absolute instants rather than using the server's local UTC offset.
export function dayStart(now: Date): string {
  const today = date.format(now);
  let high = now.getTime(), low = high - 26 * 3_600_000;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (date.format(mid) === today) high = mid;
    else low = mid;
  }
  return new Date(high).toISOString();
}

export interface RunRow {
  id: string | number;
  kind: string;
  agent_id: string;
  created_at: Date | string;
  detail: unknown;
  project: string | null;
}
type Count = number | string;
export type Activity = { agent_id: string; activity: Count; errors: Count };
export type TaskGroup = { agent_id: string | null; tasks: Count; priced: Count; cost: Count | null };

function blank(id: string) {
  return {
    id, completed: 0, failed: 0, metered: 0, tokens: null as number | null,
    errors: 0, activity: 0, tasks: 0, priced: 0, cost: null as number | null,
    project: null as string | null, lastRun: null as string | null,
  };
}

export type AgentDay = ReturnType<typeof blank>;

export function summarizeDay(now: Date, rows: RunRow[], activity: Activity[], tasks: TaskGroup[]) {
  const since = dayStart(now);
  const until = now.getTime();
  const start = Date.parse(since);
  const stats = new Map<string, AgentDay>();
  function agent(id: string) {
    if (!stats.has(id)) stats.set(id, blank(id));
    return stats.get(id)!;
  }
  for (const row of activity) {
    const entry = agent(row.agent_id);
    entry.activity = Number(row.activity);
    entry.errors = Number(row.errors);
  }

  let totalTasks = 0, priced = 0, cost = 0;
  for (const row of tasks) {
    totalTasks += Number(row.tasks);
    priced += Number(row.priced);
    cost += Number(row.cost);
    if (!row.agent_id) continue;
    const entry = agent(row.agent_id);
    entry.tasks += Number(row.tasks);
    entry.priced += Number(row.priced);
    if (row.cost != null) entry.cost = (entry.cost ?? 0) + Number(row.cost);
  }

  const seen = new Set<string>();
  let invalid = 0;
  for (const row of rows.slice(0, RUN_LIMIT)) {
    const run = row.kind === "run_complete" ? parseRunTelemetry(row.detail) : wrapperRunView(row)?.run;
    if (!run) {
      if (row.kind === "run_complete") invalid++;
      continue;
    }
    const at = Date.parse(run.ended_at);
    if (at < start || at > until) continue;
    const key = row.agent_id + ":" + run.run_id;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = agent(row.agent_id);
    if (run.outcome === "completed") entry.completed++;
    else entry.failed++;
    if (run.usage_complete) {
      entry.metered++;
      entry.tokens = (entry.tokens ?? 0) + run.model_usage.reduce(
        (n, m) => n + (m.input_tokens ?? 0) + (m.output_tokens ?? 0), 0,
      );
    }
    if (!entry.lastRun || at > Date.parse(entry.lastRun)) {
      entry.lastRun = run.ended_at;
      entry.project = row.project;
    }
  }
  return {
    since, until: now.toISOString(), timeZone: ZONE, agents: [...stats.values()],
    tasks: totalTasks, priced, cost: priced ? cost : null, invalid, truncated: rows.length > RUN_LIMIT,
  };
}

export type FleetDay = ReturnType<typeof summarizeDay> & {
  demo: boolean;
  // Last activity observed in usage facts, never a claim of invoice coverage.
  sources: { name: string; at: string }[] | null;
};

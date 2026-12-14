import { NextResponse } from "next/server";
import { publicError } from "@/lib/api-error";
import { requireDashboardSession } from "@/lib/auth";
import { isConfigured, sql, type SqlTag } from "@/lib/db";
import { demoFleet, demoTasks } from "@/lib/demo-data";
import { dayStart, RUN_LIMIT, summarizeDay, type Activity, type FleetDay, type RunRow, type TaskGroup } from "@/lib/fleet-today";
import { isUndefinedTableError } from "@/lib/usage-errors";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

async function usageSources(db: SqlTag, now: Date): Promise<FleetDay["sources"]> {
  try {
    const rows = await db`
      select name, max(last_seen_at) as at from (
        select last_seen_at, case
          when source = 'hermes_state' then 'Hermes'
          when source = 'claude_code' then 'Claude Code'
          when source = 'grok_cli' then 'Grok CLI'
          when source = 'provider_api' and account_id = 'openrouter-shared' then 'OpenRouter'
          when source = 'provider_api' and account_id = 'anthropic-api-org' then 'Claude API'
          when source = 'provider_api' and account_id = 'xai-api-team' then 'xAI'
        end as name
        from usage_facts where last_seen_at >= ${new Date(now.getTime() - 7 * 86400_000).toISOString()}
          and last_seen_at <= ${now.toISOString()}
      ) as recent where name is not null group by name
    `;
    return rows.map(row => ({ name: String(row.name), at: new Date(row.at).toISOString() }));
  } catch (e) {
    if (isUndefinedTableError(e)) return null;
    throw e;
  }
}

async function readDay(now: Date): Promise<FleetDay> {
  const since = dayStart(now), until = now.toISOString();
  const db = sql();
  const [rows, activity, tasks, sources] = await Promise.all([
    db`
      select e.id, e.agent_id, e.kind, e.detail, e.created_at, left(s.project, 140) as project
      from events e
      left join sessions s on s.id = e.session_id and s.agent_id = e.agent_id
      where e.created_at >= ${since} and e.created_at <= ${until}
        and (e.kind = 'run_complete' or (e.kind in ('milestone','error') and e.agent_id like 'fleet-%'))
      order by e.created_at desc, e.id desc limit ${RUN_LIMIT + 1}
    `,
    db`
      select agent_id, count(*) filter (where kind <> 'error') as activity,
        count(*) filter (where kind = 'error') as errors
      from events where created_at >= ${since} and created_at <= ${until}
        and kind in ('turn_start','milestone','status','session_end','error')
      group by agent_id
    `,
    db`
      select assigned_agent as agent_id, count(*) as tasks, count(cost_usd) as priced, sum(cost_usd) as cost
      from tasks where completed_at >= ${since} and completed_at <= ${until}
        and status in ('done','failed')
      group by assigned_agent
    `,
    usageSources(db, now),
  ]);
  return { ...summarizeDay(now, rows as RunRow[], activity as Activity[], tasks as TaskGroup[]), sources, demo: false };
}

function sample(now: Date): FleetDay {
  const since = dayStart(now);
  const activity = demoFleet().events.filter(e => e.created_at >= since && ["turn_start", "milestone", "status", "session_end"].includes(e.kind));
  const tasks = demoTasks().filter(t => t.status === "done" && t.completed_at && t.completed_at >= since);
  const counts = new Map<string, number>();
  for (const event of activity) counts.set(event.agent_id, (counts.get(event.agent_id) ?? 0) + 1);
  const at = new Date(now.getTime() - 120_000).toISOString();
  const runs: RunRow[] = [{
    id: 1, kind: "run_complete", agent_id: "cowork-cloud-1", created_at: at, project: "agent-kontrol",
    detail: {
      schema: "mc.run.v2", role: "worker", run_id: "11111111-1111-4111-8111-111111111111",
      started_at: new Date(now.getTime() - 180_000).toISOString(), ended_at: at, duration_ms: 60000,
      outcome: "completed", usage_scope: "run", usage_complete: true,
      model_usage: [{ model: "claude-demo", input_tokens: 12000, output_tokens: 900 }],
    },
  }];
  const day = summarizeDay(now, runs, [...counts].map(([agent_id, count]) => ({ agent_id, activity: count, errors: 0 })),
    tasks.map(t => ({ agent_id: t.assigned_agent, tasks: 1, priced: Number(t.cost_usd != null), cost: t.cost_usd })));
  return { ...day, demo: true, sources: [{ name: "Hermes", at: now.toISOString() }] };
}

/** Crosses fleet, task and usage boundaries. Never grant it to a fleet-only credential. */
export async function GET(req: Request) {
  const denied = await requireDashboardSession(req);
  if (denied) return denied;
  try {
    const now = new Date();
    return NextResponse.json(isConfigured() ? await readDay(now) : sample(now), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return publicError("[fleet today]", error);
  }
}

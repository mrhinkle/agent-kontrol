"use client";

import Link from "next/link";
import React, { useState } from "react";
import type { AgentDay, FleetDay } from "@/lib/fleet-today";
import { backlogSeries, sortRepos, SYNC_STALE_AFTER_MS } from "@/lib/progress-sort";
import type { ProgressResponse } from "@/lib/progress-types";
import { useFleetSnapshot } from "./use-fleet";
import { TimeAgo } from "./ui";

const number = new Intl.NumberFormat("en-US");
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const SOURCES = ["Hermes", "Claude Code", "Grok CLI", "OpenRouter", "Claude API", "xAI"];

function money(value: number | null) {
  return value === null ? "Unknown" : value > 0 && value < 0.01 ? "<$0.01" : usd.format(value);
}

export function AgentMetrics({ stats, partial }: { stats?: AgentDay; partial: boolean }) {
  const count = stats ? stats.completed + stats.failed : 0;
  return (
    <div className="mb-3 space-y-1 border-t border-fg/10 pt-2 text-xs text-muted">
      <div className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
        <span className="font-medium text-fg">Today</span>
        <span>{count && stats ? `${stats.completed} completed` : partial ? "No sampled runs" : "No runs reported"}</span>
        {!!stats?.failed && <strong className="text-error">{stats.failed} unsuccessful</strong>}
        {!!stats?.errors && <strong className="text-error">{stats.errors} error events</strong>}
        {!!stats?.activity && <span>{stats.activity} work events</span>}
      </div>
      {stats?.lastRun && <p className="break-all">Last run <TimeAgo iso={stats.lastRun} />{stats.project && " · " + stats.project}</p>}
      <div className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
        <span>{stats?.tokens == null ? "Tokens unknown" : `${number.format(stats.tokens)} tokens (${stats.metered}/${count} runs)`}</span>
        <span>Task cost {stats?.cost == null ? "unknown" : money(stats.cost)}{stats?.tasks ? ` (${stats.priced}/${stats.tasks})` : ""}</span>
      </div>
    </div>
  );
}

export function DailyOverview({ day, error }: { day: FleetDay | null; error: string | null }) {
  if (!day) return <div role="status" className="p-4 text-sm text-muted">{error ? "Today’s totals unavailable" : "Checking today’s runs…"}</div>;
  const sum = (key: "completed" | "failed" | "tokens" | "metered") => day.agents.reduce((n, a) => n + (a[key] ?? 0), 0);
  const runs = sum("completed") + sum("failed");
  const metered = sum("metered");
  const partial = day.truncated || day.invalid > 0;
  const metrics = [
    [number.format(sum("completed")), "Completed", "Reported runs"],
    [number.format(sum("failed")), "Unsuccessful", "Failed, timed out or unavailable"],
    [metered ? number.format(sum("tokens")) : "Unknown", "Tokens", `${metered} of ${runs} runs metered`],
    [money(day.cost), "Task cost", `${day.priced} of ${day.tasks} tasks priced`],
  ];
  return (
    <div className="flex min-w-0 flex-col p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-1">
        <h2 className="font-semibold">Today <span className="text-xs font-normal text-muted">· New York</span></h2>
        <span className="text-xs text-muted">Updated <TimeAgo iso={day.until} /></span>
      </div>
      {(error || partial) && <p role="status" className="mt-2 text-xs text-warn">
        {error && "Showing the last successful daily read. "}
        {day.truncated && "Partial totals from the latest 2,000 run candidates. "}
        {day.invalid > 0 && `${day.invalid} invalid reports excluded.`}
      </p>}
      <dl className="my-4 grid grid-cols-2 gap-x-4 gap-y-4">
        {metrics.map(([amount, label, detail]) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs font-medium text-muted">{label}</dt>
            <dd className={`break-words text-2xl font-semibold tracking-tight tabular-nums ${label === "Unsuccessful" && sum("failed") > 0 ? "text-error" : ""}`}>{amount}</dd>
            <dd className="text-xs text-muted">{detail}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-auto border-t border-fg/10 pt-3 text-xs">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-1">
          <span className="font-medium">Usage activity · 7 days</span>
          <Link href="/usage" className="text-accent hover:underline">Usage and costs →</Link>
        </div>
        {day.sources === null ? <p className="text-warn">Usage tables unavailable</p> :
          <ul className="grid grid-cols-2 gap-x-4 gap-y-1">
            {SOURCES.map(name => {
              const source = day.sources?.find(s => s.name === name);
              return <li key={name} className="flex flex-wrap items-center justify-between gap-x-1">
                <span>{name}</span>
                {source ? <span className="text-muted"><TimeAgo iso={source.at} /></span> : <span className="text-warn">No data</span>}
              </li>;
            })}
          </ul>}
      </div>
    </div>
  );
}

function Trend({ values }: { values: number[] }) {
  if (values.length < 2) return <span aria-label="Insufficient history">—</span>;
  const min = Math.min(...values), max = Math.max(...values);
  const points = values.map((v, i) => `${72*i/(values.length-1)},${max === min ? 12 : 21-18*(v-min)/(max-min)}`).join(" ");
  return (
    <svg viewBox="0 0 72 24" className="ml-auto h-6 w-[72px] text-accent" role="img"
      aria-label={`Backlog from ${values[0]} to ${values.at(-1)} over ${values.length} recorded days`}>
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
    </svg>
  );
}

export function ProjectPulse() {
  const { data, error } = useFleetSnapshot<ProgressResponse>("/api/progress?window=24h", 60_000);
  if (!data) return <p className="p-4 text-sm text-muted">{error ? "Project data unavailable" : "Checking projects…"}</p>;
  return <ProjectSummary data={data} error={error} />;
}

export function ProjectSummary({ data, error }: { data: ProgressResponse; error: string | null }) {
  const [expanded, setExpanded] = useState(false);
  const late = data.last_sync && Date.parse(data.generated_at) - Date.parse(data.last_sync) > SYNC_STALE_AFTER_MS;
  const partial = !data.window_complete || (data.coverage && (
    data.coverage.incomplete.length > 0 || data.coverage.discovery_errors.length > 0
  ));
  const rows = sortRepos(data.repos, "attention", Date.parse(data.generated_at));
  const shown = expanded ? rows : rows.slice(0, 4);
  return (
    <div className="min-w-0 border-t border-fg/10 p-4 lg:border-l lg:border-t-0">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-semibold">Projects <span className="text-xs font-normal text-muted">· Last 24 hours</span></h2>
        <Link className="text-xs text-accent hover:underline" href="/progress">Progress board →</Link>
      </div>
      <p className="mt-1 text-xs text-muted">
        {data.coverage && `${data.coverage.checked_repos}/${data.coverage.eligible_repos} checked in 2h · `}
        {data.demo ? "Simulated projects" : data.last_sync ?
          <span className={late ? "text-warn" : undefined}>{late ? "Sync overdue" : "Latest sync"} <TimeAgo iso={data.last_sync} /></span>
          : "Awaiting first sync"}
        {error && <span className="text-warn"> · Refresh failed</span>}
        {partial && <span className="text-warn"> · Partial coverage</span>}
      </p>
      <table className="mt-3 w-full table-fixed text-right text-xs tabular-nums">
        <caption className="sr-only">Projects ordered by attention needed. Backlog change is issues opened minus closed.</caption>
        <thead className="text-muted"><tr>
          <th className="py-2 text-left font-medium">Repository</th>
          <th className="w-12 font-medium sm:w-16">PRs open</th>
          <th className="w-14 font-medium sm:w-20">Merged</th>
          <th className="w-14 font-medium sm:w-20">Net issues</th>
          <th className="hidden w-24 font-medium sm:table-cell">Backlog</th>
        </tr></thead>
        <tbody>
          {shown.map(({ repo: r, state }) => {
            const delta = r.net_backlog;
            const note = r.metrics_complete === false || r.activity?.status === "unavailable" || r.activity?.status === "stale"
              ? "Partial data" : state.oldestStalled ? `PR #${state.oldestStalled.number} stalled`
              : state.overBlocked ? "Blocked work" : state.freshness === "stale" ? "Stale" : "";
            return <tr key={r.repo} className="border-t border-fg/10">
              <th scope="row" className="break-words py-2 text-left font-medium">
                <a href={`https://github.com/${r.repo.split("/").map(encodeURIComponent).join("/")}/pulls`}
                  className="text-sm hover:text-accent hover:underline" title={r.repo}>{r.label || r.repo}</a>
                <div className={`break-all text-[11px] font-normal ${note ? "text-warn" : "text-muted"}`}>{note || r.repo}</div>
              </th>
              <td>{r.open_prs ?? "—"}</td><td>{r.merged_prs ?? "—"}</td>
              <td className={delta === null || !delta ? "" : delta > 0 ? "text-warn" : "text-success"}>
                {delta === null ? "—" : delta > 0 ? "+" + delta : delta}
              </td>
              <td className="hidden sm:table-cell"><Trend values={backlogSeries(data.history, r.repo, 14)} /></td>
            </tr>;
          })}
        </tbody>
      </table>
      {!rows.length && <p className="mt-4 text-sm text-muted">No repositories to show. Check the watched list in Settings.</p>}
      {rows.length > 4 && <button type="button" aria-expanded={expanded} className="mt-2 py-1 text-xs text-accent hover:underline"
        onClick={() => setExpanded(!expanded)}>{expanded ? "Show top four" : `Show all ${rows.length} projects`}</button>}
    </div>
  );
}

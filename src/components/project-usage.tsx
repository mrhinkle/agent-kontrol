"use client";

import React, { useEffect, useState } from "react";
import { remaining, type ProjectFeed } from "../lib/project-usage";

const date = (value: string) => new Date(value).toLocaleString();

export function ProjectUsage({ feeds }: { feeds?: ProjectFeed[] }) {
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (!feeds?.length) return;
    const refresh = () => setNow(Date.now());
    refresh();
    const timer = setInterval(refresh, 10000);
    return () => clearInterval(timer);
  }, [feeds]);
  if (!feeds?.length) return null;
  return (
    <section className="rounded-xl border border-fg/10 bg-panel p-4 text-sm">
      <h2 className="font-semibold">Projects and quota windows</h2>
      <p className="mt-1 text-xs text-gray-400">
        Latest local scans use their own dates, independent of the billing filter.
        Shared accounts can overlap across machines. Tokens are observations only.
      </p>
      {feeds.map(({ source, scan }) => (
        <div key={source} className="mt-4 border-t border-fg/10 pt-3">
          <h3 className="font-semibold">{source} · {scan?.provider ?? "Invalid report"}</h3>
          {scan && <>
            <p className="text-xs text-gray-400">
              {date(scan.since)} – {date(scan.until)} · Usage {scan.status}
              {now - Date.parse(scan.until) >= 86400000 && " · Scan over a day old"}
            </p>
            {!scan.quotas.length && <p className="my-2 text-gray-400">Quota unknown</p>}
            {scan.quotas.map(q => {
              const left = remaining(q, now);
              const duration = q.window_minutes % 1440 === 0 ? q.window_minutes / 1440 + "d"
                : q.window_minutes % 60 === 0 ? q.window_minutes / 60 + "h" : q.window_minutes + "m";
              return <div key={q.window_minutes} className="my-2 flex flex-wrap items-center gap-2">
                <strong>{duration} quota</strong>
                {left === null ? "Refresh required" : <>
                  <meter min={0} max={100} value={left} aria-label={duration + " quota remaining"} />
                  {Number(left.toFixed(2))}% remaining
                </>}
                <span className="text-xs text-gray-400">{q.origin} · as of {date(q.observed_at)} · reset {date(q.resets_at)}</span>
              </div>;
            })}
            {!!scan.projects.length && <div className="overflow-x-auto">
              <table className="w-full text-right text-xs tabular-nums">
                <caption className="sr-only">Observed tokens for {source}</caption>
                <thead><tr className="text-gray-400">
                  <th className="py-2 text-left">Project</th>
                  {["Fresh input", "Cache reads", "Output", "Records"].map(name =>
                    <th key={name} className="whitespace-nowrap pl-4">{name}</th>)}
                </tr></thead>
                <tbody>{scan.projects.map(row => <tr key={row.project} className="border-t border-fg/5">
                  <th className="py-1 text-left">{row.project}</th>
                  {[row.fresh, row.cached, row.output, row.records].map((value, i) =>
                    <td key={i} className="pl-4">{value.toLocaleString()}</td>)}
                </tr>)}</tbody>
              </table>
            </div>}
          </>}
        </div>
      ))}
    </section>
  );
}

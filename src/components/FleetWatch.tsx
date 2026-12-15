"use client";

import { useEffect, useState } from "react";
import { parseWatch, checkWatch } from "@/lib/fleet-monitor";
import type { FleetResponse } from "@/lib/types";
import { TimeAgo } from "./ui";

export function FleetWatch({ fleet }: { fleet: FleetResponse }) {
  const key = fleet.demo ? "ak:demo:watch:1" : "ak:watch:1";
  const [saved, setSaved] = useState("");
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    try {
      const value = localStorage.getItem(key) ?? "";
      parseWatch(value);
      setSaved(value);
      setDraft(value);
    } catch {
      setError("Could not load the watch list in this browser.");
    }
  }, [key]);

  const rows = checkWatch(parseWatch(saved), fleet.agents, Date.parse(fleet.generated_at));
  const late = rows.filter(row => row.state !== "current");
  return (
    <section aria-label="Expected agents" className="mb-5 border-y border-fg/10 py-2 text-sm">
      <details>
        <summary className="cursor-pointer py-1 text-muted hover:text-fg">
          <span className="font-medium text-fg">Watch list</span>
          {" · "}{rows.length ? `${rows.length - late.length} of ${rows.length} on time` : "Set expected check-in times"}
        </summary>
        <form className="mt-3 grid items-start gap-4 pb-3 sm:grid-cols-2" onSubmit={event => {
          event.preventDefault();
          try {
            parseWatch(draft);
            if (draft.trim()) localStorage.setItem(key, draft);
            else localStorage.removeItem(key);
            setSaved(draft);
            setError("");
            setNotice("Saved in this browser.");
          } catch (err) {
            setError(err instanceof Error && err.message.startsWith("Line ") ? err.message : "Browser storage unavailable.");
          }
        }}>
          <div>
            <label className="font-medium" htmlFor="expected-agents">Agent ID and maximum gap in minutes</label>
            <p className="my-1 text-xs leading-5 text-muted">One per line. Use the exact ID shown on a card or add an agent before its first report. Any receipt counts, including heartbeats. Checks run here while Fleet is open.</p>
            <p className="text-xs text-muted">Saved only in this browser. Leave blank to clear. No credentials.</p>
          </div>
          <div>
            <textarea id="expected-agents" rows={3} maxLength={15000} spellCheck={false} placeholder={"build-bot 30\nnightly-check 1500"}
              value={draft} onChange={e => { setDraft(e.target.value); setNotice(""); setError(""); }}
              className="mono w-full rounded border border-fg/20 bg-panel p-2 text-xs" />
            <button className="rounded bg-accent px-3 py-2 font-medium text-accent-ink">Save watch list</button>
            <span className="ml-2 text-xs text-muted" role="status">{notice}</span>
            {error && <p className="mt-1 text-xs text-error" role="alert">{error}</p>}
          </div>
        </form>
      </details>
      {late.length > 0 && <ul className="mt-2 flex flex-wrap gap-2">
        {late.map(row => <li key={row.id} className="break-all rounded bg-warn/10 px-2 py-1 text-xs text-warn">
          <strong>{row.id}</strong>{" · "}{row.state === "missing" ? "No agent record" : row.state === "unknown" ?
            "Check timestamp" : <>Overdue · last seen <TimeAgo iso={row.last ?? null} /></>} · expected within {row.minutes}m
        </li>)}
      </ul>}
    </section>
  );
}

"use client";

import { useState } from "react";
import type { aggregate } from "@/lib/backlog-summary";

const path = "/api/brief/backlog";
const prompt = 'Use AgentKontrol get_morning_brief with {"view":"backlog"}. Follow next_offset until null. Separate stale snapshots, missing data and drafts. Link the oldest stuck PRs and identify growing issue queues. Verify current GitHub status before recommending action.';

export function BacklogBrief() {
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [result, setResult] = useState<{ counts: ReturnType<typeof aggregate>; summary: string | null; generated_at: string }>();

  async function summarize() {
    setBusy(true);
    setResult(undefined);
    setNotice("");
    try {
      const response = await fetch(path, { method: "POST", headers: { "X-AK-Brief": "summarize" } });
      if (!response.ok) throw new Error();
      setResult(await response.json());
    } catch {
      setNotice("Summary unavailable. You can still use the MCP prompt.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="rounded-xl border border-fg/10 bg-panel px-4 py-3 text-sm" onToggle={event => {
      if (event.currentTarget.open) {
        void fetch(path, { cache: "no-store" }).then(async response =>
          setEnabled(response.ok && (await response.json()).enabled === true)
        ).catch(() => setEnabled(false));
      }
    }}>
      <summary className="cursor-pointer font-semibold">PR and backlog briefing</summary>
      <p className="mt-3">Ask your MCP assistant</p>
      <p className="my-2 rounded-lg bg-fg/5 p-3 text-[13px] leading-relaxed">{prompt}</p>
      <button className="font-medium text-accent" onClick={async () => {
        try {
          await navigator.clipboard.writeText(prompt);
          setNotice("Prompt copied.");
        } catch {
          setNotice("Select the prompt above and copy it manually.");
        }
      }}>Copy MCP prompt</button>
      {enabled && (
        <section className="mt-3 space-y-2 border-t border-fg/10 pt-3">
          <p>Optional 24-hour summary. Only totals from fresh, complete snapshots go to the configured model via Vercel AI Gateway. Usage charges may apply.</p>
          <button disabled={busy} className="rounded-md border border-fg/20 px-3 py-1.5 disabled:opacity-60" onClick={summarize}>
            {busy ? "Generating…" : "Send counts and summarize"}
          </button>
          {result && <div role="status">
            <p className="my-2">{result.summary ? "AI summary · " + result.summary :
              result.counts.included ? "Model unavailable. Showing measured counts." : "No fresh, complete snapshots. No request sent."}</p>
            <p className="text-xs">{new Date(result.generated_at).toLocaleString()} · {result.counts.included} repositories included · {result.counts.excluded} excluded</p>
            {result.counts.included > 0 && <p className="mt-1 text-xs">
              {result.counts.open_prs} open PRs · {result.counts.stuck_non_draft_prs} stuck · {result.counts.drafts} drafts · {result.counts.open_issues} issues · {result.counts.stale_issues} stale · Net change {result.counts.net_backlog_24h}
            </p>}
          </div>}
        </section>
      )}
      <p role="status" className="mt-1 text-xs">{notice}</p>
    </details>
  );
}

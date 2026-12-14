import type { backlogRow } from "./backlog-brief";

// Server only. Two dedicated settings avoid enabling external requests on
// installations that already use a general-purpose gateway credential.
function settings() {
  const key = process.env.AK_BRIEF_GATEWAY_KEY?.trim();
  const model = process.env.AK_BRIEF_MODEL?.trim();
  return key && model && /^[a-z0-9._-]+\/[a-z0-9._:-]+$/i.test(model) ? { key, model } : null;
}

export const briefingEnabled = () => Boolean(settings());

export function aggregate(entries: ReturnType<typeof backlogRow>[]) {
  const rows = entries.map(e => e.summary).filter(r => r.fresh && !r.partial);
  const sum = (field: "stuck_prs" | "drafts" | "open_prs" | "open_issues" | "stale_issues" | "net_backlog") =>
    rows.length && rows.every(r => Number.isSafeInteger(r[field]))
      ? rows.reduce((n, r) => n + Number(r[field]), 0) : null;
  return {
    included: rows.length, excluded: entries.length - rows.length,
    open_prs: sum("open_prs"), stuck_non_draft_prs: sum("stuck_prs"), drafts: sum("drafts"),
    open_issues: sum("open_issues"), stale_issues: sum("stale_issues"), net_backlog_24h: sum("net_backlog"),
  };
}

// Pass only numeric fields produced here. No request body, agent messages,
// credentials from the caller, titles, links, instructions or tool access.
export async function summarizeBacklog(entries: ReturnType<typeof backlogRow>[]) {
  const config = settings();
  const counts = aggregate(entries);
  if (!config || !counts.included) return { counts, summary: null };
  try {
    const response = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
      method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12000),
      headers: { Authorization: "Bearer " + config.key, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: config.model,
        max_tokens: 320,
        messages: [
          { role: "system", content: "Write a plain text briefing under 90 words on pull requests and issue flow. Use only these counts for the included repositories. Mention excluded coverage. Net backlog is issues opened minus closed. Null is unknown. Suggest one next check. Never imply merge readiness." },
          { role: "user", content: JSON.stringify(counts) },
        ],
      }),
    });
    if (response.ok) {
      const item = (await response.json())?.choices?.[0];
      const text = item?.message?.content;
      if (item?.finish_reason === "stop" && typeof text === "string" && text.trim() && text.length <= 2400 && !text.includes(config.key)) {
        return { counts, summary: text.trim() };
      }
    }
  } catch {
    // Keep the verified counts. Never log or forward provider diagnostics.
  }
  return { counts, summary: null };
}

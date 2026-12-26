import { randomUUID } from "node:crypto";
import { sql } from "./db";
import { report } from "./store";

/**
 * Off-host unclaimed-P0 alert, run by GET /api/sweep/cron. The Mac mini watcher
 * says nothing while the mini is down; this runs where the queue is hosted.
 *
 * Two channels, each latched per task in brief_alerts so it repeats at most
 * hourly: the activity feed, and a push to Slack and/or Telegram when set up.
 * A failed send releases its latch, so the next run tries again.
 */

// The rule mirrors stale_p0() in deploy/mini-dispatch/p0_watch.py (mrhinkle/fleet-tooling#30).
export const P0_AGE_LIMIT_MS = 5 * 60_000;

export interface P0Candidate {
  id: string | number;
  title?: string | null;
  status: string;
  priority: number | null;
  claimed_at?: string | Date | null;
  created_at?: string | Date | null;
}

export interface StaleP0 {
  id: string;
  title: string;
  /** null when the creation time cannot be parsed. */
  ageMinutes: number | null;
}

export function staleP0s(tasks: P0Candidate[], now: Date): StaleP0[] {
  const found: StaleP0[] = [];
  for (const t of tasks) {
    const title = String(t.title ?? "");
    const isP0 = t.priority === 0 || (t.priority === 1 && /\bP0\b/.test(title));
    if (t.status !== "queued" || t.claimed_at || !isP0) continue;
    // new Date(null) is 1970, so a missing value must not reach the constructor.
    const created = t.created_at ? new Date(t.created_at).getTime() : NaN;
    const age = now.getTime() - created;
    if (Number.isNaN(age) || age > P0_AGE_LIMIT_MS) {
      found.push({
        id: String(t.id),
        title,
        ageMinutes: Number.isNaN(age) ? null : Math.floor(age / 60_000),
      });
    }
  }
  return found;
}

type Channel = "feed" | "push";
export type ChannelResult = "sent" | "suppressed" | "failed" | "unconfigured";
type Send = (message: string) => Promise<boolean>;
type Env = Record<string, string | undefined>;

export interface P0Run {
  stale: string[];
  feed: ChannelResult | null;
  push: ChannelResult | null;
}

/** One statement, so overlapping runs cannot both win the same task. */
async function claim(key: string, token: string): Promise<boolean> {
  const rows = await sql()`
    insert into brief_alerts (key, first_sent_at, last_sent_at, claim_token)
    values (${key}, now(), now(), ${token})
    on conflict (key) do update
    set last_sent_at = excluded.last_sent_at, claim_token = excluded.claim_token
    where brief_alerts.last_sent_at <= excluded.last_sent_at - interval '1 hour'
    returning key
  `;
  return rows.length > 0;
}

async function deliver(channel: Channel, stale: StaleP0[], send: Send): Promise<ChannelResult> {
  const token = randomUUID();
  const keys: string[] = [];
  const due: StaleP0[] = [];
  let sent = false;
  try {
    for (const task of stale) {
      const key = `p0-unclaimed:${channel}:${task.id}`;
      if (!(await claim(key, token))) continue;
      keys.push(key);
      due.push(task);
    }
    if (due.length === 0) return "suppressed";
    const list = due.map((t) => `#${t.id} (${t.ageMinutes ?? "?"}m) ${t.title.slice(0, 70)}`).join("; ");
    sent = await send(`Unclaimed P0 over 5 min: ${list}`.slice(0, 400));
  } catch (e) {
    console.error(`[p0-alert] ${channel} delivery failed`, e instanceof Error ? e.name : "Error");
  }
  if (!sent && keys.length > 0) {
    await sql()`delete from brief_alerts where key = any(${keys}::text[]) and claim_token = ${token}`;
  }
  return sent ? "sent" : "failed";
}

async function record(message: string): Promise<boolean> {
  await report(
    { agent_id: "p0-watch-cloud", display_name: "P0 watch (cloud)", platform: "other", kind: "error", title: message },
    { principal: null },
  );
  return true;
}

async function post(url: string, body: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
}

/**
 * Same variable names and checks as scripts/watch-check.mjs. Null when neither
 * channel is set up. True when at least one accepted the message.
 */
export function pushSender(env: Env = process.env): Send | null {
  const slack = env.WATCH_SLACK_WEBHOOK?.startsWith("https://hooks.slack.com/services/")
    ? env.WATCH_SLACK_WEBHOOK
    : null;
  const token = /^\d+:[A-Za-z0-9_-]+$/.test(env.WATCH_TELEGRAM_TOKEN ?? "") ? env.WATCH_TELEGRAM_TOKEN : null;
  const chat = /^-?\d+$/.test(env.WATCH_TELEGRAM_CHAT ?? "") ? env.WATCH_TELEGRAM_CHAT : null;
  const sends: Send[] = [];
  if (slack) sends.push(async (text) => (await post(slack, { text })).ok);
  if (token && chat) {
    sends.push(async (text) => {
      const res = await post(`https://api.telegram.org/bot${token}/sendMessage`, { chat_id: chat, text });
      return res.ok && ((await res.json()) as { ok?: unknown }).ok === true;
    });
  }
  if (sends.length === 0) return null;
  return async (message) => {
    const results = await Promise.allSettled(sends.map((send) => send(message)));
    return results.some((r) => r.status === "fulfilled" && r.value);
  };
}

export async function runP0Check(push: Send | null = pushSender()): Promise<P0Run> {
  const rows = await sql()`
    select now() as now, id, title, status, priority, claimed_at, created_at
    from tasks
    where status = 'queued' and claimed_at is null and priority in (0, 1)
    order by priority, id
  `;
  const stale = rows.length ? staleP0s(rows as unknown as P0Candidate[], new Date(rows[0].now)) : [];
  if (stale.length === 0) return { stale: [], feed: null, push: null };
  return {
    stale: stale.map((t) => t.id),
    feed: await deliver("feed", stale, record),
    push: push ? await deliver("push", stale, push) : "unconfigured",
  };
}

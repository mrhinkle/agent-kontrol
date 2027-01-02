import { z } from "zod";

const alias = z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/);
const time = z.iso.datetime();
const count = z.int().nonnegative();
export const PROJECT_PREFIX = "project-usage:";
const sample = z.strictObject({
  origin: z.enum(["observed", "manual"]),
  window_minutes: z.int().positive().max(527040),
  used_percent: z.number().min(0).max(100),
  observed_at: time,
  resets_at: time,
});
const scan = z.strictObject({
  version: z.literal(1),
  provider: z.enum(["codex","claude","grok","grokbot","chatgpt"]),
  status: z.enum(["observed","partial","unavailable"]),
  since: time, until: time,
  projects: z.array(z.strictObject({
    project: alias, fresh: count, cached: count, output: count, records: count.positive(),
  })).max(200),
  quotas: z.array(sample).max(8),
});
const snapshot = z.strictObject({
  account_id: z.string().regex(/^project-usage:[a-zA-Z0-9_-]{1,48}$/),
  collected_at: time, quota_detail: scan,
}).refine(({collected_at,quota_detail: s}) => {
  const end = Date.parse(s.until);
  return Date.parse(s.since) < end && end <= Date.parse(collected_at)
    && (s.status !== "unavailable" || !s.projects.length)
    && (s.status !== "observed" || s.projects.length > 0)
    && new Set(s.projects.map(p => p.project)).size === s.projects.length
    && new Set(s.quotas.map(q => q.window_minutes)).size === s.quotas.length
    && s.quotas.every(q => Date.parse(q.observed_at) <= end && Date.parse(q.resets_at) > Date.parse(q.observed_at));
});
const batch = z.strictObject({ facts: z.tuple([]), snapshot });

export function projectBatch(input: unknown, now = Date.now()) {
  const parsed = batch.safeParse(input);
  return parsed.success && Date.parse(parsed.data.snapshot.collected_at) <= now;
}

type WindowSample = Omit<z.infer<typeof sample>, "used_percent"> & { used_percent: number | null };
export function remaining(q: WindowSample, now: number) {
  const age = now - Date.parse(q.observed_at);
  if (age < 0 || age >= 3600000 || now >= Date.parse(q.resets_at) || q.used_percent === null) return null;
  return 100 - q.used_percent;
}

export function projectFeed(row: {account_id: string; collected_at: string; quota_detail: unknown}, now = Date.now()) {
  if (!row.account_id.startsWith(PROJECT_PREFIX)) return null;
  const source = alias.safeParse(row.account_id.slice(PROJECT_PREFIX.length));
  if (!source.success) return null;
  const parsed = snapshot.safeParse(row);
  if (!parsed.success || Date.parse(parsed.data.collected_at) > now) {
    return { source: source.data, scan: null };
  }
  const s = parsed.data.quota_detail;
  return {source: source.data, collected_at: parsed.data.collected_at, scan: {
    ...s, quotas: s.quotas.map(q => ({...q, used_percent: remaining(q, now) === null ? null : q.used_percent})),
  }};
}
export type ProjectFeed = NonNullable<ReturnType<typeof projectFeed>>;

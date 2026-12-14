import { repoSection, snapshotsAt, type BriefWindow } from "./brief";
import { isConfigured } from "./db";
import { briefConfig, REPOS, type RepoConfig } from "./progress-config";
import { SYNC_STALE_AFTER_MS } from "./progress-sort";
import type { RepoSnapshot } from "./progress-types";
import { getWatchedRepos, visibleOnBoard, type WatchedRepo } from "./watched-repos";

export function backlogRow(cfg: RepoConfig, snap: RepoSnapshot | null, baseline: RepoSnapshot | null,
  windowHours: 24 | 72, now: Date) {
  const section = repoSection({ cfg, snap, baseline, windowHours, nowIso: now.toISOString() });
  const age = snap ? now.getTime() - Date.parse(snap.collected_at) : NaN;
  const fresh = age >= 0 && age <= SYNC_STALE_AFTER_MS;
  const partial = section.incomplete || section.stuck_prs === null || section.stale_issues === null ||
    section.drafts === null || Boolean(snap?.detail?.notes?.length);
  const prs = section.stuck_prs?.map((p) => ({
    kind: "pull_request" as const, repo: cfg.repo, number: p.number,
    url: "https://github.com/" + cfg.repo + "/pull/" + p.number,
    title: p.title.slice(0, 160), reason: p.reason.slice(0, 240),
    age_hours: p.age_hours, idle_days: p.idle_days,
    state: p.state?.slice(0, 40) ?? null, review: p.review?.slice(0, 40) ?? null,
    collected_at: snap?.collected_at ?? null, fresh, partial,
  })).sort((a,b) => b.age_hours - a.age_hours || a.number - b.number);
  return {
    summary: {
      kind: "repository" as const, repo: cfg.repo, collected_at: snap?.collected_at ?? null,
      fresh, partial, open_prs: snap?.open_prs ?? null, drafts: section.drafts, stuck_prs: prs?.length ?? null,
      open_issues: snap?.open_issues ?? null, stale_issues: section.stale_issues,
      blocked_issues: section.blocked_issues, net_backlog: section.net_backlog,
    },
    prs: prs ?? [],
  };
}

type Entry = ReturnType<typeof backlogRow>;

export function backlogPage(entries: Entry[], windowHours: number, now: Date, offset = 0, limit = 20) {
  const rows = [...entries].sort((a, b) => b.prs.length - a.prs.length ||
    (b.summary.stale_issues ?? -1) - (a.summary.stale_issues ?? -1) || a.summary.repo.localeCompare(b.summary.repo))
    .flatMap(({ summary, prs }) => [summary, ...prs]);
  const settings = briefConfig();
  return {
    generated_at: now.toISOString(), window_hours: windowHours,
    source: "morning brief snapshots", thresholds: {
      stuck_pr_hours: settings.stuckPrHours, stale_issue_days: settings.staleIssueDays,
    },
    coverage: {
      repositories: entries.length, fresh: entries.filter(e => e.summary.fresh).length,
      partial: entries.filter(e => e.summary.partial).length,
    },
    offset, next_offset: offset + limit < rows.length ? offset + limit : null,
    rows: rows.slice(offset, offset + limit),
  };
}

// Use the morning brief's visibility boundary. Never read decisions, messages or agent activity.
export async function loadBacklog(window: BriefWindow, repo?: string) {
  const now = new Date();
  const hours = window === "72h" ? 72 : 24;
  const configured = isConfigured();
  const watched: readonly WatchedRepo[] = configured ? (await getWatchedRepos(REPOS)).repos : REPOS;
  const selected = watched.filter(r => visibleOnBoard(r) && (!repo || r.repo.toLowerCase() === repo.toLowerCase()));
  const names = selected.map(r => r.repo);
  const [latest, baseline] = await Promise.all([
    configured ? snapshotsAt(names, null) : null,
    configured && hours === 72 ? snapshotsAt(names, new Date(now.getTime() - hours * 3600000).toISOString()) : null,
  ]);
  const entries = selected.map(cfg => {
    const key = cfg.repo.toLowerCase();
    return backlogRow(cfg, latest?.get(key) ?? null, baseline?.get(key) ?? null, hours, now);
  });
  return { entries, hours, now };
}

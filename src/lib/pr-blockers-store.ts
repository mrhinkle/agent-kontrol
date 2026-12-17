import { sql } from "./db";
import { derivePrBlockers, type PrBlockerModel, type ReviewQueueInput } from "./pr-blockers";
import { REPOS } from "./progress-config";
import { dbInstant } from "./sweep-clock";
import { readPrReviewQueues } from "./sweep-evidence";
import { repoKey } from "./sweep-logic";
import { getWatchedRepos } from "./watched-repos";

/** Open PR rows read per call. One more than this exists: the read is partial and says so. */
export const PR_BLOCKER_ROW_LIMIT = 5000;

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const flag = (value: unknown): boolean | null => (value === true ? true : value === false ? false : null);

/**
 * GET /api/sweep/prs (#226). Reads the stored PR snapshot and the pr_review
 * queue projection for the watched repositories that are not hidden or gone,
 * at one database instant, and derives the blocker model. The number of
 * queries is fixed: it does not grow with the PR count, and nothing calls
 * GitHub. sweep_observations and gh_events are never read, so no review text
 * leaves the database. No verdict feed is stored yet, so verdicts is null and
 * the model never reports an approval. A failed queue read leaves the queue
 * unmeasured. Writes nothing.
 */
export async function readPrBlockers(): Promise<PrBlockerModel> {
  const db = sql();
  const watched = await getWatchedRepos(REPOS);
  const repos = watched.repos.filter((repo) => !repo.hidden && !repo.gone).map((repo) => repo.repo);
  const keys = repos.map(repoKey);
  const now = await dbInstant(db);
  const [sources, prs] = await Promise.all([
    db`
      select repo, source, complete, error, observed_at, received_at, stale_after_minutes
      from sweep_pr_sources where repo_key = any(${keys}::text[])
    `,
    db`
      select repo, number, title, url, draft, mergeable, head_sha, checks_state, checks_head_sha,
             review_started, review_head_sha, received_at
      from sweep_prs where open and repo_key = any(${keys}::text[])
      order by repo_key, number limit ${PR_BLOCKER_ROW_LIMIT + 1}
    `,
  ]);
  let queues: ReviewQueueInput[] | null = null;
  try {
    queues = await readPrReviewQueues();
  } catch (err) {
    console.error("[sweep] pr blocker queue read failed", err);
  }
  return derivePrBlockers({
    now,
    repos,
    sources: sources.map((row) => ({
      repo: String(row.repo),
      source: String(row.source),
      complete: row.complete === true,
      error: text(row.error),
      observed_at: iso(row.observed_at),
      received_at: iso(row.received_at) ?? "",
      stale_after_minutes: Number(row.stale_after_minutes),
    })),
    prs: prs.slice(0, PR_BLOCKER_ROW_LIMIT).map((row) => ({
      repo: String(row.repo),
      number: Number(row.number),
      title: text(row.title),
      url: text(row.url),
      draft: flag(row.draft),
      mergeable: text(row.mergeable),
      head_sha: text(row.head_sha),
      checks_state: text(row.checks_state),
      checks_head_sha: text(row.checks_head_sha),
      review_started: flag(row.review_started),
      review_head_sha: text(row.review_head_sha),
      received_at: iso(row.received_at),
    })),
    prs_truncated: prs.length > PR_BLOCKER_ROW_LIMIT,
    queues,
    verdicts: null,
  });
}

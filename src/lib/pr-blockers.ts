import { prChecksAtHead, prConflicting, prSourceGap, repoKey, type PrFacts, type PrSourceFacts } from "./sweep-logic";

/**
 * The PR-blocker read model (#226): one record per observed open PR, derived
 * from the stored PR snapshot (sweep_prs, sweep_pr_sources), the pr_review
 * queue projection, and review verdicts when a feed supplies them. Pure: no
 * database, no clock but `now`, no GitHub. It reports blockers and missing
 * evidence. It makes no merge decision and computes no wait time.
 *
 * Everything joins on the lowercased repository, the PR number and the full
 * head SHA. Evidence at another head says nothing about the current one. A
 * review start is not a verdict, and a queue entry is neither. What was not
 * measured is listed in `missing`: it is never read as "no blocker".
 */

export const PR_BLOCKER_KINDS = ["draft", "checks_failed", "checks_pending", "conflict", "changes_requested", "review_pending"] as const;
export type PrBlockerKind = (typeof PR_BLOCKER_KINDS)[number];

/** Evidence the model wanted and did not have, in this order. review_queue alone does not make a PR unknown. */
export const PR_EVIDENCE_GAPS = ["coverage", "head", "draft", "checks", "conflicts", "review", "review_verdict", "review_queue"] as const;
export type PrEvidenceGap = (typeof PR_EVIDENCE_GAPS)[number];

/** complete: whole and fresh. stale: whole, past its freshness window. partial: the newest collection failed or was cut short. missing: never observed. */
export type PrCoverage = "complete" | "stale" | "partial" | "missing";
/** capped: the ready list holds fewer PRs than its count, so a PR outside it is not proven absent. */
export type ReviewQueueCoverage = PrCoverage | "capped";
/** outdated: the only review evidence is on a head that is no longer current. */
export type PrReviewState = "approved" | "changes_requested" | "started" | "outdated" | "none" | "unknown";
export type PrChecksState = "success" | "pending" | "failure" | "unknown";

/** The newest snapshot of one repository (a sweep_pr_sources row). */
export interface PrSourceInput extends PrSourceFacts {
  repo: string;
  source: string;
  error: string | null;
  observed_at: string | null;
}

/** One open PR as last written by a complete snapshot (a sweep_prs row with open true). */
export interface PrRowInput extends Pick<PrFacts, "draft" | "mergeable" | "head_sha" | "checks_state" | "checks_head_sha" | "review_started" | "review_head_sha"> {
  repo: string;
  number: number;
  title: string | null;
  url: string | null;
  received_at: string | null;
}

/** A pr_review queue row as GET /api/sweep/queues returns it: ready and ready_items are null when unmeasured. */
export interface ReviewQueueInput {
  queue: string;
  repo: string | null;
  stale: boolean;
  ready: { count: number } | null;
  ready_items: { number: number; head_sha: string }[] | null;
}

/** An independent review verdict at one head. No reviewer identity and no review text. */
export interface ReviewVerdictInput {
  repo: string;
  number: number;
  head_sha: string;
  verdict: "approved" | "changes_requested";
  source: string;
  observed_at: string | null;
}

export interface PrBlockerInput {
  /** The instant freshness is judged at. */
  now: string;
  /** The repositories the caller may read. Every feed is cut to this list first. */
  repos: readonly string[];
  sources: readonly PrSourceInput[];
  prs: readonly PrRowInput[];
  /** True when the PR read hit its row limit: no repository's open set is proven. */
  prs_truncated?: boolean;
  /** null when the queue projection could not be read. */
  queues: readonly ReviewQueueInput[] | null;
  /** null when there is no verdict feed. An array is every verdict known for the listed repositories. */
  verdicts: readonly ReviewVerdictInput[] | null;
}

export interface PrRepoCoverage {
  repo: string;
  coverage: PrCoverage;
  source: string | null;
  observed_at: string | null;
  received_at: string | null;
  error: string | null;
  /** The proven open count. null unless coverage is complete: 0 here is an empty repository, null is not. */
  open_prs: number | null;
  /** Records listed for this repository, whatever their age. */
  known_prs: number;
  review_queue: ReviewQueueCoverage;
}

export interface PrBlockerRecord {
  /** `<owner/name, lowercased>#<number>`. */
  key: string;
  repo: string;
  number: number;
  title: string | null;
  url: string | null;
  head_sha: string | null;
  draft: boolean | null;
  /** state is at the current head; head_sha is the head the stored rollup was taken at. */
  checks: { state: PrChecksState; head_sha: string | null };
  conflicts: "conflicting" | "clean" | "unknown";
  /** head_sha and source name the review evidence used. queued is null when absence from the queue is not proven. */
  review: { state: PrReviewState; head_sha: string | null; queued: boolean | null; source: string | null };
  /** unknown when coverage is not complete, or nothing blocks and evidence is missing. */
  state: "blocked" | "no_known_blockers" | "unknown";
  /** Every blocker at once, in PR_BLOCKER_KINDS order. Last known when coverage is stale or partial. */
  blockers: PrBlockerKind[];
  missing: PrEvidenceGap[];
  /** observed_at is null when the repository's newest snapshot did not write this row. */
  evidence: { source: string | null; coverage: PrCoverage; observed_at: string | null; received_at: string | null };
}

export interface PrBlockerModel {
  generated_at: string;
  verdict_feed: "present" | "missing";
  /** One entry per authorized repository, by lowercased name. */
  repos: PrRepoCoverage[];
  /** By lowercased repository, then number. */
  prs: PrBlockerRecord[];
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** A time as milliseconds, or null. Two spellings of one instant compare equal. */
const at = (value: string | null): number | null => {
  const ms = value === null ? NaN : Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
};
/** Newest first. A time that cannot be read sorts last. */
const newestFirst = (a: string | null, b: string | null) => (at(b) ?? -Infinity) - (at(a) ?? -Infinity);

function grouped<T>(rows: readonly T[], keyOf: (row: T) => string | null): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key === null) continue;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function queueCoverage(rows: readonly ReviewQueueInput[] | null): ReviewQueueCoverage {
  if (rows === null || rows.length === 0) return "missing";
  const unmeasured = rows.filter((row) => row.ready === null || row.ready_items === null);
  if (unmeasured.some((row) => !row.stale)) return "partial";
  // A row flagged stale proves nothing about today's queue, measured or not.
  if (rows.some((row) => row.stale)) return "stale";
  return rows.some((row) => row.ready!.count > row.ready_items!.length) ? "capped" : "complete";
}

/**
 * The verdict at `head`, or undefined. The feed carries no reviewer identity,
 * so a source is the finest reviewer it can name: a source's newest verdict
 * replaces its own earlier ones, and one source never replaces another. A
 * request for changes from any source stands. Verdicts of one source that
 * disagree and cannot be ordered are read as changes requested, never approved.
 */
function settledAt(atHead: readonly ReviewVerdictInput[]): ReviewVerdictInput | undefined {
  const current: ReviewVerdictInput[] = [];
  for (const rows of grouped(atHead, (v) => v.source).values()) {
    const newest = at(rows[0].observed_at);
    const tied = rows.filter((v) => at(v.observed_at) === null || at(v.observed_at) === newest);
    current.push(tied.find((v) => v.verdict === "changes_requested") ?? tied[0]);
  }
  return current.find((v) => v.verdict === "changes_requested") ?? current[0];
}

/** `mine` is this PR's verdicts, newest first, with lowercased heads. */
function reviewOf(pr: PrRowInput, source: string | null, mine: readonly ReviewVerdictInput[], feed: boolean): { review: Omit<PrBlockerRecord["review"], "queued">; pending: boolean; gap: PrEvidenceGap | null } {
  const head = pr.head_sha;
  const settled = head === null ? undefined : settledAt(mine.filter((v) => v.head_sha === head));
  if (settled) return { review: { state: settled.verdict, head_sha: head, source: settled.source }, pending: false, gap: null };
  if (head === null) return { review: { state: "unknown", head_sha: null, source: null }, pending: false, gap: "review" };
  if (pr.review_started === true && pr.review_head_sha === head) {
    // Started here, no verdict here. Without a verdict feed that is unknown, never pending and never approved.
    return { review: { state: "started", head_sha: head, source }, pending: feed, gap: feed ? null : "review_verdict" };
  }
  const elsewhere = mine[0];
  if (elsewhere) return { review: { state: "outdated", head_sha: elsewhere.head_sha, source: elsewhere.source }, pending: true, gap: null };
  // Outdated needs a known other head. A start with no head could be at this one.
  if (pr.review_started === true && pr.review_head_sha !== null) return { review: { state: "outdated", head_sha: pr.review_head_sha, source }, pending: true, gap: null };
  if (pr.review_started === false) return { review: { state: "none", head_sha: null, source }, pending: true, gap: null };
  return { review: { state: "unknown", head_sha: null, source: null }, pending: false, gap: "review" };
}

export function derivePrBlockers(input: PrBlockerInput): PrBlockerModel {
  const nowMs = Date.parse(input.now);
  const allowed = new Map<string, string>();
  for (const repo of input.repos) if (!allowed.has(repoKey(repo))) allowed.set(repoKey(repo), repo);
  const keys = [...allowed.keys()].sort(byText);
  // Each feed is grouped by repository once. Rows that share a key (case variants) are ordered newest first.
  const sourcesByRepo = grouped(input.sources, (source) => repoKey(source.repo));
  const prsByRepo = grouped(input.prs, (pr) => repoKey(pr.repo));
  const queuesByRepo = input.queues === null ? null : grouped(input.queues, (row) => (row.repo === null ? null : repoKey(row.repo)));
  const verdictsByRepo = input.verdicts === null ? null : grouped(input.verdicts, (v) => repoKey(v.repo));
  const records: PrBlockerRecord[] = [];
  const repos: PrRepoCoverage[] = [];

  for (const key of keys) {
    const source = [...(sourcesByRepo.get(key) ?? [])].sort((a, b) => newestFirst(a.received_at, b.received_at) || byText(a.repo, b.repo))[0] ?? null;
    const gap = prSourceGap(source, nowMs);
    let coverage: PrCoverage = gap === null ? "complete" : gap === "incomplete" ? "partial" : gap;
    if (coverage === "complete" && input.prs_truncated) coverage = "partial";
    const queueRows = queuesByRepo === null ? null : queuesByRepo.get(key) ?? [];
    const queue = queueCoverage(queueRows);
    // Stored heads are lowercase hex. A feed may send the same SHA in upper case.
    const verdictsByNumber = grouped(
      (verdictsByRepo?.get(key) ?? []).map((v) => ({ ...v, head_sha: v.head_sha.toLowerCase() }))
        .sort((a, b) => newestFirst(a.observed_at, b.observed_at) || byText(a.head_sha, b.head_sha) || byText(a.source, b.source) || byText(a.verdict, b.verdict)),
      (v) => String(v.number),
    );
    const queuedByNumber = grouped((queueRows ?? []).flatMap((row) => row.ready_items ?? []), (item) => String(item.number));
    // One record per number: the row received last. A row with no time loses.
    const rows = [...(prsByRepo.get(key) ?? [])].sort((a, b) => a.number - b.number || newestFirst(a.received_at, b.received_at) || byText(a.head_sha ?? "", b.head_sha ?? ""));
    const seen = new Set<number>();

    for (const pr of rows) {
      if (seen.has(pr.number)) continue;
      seen.add(pr.number);
      const head = pr.head_sha;
      const checks: PrChecksState = prChecksAtHead(pr) ?? "unknown";
      const conflicting = prConflicting(pr);
      const conflicts = conflicting === null ? "unknown" : conflicting ? "conflicting" : "clean";
      const { review, pending, gap: reviewGap } = reviewOf(pr, source?.source ?? null, verdictsByNumber.get(String(pr.number)) ?? [], input.verdicts !== null);
      const listed = queuedByNumber.get(String(pr.number)) ?? [];
      const inQueue = head !== null && listed.some((item) => item.head_sha.toLowerCase() === head);
      // With no current head, an entry for this number may or may not be for it.
      const queued = inQueue ? true : queue !== "complete" || (head === null && listed.length > 0) ? null : false;

      const found = new Set<PrBlockerKind>();
      if (pr.draft === true) found.add("draft");
      if (checks === "failure") found.add("checks_failed");
      if (checks === "pending") found.add("checks_pending");
      if (conflicts === "conflicting") found.add("conflict");
      if (review.state === "changes_requested") found.add("changes_requested");
      if (pending) found.add("review_pending");
      const gaps = new Set<PrEvidenceGap>();
      if (coverage !== "complete") gaps.add("coverage");
      if (head === null) gaps.add("head");
      if (pr.draft === null) gaps.add("draft");
      if (checks === "unknown") gaps.add("checks");
      if (conflicts === "unknown") gaps.add("conflicts");
      if (reviewGap) gaps.add(reviewGap);
      if (queued === null) gaps.add("review_queue");
      const blockers = PR_BLOCKER_KINDS.filter((kind) => found.has(kind));
      const missing = PR_EVIDENCE_GAPS.filter((kind) => gaps.has(kind));
      const decisive = missing.some((kind) => kind !== "review_queue");

      records.push({
        key: `${key}#${pr.number}`,
        repo: pr.repo,
        number: pr.number,
        title: pr.title,
        url: pr.url,
        head_sha: head,
        draft: pr.draft,
        checks: { state: checks, head_sha: pr.checks_head_sha },
        conflicts,
        review: { ...review, queued },
        state: coverage !== "complete" ? "unknown" : blockers.length > 0 ? "blocked" : decisive ? "unknown" : "no_known_blockers",
        blockers,
        missing,
        evidence: {
          source: source?.source ?? null,
          coverage,
          observed_at: source !== null && at(pr.received_at) !== null && at(pr.received_at) === at(source.received_at) ? source.observed_at : null,
          received_at: pr.received_at,
        },
      });
    }

    repos.push({
      repo: allowed.get(key)!,
      coverage,
      source: source?.source ?? null,
      observed_at: source?.observed_at ?? null,
      received_at: source?.received_at ?? null,
      error: gap === null && input.prs_truncated ? "pr read truncated" : source?.error ?? null,
      open_prs: coverage === "complete" ? seen.size : null,
      known_prs: seen.size,
      review_queue: queue,
    });
  }

  return { generated_at: input.now, verdict_feed: input.verdicts === null ? "missing" : "present", repos, prs: records };
}

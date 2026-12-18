import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  derivePrBlockers,
  type PrBlockerInput,
  type PrBlockerRecord,
  type PrRowInput,
  type PrSourceInput,
  type ReviewQueueInput,
  type ReviewVerdictInput,
} from "../../src/lib/pr-blockers";

/**
 * The PR-blocker read model (#226). Pure: every case is a synthetic snapshot,
 * queue projection and verdict feed. Nothing here opens a database.
 */

const H = (c: string) => c.repeat(40);
const NOW = "2026-11-23T12:00:00.000Z";
const FRESH = "2026-11-23T11:55:00.000Z";
const WIDGETS = "acme/widgets";
const GADGETS = "acme/gadgets";

function source(repo: string, over: Partial<PrSourceInput> = {}): PrSourceInput {
  return { repo, source: "collector", complete: true, error: null, observed_at: "2026-11-23T11:54:58.000Z", received_at: FRESH, stale_after_minutes: 30, ...over };
}

/** An open PR that is ready except for a verdict: not a draft, green at head, no conflict, review started at head. */
function pr(repo: string, number: number, over: Partial<PrRowInput> = {}): PrRowInput {
  const head = over.head_sha === undefined ? H("a") : over.head_sha;
  return {
    repo, number, title: `Change ${number}`, url: `https://example.test/${repo}/pull/${number}`, draft: false,
    mergeable: "mergeable", head_sha: head, checks_state: "success", checks_head_sha: head,
    review_started: true, review_head_sha: head, received_at: FRESH, ...over,
  };
}

function queue(repo: string, items: { number: number; head_sha: string }[], over: Partial<ReviewQueueInput> = {}): ReviewQueueInput {
  return { queue: `reviews:${repo}`, repo, stale: false, ready: { count: items.length }, ready_items: items, ...over };
}

function verdict(repo: string, number: number, head: string, value: ReviewVerdictInput["verdict"] = "approved"): ReviewVerdictInput {
  return { repo, number, head_sha: head, verdict: value, source: "review-feed", observed_at: FRESH };
}

function input(over: Partial<PrBlockerInput> = {}): PrBlockerInput {
  return { now: NOW, repos: [WIDGETS, GADGETS], sources: [source(WIDGETS), source(GADGETS)], prs: [], queues: [queue(WIDGETS, []), queue(GADGETS, [])], verdicts: [], ...over };
}

function one(model: { prs: PrBlockerRecord[] }, key: string): PrBlockerRecord {
  const found = model.prs.find((record) => record.key === key);
  assert.ok(found, `${key} is in the model`);
  return found;
}

describe("derivePrBlockers (#226)", () => {
  it("returns one record per observed open PR with every field, and says when nothing blocks", () => {
    const model = derivePrBlockers(input({ prs: [pr(WIDGETS, 7)], verdicts: [verdict(WIDGETS, 7, H("a"))] }));
    assert.equal(model.generated_at, NOW);
    assert.equal(model.verdict_feed, "present");
    assert.deepEqual(model.prs, [{
      key: "acme/widgets#7", repo: WIDGETS, number: 7, title: "Change 7", url: "https://example.test/acme/widgets/pull/7",
      head_sha: H("a"), draft: false, checks: { state: "success", head_sha: H("a") }, conflicts: "clean",
      review: { state: "approved", head_sha: H("a"), queued: false, source: "review-feed" },
      state: "no_known_blockers", blockers: [], missing: [],
      evidence: { source: "collector", coverage: "complete", observed_at: "2026-11-23T11:54:58.000Z", received_at: FRESH },
    }]);
  });

  it("keeps two repositories with the same PR number apart", () => {
    const model = derivePrBlockers(input({
      prs: [pr(WIDGETS, 7), pr(GADGETS, 7, { mergeable: "conflicting" })],
      verdicts: [verdict(WIDGETS, 7, H("a")), verdict(GADGETS, 7, H("a"), "changes_requested")],
      queues: [queue(WIDGETS, []), queue(GADGETS, [{ number: 7, head_sha: H("a") }])],
    }));
    // Same number and same head: only the repository tells them apart.
    assert.deepEqual(model.prs.map((record) => record.key), ["acme/gadgets#7", "acme/widgets#7"]);
    assert.deepEqual(one(model, "acme/widgets#7").blockers, []);
    assert.equal(one(model, "acme/widgets#7").review.queued, false);
    assert.deepEqual(one(model, "acme/gadgets#7").blockers, ["conflict", "changes_requested"]);
    assert.equal(one(model, "acme/gadgets#7").review.queued, true);
  });

  it("a green check, an approval or a queue entry on head A cannot clear head B", () => {
    const row = pr(WIDGETS, 7, { head_sha: H("b"), checks_head_sha: H("a"), review_head_sha: H("a") });
    const model = derivePrBlockers(input({ prs: [row], verdicts: [verdict(WIDGETS, 7, H("a"))], queues: [queue(WIDGETS, [{ number: 7, head_sha: H("a") }])] }));
    const record = one(model, "acme/widgets#7");
    assert.deepEqual(record.checks, { state: "unknown", head_sha: H("a") }, "success at another head is unknown at this one");
    assert.deepEqual(record.review, { state: "outdated", head_sha: H("a"), queued: false, source: "review-feed" });
    assert.deepEqual(record.blockers, ["review_pending"]);
    assert.deepEqual(record.missing, ["checks"]);
    assert.equal(record.state, "blocked");
    // The same row once the new head is green and approved.
    const cleared = derivePrBlockers(input({ prs: [pr(WIDGETS, 7, { head_sha: H("b") })], verdicts: [verdict(WIDGETS, 7, H("a")), verdict(WIDGETS, 7, H("b"))] }));
    assert.equal(one(cleared, "acme/widgets#7").state, "no_known_blockers");
  });

  it("reports failed and pending checks at the current head", () => {
    const model = derivePrBlockers(input({ prs: [pr(WIDGETS, 1, { checks_state: "failure" }), pr(WIDGETS, 2, { checks_state: "pending" }), pr(WIDGETS, 3, { checks_state: "unknown" })] }));
    assert.deepEqual(one(model, "acme/widgets#1").blockers, ["checks_failed", "review_pending"]);
    assert.deepEqual(one(model, "acme/widgets#2").blockers, ["checks_pending", "review_pending"]);
    assert.deepEqual(one(model, "acme/widgets#3").missing, ["checks"]);
  });

  it("keeps simultaneous blockers: an approved PR with a merge conflict stays blocked", () => {
    const approved = derivePrBlockers(input({ prs: [pr(WIDGETS, 7, { mergeable: "conflicting" })], verdicts: [verdict(WIDGETS, 7, H("a"))] }));
    const record = one(approved, "acme/widgets#7");
    assert.equal(record.review.state, "approved");
    assert.equal(record.conflicts, "conflicting");
    assert.deepEqual([record.state, record.blockers], ["blocked", ["conflict"]]);
    const all = derivePrBlockers(input({
      prs: [pr(WIDGETS, 8, { draft: true, checks_state: "failure", mergeable: "conflicting" })],
      verdicts: [verdict(WIDGETS, 8, H("a")), verdict(WIDGETS, 8, H("a"), "changes_requested")],
    }));
    assert.deepEqual(one(all, "acme/widgets#8").blockers, ["draft", "checks_failed", "conflict", "changes_requested"]);
    assert.equal(one(all, "acme/widgets#8").review.state, "changes_requested", "one reviewer's approval does not outvote another's request");
  });

  it("lists a draft, and separates a review start from a verdict", () => {
    const model = derivePrBlockers(input({
      prs: [pr(WIDGETS, 1, { draft: true }), pr(WIDGETS, 2, { review_started: false, review_head_sha: null }), pr(WIDGETS, 3, { review_started: null, review_head_sha: null, draft: null, mergeable: "unknown" })],
    }));
    assert.deepEqual(one(model, "acme/widgets#1").blockers, ["draft", "review_pending"]);
    assert.equal(one(model, "acme/widgets#1").review.state, "started", "started at head, with a verdict feed that holds no verdict");
    assert.deepEqual([one(model, "acme/widgets#2").review.state, one(model, "acme/widgets#2").blockers], ["none", ["review_pending"]]);
    const bare = one(model, "acme/widgets#3");
    assert.deepEqual([bare.review.state, bare.conflicts, bare.draft], ["unknown", "unknown", null]);
    assert.deepEqual([bare.state, bare.blockers, bare.missing], ["unknown", [], ["draft", "conflicts", "review"]]);
  });

  it("a queue entry cannot establish approval, and a missing verdict feed is unknown, never approved", () => {
    const model = derivePrBlockers(input({ prs: [pr(WIDGETS, 7), pr(WIDGETS, 8, { review_started: null, review_head_sha: null })], verdicts: null, queues: [queue(WIDGETS, [{ number: 7, head_sha: H("a") }, { number: 8, head_sha: H("a") }])] }));
    assert.equal(model.verdict_feed, "missing");
    const started = one(model, "acme/widgets#7");
    assert.deepEqual(started.review, { state: "started", head_sha: H("a"), queued: true, source: "collector" });
    assert.deepEqual([started.state, started.blockers, started.missing], ["unknown", [], ["review_verdict"]]);
    const queued = one(model, "acme/widgets#8");
    assert.deepEqual([queued.review.state, queued.review.queued, queued.state], ["unknown", true, "unknown"]);
  });

  it("tells an empty complete snapshot from missing, stale and partial coverage, and keeps known PRs", () => {
    const model = derivePrBlockers(input({
      repos: [WIDGETS, GADGETS, "acme/stale", "acme/empty", "acme/unseen"],
      sources: [
        source(WIDGETS, { complete: false, error: "GitHub rate limited", received_at: "2026-11-23T11:59:00.000Z" }),
        source("acme/stale", { received_at: "2026-11-23T11:00:00.000Z" }),
        source("acme/empty"),
        source(GADGETS),
      ],
      prs: [
        pr(WIDGETS, 7, { mergeable: "conflicting", received_at: "2026-11-23T11:30:00.000Z" }),
        pr("acme/stale", 3, { received_at: "2026-11-23T11:00:00.000Z" }),
      ],
      verdicts: [verdict("acme/stale", 3, H("a"))],
      queues: null,
    }));
    const byRepo = new Map(model.repos.map((repo) => [repo.repo, repo]));
    assert.deepEqual(model.repos.map((repo) => repo.repo), ["acme/empty", GADGETS, "acme/stale", "acme/unseen", WIDGETS]);
    assert.deepEqual(byRepo.get("acme/empty"), {
      repo: "acme/empty", coverage: "complete", source: "collector", observed_at: "2026-11-23T11:54:58.000Z", received_at: FRESH,
      error: null, open_prs: 0, known_prs: 0, review_queue: "missing",
    });
    assert.deepEqual([byRepo.get("acme/unseen")!.coverage, byRepo.get("acme/unseen")!.open_prs, byRepo.get("acme/unseen")!.source], ["missing", null, null]);
    assert.deepEqual([byRepo.get("acme/stale")!.coverage, byRepo.get("acme/stale")!.open_prs, byRepo.get("acme/stale")!.known_prs], ["stale", null, 1]);
    assert.deepEqual([byRepo.get(WIDGETS)!.coverage, byRepo.get(WIDGETS)!.error, byRepo.get(WIDGETS)!.open_prs, byRepo.get(WIDGETS)!.known_prs], ["partial", "GitHub rate limited", null, 1]);

    const partial = one(model, "acme/widgets#7");
    assert.deepEqual([partial.state, partial.blockers, partial.missing], ["unknown", ["conflict", "review_pending"], ["coverage", "review_queue"]], "the last known blockers stay, marked");
    assert.deepEqual(partial.evidence, { source: "collector", coverage: "partial", observed_at: null, received_at: "2026-11-23T11:30:00.000Z" }, "the failed attempt did not observe this row");
    const stale = one(model, "acme/stale#3");
    assert.deepEqual([stale.state, stale.review.state, stale.review.queued], ["unknown", "approved", null], "a stale approval is not a current clear");
  });

  it("a capped, stale or incomplete ready list cannot establish absence", () => {
    const rows = [pr(WIDGETS, 7), pr(WIDGETS, 99)];
    const cases: [string, ReviewQueueInput[], boolean | null][] = [
      ["complete", [queue(WIDGETS, [{ number: 7, head_sha: H("a") }])], false],
      ["capped", [queue(WIDGETS, [{ number: 7, head_sha: H("a") }], { ready: { count: 60 } })], null],
      ["stale", [queue(WIDGETS, [], { stale: true, ready: null, ready_items: null })], null],
      ["partial", [queue(WIDGETS, [], { ready: null, ready_items: null })], null],
      ["partial", [queue(WIDGETS, [{ number: 7, head_sha: H("a") }]), queue(WIDGETS, [], { queue: "reviews:second", ready: null, ready_items: null })], null],
      ["missing", [queue(GADGETS, [{ number: 99, head_sha: H("a") }])], null],
    ];
    for (const [coverage, queues, absent] of cases) {
      const model = derivePrBlockers(input({ prs: rows, queues }));
      assert.equal(model.repos.find((repo) => repo.repo === WIDGETS)!.review_queue, coverage, coverage);
      assert.equal(one(model, "acme/widgets#99").review.queued, absent, coverage);
      assert.equal(one(model, "acme/widgets#99").missing.includes("review_queue"), absent === null, coverage);
    }
    const truncated = derivePrBlockers(input({ prs: rows, prs_truncated: true }));
    assert.deepEqual(truncated.repos.map((repo) => [repo.coverage, repo.open_prs, repo.error]), [["partial", null, "pr read truncated"], ["partial", null, "pr read truncated"]]);
  });

  it("a review start with no head is unknown, not outdated", () => {
    const model = derivePrBlockers(input({ prs: [pr(WIDGETS, 7, { review_started: true, review_head_sha: null }), pr(WIDGETS, 8, { review_started: true, review_head_sha: H("c") })] }));
    const unmeasured = one(model, "acme/widgets#7");
    assert.deepEqual(unmeasured.review, { state: "unknown", head_sha: null, queued: false, source: null });
    assert.deepEqual([unmeasured.state, unmeasured.blockers, unmeasured.missing], ["unknown", [], ["review"]]);
    // Only a known other head is outdated.
    assert.deepEqual(one(model, "acme/widgets#8").review, { state: "outdated", head_sha: H("c"), queued: false, source: "collector" });
    assert.deepEqual(one(model, "acme/widgets#8").blockers, ["review_pending"]);
  });

  it("queue membership stays unknown when the current head is unknown", () => {
    const rows = [pr(WIDGETS, 7, { head_sha: null }), pr(WIDGETS, 8, { head_sha: null }), pr(WIDGETS, 9, { head_sha: H("b") })];
    const model = derivePrBlockers(input({ prs: rows, queues: [queue(WIDGETS, [{ number: 7, head_sha: H("a") }, { number: 9, head_sha: H("a") }])] }));
    assert.equal(model.repos.find((repo) => repo.repo === WIDGETS)!.review_queue, "complete");
    assert.equal(one(model, "acme/widgets#7").review.queued, null, "the entry's head may be the current one");
    assert.deepEqual(one(model, "acme/widgets#7").missing, ["head", "checks", "review", "review_queue"]);
    assert.equal(one(model, "acme/widgets#8").review.queued, false, "a complete queue with no entry for the number");
    assert.equal(one(model, "acme/widgets#9").review.queued, false, "an entry at a known other head");
  });

  it("a source's newer verdict at the head replaces its own older one, and never another source's", () => {
    const v = (value: ReviewVerdictInput["verdict"], observed_at: string | null, source = "review-feed"): ReviewVerdictInput => ({ ...verdict(WIDGETS, 7, H("a"), value), observed_at, source });
    const state = (verdicts: ReviewVerdictInput[]) => one(derivePrBlockers(input({ prs: [pr(WIDGETS, 7)], verdicts })), "acme/widgets#7").review.state;
    const asked = v("changes_requested", "2026-11-23T10:00:00.000Z"), approved = v("approved", "2026-11-23T11:00:00.000Z");
    assert.equal(state([asked, approved]), "approved");
    assert.equal(state([approved, asked]), "approved");
    assert.equal(state([v("approved", "2026-11-23T10:00:00.000Z"), v("changes_requested", "2026-11-23T11:00:00.000Z")]), "changes_requested");
    // The same instant in two spellings is a tie, and a tie is not an approval.
    assert.equal(state([v("changes_requested", "2026-11-23T11:00:00+00:00"), approved]), "changes_requested");
    assert.equal(state([v("changes_requested", null), approved]), "changes_requested", "a request with no time cannot be shown to be older");
    assert.equal(state([asked, v("approved", null)]), "changes_requested", "an approval with no time cannot be shown to be newer");
    assert.equal(state([asked, v("approved", "2026-11-23T11:00:00.000Z", "second-feed")]), "changes_requested", "another source's approval does not clear the request");
  });

  it("matches a verdict whose head SHA arrives in upper case", () => {
    const model = derivePrBlockers(input({ prs: [pr(WIDGETS, 7)], verdicts: [{ ...verdict(WIDGETS, 7, H("A")) }] }));
    assert.deepEqual(one(model, "acme/widgets#7").review, { state: "approved", head_sha: H("a"), queued: false, source: "review-feed" });
    const other = derivePrBlockers(input({ prs: [pr(WIDGETS, 7, { review_started: false, review_head_sha: null })], verdicts: [verdict(WIDGETS, 7, H("B"))] }));
    assert.deepEqual(one(other, "acme/widgets#7").review, { state: "outdated", head_sha: H("b"), queued: false, source: "review-feed" });
  });

  it("reads the same instant in two spellings as one snapshot", () => {
    const model = derivePrBlockers(input({ prs: [pr(WIDGETS, 7, { received_at: "2026-11-23T11:55:00+00:00" }), pr(WIDGETS, 8, { received_at: "2026-11-23T11:54:00+00:00" })] }));
    assert.equal(one(model, "acme/widgets#7").evidence.observed_at, "2026-11-23T11:54:58.000Z");
    assert.equal(one(model, "acme/widgets#8").evidence.observed_at, null);
  });

  it("takes the newest of rows that share a repository or a PR number, whatever their order", () => {
    const older = "2026-11-23T11:40:00.000Z";
    const sources = [source("Acme/Widgets"), source(WIDGETS, { complete: false, error: "cut short", received_at: older }), source(GADGETS)];
    const prs = [pr(WIDGETS, 7, { head_sha: H("a"), received_at: older }), pr("Acme/Widgets", 7, { head_sha: H("b") }), pr(WIDGETS, 7, { head_sha: H("c"), received_at: null })];
    for (const flip of [false, true]) {
      const model = derivePrBlockers(input({ sources: flip ? [...sources].reverse() : sources, prs: flip ? [...prs].reverse() : prs, verdicts: [verdict(WIDGETS, 7, H("b"))] }));
      const repo = model.repos.find((entry) => entry.repo === WIDGETS)!;
      assert.deepEqual([repo.coverage, repo.error, repo.open_prs, repo.received_at], ["complete", null, 1, FRESH], String(flip));
      const record = one(model, "acme/widgets#7");
      assert.deepEqual([record.head_sha, record.review.state, record.state], [H("b"), "approved", "no_known_blockers"], String(flip));
    }
  });

  it("a measured queue row flagged stale cannot establish absence", () => {
    const model = derivePrBlockers(input({ prs: [pr(WIDGETS, 99)], queues: [queue(WIDGETS, [], { stale: true })] }));
    assert.equal(model.repos.find((repo) => repo.repo === WIDGETS)!.review_queue, "stale");
    assert.deepEqual([one(model, "acme/widgets#99").review.queued, one(model, "acme/widgets#99").missing], [null, ["review_queue"]]);
  });

  it("drops repositories that are not authorized, in every feed", () => {
    const model = derivePrBlockers(input({
      repos: ["Acme/Widgets"],
      prs: [pr(WIDGETS, 7), pr("other/secret", 7)],
      sources: [source(WIDGETS), source("other/secret")],
      queues: [queue(WIDGETS, []), queue("other/secret", [{ number: 7, head_sha: H("a") }])],
      verdicts: [verdict("other/secret", 7, H("a"))],
    }));
    assert.deepEqual(model.repos.map((repo) => repo.repo), ["Acme/Widgets"], "the authorized spelling, matched without case");
    assert.deepEqual(model.prs.map((record) => record.key), ["acme/widgets#7"]);
    assert.deepEqual([one(model, "acme/widgets#7").review.state, one(model, "acme/widgets#7").review.queued], ["started", false], "another repository's verdict and queue entry do not apply");
    assert.equal(JSON.stringify(model).includes("secret"), false);
    assert.equal(derivePrBlockers(input({ repos: [], prs: [pr(WIDGETS, 7)] })).prs.length, 0);
  });

  it("orders identically for identical input in any order", () => {
    const base = input({
      repos: [WIDGETS, GADGETS, "acme/Zeta", "acme/alpha"],
      sources: [source(WIDGETS), source(GADGETS), source("acme/Zeta"), source("acme/alpha")],
      prs: [pr(WIDGETS, 12), pr(WIDGETS, 7, { draft: true, mergeable: "conflicting", checks_state: "failure" }), pr(GADGETS, 7), pr("acme/Zeta", 2), pr("acme/alpha", 30), pr("acme/alpha", 4)],
      verdicts: [verdict(WIDGETS, 7, H("a"), "changes_requested"), verdict(WIDGETS, 7, H("a")), verdict(GADGETS, 7, H("a"))],
      queues: [queue(WIDGETS, [{ number: 12, head_sha: H("a") }]), queue(GADGETS, [])],
    });
    const flipped = { ...base, repos: [...base.repos].reverse(), sources: [...base.sources].reverse(), prs: [...base.prs].reverse(), verdicts: [...base.verdicts!].reverse(), queues: [...base.queues!].reverse() };
    const model = derivePrBlockers(base);
    assert.deepEqual(derivePrBlockers(flipped), model);
    assert.deepEqual(derivePrBlockers(base), model);
    assert.deepEqual(model.prs.map((record) => record.key), ["acme/alpha#4", "acme/alpha#30", "acme/gadgets#7", "acme/widgets#7", "acme/widgets#12", "acme/zeta#2"]);
    assert.deepEqual(one(model, "acme/widgets#7").blockers, ["draft", "checks_failed", "conflict", "changes_requested"]);
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  deliveryReceiptDigest,
  deriveDeliveryTrace,
  type DeliveryStage,
  type DeliveryTrace,
  type DeliveryTraceInput,
  type OutcomeEvidenceInput,
  type ReleaseEvidenceInput,
} from "../../src/lib/delivery-trace";

/**
 * The delivery trace (#232). Pure: every case is a synthetic
 * `gibson.delivery.v1` receipt plus synthetic release and outcome records.
 * Nothing here opens a database or reads GitHub.
 */

const H = (c: string) => c.repeat(40);
const HEAD = H("a"), OLD_HEAD = H("9"), MERGE = H("c"), OTHER = H("d");
const WIDGETS = "acme/widgets";
const CI = { context: "ci / test", appId: 15368 };
type Json = Record<string, any>;

/** A merged, independently approved PR with one green required check at its head. `over` replaces top-level fields. */
function receipt(over: Json = {}): Json {
  const body: Json = {
    schema: "gibson.delivery.v1", schemaVersion: "1.0.0", authority: "report-only",
    subject: { repository: "Acme/Widgets", pr: 7, issue: 3, baseSha: H("b"), headSha: HEAD, mergeSha: MERGE },
    actors: { builder: { login: "lane-one[bot]", vendor: "grok" }, reviewer: { login: "lane-two[bot]", vendor: "codex" }, releaser: { login: "unknown", vendor: "unknown" } },
    review: { independenceLevel: "E3", reviewedHeadSha: HEAD, reviewerVendor: "codex", verdict: "APPROVE", source: "review" },
    gates: [gate()],
    requiredChecks: { status: "known", entries: [CI] },
    tier: "B", g12: { applies: false, met: "unknown", reasons: [] }, policyManifestDigest: "unknown",
    cost: { status: "unknown" }, deployment: { status: "unknown" }, cleanup: { status: "unknown" }, lessons: { status: "unknown" },
    baseRef: "main", defaultBranch: "main", paginationExhausted: true, commentEditors: { status: "known" },
    disposition: "delivered", reasons: [], bundleDigest: H("e").slice(0, 32).repeat(2),
    ...over,
  };
  return { ...body, digest: deliveryReceiptDigest(body) };
}
function gate(over: Json = {}): Json {
  return { name: CI.context, conclusion: "success", appSlug: "github-actions", appId: CI.appId, headSha: HEAD, completedAt: "2026-11-23T10:05:00Z", ...over };
}
/** The same PR still open: no merge SHA. */
const open = (over: Json = {}) => receipt({ subject: { repository: WIDGETS, pr: 7, issue: 3, baseSha: H("b"), headSha: HEAD, mergeSha: null }, disposition: "parked", reasons: ["open"], ...over });
const released = (over: Partial<ReleaseEvidenceInput> = {}): ReleaseEvidenceInput =>
  ({ repo: WIDGETS, revision: MERGE, result: "released", url: "https://example.test/acme/widgets/releases/v1.2.0", observed_at: "2026-11-23T12:00:00Z", ...over });
const seen = (over: Partial<OutcomeEvidenceInput> = {}): OutcomeEvidenceInput =>
  ({ repo: WIDGETS, revision: MERGE, result: "pass", url: "https://example.test/acme/widgets/observations/1", observed_at: "2026-11-23T12:30:00Z", ...over });
function input(over: Partial<DeliveryTraceInput> = {}): DeliveryTraceInput {
  return {
    repo: WIDGETS, number: 7,
    report: { issue: 3, url: "https://example.test/acme/widgets/issues/3", reported_at: "2026-11-23T09:00:00Z" },
    receipt: receipt(), receipt_url: "https://example.test/receipts/widgets-7.json",
    releases: [released()], outcomes: [seen()], timing: null, interventions: null, cost_coverage: null, ...over,
  };
}
const step = (t: DeliveryTrace, stage: DeliveryStage) => t.steps.find((s) => s.stage === stage)!;
const states = (t: DeliveryTrace) => t.steps.map((s) => s.state).join(" ");

describe("delivery trace: the three demonstrations", () => {
  it("a blocked change stops at the failed check and names it as the next evidence", () => {
    const t = deriveDeliveryTrace(input({ receipt: open({ gates: [gate({ conclusion: "failure" })], disposition: "blocked", reasons: ["required-check-failed"] }), releases: null, outcomes: null }));
    assert.equal(t.state, "blocked");
    assert.equal(states(t), "verified verified failed missing missing missing");
    assert.equal(t.last_verified, "review");
    assert.equal(t.next_missing, "checks");
    assert.deepEqual(step(t, "checks").history, [{ kind: "check_failed", revision: HEAD, at: "2026-11-23T10:05:00Z", source: null }]);
    assert.deepEqual(step(t, "release").gaps, ["no_release_evidence"]);
    assert.equal(t.elapsed_seconds, null);
  });

  it("a merged change with no release evidence stays merged", () => {
    for (const releases of [null, []]) {
      const t = deriveDeliveryTrace(input({ releases, outcomes: [seen()] }));
      assert.equal(t.state, "merged");
      assert.equal(t.last_verified, "merge");
      assert.equal(t.next_missing, "release");
      assert.equal(step(t, "merge").revision, MERGE);
      // An observation with no verified release behind it proves nothing.
      assert.equal(step(t, "outcome").state, "unknown");
      assert.deepEqual(step(t, "outcome").gaps, ["release_unverified"]);
    }
  });

  it("a verified release has every step evidenced at its exact revision, with a source link each", () => {
    const t = deriveDeliveryTrace(input());
    assert.equal(t.state, "verified");
    assert.equal(states(t), "verified verified verified verified verified verified");
    assert.equal(t.last_verified, "outcome");
    assert.equal(t.next_missing, null);
    assert.deepEqual(t.steps.map((s) => s.revision), [null, HEAD, HEAD, MERGE, MERGE, MERGE]);
    assert.deepEqual(t.unsourced, []);
    assert.equal(step(t, "review").source, "https://example.test/receipts/widgets-7.json");
    assert.equal(step(t, "release").at, "2026-11-23T12:00:00.000Z");
    assert.equal(t.elapsed_seconds, 3.5 * 3600);
    assert.deepEqual([t.key, t.repo, t.issue, t.head_sha, t.merge_sha], ["acme/widgets#7", WIDGETS, 3, HEAD, MERGE]);
  });

  it("a deployment without an observation stays released, never verified", () => {
    for (const outcomes of [null, [], [seen({ revision: OTHER })], [seen({ observed_at: "2026-11-23T11:00:00Z" })]]) {
      const t = deriveDeliveryTrace(input({ outcomes }));
      assert.equal(t.state, "released");
      assert.equal(t.last_verified, "release");
      assert.equal(t.next_missing, "outcome");
      assert.equal(step(t, "outcome").state, "missing");
    }
  });
});

describe("delivery trace: evidence binds to one revision", () => {
  it("a review of an earlier head is kept and credits nothing", () => {
    const t = deriveDeliveryTrace(input({ receipt: receipt({ review: { independenceLevel: "E3", reviewedHeadSha: OLD_HEAD, reviewerVendor: "codex", verdict: "APPROVE", source: "review" } }) }));
    assert.equal(step(t, "review").state, "missing");
    assert.deepEqual(step(t, "review").history, [{ kind: "review_other_head", revision: OLD_HEAD, at: null, source: null }]);
    assert.equal(t.last_verified, null);
    assert.equal(t.next_missing, "review");
    // The merge and release are still facts. The change is not a verified delivery.
    assert.equal(t.state, "released");
  });

  it("a green check on another head or from another app does not satisfy the requirement", () => {
    for (const gates of [[gate({ headSha: OLD_HEAD })], [gate({ appId: 999 })], []]) {
      const t = deriveDeliveryTrace(input({ receipt: receipt({ gates }) }));
      assert.equal(step(t, "checks").state, "missing");
      assert.deepEqual(step(t, "checks").gaps, ["check_missing"]);
      assert.equal(t.last_verified, "review");
    }
    const t = deriveDeliveryTrace(input({ receipt: receipt({ gates: [gate({ headSha: OLD_HEAD })] }) }));
    assert.equal(step(t, "checks").history[0].kind, "check_other_head");
  });

  it("a release or observation of another revision, or another repository, is not this change's", () => {
    const t = deriveDeliveryTrace(input({ releases: [released({ revision: OTHER }), released({ repo: "acme/gadgets" })], outcomes: [seen({ repo: "acme/gadgets" })] }));
    assert.equal(t.state, "merged");
    assert.equal(step(t, "release").state, "missing");
    assert.deepEqual(step(t, "release").history.map((h) => [h.kind, h.revision]), [["release_other_revision", OTHER]]);
    assert.equal(step(t, "outcome").state, "missing");
  });

  it("a receipt for another PR, another repository or with a wrong digest is rejected whole", () => {
    const tampered = { ...receipt(), disposition: "incomplete" };
    const cases: [unknown, number, string][] = [
      [receipt(), 8, "subject_mismatch"],
      [receipt({ subject: { repository: "acme/gadgets", pr: 7, issue: 3, baseSha: H("b"), headSha: HEAD, mergeSha: MERGE } }), 7, "subject_mismatch"],
      [tampered, 7, "digest_mismatch"],
      [{ schema: "gibson.delivery.v1" }, 7, "malformed"],
      [receipt({ schemaVersion: "2.0.0" }), 7, "malformed"],
      [receipt({ disposition: "parked" }), 7, "contradictory"],
      [receipt({ disposition: "incomplete", reasons: ["contradictory"] }), 7, "contradictory"],
    ];
    for (const [value, number, reason] of cases) {
      const t = deriveDeliveryTrace(input({ receipt: value, number }));
      assert.deepEqual(t.receipt, { state: "rejected", reason, digest: null, source: null });
      assert.equal(t.state, "unknown");
      assert.equal(states(t), "unknown unknown unknown unknown missing missing", reason);
      assert.deepEqual([t.last_verified, t.next_missing, t.head_sha, t.merge_sha], [null, "review", null, null]);
    }
  });

  it("with no receipt every receipt step is missing and release evidence credits nothing", () => {
    const t = deriveDeliveryTrace(input({ receipt: null }));
    assert.deepEqual(t.receipt, { state: "missing", reason: null, digest: null, source: null });
    assert.equal(t.state, "unknown");
    assert.equal(states(t), "missing missing missing missing missing missing");
    assert.deepEqual(step(t, "review").gaps, ["no_receipt"]);
    assert.equal(step(t, "release").history[0].kind, "release_other_revision");
    assert.equal(t.cost.state, "unknown");
  });
});

describe("delivery trace: review and checks", () => {
  const withReview = (review: Json, over: Json = {}) =>
    step(deriveDeliveryTrace(input({ receipt: receipt({ review: { independenceLevel: "E3", reviewedHeadSha: HEAD, reviewerVendor: "codex", verdict: "APPROVE", source: "review", ...review }, ...over }) })), "review");

  it("an approval is verified only when it is independent and fully collected", () => {
    assert.deepEqual([withReview({ independenceLevel: "E2" }).state, withReview({ independenceLevel: "E2" }).gaps], ["missing", ["review_not_independent"]]);
    assert.deepEqual([withReview({ reviewerVendor: "grok" }).state, withReview({ reviewerVendor: "grok" }).gaps], ["missing", ["review_not_independent"]]);
    for (const review of [{ independenceLevel: "E4" }, { independenceLevel: "unknown" }, { reviewerVendor: "unknown" }]) {
      assert.deepEqual([withReview(review).state, withReview(review).gaps], ["unknown", ["review_independence_unknown"]]);
    }
    assert.deepEqual(withReview({}, { paginationExhausted: false }).gaps, ["partial_collection"]);
    assert.equal(withReview({}, { commentEditors: { status: "unknown" } }).state, "unknown");
    assert.equal(withReview({ verdict: "NONE", reviewedHeadSha: null }).state, "missing");
    assert.equal(withReview({ verdict: "unknown" }).state, "unknown");
    assert.equal(withReview({ reviewedHeadSha: null }).state, "unknown");
  });

  it("changes requested at the head blocks an open change and is never a verified review", () => {
    const t = deriveDeliveryTrace(input({ receipt: open({ review: { independenceLevel: "E3", reviewedHeadSha: HEAD, reviewerVendor: "codex", verdict: "CHANGES_REQUESTED", source: "review" } }), releases: null, outcomes: null }));
    assert.deepEqual([t.state, step(t, "review").state, t.last_verified, t.next_missing], ["blocked", "failed", null, "review"]);
    assert.equal(deriveDeliveryTrace(input({ receipt: open(), releases: null, outcomes: null })).state, "open");
  });

  it("runs of one check at the head decide it only when they agree, and failures are kept", () => {
    const checks = (gates: Json[], over: Json = {}) => step(deriveDeliveryTrace(input({ receipt: receipt({ gates, ...over }) })), "checks");
    assert.equal(checks([gate({ completedAt: "2026-11-23T10:00:00Z" }), gate()]).state, "verified");
    assert.equal(checks([gate({ conclusion: "failure", completedAt: "2026-11-23T10:00:00Z" }), gate({ conclusion: "timed_out" })]).state, "failed");
    // The receipt has no attempt order: an older success can finish after a newer
    // failure. Runs that disagree decide nothing, whichever one completed last.
    const olderPassFinishesLast = checks([gate({ conclusion: "failure", completedAt: "2026-11-23T10:00:00Z" }), gate()]);
    assert.deepEqual([olderPassFinishesLast.state, olderPassFinishesLast.gaps], ["unknown", ["check_inconclusive"]]);
    assert.deepEqual(olderPassFinishesLast.history.map((h) => h.kind), ["check_failed"]);
    const whole = deriveDeliveryTrace(input({ receipt: receipt({ gates: [gate({ conclusion: "failure", completedAt: "2026-11-23T10:00:00Z" }), gate()] }) }));
    assert.deepEqual([whole.state, whole.last_verified, whole.next_missing], ["released", "review", "checks"]);
    assert.equal(checks([gate(), gate({ conclusion: "failure", completedAt: "2026-11-23T10:09:00Z" })]).state, "unknown");
    assert.equal(checks([gate({ conclusion: "failure" }), gate()]).state, "unknown");
    assert.equal(checks([gate({ conclusion: "failure", completedAt: null }), gate()]).state, "unknown");
    assert.equal(checks([gate(), gate({ conclusion: "neutral", completedAt: "2026-11-23T10:00:00Z" })]).state, "unknown");
    for (const conclusion of ["neutral", "skipped", "unknown"]) assert.deepEqual(checks([gate({ conclusion })]).gaps, ["check_inconclusive"]);
    assert.equal(checks([gate()], { requiredChecks: { status: "unknown", entries: [] } }).state, "unknown");
    assert.equal(checks([gate()], { paginationExhausted: false }).state, "unknown");
  });

  it("a known, empty required set is not_required: it does not break the run and is not counted as verified", () => {
    const t = deriveDeliveryTrace(input({ receipt: receipt({ gates: [], requiredChecks: { status: "known", entries: [] } }), releases: [] }));
    assert.equal(step(t, "checks").state, "not_required");
    assert.deepEqual([t.state, t.last_verified, t.next_missing], ["merged", "merge", "release"]);
    const unmerged = deriveDeliveryTrace(input({ receipt: open({ gates: [], requiredChecks: { status: "known", entries: [] } }), releases: null, outcomes: null }));
    assert.deepEqual([unmerged.state, unmerged.last_verified, unmerged.next_missing], ["open", "review", "merge"]);
  });

  it("a closed, unmerged change is closed; an unreadable merge is unknown", () => {
    assert.equal(deriveDeliveryTrace(input({ receipt: open({ disposition: "failed", reasons: ["closed-unmerged"] }) })).state, "closed");
    const t = deriveDeliveryTrace(input({ receipt: open({ disposition: "incomplete", reasons: [] }) }));
    assert.deepEqual([t.state, step(t, "merge").state, step(t, "merge").gaps], ["unknown", "unknown", ["merge_unreadable"]]);
  });
});

describe("delivery trace: failed attempts and reversions", () => {
  it("a failed release attempt is kept beside the release that succeeded", () => {
    const t = deriveDeliveryTrace(input({ releases: [released(), released({ result: "failed", observed_at: "2026-11-23T11:40:00Z", url: null })] }));
    assert.equal(step(t, "release").state, "verified");
    assert.deepEqual(step(t, "release").history, [{ kind: "release_failed", revision: MERGE, at: "2026-11-23T11:40:00.000Z", source: null }]);
    const failed = deriveDeliveryTrace(input({ releases: [released({ result: "failed" })] }));
    assert.deepEqual([failed.state, step(failed, "release").state, failed.next_missing], ["merged", "failed", "release"]);
  });

  it("a later reversion takes the release back, and the observation with it", () => {
    const t = deriveDeliveryTrace(input({ releases: [released(), released({ result: "reverted", observed_at: "2026-11-23T13:00:00Z" })] }));
    assert.deepEqual([t.state, step(t, "release").state, step(t, "outcome").state, t.last_verified], ["merged", "reverted", "unknown", "merge"]);
    assert.deepEqual(step(t, "release").history.map((h) => h.kind), ["release_reverted"]);
    const rolledBack = deriveDeliveryTrace(input({ receipt: receipt({ disposition: "rolled_back" }) }));
    assert.deepEqual([rolledBack.state, step(rolledBack, "merge").state, step(rolledBack, "release").gaps, rolledBack.last_verified], ["reverted", "reverted", ["merge_unverified"], "checks"]);
  });

  it("records that cannot be ordered or that disagree at the same instant decide nothing", () => {
    const conflict = deriveDeliveryTrace(input({ releases: [released(), released({ result: "failed" })] }));
    assert.deepEqual([conflict.state, step(conflict, "release").state, step(conflict, "release").gaps], ["merged", "unknown", ["evidence_conflict"]]);
    const undated = deriveDeliveryTrace(input({ releases: [released({ observed_at: "yesterday" })] }));
    assert.deepEqual([undated.state, step(undated, "release").gaps], ["merged", ["evidence_unreadable"]]);
  });

  it("a time with no timezone is unreadable, on any host", () => {
    for (const observed_at of ["2026-11-23T12:00:00", "2026-11-23T12:00:00.000", "2026-11-23T12:00"]) {
      const t = deriveDeliveryTrace(input({ releases: [released({ observed_at })] }));
      assert.deepEqual([t.state, step(t, "release").state, step(t, "release").gaps], ["merged", "unknown", ["evidence_unreadable"]], observed_at);
      const o = deriveDeliveryTrace(input({ outcomes: [seen({ observed_at })] }));
      assert.deepEqual([o.state, step(o, "outcome").state, step(o, "outcome").gaps], ["released", "unknown", ["evidence_unreadable"]], observed_at);
    }
    // An explicit offset names the same instant everywhere.
    const offset = deriveDeliveryTrace(input({ releases: [released({ observed_at: "2026-11-23T13:00:00+01:00" })], report: { issue: 3, url: null, reported_at: "2026-11-23T09:00:00" } }));
    assert.deepEqual([offset.state, step(offset, "release").at, step(offset, "report").at, offset.elapsed_seconds], ["verified", "2026-11-23T12:00:00.000Z", null, null]);
  });

  it("a later failing observation outranks an earlier pass", () => {
    const t = deriveDeliveryTrace(input({ outcomes: [seen(), seen({ result: "fail", observed_at: "2026-11-23T14:00:00Z" })] }));
    assert.deepEqual([t.state, step(t, "outcome").state, t.last_verified, t.elapsed_seconds], ["released", "failed", "release", null]);
    assert.deepEqual(step(t, "outcome").history.map((h) => h.kind), ["outcome_failed"]);
    const early = deriveDeliveryTrace(input({ outcomes: [seen({ observed_at: "2026-11-23T11:59:59Z" })] }));
    assert.deepEqual(step(early, "outcome").history.map((h) => h.kind), ["outcome_before_release"]);
  });
});

describe("delivery trace: report, timing, interventions and cost stay separate", () => {
  it("the report is linked only by the receipt naming the same issue", () => {
    const unlinked = receipt({ subject: { repository: WIDGETS, pr: 7, issue: null, baseSha: H("b"), headSha: HEAD, mergeSha: MERGE } });
    const t = deriveDeliveryTrace(input({ receipt: unlinked }));
    assert.deepEqual([step(t, "report").state, step(t, "report").gaps, t.elapsed_seconds], ["missing", ["report_unlinked"], null]);
    // The report does not gate the run from review to outcome.
    assert.equal(t.state, "verified");
    const other = deriveDeliveryTrace(input({ report: { issue: 4, url: null, reported_at: null } }));
    assert.deepEqual([step(other, "report").state, step(other, "report").gaps], ["unknown", ["report_mismatch"]]);
    const bare = deriveDeliveryTrace(input({ report: null }));
    assert.deepEqual([step(bare, "report").state, bare.unsourced, bare.elapsed_seconds], ["verified", ["report"], null]);
  });

  it("review timing counts only for this repository, PR and head", () => {
    const timing = { repo: "Acme/Widgets", number: 7, head_sha: HEAD, queue_wait_seconds: 120, review_seconds: 180, source: "https://example.test/timing/7" };
    assert.deepEqual(deriveDeliveryTrace(input({ timing })).review_timing, { queue_wait_seconds: 120, review_seconds: 180, source: "https://example.test/timing/7" });
    assert.deepEqual(deriveDeliveryTrace(input({ timing: { ...timing, queue_wait_seconds: 0, review_seconds: null } })).review_timing, { queue_wait_seconds: 0, review_seconds: null, source: "https://example.test/timing/7" });
    const none = { queue_wait_seconds: null, review_seconds: null, source: null };
    for (const wrong of [{ head_sha: OLD_HEAD }, { number: 8 }, { repo: "acme/gadgets" }]) assert.deepEqual(deriveDeliveryTrace(input({ timing: { ...timing, ...wrong } })).review_timing, none);
    assert.deepEqual(deriveDeliveryTrace(input({ timing, receipt: null })).review_timing, none);
    assert.equal(deriveDeliveryTrace(input({ timing: { ...timing, queue_wait_seconds: -5 } })).review_timing.queue_wait_seconds, null);
  });

  it("interventions are a count or unknown, apart from elapsed time and cost", () => {
    assert.equal(deriveDeliveryTrace(input()).interventions, null);
    assert.equal(deriveDeliveryTrace(input({ interventions: 0 })).interventions, 0);
    assert.equal(deriveDeliveryTrace(input({ interventions: 2 })).interventions, 2);
    for (const bad of [-1, 1.5, Number.NaN]) assert.equal(deriveDeliveryTrace(input({ interventions: bad })).interventions, null);
  });

  it("cost is unknown until joined, drops replayed rows and keeps unknown attribution unknown", () => {
    assert.deepEqual(deriveDeliveryTrace(input({ cost_coverage: "complete" })).cost, { state: "unknown", coverage: "complete", rows: 0, replayed_rows: 0, usd: null, tokens_in: null, tokens_out: null, by_vendor: [] });
    const row = (over: Json = {}) => ({ ts: "2026-11-23T09:30:00Z", vendor: "grok", model: "model-a", usd: null, tokensIn: 100, tokensOut: 20, ...over });
    const rows = [row(), row(), row({ vendor: "unknown", ts: "2026-11-23T09:40:00Z", tokensIn: 50, tokensOut: null }), row({ ts: "2026-11-23T09:50:00Z", tokensIn: 7 })];
    const cost = deriveDeliveryTrace(input({ receipt: receipt({ cost: { status: "joined", rows, usdTotal: null } }), cost_coverage: "partial" })).cost;
    assert.deepEqual(cost, {
      state: "joined", coverage: "partial", rows: 3, replayed_rows: 1, usd: null, tokens_in: 157, tokens_out: null,
      by_vendor: [{ vendor: "grok", rows: 2, usd: null, tokens_in: 107, tokens_out: 40 }, { vendor: "unknown", rows: 1, usd: null, tokens_in: 50, tokens_out: null }],
    });
    const priced = deriveDeliveryTrace(input({ receipt: receipt({ cost: { status: "joined", rows: [row({ usd: 0.25 }), row({ usd: 0.25 }), row({ usd: 0.5, model: "model-b" })], usdTotal: 0.75 } }) })).cost;
    assert.deepEqual([priced.usd, priced.rows, priced.replayed_rows, priced.coverage], [0.75, 2, 1, "unknown"]);
  });
});

describe("delivery trace: stable and safe output", () => {
  it("identical input gives an identical timeline, whatever order the evidence arrives in", () => {
    const releases = [released(), released({ result: "failed", observed_at: "2026-11-23T11:40:00Z" }), released({ revision: OTHER }), released({ result: "failed", observed_at: "2026-11-23T11:20:00Z" })];
    const outcomes = [seen(), seen({ revision: OTHER }), seen({ observed_at: "2026-11-23T11:00:00Z" })];
    const first = deriveDeliveryTrace(input({ releases, outcomes }));
    assert.deepEqual(deriveDeliveryTrace(input({ releases, outcomes })), first);
    assert.deepEqual(deriveDeliveryTrace(input({ releases: [...releases].reverse(), outcomes: [...outcomes].reverse() })), first);
    assert.equal(JSON.stringify(deriveDeliveryTrace(input({ releases, outcomes }))), JSON.stringify(first));
    assert.deepEqual(first.steps.map((s) => s.stage), ["report", "review", "checks", "merge", "release", "outcome"]);
  });

  it("does not change its input", () => {
    const frozen = structuredClone(input());
    const before = JSON.stringify(frozen);
    deriveDeliveryTrace(frozen);
    assert.equal(JSON.stringify(frozen), before);
  });

  it("drops a link that carries credentials, a query string or another scheme, and lists the step as unsourced", () => {
    for (const url of ["https://user:pass@example.test/r", "https://example.test/r?token=abc", "http://example.test/r", "javascript:alert(1)", "not a url"]) {
      const t = deriveDeliveryTrace(input({ releases: [released({ url })], receipt_url: url }));
      assert.equal(step(t, "release").state, "verified");
      assert.equal(step(t, "release").source, null);
      assert.deepEqual(t.unsourced, ["review", "checks", "merge", "release"]);
      assert.equal(JSON.stringify(t).includes("token=abc") || JSON.stringify(t).includes("pass@"), false);
    }
  });

  it("returns no actor login and no review text", () => {
    const text = JSON.stringify(deriveDeliveryTrace(input()));
    for (const leak of ["lane-one[bot]", "lane-two[bot]", "login", "body"]) assert.equal(text.includes(leak), false, leak);
  });

  it("computes the receipt digest the way gibson.delivery.v1 defines it", () => {
    // The three vectors under scripts/tests/fixtures/delivery-receipt/ in The-AIE/the-gibson.
    assert.equal(deliveryReceiptDigest({ b: 'a"b', a: "line\n" }), "66969d62a1437209db52994200d64dba716b5354886e29cb5f14eecfcabcec80");
    assert.equal(deliveryReceiptDigest({ z: 1, a: "x" }), "8d6a75ac86d8b51bb56acfbb96108ed81474aa3504c317f77c0c576bde387cd3");
    assert.equal(deliveryReceiptDigest({ digest: "nope", m: true, a: null }), "85cb23bc756a35f2d9d6479993b17f80d0000a462489e2f71aa0b56707b0b444");
  });
});

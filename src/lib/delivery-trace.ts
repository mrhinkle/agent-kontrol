import { createHash } from "node:crypto";
import { z } from "zod";
import { repoKey } from "./sweep-logic";
import { canonicalJSON } from "./velocity";

/**
 * The delivery trace (#232): one change followed from its report through
 * independent review, required checks, merge, release and observed outcome.
 * Pure: no database, no clock, no GitHub. It reads one `gibson.delivery.v1`
 * receipt (review, checks, merge, cost) and explicit release and outcome
 * evidence, because that receipt carries no deployment facts.
 *
 * Every step is evidenced at the exact revision or it is not verified.
 * Review and checks bind to the receipt's head SHA, release and outcome to
 * its merge SHA. Evidence at another revision is kept in `history` and
 * credits nothing. Absent evidence is `missing`, unreadable or contradictory
 * evidence is `unknown`, and neither is ever read as verified. The trace
 * makes no merge, release or deployment decision.
 */

export const DELIVERY_STAGES = ["report", "review", "checks", "merge", "release", "outcome"] as const;
export type DeliveryStage = (typeof DELIVERY_STAGES)[number];
/** missing: no evidence. unknown: evidence that cannot be read as either result. not_required: a known, empty required-check set. */
export type DeliveryStepState = "verified" | "failed" | "reverted" | "missing" | "unknown" | "not_required";
/** The furthest position the evidence proves. `verified` needs every step from review to outcome. */
export type DeliveryState = "verified" | "released" | "merged" | "reverted" | "closed" | "blocked" | "open" | "unknown";
export type ReceiptRejection = "malformed" | "digest_mismatch" | "subject_mismatch" | "contradictory";
export type DeliveryGap =
  | "no_receipt" | "receipt_rejected" | "partial_collection" | "report_unlinked" | "report_mismatch"
  | "review_none" | "review_other_head" | "review_unreadable" | "review_not_independent" | "review_independence_unknown"
  | "checks_unreadable" | "check_missing" | "check_inconclusive" | "merge_unreadable" | "merge_unverified" | "not_merged"
  | "no_release_evidence" | "no_outcome_evidence" | "evidence_unreadable" | "evidence_conflict" | "release_unverified";
export type DeliveryHistoryKind =
  | "review_other_head" | "check_failed" | "check_other_head"
  | "release_failed" | "release_reverted" | "release_other_revision"
  | "outcome_failed" | "outcome_other_revision" | "outcome_before_release";

/** Explicit delivery evidence for one revision. A release at revision A says nothing about revision B. */
export interface ReleaseEvidenceInput {
  repo: string;
  revision: string;
  result: "released" | "failed" | "reverted";
  url: string | null;
  observed_at: string;
}

/** The user-visible behaviour, observed on one released revision. */
export interface OutcomeEvidenceInput {
  repo: string;
  revision: string;
  result: "pass" | "fail";
  url: string | null;
  observed_at: string;
}

/** Queue wait and review duration for one PR head (The-AIE/the-gibson#776). null is an unmeasured interval. */
export interface ReviewTimingInput {
  repo: string;
  number: number;
  head_sha: string;
  queue_wait_seconds: number | null;
  review_seconds: number | null;
  source: string | null;
}

export interface DeliveryTraceInput {
  repo: string;
  number: number;
  /** The reported defect. The link to this change is proven only by the receipt naming the same issue. */
  report: { issue: number; url: string | null; reported_at: string | null } | null;
  /** A parsed `gibson.delivery.v1` receipt, or null when there is none. */
  receipt: unknown;
  /** Where the receipt can be read. */
  receipt_url: string | null;
  /** null when there is no release feed. An array is every release record known for the repository. */
  releases: readonly ReleaseEvidenceInput[] | null;
  /** null when there is no outcome feed. */
  outcomes: readonly OutcomeEvidenceInput[] | null;
  timing: ReviewTimingInput | null;
  /** Operator interventions counted by the caller. null when not counted. */
  interventions: number | null;
  /** How complete the cost collection behind the receipt was (#230). null is unknown. */
  cost_coverage: "complete" | "partial" | null;
}

export interface DeliveryHistoryEntry {
  kind: DeliveryHistoryKind;
  revision: string | null;
  at: string | null;
  source: string | null;
}

export interface DeliveryStep {
  stage: DeliveryStage;
  state: DeliveryStepState;
  /** The revision the state is asserted at. */
  revision: string | null;
  at: string | null;
  source: string | null;
  gaps: DeliveryGap[];
  /** Every failed attempt and reversion, and evidence at other revisions. Kept, never credited. */
  history: DeliveryHistoryEntry[];
}

export interface DeliveryCostGroup {
  vendor: string;
  rows: number;
  usd: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
}

/** A total is null when any counted row lacks that figure: a partial sum is never shown as a total. */
export interface DeliveryCost extends Omit<DeliveryCostGroup, "vendor"> {
  state: "joined" | "unknown";
  coverage: "complete" | "partial" | "unknown";
  /** Identical rows dropped as replays of one charge. */
  replayed_rows: number;
  /** By vendor name. A row with vendor `unknown` stays under `unknown`. */
  by_vendor: DeliveryCostGroup[];
}

export interface DeliveryTrace {
  /** `<owner/name, lowercased>#<number>`, the key #226 uses. */
  key: string;
  repo: string;
  number: number;
  issue: number | null;
  head_sha: string | null;
  merge_sha: string | null;
  receipt: { state: "present" | "missing" | "rejected"; reason: ReceiptRejection | null; digest: string | null; source: string | null };
  state: DeliveryState;
  /** One entry per stage, in DELIVERY_STAGES order. */
  steps: DeliveryStep[];
  /** The last step of the unbroken verified run that starts at review. */
  last_verified: DeliveryStage | null;
  /** The first step from review on that is not verified. */
  next_missing: DeliveryStage | null;
  /** Steps asserted as verified, failed or reverted with no source link. */
  unsourced: DeliveryStage[];
  /** Bound to the current head, or all null. */
  review_timing: { queue_wait_seconds: number | null; review_seconds: number | null; source: string | null };
  interventions: number | null;
  /** Report to verified outcome. null unless the state is verified and both instants are known. */
  elapsed_seconds: number | null;
  cost: DeliveryCost;
}

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const amount = z.number().finite().min(0).nullable();
const receiptSchema = z.object({
  schema: z.literal("gibson.delivery.v1"),
  schemaVersion: z.literal("1.0.0"),
  authority: z.literal("report-only"),
  subject: z.object({ repository: z.string(), pr: z.number().int().min(1), issue: z.number().int().min(1).nullable(), headSha: sha, mergeSha: sha.nullable() }),
  actors: z.object({ builder: z.object({ vendor: z.string() }) }),
  review: z.object({
    independenceLevel: z.string(), reviewedHeadSha: sha.nullable(), reviewerVendor: z.string(),
    verdict: z.enum(["APPROVE", "CHANGES_REQUESTED", "NONE", "unknown"]),
  }),
  gates: z.array(z.object({ name: z.string(), conclusion: z.string(), appId: z.number().nullable(), headSha: sha, completedAt: z.string().nullable() })),
  requiredChecks: z.object({ status: z.enum(["known", "unknown"]), entries: z.array(z.object({ context: z.string(), appId: z.number().nullable() })) }),
  cost: z.discriminatedUnion("status", [
    z.object({ status: z.literal("unknown") }),
    z.object({ status: z.literal("joined"), rows: z.array(z.object({ ts: z.string(), vendor: z.string(), model: z.string().nullable(), usd: amount, tokensIn: amount, tokensOut: amount })).min(1) }),
  ]),
  paginationExhausted: z.boolean(),
  commentEditors: z.object({ status: z.enum(["known", "unknown"]) }),
  disposition: z.enum(["delivered", "parked", "blocked", "failed", "rolled_back", "incomplete"]),
  reasons: z.array(z.string()),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});
type Receipt = z.infer<typeof receiptSchema>;

/** sha256 of the receipt's canonical JSON with the top-level `digest` omitted, as `gibson.delivery.v1` defines it. */
export function deliveryReceiptDigest(receipt: Record<string, unknown>): string {
  const { digest: _omitted, ...rest } = receipt;
  return createHash("sha256").update(canonicalJSON(rest), "utf8").digest("hex");
}

const FAILED_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"]);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** An https link with no credentials and no query string, or null. */
function link(url: string | null): string | null {
  if (typeof url !== "string") return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && !u.username && !u.password && !u.search ? u.origin + u.pathname : null;
  } catch { return null; }
}

/**
 * Milliseconds for a timestamp that names its own offset (`Z` or `+hh:mm`), or
 * null. A time with no offset is read in the host's timezone, so the same
 * evidence would order differently from one host to the next.
 */
function instant(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function readReceipt(input: DeliveryTraceInput, repo: string): { receipt: Receipt | null; reason: ReceiptRejection | null } {
  if (input.receipt === null || input.receipt === undefined) return { receipt: null, reason: null };
  const parsed = receiptSchema.safeParse(input.receipt);
  if (!parsed.success) return { receipt: null, reason: "malformed" };
  const r = parsed.data, merged = r.subject.mergeSha !== null;
  if (deliveryReceiptDigest(input.receipt as Record<string, unknown>) !== r.digest) return { receipt: null, reason: "digest_mismatch" };
  if (repoKey(r.subject.repository) !== repo || r.subject.pr !== input.number) return { receipt: null, reason: "subject_mismatch" };
  const disagrees = merged ? ["parked", "blocked", "failed"].includes(r.disposition) : ["delivered", "rolled_back"].includes(r.disposition);
  if (disagrees || r.reasons.includes("contradictory")) return { receipt: null, reason: "contradictory" };
  return { receipt: r, reason: null };
}

type Draft = Pick<DeliveryStep, "state"> & Partial<Omit<DeliveryStep, "stage" | "state">>;

function reviewStep(r: Receipt): Draft {
  const head = r.subject.headSha, { verdict, reviewedHeadSha, independenceLevel, reviewerVendor } = r.review;
  if (verdict === "unknown" || (verdict !== "NONE" && reviewedHeadSha === null)) return { state: "unknown", gaps: ["review_unreadable"] };
  if (verdict === "NONE") return { state: "missing", gaps: ["review_none"] };
  if (reviewedHeadSha !== head) {
    return { state: "missing", gaps: ["review_other_head"], history: [{ kind: "review_other_head", revision: reviewedHeadSha, at: null, source: null }] };
  }
  if (verdict === "CHANGES_REQUESTED") return { state: "failed", revision: head };
  const builder = r.actors.builder.vendor;
  if (independenceLevel !== "E3" && /^E[0-2]$/.test(independenceLevel)) return { state: "missing", gaps: ["review_not_independent"] };
  if (independenceLevel !== "E3" || reviewerVendor === "unknown" || builder === "unknown") return { state: "unknown", gaps: ["review_independence_unknown"] };
  if (reviewerVendor === builder) return { state: "missing", gaps: ["review_not_independent"] };
  if (!r.paginationExhausted || r.commentEditors.status !== "known") return { state: "unknown", gaps: ["partial_collection"] };
  return { state: "verified", revision: head };
}

function checksStep(r: Receipt): Draft {
  if (r.requiredChecks.status !== "known") return { state: "unknown", gaps: ["checks_unreadable"] };
  if (r.requiredChecks.entries.length === 0) return { state: r.paginationExhausted ? "not_required" : "unknown", gaps: r.paginationExhausted ? [] : ["partial_collection"] };
  const head = r.subject.headSha, history: DeliveryHistoryEntry[] = [], gaps = new Set<DeliveryGap>();
  let failed = false;
  for (const entry of r.requiredChecks.entries) {
    // A matching name from another app is not this requirement.
    const runs = r.gates.filter((g) => g.name === entry.context && (entry.appId === null || g.appId === entry.appId));
    const here = runs.filter((g) => g.headSha === head);
    for (const g of runs) {
      if (g.headSha !== head) history.push({ kind: "check_other_head", revision: g.headSha, at: g.completedAt, source: null });
      else if (FAILED_CONCLUSIONS.has(g.conclusion)) history.push({ kind: "check_failed", revision: head, at: g.completedAt, source: null });
    }
    if (here.length === 0) { gaps.add("check_missing"); continue; }
    // The receipt names no attempt and no attempt order, and an older run can finish
    // after a newer one, so completedAt does not say which run decides the check.
    // Runs at this head count only when they all agree. Otherwise they decide nothing.
    const results = new Set(here.map((g) => (g.conclusion === "success" ? "pass" : FAILED_CONCLUSIONS.has(g.conclusion) ? "fail" : "open")));
    if (results.size !== 1 || results.has("open")) gaps.add("check_inconclusive");
    else if (results.has("fail")) failed = true;
  }
  if (failed) return { state: "failed", revision: head, gaps: [...gaps], history };
  if (gaps.has("check_inconclusive")) return { state: "unknown", gaps: [...gaps], history };
  if (gaps.size > 0) return { state: "missing", gaps: [...gaps], history };
  if (!r.paginationExhausted) return { state: "unknown", gaps: ["partial_collection"], history };
  return { state: "verified", revision: head, history };
}

function mergeStep(r: Receipt): Draft {
  const merge = r.subject.mergeSha;
  if (merge !== null) return { state: r.disposition === "rolled_back" ? "reverted" : "verified", revision: merge };
  if (r.disposition === "failed") return { state: "failed" };
  if (r.disposition === "incomplete") return { state: "unknown", gaps: ["merge_unreadable"] };
  return { state: "missing", gaps: ["not_merged"] };
}

interface Dated { revision: string; result: string; url: string | null; observed_at: string }

/**
 * The newest record at `revision` decides, from `notBefore` on. Everything
 * else is history. An unreadable time, or two newest records that disagree,
 * decides nothing.
 */
function settle(rows: readonly (Dated & { repo: string })[] | null, repo: string, revision: string | null, notBefore: number | null, kinds: { other: DeliveryHistoryKind; early?: DeliveryHistoryKind; lost: Record<string, DeliveryHistoryKind> }, absent: DeliveryGap): { top: Dated | null; draft: Draft } {
  if (rows === null) return { top: null, draft: { state: "missing", gaps: [absent] } };
  const mine = rows.filter((row) => repoKey(row.repo) === repo)
    .sort((a, b) => byText(a.observed_at, b.observed_at) || byText(a.revision, b.revision) || byText(a.result, b.result) || byText(a.url ?? "", b.url ?? ""));
  const entry = (kind: DeliveryHistoryKind, row: Dated): DeliveryHistoryEntry => ({ kind, revision: row.revision, at: instant(row.observed_at) === null ? null : new Date(row.observed_at).toISOString(), source: link(row.url) });
  const history: DeliveryHistoryEntry[] = [], here: Dated[] = [];
  for (const row of mine) {
    if (row.revision !== revision) history.push(entry(kinds.other, row));
    else if (kinds.early && notBefore !== null && (instant(row.observed_at) ?? Infinity) < notBefore) history.push(entry(kinds.early, row));
    else here.push(row);
  }
  for (const row of here) if (kinds.lost[row.result]) history.push(entry(kinds.lost[row.result], row));
  if (here.length === 0) return { top: null, draft: { state: "missing", gaps: [absent], history } };
  if (here.some((row) => instant(row.observed_at) === null)) return { top: null, draft: { state: "unknown", gaps: ["evidence_unreadable"], history } };
  const newest = Math.max(...here.map((row) => instant(row.observed_at)!));
  const deciding = here.filter((row) => instant(row.observed_at) === newest);
  if (new Set(deciding.map((row) => row.result)).size !== 1) return { top: null, draft: { state: "unknown", gaps: ["evidence_conflict"], history } };
  const top = deciding.find((row) => link(row.url) !== null) ?? deciding[0];
  return { top, draft: { state: "unknown", revision, at: new Date(newest).toISOString(), source: link(top.url), history } };
}

function costOf(r: Receipt | null, coverage: DeliveryTraceInput["cost_coverage"]): DeliveryCost {
  const label = coverage ?? "unknown";
  if (r === null || r.cost.status !== "joined") return { state: "unknown", coverage: label, rows: 0, replayed_rows: 0, usd: null, tokens_in: null, tokens_out: null, by_vendor: [] };
  const unique = new Map(r.cost.rows.map((row) => [canonicalJSON(row), row]));
  const rows = [...unique.values()];
  const total = (values: (number | null)[]) => (values.includes(null) ? null : values.reduce<number>((sum, v) => sum + (v as number), 0));
  const group = (set: typeof rows) => ({ rows: set.length, usd: total(set.map((row) => row.usd)), tokens_in: total(set.map((row) => row.tokensIn)), tokens_out: total(set.map((row) => row.tokensOut)) });
  const vendors = [...new Set(rows.map((row) => row.vendor))].sort(byText);
  return { state: "joined", coverage: label, ...group(rows), replayed_rows: r.cost.rows.length - rows.length,
    by_vendor: vendors.map((vendor) => ({ vendor, ...group(rows.filter((row) => row.vendor === vendor)) })) };
}

const seconds = (value: number | null) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

export function deriveDeliveryTrace(input: DeliveryTraceInput): DeliveryTrace {
  const repo = repoKey(input.repo);
  const { receipt: r, reason } = readReceipt(input, repo);
  const source = link(input.receipt_url);
  const head = r?.subject.headSha ?? null, merge = r?.subject.mergeSha ?? null;
  const none: Draft = { state: reason ? "unknown" : "missing", gaps: [reason ? "receipt_rejected" : "no_receipt"] };
  const fromReceipt = (draft: Draft): Draft => (draft.state === "missing" || draft.state === "unknown" ? draft : { ...draft, source });

  const issue = r?.subject.issue ?? null;
  let report: Draft = none;
  if (r && issue === null) report = { state: "missing", gaps: ["report_unlinked"] };
  else if (r && input.report && input.report.issue !== issue) report = { state: "unknown", gaps: ["report_mismatch"] };
  else if (r) report = { state: "verified", source: link(input.report?.url ?? null), at: instant(input.report?.reported_at) === null ? null : new Date(input.report!.reported_at!).toISOString() };

  const mergeDraft = r ? fromReceipt(mergeStep(r)) : none;
  const mergedAt = mergeDraft.state === "verified" ? merge : null;

  const released = settle(input.releases, repo, merge, null, { other: "release_other_revision", lost: { failed: "release_failed", reverted: "release_reverted" } }, "no_release_evidence");
  let release = released.draft;
  if (released.top) {
    const state: DeliveryStepState = released.top.result === "released" ? "verified" : released.top.result === "failed" ? "failed" : "reverted";
    // A release is credited only to a merge this trace has verified.
    release = mergedAt === null ? { state: "unknown", gaps: ["merge_unverified"], history: release.history } : { ...release, state };
  }
  const releasedAt = release.state === "verified" ? instant(release.at) : null;

  const observed = settle(input.outcomes, repo, merge, releasedAt, { other: "outcome_other_revision", early: "outcome_before_release", lost: { fail: "outcome_failed" } }, "no_outcome_evidence");
  let outcome = observed.draft;
  if (observed.top) {
    // An observation counts only on a release this trace has verified.
    outcome = releasedAt === null ? { state: "unknown", gaps: ["release_unverified"], history: outcome.history } : { ...outcome, state: observed.top.result === "pass" ? "verified" : "failed" };
  }

  const drafts: Record<DeliveryStage, Draft> = {
    report, review: r ? fromReceipt(reviewStep(r)) : none, checks: r ? fromReceipt(checksStep(r)) : none, merge: mergeDraft, release, outcome,
  };
  const steps: DeliveryStep[] = DELIVERY_STAGES.map((stage) => ({ stage, revision: null, at: null, source: null, gaps: [], history: [], ...drafts[stage] }));
  const state = (stage: DeliveryStage) => drafts[stage].state;

  const chain = DELIVERY_STAGES.slice(1), proven = (stage: DeliveryStage) => state(stage) === "verified" || state(stage) === "not_required";
  const firstGap = chain.findIndex((stage) => !proven(stage));
  const run = (firstGap === -1 ? chain : chain.slice(0, firstGap)).filter((stage) => state(stage) === "verified");

  let overall: DeliveryState = "unknown";
  if (r) {
    if (state("merge") === "reverted") overall = "reverted";
    else if (state("merge") === "verified") overall = firstGap === -1 ? "verified" : state("release") === "verified" ? "released" : "merged";
    else if (state("merge") === "failed") overall = "closed";
    else if (state("merge") === "missing") overall = r.disposition === "blocked" || state("review") === "failed" || state("checks") === "failed" ? "blocked" : "open";
  }

  const timing = input.timing, bound = timing !== null && head !== null && repoKey(timing.repo) === repo && timing.number === input.number && timing.head_sha === head;
  const start = instant(input.report?.reported_at), end = instant(outcome.at);
  return {
    key: `${repo}#${input.number}`, repo, number: input.number, issue, head_sha: head, merge_sha: merge,
    receipt: { state: r ? "present" : reason ? "rejected" : "missing", reason, digest: r?.digest ?? null, source: r ? source : null },
    state: overall, steps,
    last_verified: run.length ? run[run.length - 1] : null,
    next_missing: firstGap === -1 ? null : chain[firstGap],
    unsourced: steps.filter((step) => ["verified", "failed", "reverted"].includes(step.state) && step.source === null).map((step) => step.stage),
    review_timing: { queue_wait_seconds: bound ? seconds(timing.queue_wait_seconds) : null, review_seconds: bound ? seconds(timing.review_seconds) : null, source: bound ? link(timing.source) : null },
    interventions: typeof input.interventions === "number" && Number.isInteger(input.interventions) && input.interventions >= 0 ? input.interventions : null,
    elapsed_seconds: overall === "verified" && state("report") === "verified" && start !== null && end !== null && end >= start ? (end - start) / 1000 : null,
    cost: costOf(r, input.cost_coverage),
  };
}

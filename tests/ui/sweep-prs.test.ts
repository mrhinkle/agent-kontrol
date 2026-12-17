import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { GET } from "../../src/app/api/sweep/prs/route";
import { authCookieValue } from "../../src/lib/authcrypto";
import { createCredential, resetCredentialsForTests } from "../../src/lib/credentials";
import { setSqlForTests, type Row, type SqlTag } from "../../src/lib/db";
import { openApiDocument } from "../../src/lib/openapi";
import { PR_BLOCKER_KINDS, PR_EVIDENCE_GAPS } from "../../src/lib/pr-blockers";
import { PR_BLOCKER_ROW_LIMIT } from "../../src/lib/pr-blockers-store";
import { scopeForRoute } from "../../src/lib/scopes";

/**
 * GET /api/sweep/prs (#226): the route over the PR-blocker read model, run
 * against a mocked SQL tag. The derivation's own cases are in
 * pr-blockers.test.ts.
 */

const H = (c: string) => c.repeat(40);
const WIDGETS = "acme/widgets";
const AT = new Date("2026-11-23T11:55:00.000Z");

const env = process.env as Record<string, string | undefined>;
const saved = { db: env.DATABASE_URL, token: env.MC_TOKEN, node: env.NODE_ENV, password: env.MC_DASHBOARD_PASSWORD };
const TOKEN = "sweep-prs-test-token";
const PASSWORD = "sweep-prs-test-password";
const URL_OK = "http://localhost/api/sweep/prs";
/** A stored open PR: not a draft, green at head, no conflict, review started at head. */
const dbPr = (repo: string, number: number, over: Row = {}): Row => ({
  repo, number, title: `Change ${number}`, url: `https://example.test/${repo}/pull/${number}`, draft: false, mergeable: "mergeable",
  head_sha: H("a"), checks_state: "success", checks_head_sha: H("a"), review_started: true, review_head_sha: H("a"), received_at: AT, ...over,
});
const WATCHED: Row[] = [
  { repo: "Acme/Widgets", label: "Widgets", short: "w", color: "#111111", blocked_label: null, position: 0 },
  { repo: "acme/quiet", label: "Quiet", short: "q", color: "#222222", blocked_label: null, position: 1 },
  { repo: "acme/hidden", label: "Hidden", short: "h", color: "#333333", blocked_label: null, position: 2, hidden: true },
  { repo: "acme/gone", label: "Gone", short: "g", color: "#444444", blocked_label: null, position: 3, gone: true },
];
/** jsonb as Postgres returns it: a timestamptz is text with an offset and microseconds, never a Date. */
const jsonb = (rows: Row[]): Row[] => rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value instanceof Date ? value.toISOString().replace("Z", "000+00:00") : value])));

let queries: { text: string; values: unknown[] }[] = [];
function mockDb(prs: Row[], queueError = false, watched: Row[] = WATCHED, owners: Row[] = []): void {
  queries = [];
  const tag: SqlTag = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    queries.push({ text, values });
    if (text.includes("clock_timestamp()")) return [{ now: "2026-11-23T12:00:00.000000Z" }];
    if (text.includes("from watched_repos")) return watched;
    if (text.includes("from watched_owners")) return owners;
    if (text.includes("from sweep_pr_sources") && text.includes("from sweep_prs")) {
      return [{ sources: jsonb([{ repo: WIDGETS, source: "collector", complete: true, error: null, observed_at: new Date("2026-11-23T11:54:58Z"), received_at: AT, stale_after_minutes: 30 }]), prs: jsonb(prs) }];
    }
    if (text.includes("from sweep_queues q")) {
      if (queueError) throw new Error("relation sweep_queues is unavailable");
      return [{ queue: "reviews:acme/widgets", repo: WIDGETS, complete: true, error: null, observed_at: AT, received_at: AT, stale_after_minutes: 30,
        ready_count: 1, raw_count: 2, ready_refs: ["#7"], age_minutes: 5, stale: false, ready_items: [{ number: 7, head_sha: H("a"), green_since: null }] }];
    }
    throw new Error(`unexpected query: ${text.slice(0, 80)}`);
  };
  setSqlForTests(tag);
  env.DATABASE_URL = "postgres://mock.invalid/db";
}

async function call(headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) {
  const res = await GET(new Request(URL_OK, { headers }));
  return { status: res.status, body: await res.json() as Record<string, any>, headers: res.headers };
}

describe("GET /api/sweep/prs (#226)", () => {
  beforeEach(() => {
    delete env.DATABASE_URL;
    delete env.MC_DASHBOARD_PASSWORD;
    env.MC_TOKEN = TOKEN;
    env.NODE_ENV = "test";
    resetCredentialsForTests();
    setSqlForTests(null);
  });
  afterEach(() => {
    setSqlForTests(null);
    for (const [key, value] of [["DATABASE_URL", saved.db], ["MC_TOKEN", saved.token], ["NODE_ENV", saved.node], ["MC_DASHBOARD_PASSWORD", saved.password]] as const) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  });

  it("reads only watched, visible repositories, in a fixed number of read-only queries", async () => {
    mockDb([dbPr(WIDGETS, 7), dbPr(WIDGETS, 9, { mergeable: "conflicting" }), dbPr("acme/hidden", 7)]);
    const res = await call();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(Object.keys(res.body), ["generated_at", "verdict_feed", "repos", "prs"]);
    assert.equal(res.body.verdict_feed, "missing", "no verdict feed is stored today");
    assert.deepEqual(res.body.repos.map((repo: Record<string, unknown>) => [repo.repo, repo.coverage, repo.open_prs, repo.review_queue]),
      [["acme/quiet", "missing", null, "missing"], ["Acme/Widgets", "complete", 2, "complete"]]);
    assert.deepEqual(res.body.prs.map((record: Record<string, any>) => [record.key, record.state, record.blockers, record.review.queued, record.evidence.observed_at]), [
      ["acme/widgets#7", "unknown", [], true, "2026-11-23T11:54:58.000Z"],
      ["acme/widgets#9", "blocked", ["conflict"], false, "2026-11-23T11:54:58.000Z"],
    ]);
    assert.equal(JSON.stringify(res.body).includes("hidden"), false, "a row the query should not have returned is still dropped");
    // Sources and PR rows come from one statement, so one committed state: two statements could straddle a snapshot write.
    const reads = queries.filter((q) => /from sweep_pr_sources|from sweep_prs\b/.test(q.text));
    assert.equal(reads.length, 1, "one statement reads the source rows and the PR rows");
    assert.equal(reads[0].text.match(/repo_key = any\(\?::text\[\]\)/g)?.length, 2);
    assert.doesNotMatch(queries.map((q) => q.text).join("\n"), /\bbegin\b/i, "no multi-statement transaction stands in for it");
    const lists = reads[0].values.filter(Array.isArray);
    assert.deepEqual(lists, [["acme/widgets", "acme/quiet"], ["acme/widgets", "acme/quiet"]], "hidden and gone repositories are never asked for");
    for (const q of queries) assert.doesNotMatch(q.text, /\b(insert|update|delete)\b|sweep_observations|gh_events|payload/i);
    const count = queries.length;
    mockDb(Array.from({ length: 40 }, (_, i) => dbPr(WIDGETS, i + 1)));
    assert.equal((await call()).body.prs.length, 40);
    assert.equal(queries.length, count, "the query count does not grow with the PR count");
  });

  it("scopes repositories like the progress board: owner-excluded unless pinned", async () => {
    const watched: Row[] = [
      ...WATCHED,
      { repo: "acme/fork", label: "Fork", short: "f", color: "#555555", blocked_label: null, position: 4, is_fork: true },
      { repo: "acme/archived", label: "Archived", short: "a", color: "#666666", blocked_label: null, position: 5, is_archived: true },
      { repo: "acme/pinned-fork", label: "Pinned", short: "p", color: "#777777", blocked_label: null, position: 6, is_fork: true, pinned: true },
    ];
    mockDb([dbPr(WIDGETS, 7), dbPr("acme/fork", 3)], false, watched, [{ owner: "acme", activity_days: 30, include_forks: false, include_archived: false }]);
    const res = await call();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.repos.map((repo: Record<string, unknown>) => repo.repo), ["acme/pinned-fork", "acme/quiet", "Acme/Widgets"]);
    assert.deepEqual(res.body.prs.map((record: Record<string, unknown>) => record.key), ["acme/widgets#7"]);
    const read = queries.find((q) => q.text.includes("from sweep_prs"))!;
    assert.deepEqual(read.values.find(Array.isArray), ["acme/widgets", "acme/quiet", "acme/pinned-fork"]);
    // With the owner including forks and archives, the same rows are all in scope.
    mockDb([], false, watched, [{ owner: "acme", activity_days: 30, include_forks: true, include_archived: true }]);
    assert.equal((await call()).body.repos.length, 5);
  });

  it("a snapshot read that is not a row list fails the request, never an empty model", async () => {
    mockDb([dbPr(WIDGETS, 7)]);
    const inner = queries;
    setSqlForTests(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      inner.push({ text, values: [] });
      if (text.includes("clock_timestamp()")) return [{ now: "2026-11-23T12:00:00.000000Z" }];
      if (text.includes("from watched_repos")) return WATCHED;
      if (text.includes("from watched_owners")) return [];
      if (text.includes("from sweep_prs")) return [];
      throw new Error("not reached");
    });
    const res = await call();
    assert.equal(res.status, 500);
    assert.equal("prs" in res.body, false);
  });

  it("keeps PR state when the queue read fails, and marks a truncated read partial", async () => {
    mockDb([dbPr(WIDGETS, 7)], true);
    const res = await call();
    assert.equal(res.status, 200);
    assert.deepEqual([res.body.repos[1].review_queue, res.body.prs[0].review.queued, res.body.prs[0].missing], ["missing", null, ["review_verdict", "review_queue"]]);
    mockDb(Array.from({ length: PR_BLOCKER_ROW_LIMIT + 1 }, (_, i) => dbPr(WIDGETS, i + 1)));
    const cut = (await call()).body;
    assert.equal(cut.prs.length, PR_BLOCKER_ROW_LIMIT);
    assert.deepEqual([cut.repos[1].coverage, cut.repos[1].open_prs, cut.repos[1].error], ["partial", null, "pr read truncated"]);
    assert.equal(cut.prs[0].state, "unknown");
  });

  it("is 503 without a database, never an empty list", async () => {
    const res = await call();
    assert.equal(res.status, 503);
    assert.equal(res.body.code, "setup_required");
    assert.equal("prs" in res.body, false);
  });

  it("allows MC_TOKEN, the session cookie, and progress:read; refuses everything else", async () => {
    const reader = await createCredential({ label: "pr reader", scopes: ["progress:read"] });
    const writer = await createCredential({ label: "status only", scopes: ["status:write", "tasks:read"] });
    assert.ok(reader.ok && writer.ok);
    if (!reader.ok || !writer.ok) return;
    env.MC_DASHBOARD_PASSWORD = PASSWORD;
    // The credential store is in memory only while DATABASE_URL is unset, so a permitted agent sees 503.
    assert.equal((await call({ authorization: `Bearer ${reader.token}` })).status, 503);
    const refused = await call({ authorization: `Bearer ${writer.token}` });
    assert.deepEqual([refused.status, refused.body.code], [403, "insufficient_scope"]);
    assert.match(refused.body.fix, /progress:read/);
    assert.equal((await call({ authorization: "Bearer akc_not-a-real-token" })).status, 401, "unknown agent credential");

    mockDb([dbPr(WIDGETS, 7)]);
    assert.equal((await call()).status, 200, "MC_TOKEN");
    assert.equal((await call({ cookie: `mc_auth=${await authCookieValue(PASSWORD)}` })).status, 200, "session cookie");
    const before = queries.length;
    for (const [label, headers] of [["no credential", {}], ["wrong bearer", { authorization: "Bearer nope" }], ["wrong cookie", { cookie: "mc_auth=nope" }]] as [string, Record<string, string>][]) {
      const denied = await call(headers);
      assert.equal(denied.status, 401, label);
      assert.equal("prs" in denied.body || "repos" in denied.body, false, label);
    }
    assert.equal(queries.length, before, "a denied caller runs no query");
    assert.equal(scopeForRoute("GET", "/api/sweep/prs"), "progress:read");
    assert.equal(scopeForRoute("POST", "/api/sweep/prs"), null);
  });

  it("is documented in OpenAPI and docs/API.md with exactly the keys it returns", async () => {
    const doc = openApiDocument() as Record<string, any>;
    const op = doc.paths["/api/sweep/prs"]?.get;
    assert.ok(op, "OpenAPI has GET /api/sweep/prs");
    assert.equal(op.operationId, "getSweepPrBlockers");
    for (const code of ["200", "401", "403", "500", "503"]) assert.ok(op.responses[code], code);
    mockDb([dbPr(WIDGETS, 7)]);
    const { body } = await call();
    const schemas = doc.components.schemas;
    assert.deepEqual(Object.keys(body).sort(), [...schemas.PrBlockerModel.required].sort());
    assert.deepEqual(Object.keys(body.prs[0]).sort(), [...schemas.PrBlockerRecord.required].sort());
    assert.deepEqual(Object.keys(body.repos[0]).sort(), [...schemas.PrBlockerRepoCoverage.required].sort());
    assert.deepEqual(schemas.PrBlockerRecord.properties.blockers.items.enum, [...PR_BLOCKER_KINDS]);
    assert.deepEqual(schemas.PrBlockerRecord.properties.missing.items.enum, [...PR_EVIDENCE_GAPS]);
    assert.match(fs.readFileSync("docs/API.md", "utf8"), /`GET \/api\/sweep\/prs`/);
  });
});

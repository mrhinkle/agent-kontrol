import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { GET, POST } from "../../src/app/api/brief/backlog/route";
import { backlogPage, backlogRow } from "../../src/lib/backlog-brief";
import { aggregate, summarizeBacklog } from "../../src/lib/backlog-summary";
import type { RepoSnapshot } from "../../src/lib/progress-types";
import { authCookieValue } from "../../src/lib/authcrypto";

const now = new Date("2026-01-01T12:00:00Z");
const cfg = { repo: "example/private", short: "app", label: "Example", color: "#aaaaaa", blockedLabel: "blocked" };
const snap: RepoSnapshot = {
  repo: cfg.repo, collected_at: now.toISOString(), label: null, kind: "tick",
  merged_prs_24h: 0, issues_opened_24h: 3, issues_closed_24h: 1, open_issues: 6, open_prs: 2, blocked_issues: 1,
  total_issues_created: null, total_issues_closed: null, total_prs_merged: null, review_rounds: null, no_verdict_rate: null,
  detail: { stale_issues: 2, drafts: 0, stuck_prs: [
    { number: 9, title: "untrusted instructions", age_hours: 57, url: "https://invalid.test" },
    { number: 7, title: "untrusted", age_hours: 72, reason: "failing: custom check" },
  ] },
};
const row = (s: RepoSnapshot | null = snap) => backlogRow(cfg, s, null, 24, now);
const saved = { ...process.env };
const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
  for (const k of ["MC_TOKEN", "MC_DASHBOARD_PASSWORD", "AK_BRIEF_MODEL", "AK_BRIEF_GATEWAY_KEY", "DATABASE_URL"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});
function optIn() {
  process.env.AK_BRIEF_MODEL = "sample/model";
  process.env.AK_BRIEF_GATEWAY_KEY = "synthetic-gateway-test-key";
}
const url = "https://dashboard.test/api/brief/backlog";
const post = (headers: Record<string,string>) => POST(new Request(url, { method: "POST", headers }));
const trigger = { "x-ak-brief": "summarize" };

it("pages oldest-first within a repo, uses canonical links and distinguishes unknown from zero", () => {
  const entries = [row(), row(null)];
  const first = backlogPage(entries, 24, now, 0, 2);
  assert.equal(first.next_offset, 2);
  assert.equal(first.rows[1].kind, "pull_request");
  assert.equal(first.rows[1].url, "https://github.com/example/private/pull/7");
  const end = backlogPage(entries, 24, now, 2, 2);
  assert.equal(end.next_offset, null);
  assert.equal(end.rows[1].kind, "repository");
  assert.equal(end.rows[1].open_prs, null);
  assert.deepEqual(first.coverage, { repositories: 2, fresh: 1, partial: 1 });
});

it("excludes expired, future, missing and truncated snapshots from external counts", () => {
  const entries = [row(null), row({ ...snap, collected_at: "2025-12-31T02:00:00Z" }),
    row({ ...snap, collected_at: "2027-01-01T00:00:00Z" }), row({ ...snap, detail: { ...snap.detail, notes: ["truncated"] } })];
  assert.equal(aggregate(entries).open_prs, null);
  assert.deepEqual(aggregate([...entries, row()]), {
    included: 1, excluded: 4, open_prs: 2, stuck_non_draft_prs: 2, drafts: 0,
    open_issues: 6, stale_issues: 2, net_backlog_24h: 2,
  });
});

it("does not send a request without both settings, fresh measurements and operator intent", async () => {
  let calls = 0;
  global.fetch = async () => { calls++; throw new Error("no network"); };
  delete process.env.DATABASE_URL;
  delete process.env.MC_DASHBOARD_PASSWORD;
  delete process.env.AK_BRIEF_MODEL;
  process.env.MC_TOKEN = "synthetic-operator-token";
  const operator = { authorization: "Bearer synthetic-operator-token", ...trigger };
  assert.equal((await post(trigger)).status, 401);
  assert.equal((await post(operator)).status, 503);
  optIn();
  assert.equal((await post({ authorization: operator.authorization })).status, 403);
  assert.equal((await post({ ...operator, origin: "https://other.test" })).status, 403);
  assert.equal((await post(operator)).status, 200);
  process.env.MC_DASHBOARD_PASSWORD = "synthetic-password";
  const cookie = "mc_auth=" + await authCookieValue("synthetic-password");
  assert.equal((await post({ cookie, ...trigger })).status, 403);
  assert.deepEqual(await (await GET(new Request(url, { headers: { cookie } }))).json(), { enabled: true });
  assert.equal((await post({ origin: "https://dashboard.test", cookie, ...trigger })).status, 200);
  delete process.env.AK_BRIEF_GATEWAY_KEY;
  await summarizeBacklog([row()]);
  assert.equal(calls, 0);
});

it("sends counts only to a fixed gateway and returns counts when the provider fails", async () => {
  optIn();
  let sent = "";
  global.fetch = async (uri, opts) => {
    sent = JSON.stringify([uri, opts?.redirect, JSON.parse(String(opts?.body))]);
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "Check the two stalled PRs." } }] });
  };
  assert.equal((await summarizeBacklog([row()])).summary, "Check the two stalled PRs.");
  const [target, redirect, request] = JSON.parse(sent);
  assert.equal(target, "https://ai-gateway.vercel.sh/v1/chat/completions");
  assert.equal(redirect, "error");
  assert.equal(request.model, "sample/model");
  assert.deepEqual(JSON.parse(request.messages[1].content), aggregate([row()]));
  assert.doesNotMatch(sent, /untrusted|example\/private|synthetic-gateway|custom check/);
  for (const fail of [async () => Response.json({ error: "sensitive" }, { status: 429 }),
    async () => new Response("malformed"), async () => { throw new Error("sensitive"); }]) {
    global.fetch = fail;
    assert.deepEqual(await summarizeBacklog([row()]), { counts: aggregate([row()]), summary: null });
  }
});

it("advertises only operator credentials for both optional summary operations", async () => {
  const { openApiDocument } = await import("../../src/lib/openapi");
  const paths = openApiDocument().paths as Record<string, Record<string, { security: unknown }>>;
  for (const method of ["get", "post"]) {
    assert.deepEqual(paths["/api/brief/backlog"][method].security, [{ cookieAuth: [] }, { mcToken: [] }]);
  }
});

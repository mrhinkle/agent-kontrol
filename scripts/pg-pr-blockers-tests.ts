import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "../src/lib/db";
import { readPrBlockers } from "../src/lib/pr-blockers-store";

/**
 * GET /api/sweep/prs read (#226) against a real Postgres: the one-statement
 * snapshot read (jsonb rows, timestamps as text) and the board's repository
 * scope. Called from run-pg-tests.ts.
 */
export async function testPrBlockersRead() {
  const owner = `prb-${randomUUID().slice(0, 8)}`;
  const head = "a".repeat(40);
  const repos = [
    { name: "app", fork: false, pinned: false },
    { name: "fork", fork: true, pinned: false },
    { name: "pinned-fork", fork: true, pinned: true },
    { name: "empty", fork: false, pinned: false },
  ];
  const full = (name: string) => `${owner}/${name}`;
  try {
    await sql()`insert into watched_owners (owner, activity_days, include_archived, include_forks) values (${owner}, 30, false, false)`;
    for (const [i, repo] of repos.entries()) {
      await sql()`insert into watched_repos (repo, label, short, color, position, origin, is_fork, pinned)
        values (${full(repo.name)}, ${repo.name}, ${owner.slice(-8) + i}, '#123456', ${9100 + i}, 'auto', ${repo.fork}, ${repo.pinned})`;
      if (repo.name === "empty") continue;
      await sql()`insert into sweep_pr_sources (repo_key, repo, source, complete, error, seq, observed_at, stale_after_minutes, received_at)
        values (${full(repo.name)}, ${full(repo.name)}, 'pg-test', true, null, 1, clock_timestamp() - interval '2 seconds', 30, clock_timestamp())`;
      await sql()`insert into sweep_prs (repo_key, number, repo, title, url, open, draft, mergeable, head_sha, checks_state, checks_head_sha, review_started, review_head_sha, seq, received_at)
        select ${full(repo.name)}, n, ${full(repo.name)}, 'Change', null, n < 3, false, 'mergeable', ${head}, 'success', ${head}, false, null, 1, s.received_at
        from generate_series(1, 3) n, sweep_pr_sources s where s.repo_key = ${full(repo.name)}`;
    }
    const model = await readPrBlockers();
    const mine = model.repos.filter((repo) => repo.repo.startsWith(`${owner}/`));
    assert.deepEqual(mine.map((repo) => [repo.repo, repo.coverage, repo.open_prs]), [
      [full("app"), "complete", 2], [full("empty"), "missing", null], [full("pinned-fork"), "complete", 2],
    ], "an owner-excluded fork is out of scope unless pinned; a closed row is not counted");
    const records = model.prs.filter((record) => record.repo.startsWith(`${owner}/`));
    assert.deepEqual(records.map((record) => record.key), [`${full("app")}#1`, `${full("app")}#2`, `${full("pinned-fork")}#1`, `${full("pinned-fork")}#2`]);
    for (const record of records) {
      assert.deepEqual([record.head_sha, record.draft, record.checks.state, record.conflicts, record.review.state], [head, false, "success", "clean", "none"]);
      assert.match(String(record.evidence.received_at), /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/, "a jsonb timestamp is read back as a UTC instant");
      assert.equal(record.evidence.observed_at, mine.find((repo) => repo.repo === record.repo)!.observed_at, "the row was written by the newest snapshot");
      assert.notEqual(record.evidence.observed_at, null);
    }
  } finally {
    await sql()`delete from sweep_prs where repo_key like ${owner + "/%"}`;
    await sql()`delete from sweep_pr_sources where repo_key like ${owner + "/%"}`;
    await sql()`delete from watched_repos where repo like ${owner + "/%"}`;
    await sql()`delete from watched_owners where owner = ${owner}`;
  }
}

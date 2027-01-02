import { test } from "node:test";
import assert from "node:assert/strict";
import { projectBatch, projectFeed, remaining } from "../../src/lib/project-usage";

const at = "2027-01-01T12:00:00Z";
const now = Date.parse(at);
const quota = { window_minutes: 300, used_percent: 27, observed_at: at, resets_at: "2027-01-01T15:00:00Z", origin: "observed" };
const scan = { version: 1, provider: "codex", status: "partial", since: "2026-12-25T12:00:00Z", until: at,
  projects: [{project: "store", fresh: 90, cached: 30, output: 5, records: 2}], quotas: [quota] };
const snap = {account_id: "project-usage:desk", collected_at: at, quota_detail: scan};
test("snapshot-only input, no arbitrary fields, aliases or duplicate totals", () => {
  assert.equal(projectBatch({facts: [], snapshot: snap}, now), true);
  for (const extra of [{detail: {path:"secret"}}, {account_id:"project-usage:/home/user"}, {balance_usd:1},
    ...[{projects: [...scan.projects, ...scan.projects]}, {projects: Array(201).fill(scan.projects[0])},
        {until: scan.since}, {quotas: [{...quota, used_percent:101}]}, {quotas: [{...quota, observed_at: quota.resets_at}]},
        {projects:[{...scan.projects[0], prompt:"private"}]}].map(x=>({quota_detail:{...scan,...x}}))]) {
    assert.equal(projectBatch({facts:[], snapshot:{...snap,...extra}},now),false);
  }
  assert.equal(projectBatch({facts:[{}],snapshot:snap},now),false);
});
test("preserve partial observations, never infer a balance from usage", () => {
  const feed = projectFeed(snap,now);
  assert.equal(feed?.source,"desk");
  assert.equal(feed?.scan?.projects[0].fresh,90);
  assert.equal(feed?.scan?.status,"partial");
  assert.equal(projectFeed({...snap,quota_detail:{...scan,extra:"private"}},now)?.scan,null);
  assert.equal(projectFeed({...snap,account_id:"unrelated"},now),null);
  assert.equal(projectFeed({...snap,quota_detail:{...scan,quotas:[]}},now)?.scan?.quotas.length,0);
});
test("expire a quota at reset or an hour, even when a newer scan exists", () => {
  const q = projectFeed(snap,now)!.scan!.quotas[0];
  assert.equal(remaining(q,now),73);
  assert.equal(remaining(q,now+3600000),null);
  assert.equal(remaining({...q,resets_at:at},now),null);
  assert.equal(remaining(q,now-1),null);
  assert.equal(projectFeed(snap,now+3600000)!.scan!.quotas[0].used_percent,null);
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectUsage } from "../../src/components/project-usage";

test("no data, invalid, and partial feeds remain distinct", () => {
  const render = (feeds: NonNullable<ReturnType<typeof projectFeed>>[]) =>
    renderToStaticMarkup(createElement(ProjectUsage, {feeds}));
  assert.equal(render([]), "");
  const html = render([projectFeed(snap,now)!, {source:"other", scan:null}]);
  assert.match(html,/Usage partial/);
  assert.match(html,/store/);
  assert.match(html,/Invalid report/);
  assert.match(html,/Refresh required/);
  assert.doesNotMatch(html,/73%/);
});

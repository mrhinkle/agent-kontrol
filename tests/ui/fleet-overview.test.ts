import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DailyOverview, ProjectSummary } from "../../src/components/FleetOverview";
import { demoProgress } from "../../src/lib/demo-progress";
import { summarizeDay } from "../../src/lib/fleet-today";

test("no priced tasks or token readings stays unknown through a failed refresh", () => {
  const day = { ...summarizeDay(new Date(), [], [], []), demo: false, sources: null };
  const html = renderToStaticMarkup(React.createElement(DailyOverview, { day, error: "refresh" }));
  assert.equal(html.match(/Unknown/g)?.length, 2);
  assert.match(html, /last successful daily read/);
  assert.match(html, /Usage tables unavailable/);
  assert.doesNotMatch(html, /\$0\.00/);
});

test("sample projects cannot masquerade as a live or stale sync", () => {
  const data = demoProgress("24h");
  const render = () => renderToStaticMarkup(React.createElement(ProjectSummary, { data, error: null }));
  assert.match(render(), /Simulated projects/);
  data.demo = false;
  data.generated_at = "2026-03-01T12:00:00Z";
  data.last_sync = "2026-03-01T09:00:00Z";
  data.window_complete = false;
  assert.match(render(), /Sync overdue/);
  assert.match(render(), /Partial coverage/);
  data.last_sync = null;
  assert.match(render(), /Awaiting first sync/);
});

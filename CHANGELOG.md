# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- The absence sweeper (#79) runs on the hosted deployment: `vercel.json` calls `GET /api/sweep/cron` every 5 minutes with `CRON_SECRET` (`MC_TOKEN` or a dashboard session also work). It does what `POST /api/sweep` does. No consumer is registered, so `consumer-silent` stays `not_configured`. See [Velocity](docs/VELOCITY.md).
- The Langfuse page counts fleet wrapper runs (Grok lanes, Codex and spec reviews) from the events those wrappers already post, beside dispatcher runs. A run with no reported duration is shown as unavailable and kept out of the percentiles. See [Langfuse](docs/langfuse.md).
- Scheduled provider billing on the deployment: `GET /api/usage/collect` collects OpenRouter, xAI and Claude API costs for the last 30 complete UTC days for each provider whose management key is set, and `vercel.json` runs it daily. Authenticates with `CRON_SECRET`, `MC_TOKEN` or a dashboard session. See [Usage](docs/USAGE.md).

- Shadow costs: Usage and Costs shows the API-equivalent value of Claude subscription tokens at Anthropic's published API prices, beside recorded subscription fees and apart from billed spend. It is labelled as an estimate and is never a charge. Rates live in a dated table with a source URL per rate (`src/lib/shadow-rates.ts`, checked 2026-11-26), and include xAI Grok rates. Rows without a known model or token counts show as not priced, never $0. Grok shows as unavailable until a Grok token feed exists. `GET /api/usage` adds `claude.shadow` and `grok.shadow`. No schema change. See [Usage](docs/USAGE.md#shadow-costs).

- Grok usage collector: `agents/grok-usage-collector/collector.py` reads Grok CLI session `usage.json` files and sends one row per turn and model (`source=grok_cli`), with hashed IDs and no prompts or paths. Dry run by default. Each turn is counted once, so resumed or forked sessions do not double count. Usage and Costs prices these rows as Grok's API-equivalent value, shows the Grok CLI's own cost figure as a cross-check, and lists each machine's scan. Grok Build model IDs use the standard grok-4.7/4.6 rates. A row that covers several model calls decides the long-prompt tier on the average prompt per call. No schema change. See the [Grok collector README](agents/grok-usage-collector/README.md).

- Usage and Costs: a card with no tracking or feed connected (a "Not connected" provider, "Local Grok CLI usage: Unavailable", Grok through OpenRouter with OpenRouter not connected, or an API-equivalent value with no rows) has a Hide button on the card, and a "Show N hidden" button brings hidden cards back. A card with data cannot be hidden, and a hidden card comes back by itself when data arrives. Display only: totals are unchanged. Schema: new table `usage_hidden_cards` (additive). New route `GET`/`PUT /api/usage/hidden-cards` (dashboard session or `MC_TOKEN`). See [Usage](docs/USAGE.md#hiding-cards-with-no-data-source).

### Changed

- mcp-handler 2.4 (on `@modelcontextprotocol/server` 2.4) serves `/api/mcp`. Two MCP error shapes change. A tool argument validation error is still an `isError` result with `code` `mcp_tool_error`, but its text and `cause` no longer include `MCP error -32602`. They read `Invalid arguments for tool <name>: ...`. A request body without `"jsonrpc"` is `400` Invalid Request (`-32600`, `mcp_invalid_request`) with the request's `id`, not Parse error (`-32700`) with `id` null. The 4096-element `tools/call` limit and the 60 second route limit are unchanged. The route answers MCP on `/api/mcp` only; any other `/api/<x>` that reaches it, including the removed `/api/sse` and `/api/message`, is `404` `not_found`.
- Dispatched CLIs no longer inherit the dispatcher's environment. The child receives an allowlisted environment. Operators who relied on an exported variable such as `GH_TOKEN` must name it in `MC_CHILD_ENV_ALLOW`. The dispatcher's own credentials stay in the dispatcher.

### Fixed

- OpenRouter collection no longer fails with a hidden `Invalid report date`: the live activity endpoint reports each day as `YYYY-MM-DD 00:00:00`, which the adapter now accepts.
- Protocol errors now include `code`, `cause`, `fix`, and `retryable` on MCP JSON-RPC and tool errors, the initial credential-store outage (`503`, no invalid-token challenge), event-stream control frames, OAuth JSON errors, and failed owner-discovery items. RFC OAuth fields, HTTP status, challenges, SSE event names, and successful bodies stay. HTML authorization pages stay HTML. `POST /oauth/register` with JSON `null` or another non-object is `400` `invalid_client_metadata`. A failed discovery item's `error`, `cause`, and stored `last_error` are a fixed summary for the failure code. Collector diagnostic text is not copied into those fields. Middleware HTML, non-JSON documents, primitive JSON-RPC `error.data`, and frames over 1 MiB stay outside that teaching. A tools/call whose combined array elements and object members exceed 4096 is rejected before schema expansion, so that isError stays short enough to carry tool teaching. A token request whose client lookup cannot read OAuth storage is `503` `server_error` with `retryable` true. A missing client or a wrong secret stays `401` `invalid_client`. This does not close scorecard Q6.
- Gibson: load tasks in valid 200-row pages, preserving the 400-task view instead of failing with `tasks API 400`.
- Gibson: the status banner counts failed and in-review tasks from every eligible task, not only the 24 open floors drawn per project, so a recent failure past the floor limit is critical instead of "All systems nominal" (#224). The top bar shows all open tasks and how many are not drawn, and the tower panel lists the open tasks that are not drawn. When the task feed has more than the 400 tasks the Gibson loads, the banner says the task list is incomplete and never claims nominal. The 24 hour failure window and 7 day done window are unchanged.
- Gibson: a task in review that only names a `reviewer_platform` no longer draws a cyan arc to an agent of that platform (#225). It is listed as waiting for a reviewer, with the requested platform and a link to the task, in the top bar and under Reviews in the key. An arc is drawn only when the reviewing agent itself, an agent of that platform, sent a fleet event with `detail.task_id` and `detail.role` `"review"`. Run telemetry (`run_complete` and any other `run_*` event) is not such a report. The newest report from an agent of that platform wins. `detail.task_id` may be a number or the same id as text. A report older than the task's current claim (or the task's creation, when it has no claim) is not a handoff. Neither is one for a `detail.head_sha` other than the newest head named for the task by an event that is not itself a review report or review run, so a late review of an older revision cannot make its own head the current one. A confirmed reviewer who is not active keeps a still, dim arc with no pulse. When the fleet events do not reach back to the task's claim (the newest 120, 14 days), a report may lie outside them, so the task is listed as "reviewer unknown" instead of waiting. The scene model adds `reviewDemand` and `reviewUnknown`, with their sizes in `counts.reviewDemand` and `counts.reviewUnknown`; `counts.streams` counts confirmed handoffs only. No schema, API, dispatch or review policy change.
- Database errors are diagnosable from the logs. The credentials routes, the watch beat routes, the credential lookup and rate-limit paths, and the idle-pool handlers used to log only the error name (for example `[settings/credentials] list credentials NeonDbError`). They now log the name, the Postgres SQLSTATE or driver `code`, and the message with connection URLs, `user:password@` pairs, values under secret-looking keys (`password`, `token`, `secret`, `api_key`, `credential`, `private_key`) and `Authorization:`/`Cookie:` header values (quoted, escaped or bare), Neon `npg_` passwords, bearer tokens and `akc_` credentials replaced. A key spelled with JSON `\uXXXX` escapes is redacted like its plain spelling. Each message is capped at 300 characters, and `cause` and the Neon `sourceError` are followed for up to three errors. `detail`, `hint`, the query, its parameters, the request body and `DATABASE_URL` are never logged.

### Documentation

- README: a 90-second narrated demo (Fleet, History, Progress and the Gibson 3D view) in `docs/demo/`, with captions.

### Added

- Deterministic reducers (part of #80): one catalogue in `src/lib/reducers.ts` maps each accepted event to a guard, a transition, and the events it emits. `MC_REDUCERS` is off unless set to `1`, `on`, or `dry`. Dry re-reads GitHub and writes nothing. GitHub calls use an installation token (`MC_GITHUB_APP_ID`, `MC_GITHUB_APP_PRIVATE_KEY`, `MC_GITHUB_APP_BOT_LOGIN`). Transition state is additive tables `reducer_transitions` and `reducer_locks`. A transition that reaches five attempts stays failed and is listed in the morning brief.

- Absence sweeper producer (#79): `scripts/sweep-producer.sh` measures one repo's open issues and open PRs and POSTs `sweep.queue` and `sweep.pr_snapshot` with persisted per-subject `seq`, exact-byte retries, and `complete: false` on any GitHub failure, cap, or head movement. `scripts/collect-progress.sh` runs it per repo on a tick (never on backfill) and keeps the tick if it fails. Off unless a separate `sweep-producer.config.json` sets `enabled: true`; the shipped example is inert. `--dry-run` posts nothing.
- Per-agent request limits (#51). Each agent credential has a requests-per-minute and a requests-per-UTC-day limit (defaults 60 and 10,000; whole numbers from 1 to 1,000,000), set when it is created and editable in Settings or with the new session-only `PATCH /api/settings/credentials`. One unit is one authorized HTTP request on REST, `/api/mcp`, or the watch routes; MCP tool calls are not counted separately. Over a limit is `429` `rate_limited` with `retryable: true`, a `Retry-After` header, and `retry_after`, `window`, and `limit` in the body. Counters live on the credential row and are decided under a row lock by the database clock; a store error is `503 credential_store_unavailable`. `MC_TOKEN`, OAuth, and the dashboard session are not metered, and an `akc_` bearer now wins over a session cookie. Additive columns on `agent_credentials` (`supabase/migrations/20261030012556_agent_credential_rate_limits.sql`); existing credentials get the defaults.
- Morning brief API (#64): `GET /api/brief?window=24h|72h` returns the brief as `text/plain` (or the `scripts/morning-brief.sh --json` object when `Accept: application/json`). MCP tool `get_morning_brief` (`progress:read`, read-only) returns the same text. Counts, stuck PRs, and lead time come from `repo_snapshots.detail`. Decisions join on `owner/name`. Coordinator liveness is a work event, never a heartbeat. The script stays the fallback. `scripts/collect-progress.sh` writes the brief detail keys and still posts the tick if that extra sweep fails.
- Watched owners (#66). Settings names GitHub owners; the collector's next tick tracks repos pushed inside each owner's activity window, and the repo list becomes the override layer (pin and hide for discovered repos; label, short, color and blocked label for hand-added repos). Hide wins over pin. A repo marked gone is not shown, including when it is pinned. A failed, rate-limited, or empty `gh repo list` records `last_error` and does not delete or hide tracked repos. New routes: `GET`/`PUT /api/settings/owners`, `POST /api/settings/owners/discover`, `PATCH /api/settings/repos`. Additive table `watched_owners` and additive columns on `watched_repos` (`supabase/migrations/20261028_watched_owners.sql`). Joins stay on `owner/name`. Omitting an auto row whose `fields_overridden` is true resets label, short, color, and blocked label to the discovery defaults. A demo-mode `PATCH` dry run resolves the file list and returns `before` and `after`. A discovery `409`, including a repeated short-name conflict, includes empty `added`, `updated`, and `marked_gone` arrays. Repo replacement rechecks its version under the discovery write lock, and pin or hide takes that lock, so a flag saved after the version was read is not overwritten.
- `GET /api/openapi.json` serves an OpenAPI 3.1 description of the REST routes. `docs/API.md` links to it. `npm run test:ui` fails when a route under `src/app/api` has no spec entry. No SDK is generated.
- `docs/GIBSON.md`: how Agent Kontrol (development manager) complements the Gibson (deterministic gates), what belongs in each, and how the dashboard's Gibson page differs from the harness.
- `docs/ROLES.md`: job descriptions for the four fleet roles (Spec Writer, Implementer, Reviewer, Dispatcher) and the Owner. Each card states mission, accountabilities, inputs, output artifact, may/never, quality bar, cadence and cost shape, the brief signals that show it working or failing, a dated failure seen in this fleet, and the Gibson playbook it maps to. Non-normative: binding rules stay in each repo's `AGENTS.md`.
- Optional `dry_run: true` on `PUT /api/settings/repos`, `PATCH /api/tasks/:id` (including cancel), `POST /api/memory`, and the MCP tools `remember` and `update_task`. The response describes the diff or the affected row and writes nothing. A non-boolean `dry_run` is rejected. The dashboard confirm dialogs for replacing repos, cancelling a task, and overwriting a memory key show that same preview.
- Velocity layer, part 1: `scripts/morning-brief.sh` prints one screen a day — PRs merged, issues opened/closed and net backlog per repo, median open-to-merge lead time, stale-issue share, every stuck PR with its age and the check or conflict it is stuck on, the decisions waiting on the owner (issues carrying a configured label, oldest first), and whether the coordinator is working or only posting telemetry (a work event within `brief.coordinator.maxSilenceHours`, never a heartbeat). Repos come from the dashboard's Settings list when `MC_URL`/`MC_TOKEN` are set, else `progress.config.json`. `--json` emits the same facts for `/api/brief`. New `decisions` table (`supabase/migrations/20261025_decisions.sql`) and `brief` block in `progress.config.json`. Spec and rollout order: `docs/VELOCITY.md`.
- Decisions API (#63): `GET` and `POST /api/decisions` for the dashboard session or `MC_TOKEN`, and `PATCH /api/decisions/:id` for those callers or an agent credential with `decisions:write`. The collector upserts GitHub-label rows and withdraws ones whose issue closed or lost the label, including decided rows. The stored decision text and `decided_by` stay. `GET /api/decisions?shape=brief` is the morning brief's `.decisions` list (`repo` is `owner/name`; `repo_short` is display only), and `scripts/morning-brief.sh` joins that list onto each watched repo by `owner/name`.
- Decisions page (#65): `/decisions` lists open decisions oldest-first and can decide, defer, or withdraw. A decision comments on the GitHub issue named by the row key and removes the decision labels. The comment marker `<!-- agent-kontrol-decision:v1 -->` makes a retry idempotent. No token, or a failed GitHub call, still decides the row and shows `not written back`. MCP tools are `request_decision` (`decisions:request`), `list_decisions` (`decisions:read`), and `resolve_decision` (`decisions:write`). The stored actor comes from the principal. Dev-open stores null. `expected_updated_at` is a stale-page guard. Layout: `docs/decisions-wireframe.md`.

### Fixed

- Decisions write-back (#103): a decided row whose `writeback` is still null joins the `not_written` retry population when its write-back claim is absent or older than the 180s lease and coalesce(`writeback_lock_at`, `decided_at`, `updated_at`) is older than that lease. A collector upsert refreshes `updated_at` and leaves the other two columns alone. A retry does not stamp `not_written` while a live write-back claim holds the row. `request_decision` and `resolve_decision` add a receipt only after a successful write. OpenAPI `PatchDecision.defer_until` accepts a date-time or a `YYYY-MM-DD` date (end of that UTC day).
- Decisions (#65): a decided or withdrawn row rejects a body that omits `status`, so the answer text cannot be overwritten. GitHub write-back counts a comment only when it contains the canonical decision text from the token's login when that login is known, and concurrent retries claim `writeback_lock` on the row. `/decisions` keeps a decided row whose write-back is `not_written`, including after reload, so Retry write-back stays reachable.
- A morning-brief repo whose decisions row is missing `kind`, `labels`, `opened_at`, or `repo_short` is not a measured empty list on `GET /api/brief` (#64). The route has no GitHub sweep, so that section's `decisions` stays null, the error is `decisions incomplete`, and the other fleet totals stay measured. A missing `decisions` relation or a failed decisions query is `decisions unavailable`, not `[]`. `scripts/morning-brief.sh` still keeps a measured sweep for a held repo, and it accepts `workKinds` as a JSON array or a pipe-delimited string.
- Morning brief liveness reads the newest configured work event and every error inside the silence window, so a burst of `turn_start` or `status_update` cannot hide a `milestone` that is still inside `maxSilenceHours` (#64). `error` is not a work kind, even when `workKinds` names it. `GET /api/brief` sends `Vary: Accept`. The collector's `detail.merged_list` and `median_lead_hours` are the 24h window; `detail.merged` keeps the 72h rows. An empty `detail.merged` array is a measured empty window and is not replaced by `merged_list`. When any watched repo is incomplete, or a counted repo lacks a field, that fleet total is null and the text says `DATA INCOMPLETE`, not `none` or `0`. Known stuck PRs, decisions, and shipped rows from counted repos are still listed.
- A `github-label` decisions row from before `kind`, `labels`, `opened_at`, and `repo_short` existed is not authoritative for `GET /api/decisions?shape=brief`. The response lists that repo in `incomplete_repos`, and `scripts/morning-brief.sh` keeps the GitHub sweep for it (kind, labels, age from `createdAt`, configured short name). The collector's next upsert fills the null columns.
- `agents/grok/README.md`: the MCP server key in the config example is now `agent-kontrol` (was `mission-control`).

- `POST /api/mcp` returns HTTP 400 `invalid_json` for an empty or non-JSON body. The handler no longer throws `SyntaxError`. A missing bearer is still `401` with `WWW-Authenticate`.
- The error tables in `docs/API.md` and `docs/MCP.md` match the handlers. `PATCH /api/tasks/:id` and MCP `update_task` return `task_not_found` for a missing id, and `error` stays `Task not found`. OAuth consent rate limiting stays HTML. `GET /api/usage` stays HTTP 200 when its table is missing. An unknown trace is `404` only when a database is connected. No current MCP tool returns `validation_failed`.

### Added

- Per-agent credentials. Settings issues a revocable `akc_…` token with scopes enforced on every MCP tool and on the agent REST routes. The token is shown once. The database stores the label, an 8-character prefix, the SHA-256 of the token, the scopes, and timestamps (`created_at`, `expires_at`, `revoked_at`, `last_used_at`). It does not store the token, prompts, or tool input. `MC_TOKEN` and a verified OAuth access token keep the access they already had. A missing scope returns `403` with `code: "insufficient_scope"`. Revoked and expired credentials return `401`.
- `npm run test:mcp` starts the app in demo mode and drives `/api/mcp` with the official MCP client (`@modelcontextprotocol/sdk` 1.32.1). An unauthenticated call must be `401` with `WWW-Authenticate`, and `tools/list` must be the 11 documented tools plus the `reply_to_mark` alias. CI runs this check. Demo mode does not store tool writes.

- REST and MCP errors include `code`, `fix`, and `retryable` next to the existing `error` string (`src/lib/api-error.ts`). A 500 logs the exception and returns `internal_error` with a generic message. `PUT /api/settings/repos` keeps `errors` and `code: "stale"`. Docs: `docs/API.md`, `docs/MCP.md`.
- Public agent index at `GET /llms.txt` (`text/plain`) and the MCP, API and agent guides as Markdown at `GET /docs/mcp.md`, `/docs/api.md` and `/docs/agents.md`. No dashboard session. The route returns 404 for any other name. With the dashboard password set, those other names stay behind the gate with the rest of the dashboard, and data routes are unchanged.
- Traces: step-by-step spans for agent sessions. `POST /api/v1/traces` accepts OTLP/HTTP JSON from any OpenTelemetry exporter, `/traces` shows a waterfall, and the Claude Code hook emits session, turn and tool spans (register the new `PreToolUse` and `PostToolUse` hooks). Prompt and tool content is not stored unless `MC_TRACE_CAPTURE_CONTENT=1`; spans are pruned after `MC_TRACE_RETENTION_DAYS` (default 30). Docs: `docs/TELEMETRY.md`.

### Changed

- Notices: copyright is Mark Hinkle and The AIE Network; Agent Kontrol™ is a trademark of Mark Hinkle (The AIE Network™ stays with Peripety Labs LLC). Added an Apache `NOTICE` file and `author` in package.json.
- Demo mode (no `DATABASE_URL`) keeps MCP `report_status`, `remember`, `create_task`, `claim_task`, and `update_task` in an in-memory store for the life of the process. `get_fleet_status`, `recall`, and `get_task_queue` read it. Successful responses are labeled demo. The store is cleared when the process restarts. Dashboard sample data and dropped REST writes are unchanged (#56).
- The OpenAPI document includes `POST /api/memory`, optional `dry_run` on that route and on `PATCH /api/tasks/:id` and `PUT /api/settings/repos`, and `actor_type` / `actor_id` on the Task and Message schemas. The route-parity check is unchanged.
- The OpenAPI document includes `GET` and `POST /api/decisions` and `PATCH /api/decisions/{id}`: `status` and `shape` query parameters, the `decisions:write` scope on the patch, and the error codes from `src/lib/api-error.ts`. It also documents the optional `Idempotency-Key` header and `409` `idempotency_conflict` on `POST /api/tasks`, `POST /api/messages`, and `POST /api/messages/reply`. The route-parity check is unchanged.
- Hardening of the trace library and session notes: the trace viewer's layout no longer recurses (a 30,000-deep parent chain overflowed the stack) and tolerates non-array input and non-span entries; `sanitizeAttributes` and `formatDuration` tolerate bad input; span merging compares start times as instants; sibling order is stable; and the day settings `MC_TRACE_RETENTION_DAYS` and `MC_MEMORY_WRITEBACK_DAYS` now accept only whole numbers (a value such as `1.5` or `14d` used to be truncated, and now falls back to 30). Counts in session notes are clamped to non-negative whole numbers. The code change was written by Kimi K3 and reviewed here.
- When a session ends, or an agent reports status done or failed, the server writes one short note to shared memory (key `session/<id>`, tag `session-summary`), for every platform. By default it holds structured facts only (who, project, duration, outcome, event and error counts, tool counts, a milestone count). Reported text is opt-in with `MC_MEMORY_WRITEBACK_TEXT=1` and redacted; prompt-derived text also needs `MC_MEMORY_WRITEBACK_PROMPTS=1`. `MC_MEMORY_WRITEBACK=0` turns it off and notes expire after `MC_MEMORY_WRITEBACK_DAYS` (default 30). The `memory` table gains `source` and `facts_at` columns and two indexes (schema step applies them); an agent's own `remember` on the same key always wins.
- The progress board's blocked alert now names the repo's own blocked label and links to a search for it. It always said "dependency-blocked" and linked to that label, whatever the repo used.

### Documentation

- What "blocked" means (a label you choose, not something detected), the release-branch workflow on Vercel, an adapter capability table, a Status section in the README, and release and dependency policy in CONTRIBUTING.

## [1.0.0-beta.2] - 2026-11-03

### Added

- Private development-velocity dashboard at `/velocity`, with per-repository CI revisions to observed green, first-pass rate, merge time, dated PR throughput, and separate production and preview deployment measurements. Fleet statistics pool individual observations and keep incomplete coverage visible.
- Immutable benchmark captures through authenticated read and ingest routes. Compatible reporting periods share a baseline and trend history; changed evidence creates a new revision and identical imports return the original receipt.
- Local evidence conversion and collector delivery tools that reconcile source counts, preserve source hashes, bind existing authentication to its configured origin, and return bounded import receipts.
- Additive `velocity_benchmarks` storage with row-level security and a dated migration. The existing schema applicator includes the table; preview builds continue to use the documented migration-skip setting.

### Fixed

- Owner discovery retains eligible inactive and never-pushed repositories in its inventory, while existing activity rules continue to govern active views.

## [1.0.0-beta.1] - 2026-10-09

First public beta. Feature-complete for 1.0; the API, MCP tool surface and schema are stable unless beta feedback shows a defect. Please report issues on GitHub.

### Added

- Settings page (`/settings`) to add, edit, reorder and remove the repos the progress board watches, stored in a new `watched_repos` table. The collector reads the list from `GET /api/settings/repos` each tick and falls back to its local file. Design: `docs/design/settings-repos.md`.
- `NEXT_PUBLIC_MC_PROGRESS_CONFIG` replaces the progress board's repos from the environment, so a deployment does not need to fork `progress.config.json`.
- `reply_to_mark` stays registered as a deprecated alias of `reply_to_operator` for the 1.x line, so existing agent instructions keep working.
- In-app Help menu (`/help`) that renders the project docs.
- Dashboard: Fleet, Progress, Usage and Costs, Tasks, History, Memory, and Gibson 3D view.
- Ingest API.
- MCP server with 11 tools and OAuth 2.1.
- Task queue with dispatchers and optional cross-vendor review.
- Two-way operator messaging.
- Progress board driven by `progress.config.json`.
- Usage ledger (experimental).
- Neon or any Postgres 13+ via `MC_DB_DRIVER` auto-detection.
- Automatic idempotent schema step on build and container start.
- One-line quickstart.
- Docker Compose.
- Deploy to Vercel button.
- Deploy to Fly.io: `fly.toml` with a release-command schema step, plus a DEPLOY.md walkthrough.
- CI builds the Docker image and checks that the container serves `/login`.
- Docs: MCP, API, DATABASE, DEPLOY, AGENTS, ARCHITECTURE.

### Changed

- Branding: the product is Agent Kontrol by The AIE. The byline appears in the app header and footer only under the default app name, so deployments that set `NEXT_PUBLIC_MC_NAME` are not labelled as The AIE's. README, logo files and notices updated; trademark notice names Peripety Labs LLC as owner.
- Renamed from Mission Control to Agent Kontrol: repository (old URLs redirect), package, app name, docs and logo. Internal names are unchanged so existing installs keep working: the `MC_` environment prefix, `~/.mission-control`, `~/.claude/mission-control.env`, and the `com.missioncontrol.*` launchd labels.
- New logo and wordmark in `public/logo/`; the wordmark letters are outlined from Montserrat ExtraBold (SIL Open Font License).
- Operator name is configurable (`NEXT_PUBLIC_MC_OPERATOR`).
- MCP tool renamed to `reply_to_operator`.

### Fixed

- None yet.

### Security

- Fail-closed auth in production.
- Dashboard refuses to serve real data without a password.
- Login and OAuth consent are rate limited.
- Secrets in query strings removed.
- All known dependency vulnerabilities fixed.

### Known limitations

- Shared notes (`remember`/`recall`) are a plain table with substring search; nothing writes to it automatically.
- Usage and Costs is Phase 1 and experimental.
- No dispatcher kill switch yet.
- Dashboard polls every 7 seconds.
- Single shared password; no per-user accounts.
- Rate limiter is per instance.
- Collectors install only as macOS launchd agents (on Linux, run from cron or systemd yourself).
- Docker images and generic Node hosts are less exercised than Vercel + Neon.

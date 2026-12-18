# Development-velocity benchmarks

`/velocity` records delivery measurements separately from the Progress board's queue snapshots. Settings owner discovery retains every eligible repository, including inactive and never-pushed repositories. The existing activity window continues to control active views. Forks and archives follow the owner's inclusion policy.

## Measurements

- CI: distinct PR-head revisions submitted to attributable `pull_request` Actions runs, through first observed green. Parallel workflows share a revision. The conservative workflow union is not proof of historical required checks. Report successful samples, CI-covered PRs, no observed green, and no PR CI together.
- First pass: one revision with no repeat execution before green, divided by all CI-covered PRs. GitHub reruns and new same-SHA/workflow execution IDs are separate counters across the full created cohort.
- Throughput: PRs created and merged within the half-open reporting window. Dense daily counts come from dated PR evidence. Merged cohorts include PRs opened before the window.
- Merge time: individual creation-to-merge duration samples for PRs merged in the window. Current open PRs are a retrieval snapshot, not a reconstructed historical backlog.
- CD: GitHub deployment records until observed success, grouped by repository, SHA and exact environment. Production, preview and other environments stay separate. Provider-internal retries and missing records remain outside the measure.

Fleet means and quantiles pool individual samples. Median uses the midpoint; p90 uses nearest rank. Empty measured samples yield null statistics. Unavailable streams are null with explicit coverage flags, never zero. UI rounding is two decimal places; raw samples retain source precision.

## Capture format and conversion

The shared validator in `src/lib/velocity.ts` defines schema version 1 and method `observed-development-velocity-v1.0`. It runs in the browser's local preview, the local preview command, and at server ingest. A capture contains scope, complete calendar-day window, reporting timezone, capture timestamp/kind, source hashes, inventory completeness and repository measurements. Daily buckets must reconcile with period totals. CI coverage and success samples must reconcile with the created-PR count. Invalid counts, duplicate repositories, unsupported methods, future captures, partial-day windows and out-of-scope repositories are rejected.

Convert a private versioned evidence artifact without uploading it:

```sh
python3 scripts/convert-velocity.py /private/evidence.json /private/capture.json --receipt /private/parity.json
```

The converter verifies source summaries against individual PR/deployment observations and hashes the input bytes and evidence manifest. It does not fetch evidence files or verify their contents against the manifest; retain the original evidence alongside its receipt. The compact payload omits PR titles, authors and workflow logs. Do not commit real captures or inventories to a public repository.

On the Velocity page, **Preview capture** reads the file into page memory only. It does not upload it, use localStorage, or save a draft. **Save to dashboard** performs the authenticated import. Closing the preview discards the local state. The page's filter controls affect only the repository table, not fleet totals.

The same preview is available as a local read. It takes one JSON capture of at most 2 MB, validates it with `parseVelocity`, and prints `summarizeVelocity` for that normalized snapshot. It needs no credentials, configuration, or dashboard URL.

```sh
pnpm exec tsx scripts/preview-velocity.ts /private/capture.json
```

Success writes one JSON object to stdout and exits 0. The object is pretty-printed with two spaces and has two keys, in order:

- `preview`: the object returned by `parseVelocity`. Owners and repositories are lowercased and sorted, samples are sorted, and instants are canonical ISO strings.
- `summary`: the object returned by `summarizeVelocity(preview)`. This is the same fleet rollup the Velocity page shows for that capture. A single file is a preview, not a stored baseline and not a trend.

Failure writes one JSON object to stderr and exits 1. The object keeps `error` and adds `code`, `cause`, `fix`, and `retryable`, in that order. `retryable` is false for every code: the same arguments fail again until the caller changes them. The fix says what to change.

- `usage` — missing, empty, or extra arguments. `error` is `Usage: pnpm exec tsx scripts/preview-velocity.ts CAPTURE.json`. `cause` is `The command needs exactly one capture path.` `fix` is `Run pnpm exec tsx scripts/preview-velocity.ts CAPTURE.json with one local JSON file.`
- `read` — the path could not be opened, read, or closed as a file. A directory is this code. `error` is `Capture file could not be read.` `cause` is `The path could not be opened, read, or closed as a file.` `fix` is `Pass a readable regular file and run the command again.` Open, read, and close failures use these fixed sentences. They do not include the path, an operating-system code, or an exception message.
- `oversize` — the file is larger than 2 MB. `error` is `Capture exceeds the 2 MB limit.` `cause` is `The file is larger than 2 MB.` `fix` is `Pass a capture of at most 2 MB and run the command again.`
- `utf8` — the bytes are not UTF-8. `error` is `Capture is not valid UTF-8 JSON.` `cause` is `The file is not valid UTF-8.` `fix` is `Save the capture as UTF-8 JSON and run the command again.`
- `json` — the bytes are UTF-8 but `JSON.parse` rejects them. `error` is the same sentence as `utf8`. `cause` is `The file is valid UTF-8 but is not JSON.` `fix` is `Correct the JSON syntax and run the command again.`
- `validation` — `parseVelocity` rejects the value. `error` and `cause` are both that validator message, truncated to 240 characters, the same limit as the page notice. `fix` is `Correct the capture so it matches the shared velocity contract, then run the command again.`

`oversize` and `utf8` are decided while reading. `json` and `validation` run only after the bytes are in memory. A close failure does not replace those four results. It is reported as `read` only when the bytes parsed and the shared validator accepted them. A read failure is never labeled `validation`. The failure text omits the file path and the raw capture. The command does not write the capture, create an output file, or call `POST /api/velocity/ingest`.

## API and history

`GET /api/velocity` and `POST /api/velocity/ingest` accept the existing trusted collector bearer or authenticated operator session. Agents, OAuth and dev-open callers are denied. Session writes require an Origin exactly matching the request origin. All responses are private/no-store. Bodies are bounded by actual streamed bytes at 2 MB; inventory is capped at 1000 repositories.

The ingest response contains `id`, `scopeKey`, `duplicate`, and server `recordedAt`. A canonical payload hash is the primary key. `INSERT ... ON CONFLICT DO NOTHING`, followed by receipt lookup, makes simultaneous exact duplicates safe. There is no application update/delete endpoint. Changed evidence for the same interval appends a row. This is application immutability, not a restriction on a database administrator.

Compatible series share method, sorted owners, fork/archive policy, cohort, reporting timezone and calendar-day window length. For each interval, history picks the latest server-recorded revision. It keeps the first server-recorded capture as the baseline, even if older reconstructed periods arrive later. History returns at most 120 periods, with the original baseline separately retained. The series selector returns at most 50 series. The latest snapshot includes inventory; other history points contain summaries only.

Coverage fingerprints include the sorted repository identities, stream coverage and inventory-complete flag. A coverage change breaks chart lines and suppresses the baseline delta. A single capture is displayed as a single baseline, never a fabricated trend. Daily PR throughput is a separate chart derived from actual dates. Never add overlapping rolling captures to produce weekly totals.

## Delivery trace

`deriveDeliveryTrace` (`src/lib/delivery-trace.ts`) follows one change through six steps: report, review, checks, merge, release, outcome. It is a library function. Nothing stores or serves a trace yet, and the Velocity page and its repository metrics are unchanged.

Inputs:

- One `gibson.delivery.v1` receipt for the PR. It supplies the linked issue, the review, the required checks, the merge and the cost rows. A receipt with a wrong digest, for another repository or PR, or one that contradicts itself is rejected whole.
- Release records and outcome records, each naming a repository, a full revision, a result and a time. The receipt has no deployment facts, so these come separately.
- Optionally, the queue wait and review duration for the PR head, a count of operator interventions, and a cost coverage label.

Rules:

- Review and checks count only at the receipt's head SHA. Release and outcome count only at its merge SHA. Evidence at another revision is listed in the step's `history` and credits nothing.
- A required check with several runs at the head counts only when every run agrees. The receipt names no attempt and no attempt order, and an older run can finish after a newer one, so runs that disagree leave the check `unknown` and the failures in `history`. Restoring "the rerun passed" needs an attempt id or order in the receipt.
- A timestamp must name its offset (`Z` or `+hh:mm`). One without an offset is unreadable, because its meaning would depend on the host's timezone.
- A step is `verified`, `failed`, `reverted`, `missing`, `unknown` or `not_required`. `missing` means no evidence. `unknown` means evidence that cannot be read either way. Neither counts as verified.
- `last_verified` is the last step of the unbroken verified run that starts at review. `next_missing` is the first step after it. A merged change with no release record has `state: merged`. A release with no observation has `state: released`. Only a full run from review to outcome has `state: verified`.
- Queue wait, review duration, interventions, elapsed time and cost are separate fields. Each is null when it was not measured. Identical cost rows are counted once.

With no receipt, every step from the receipt is `missing` with the gap `no_receipt`, and the trace state is `unknown`.

## Storage and release

One additive `velocity_benchmarks` table and trend index are included in `supabase/schema.sql` and the dated `20261103_velocity_benchmarks.sql` migration record. No existing rows change. Row-level security is enabled with no anonymous/public policies; the authenticated server uses its existing database access. Missing storage returns 503, and import never reports a successful dropped capture.

Build-only checks that must not apply schema:

```sh
MC_SKIP_MIGRATE=1 npm run build
```

The ordinary build otherwise invokes the existing schema applicator. Preview deployments must set `MC_SKIP_MIGRATE=1` as documented in the deployment guide. Validate the canonical schema twice and run `npm run test:pg` against disposable Postgres before release. That suite checks concurrent first insertion, immutable replay receipts, revision selection, original-baseline retention, older backfill, coverage fingerprints and scope isolation. Do not use a production database for tests. A skipped database test is not database validation.

## Daily capture and weekly summary

The dashboard does not schedule GitHub collection or spend GitHub API quota. An authorized external collector produces immutable daily artifacts and publishes each compact capture after successful validation. Reuse its existing authentication; no new credential is needed. Preserve the same source artifact and retry the same file after a delivery failure so ingest remains idempotent. Verify the returned receipt and read the saved capture back before claiming delivery.

The delivery helper uses the existing `MC_URL` and `MC_TOKEN` environment values, or parses those two literal values from an explicitly supplied existing collector configuration. It never executes the file, changes credentials, follows redirects, or prints request headers. `--url` asserts the expected origin; it cannot redirect an existing credential to a different destination.

```sh
python3 scripts/import-velocity.py /private/capture.json --config /private/existing-collector.env --url https://dashboard.example
```

It makes one bounded request and prints only a validated receipt. A failure is not delivery confirmation; retain the capture for an identical retry. The server remains the authority for full measurement validation.

Weekly summaries should recompute complete-week cohorts from source evidence, compare like-for-like windows and identify coverage changes. They must not sum overlapping 30-day captures. Reconstructed earlier periods must be labeled `captureKind: reconstructed` and must use historical cutoff evidence, not today's final workflow state.

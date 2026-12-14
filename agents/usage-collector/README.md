# Hermes usage collector

The collector reads `session_model_usage` in SQLite read-only mode and sends usage facts to `POST /api/usage/ingest`. Start with the synthetic data from the repository root.

```bash
python3 agents/usage-collector/collect_usage.py --dry-run --roots fixtures/hermes \
  --machine worker-1 --since 2026-09-28 --until 2026-10-06
```

## Before upgrading an existing collector

- **Check the endpoint first.** Prior versions accepted remote plain HTTP. Publishing now requires a direct HTTPS URL outside loopback, even over a private network. Set up a direct HTTPS endpoint with a trusted certificate before upgrading a remote HTTP or redirecting installation. Do not put credentials in a URL. A dry run tests the database scan only.
- **Check the scheduler's exit handling.** A missing table, unreadable store or no databases discovered now exits 1, including on a default scan. Earlier versions could exit 0. A partial scan can still deliver rows from healthy sources. Inspect the scan summary, repair access or select only the intended roots, then repeat the same window with the original IDs. A readable source with no activity in the window still exits 0.
- **Keep existing identifiers.** Leave `--machine` off for databases already imported without it. Choose a new label only for a new source.

## Connect another machine

1. Choose a stable, unique, non-sensitive `--machine` label of up to 64 lowercase letters, digits and separating hyphens. Keep the same label for every scan and replay of those databases.
2. Check discovery with `--dry-run` and the intended window. Each explicit `--roots` entry must contain a database. The default search checks the local Hermes and Neuro directories and needs at least one database. A standalone `state.db` works with or without a `profiles` directory.
3. For an authorized live run, use the existing operator configuration for `MC_URL` and `MC_TOKEN`. Keep credentials off the command line. Use HTTPS except on localhost or loopback. Removing `--dry-run` **publishes** the facts. Use the same arguments in your scheduler and monitor its exit status.
4. Verify the stored count and the profile on Usage and Costs. A heartbeat alone does not establish usage coverage.

For example, `--machine worker-1` produces account `hermes:worker-1`, profile `worker-1/host/default` and session IDs prefixed with `worker-1:`. Cron IDs are extracted before prefixing. Existing deployments without the flag keep the legacy account and identifiers. Changing labels or adding one to an already imported database creates new keys and can double count overlapping history.

## Delivery and privacy

- Each POST contains up to 100 facts. All batches in a scan share one collection timestamp. A batch needs HTTP 200, a non-demo success receipt and an exact integer `written` count. Redirects are refused. Delivery stops at the first unconfirmed batch. Earlier batches may already have committed. Re-scan the same source with the same identifiers to upsert the affected window.
- If a database cannot be read or lacks the usage table, healthy databases still contribute their rows. Partial scans and delivery failures exit nonzero. Dry-run output includes `summary.failed_sources` for incomplete scans. An empty window on readable databases sends nothing and exits successfully.
- The default scan includes all history. Use `--backfill 7` for a rolling week or `--since` and `--until` for inclusive start and exclusive end by last activity. These are session totals, so a session spanning days can move between windows.
- The collector uses session and profile identifiers, optional cron names and task labels, model and billing metadata, timestamps, counts and costs. It excludes provider URLs, prompt and completion columns. Keep identifiers and labels free of sensitive text. Dry runs print the full payload. Treat that output and any `--out` files as private.

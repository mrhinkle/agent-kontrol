# Report a scheduled run

Use this standalone Python 3.9+ script in the completion step of a scheduler, CI job, Hermes routine or hosted Grok Bot. It needs only the standard library. A scheduler that cannot run Python can send the same JSON to [the ingest API](../../docs/API.md).

## Preview a synthetic run

```sh
python3 agents/run-reporter/report_run.py \
  --agent-id build-bot --platform hermes \
  --run-id 11111111-1111-4111-8111-111111111111 \
  --started-at 2026-11-02T13:00:00Z --ended-at 2026-11-02T13:01:00Z \
  --outcome completed --routine lint --project example/service \
  --model gpt-example --input-tokens 150 --output-tokens 20
```

By default the command prints the payload locally without reading credentials or opening a connection. Use only non-sensitive identifiers. The script never reads transcripts, prompts, command output, task descriptions or billing records.

## Connect a scheduler

1. Give each bot a stable, unique `--agent-id`. Agent and optional routine slugs use lowercase letters, digits and single hyphens, up to 64 characters. Use distinct IDs for hosted and local agents. For a hosted Grok Bot, choose `--platform other` and an ID distinct from any Grok CLI watcher. The project, if supplied, is an `owner/repo` identifier.
2. Assign a UUID v4 when the invocation starts. Keep it with the start time, and reuse the exact run ID and payload on delivery retries. Capture both instants in UTC with `Z` or `+00:00`. The maximum duration is seven days.
3. On every exit path, supply the actual outcome (`completed`, `failed`, `timeout` or `unavailable`). For reviewers add `--role review`. Include both input and output token counts only if measured for this invocation. Omit both and the model when unavailable. Counts without a model are labeled unknown. Do not send cumulative session totals or report a run already covered by the dispatcher.
4. Only to send real events, add `--publish` in a trusted job that already provides an HTTPS origin in `MC_URL` and a bearer credential in `MC_TOKEN`. Prefer a scoped `status:write` credential. Keep credentials out of arguments and job logs. The client posts directly to `/api/ingest` without proxies or redirects.

Publishing returns 0 for an accepted run, 1 for unconfirmed delivery and 2 for invalid arguments. The sender retries network failures and HTTP 408, 429, 500, 502, 503 and 504 up to three attempts total, with an eight-second socket timeout and one- then two-second delays. Use a scheduler deadline to bound the entire process. Demo, dropped and malformed receipts fail. Keep failed deliveries in the scheduler for replay. Preserve the original job outcome independently of delivery.

## What the dashboard receives

The server stores a `run_complete` event with `mc.run.v2` detail, deduplicated by agent and UUID. It records timing, outcome, role and optional model counters, and updates the agent's last receipt time. The session ID is `run:<agent-id>:<uuid>`. Project and routine go into the session project and summary. The session is marked done on success and failed otherwise. Existing session-note and optional telemetry export behavior applies. A successful response does not distinguish a new insert from a replay.

A completion report cannot detect a job that never started. Use separate schedule monitoring. Token counts alone do not establish a provider charge.

Run `python3 -m unittest tests.unit.test_run_reporter` for offline checks with simulated HTTPS responses.

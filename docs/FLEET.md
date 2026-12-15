# Connect a coding fleet

Start with one repository and one scheduled job. Add an expected check-in before the first run so a missing installation is visible. Use synthetic data for demos, shared screenshots and tests.

## Pick a signal for each question

| Question | What to connect | What to verify in Fleet |
| --- | --- | --- |
| Is a machine reporting? | [mc-agent](../agents/mc-agent/) or [Hermes](../agents/hermes/) | A stable agent ID and a recent receipt. A heartbeat proves contact only. |
| Is a developer session stuck? | [Claude Code hooks](../agents/claude-code/) or [Codex watcher](../agents/codex/) | Session state and history. A file watcher has less context than lifecycle hooks. |
| Did a job finish? | [Run reporter](../agents/run-reporter/) or a dispatcher that already emits completed runs | Report success **and** failure. Confirm the last outcome and project. Use one producer per invocation. |
| Is work shipping? | [Progress collector](../agents/progress-collector/) and GitHub repository access | A recent sync, checked repository count, open and merged PRs, net issue change and stalled PRs. |
| What did it cost? | Dispatcher task costs and [usage collectors](AGENTS.md#usage-collector) | Check the number of priced tasks, metered runs and each source's freshness separately. |

### From one job to many

1. [Preview a scheduled run](../agents/run-reporter/README.md#preview-a-synthetic-run) locally. Choose a stable, non-sensitive agent slug per job or worker. Use a separate ID for each schedule that must be monitored independently. A busy peer sharing an ID can mask a missing job.
2. In Fleet, open **Watch list**. Enter an ID and the longest acceptable interval in minutes per line. Allow for runtime, scheduling jitter and retries. Five minutes is reasonable for a heartbeat every 30 seconds. A daily job might need 1,500 minutes.

   ```text
   ci-worker 5
   nightly-build 1500
   ```

   The list lives in this browser on this origin, separate from the demo list. Use only identifiers. Clearing and saving removes it. Checks compare the latest server snapshot with any receipt, including replays. They pause when the page closes or refresh fails. Use a scheduler or external monitor for unattended alerts. The standard Offline filter uses the server's separate 15-minute threshold, which may be normal between scheduled runs.
3. In a trusted test environment, wire the reporter into the scheduler's completion step with its existing scoped credential. Use UTC start and end times, the original run UUID, outcome, and optionally a public-safe project name. Replay the same event and verify the daily count stays at one. A successful delivery can update last seen even on replay. A job that never starts needs an independent schedule check.
4. Add repository tracking in Settings. Compare the project row with GitHub. **Net issues** is opened minus closed for the selected period. Positive numbers mean backlog growth. Open PRs are a snapshot. The chart shows up to 14 recorded days. The Progress board has the longer windows.
5. Add usage sources one at a time. For new Hermes hosts, [choose a stable machine label](../agents/usage-collector/README.md#connect-another-machine) before the first import. Keep existing namespaces stable. Verify stored counts and investigate partial scans before treating spend as complete.

### Read the numbers

- **Today** starts at midnight in America/New_York. **Projects** uses the trailing 24 hours of collected data. A stale sync or partial baseline weakens comparisons. Simulated projects use a fixed sample.
- **Needs attention** includes waiting or failed sessions and today's unsuccessful runs or errors. A single incident may produce both an error event and a failed run. Work events count turn starts, milestones and session ends. Multiple events can describe one job. Generic status updates, telemetry and heartbeats are excluded.
- **Tokens** sum reported input plus output for runs with complete per-run counters. **Task cost** sums recorded dollar amounts on done or failed tasks completed today, including unassigned tasks in the fleet total. Task costs and provider charges may overlap. Never add them together.
- **Usage activity** shows the latest recorded usage time within seven days for each supported source. Check Usage and Costs for collector status and coverage. A recent fact does not establish complete coverage. A blank source can be idle, unconfigured or failing.
- Hosted Grok Bot routines can emit run reports independently of Grok CLI. Codex watchers and ChatGPT sessions do not provide an automatic account spending feed. A shared OpenRouter account does not assign charges to individual bots. Leave unknown counters unset.

See the [API contract](API.md#fleet) for sampling limits and authentication.

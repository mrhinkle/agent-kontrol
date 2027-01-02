import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


SCRIPT = Path(__file__).resolve().parents[2] / "agents/project-usage/collect.py"
STAMP = "2025-01-01T04:00:00Z"


class ProjectUsageTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.mapping = self.root / "map.json"
        self.mapping.write_text(json.dumps({"/private/dev": "main", "/private/dev/nested": "alt"}))

    def write(self, name, rows):
        (self.root / name).write_text("".join(json.dumps(r) + "\n" for r in rows))

    def scan(self, provider, invalid=False):
        result = subprocess.run([sys.executable, str(SCRIPT), "--provider", provider,
                                 "--root", str(self.root), "--source", "host-one",
                                 "--map", str(self.mapping), "--until", "2025-01-02T00:00:00Z"],
                                text=True, capture_output=True)
        for value in (str(self.root), "/private/", "sensitive", "999.77"):
            self.assertNotIn(value, result.stderr + result.stdout)
        if invalid:
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, "")
            return
        self.assertEqual(result.returncode, 0, result.stderr)
        batch = json.loads(result.stdout)
        self.assertEqual(batch["facts"], [])
        snapshot = batch["snapshot"]
        self.assertEqual(snapshot["account_id"], "project-usage:host-one")
        self.assertTrue(snapshot["collected_at"].endswith("Z"))
        return snapshot["quota_detail"]

    def test_codex_replay_and_quota_order(self):
        meta = dict(type="session_meta", payload=dict(cwd="/private/dev/nested/a", creator_account_id="sensitive-acct"))
        record = dict(type="token_usage_record", timestamp=STAMP,
                      payload=dict(response_id="sensitive-r", usage=dict(
                          input_tokens=100, cached_input_tokens=20, output_tokens=7)))
        def observation(stamp, used, limit="codex"):
            return dict(type="event_msg", timestamp=stamp, payload=dict(
                type="token_count", rate_limits=dict(limit_id=limit, primary=dict(
                    used_percent=used, window_minutes=300, resets_at=1798783200))))
        self.write("first.jsonl", [meta, record, observation(STAMP, 30),
                                   observation("2025-01-01T03:00:00Z", 28),
                                   observation(STAMP, 98, "other")])
        self.write("copy.jsonl", [meta, record, dict(record, timestamp="2025-01-02T00:00:00Z")])
        d = self.scan("codex")
        self.assertEqual(d["status"], "observed")
        self.assertEqual(d["projects"], [dict(project="alt", fresh=80, cached=20, output=7, records=1)])
        self.assertEqual(len(d["quotas"]), 1)
        self.assertEqual(d["quotas"][0]["used_percent"], 30)
        self.assertEqual(d["quotas"][0]["origin"], "observed")
        self.write("second.jsonl", [dict(meta, payload=dict(meta["payload"], creator_account_id="sensitive-2")), record])
        self.scan("codex", invalid=True)

    def test_claude_dedupe_boundary_and_gaps(self):
        row = dict(type="assistant", cwd="/private/developer", timestamp=STAMP,
                   message=dict(id="sensitive-message", content="sensitive-text", usage=dict(
                       input_tokens=8, cache_read_input_tokens=20, cache_creation_input_tokens=3,
                       output_tokens=10, price=999.77)))
        self.write("sample.jsonl", [row, row, dict(row, cwd=None), dict(row, message=dict(row["message"], id=None))])
        d = self.scan("claude")
        self.assertEqual(d["status"], "partial")
        self.assertEqual(d["projects"], [dict(project="Unassigned", fresh=11, cached=20, output=10, records=1)])
        self.assertEqual(d["quotas"], [])

    def test_grok_turns_not_session_totals(self):
        self.write("summary.json", [{"info": {"cwd": "/private/dev"}}])
        turn = dict(turnNumber=1, endedAt=STAMP, modelUsage={
            "sensitive-model": dict(inputTokens=33, cachedReadTokens=3, outputTokens=8, reasoningTokens=6)})
        self.write("usage.json", [dict(sessionId="sensitive", session=dict(inputTokens=99999), turns=[turn, turn])])
        fork = self.root / "fork"
        fork.mkdir()
        self.write("fork/summary.json", [{"info": {"cwd": "/private/dev"}}])
        self.write("fork/usage.json", [dict(sessionId="sensitive-other", turns=[turn])])
        d = self.scan("grok")
        self.assertEqual(d["projects"], [dict(project="main", fresh=30, cached=3, output=8, records=1)])

    def test_empty_malformed_bounded(self):
        self.assertEqual(self.scan("claude")["status"], "unavailable")
        self.mapping.write_text(json.dumps({f"/private/{i}": f"app-{i}" for i in range(201)}))
        self.write("data.jsonl", [dict(type="assistant", cwd=f"/private/{i}", timestamp=STAMP,
                                      message=dict(id=str(i), usage=dict(input_tokens=5, output_tokens=1)))
                                  for i in range(201)])
        d = self.scan("claude")
        self.assertEqual(len(d["projects"]), 200)
        self.assertEqual(d["status"], "partial")
        self.mapping.write_text('{"/private/":"sensitive@bad"}')
        self.scan("claude", invalid=True)

    def test_claude_partial_chunks_use_largest_output(self):
        def chunk(n):
            return dict(type="assistant", cwd="/private/dev", timestamp="2025-01-01T04:00:00.1Z",
                        requestId="sensitive-request", message=dict(id="sensitive-id",
                        usage=dict(input_tokens=50, output_tokens=n)))
        self.write("chunks.jsonl", [chunk(2), chunk(18), chunk(5)])
        self.assertEqual(self.scan("claude")["projects"],
                         [dict(project="main", fresh=50, cached=0, output=18, records=1)])

    def test_codex_invalid_reset_preserves_sibling_and_tokens(self):
        meta = dict(type="session_meta", payload=dict(cwd="/private/dev", creator_account_id="sensitive"))
        record = dict(type="token_usage_record", timestamp=STAMP, payload=dict(
            response_id="sensitive-id", usage=dict(input_tokens=21, output_tokens=4)))
        good = dict(used_percent=40, window_minutes=10080, resets_at=1735704100)
        # STAMP is 1735704000 seconds since the epoch.
        for invalid_reset in (1735704000, 1735703999, None):
            with self.subTest(reset=invalid_reset):
                bad = dict(used_percent=31, window_minutes=300, resets_at=invalid_reset)
                event = dict(type="event_msg", timestamp=STAMP, payload=dict(
                    type="token_count", rate_limits=dict(limit_id="codex", primary=bad, secondary=good)))
                self.write("sample.jsonl", [meta, record, event])
                d = self.scan("codex")
                self.assertEqual(d["status"], "partial")
                self.assertEqual(d["projects"], [dict(project="main", fresh=21, cached=0, output=4, records=1)])
                self.assertEqual([q["window_minutes"] for q in d["quotas"]], [10080])

    def test_codex_legacy_usage_is_partial_per_rollout(self):
        meta = dict(type="session_meta", payload=dict(cwd="/private/dev", creator_account_id="sensitive"))
        usage = dict(input_tokens=21, output_tokens=4)
        record = dict(type="token_usage_record", timestamp=STAMP, payload=dict(
            response_id="sensitive-id", usage=usage))
        event = dict(type="event_msg", timestamp=STAMP, payload=dict(
            type="token_count", info=dict(total_token_usage=usage)))
        self.write("legacy.jsonl", [meta, event])
        d = self.scan("codex")
        self.assertEqual(d["status"], "partial")
        self.assertEqual(d["projects"], [])
        self.write("modern.jsonl", [meta, event, record])
        d = self.scan("codex")
        self.assertEqual(d["status"], "partial")
        self.assertEqual(d["projects"], [dict(project="main", fresh=21, cached=0, output=4, records=1)])
        # A quota-only event and out-of-window usage do not imply missing tokens.
        self.write("legacy.jsonl", [meta, dict(event, timestamp="2024-01-01T00:00:00Z"),
                                    dict(event, payload=dict(type="token_count", info=None))])
        modern = self.scan("codex")
        self.assertEqual(modern["status"], "observed")
        self.assertEqual(modern["projects"], d["projects"])

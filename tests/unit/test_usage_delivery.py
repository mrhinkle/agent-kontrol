"""Synthetic Hermes delivery checks. No credentials, live paths or HTTP."""
import contextlib
import io
import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "agents" / "usage-collector"))
import collect_usage as usage


class TestUsageDelivery(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        with contextlib.closing(sqlite3.connect(self.root / "state.db")) as db:
            db.execute("CREATE TABLE session_model_usage(session_id TEXT, model TEXT, last_seen REAL)")
            db.execute("INSERT INTO session_model_usage VALUES ('cron_aa11bb22cc33', 'example', 100)")
            db.commit()
        for name in ("load_env_file", "load_cron_names_for_profile"):
            stub = patch.object(usage, name, return_value={})
            stub.start()
            self.addCleanup(stub.stop)

    def dry_run(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            result = usage.main(["--dry-run", "--roots", str(self.root), *args])
        return result, json.loads(out.getvalue()), err.getvalue()

    def test_root_only_and_machine_namespace(self):
        code, original, _ = self.dry_run()
        self.assertEqual(code, 0)
        fact, = original["facts"]
        self.assertEqual(fact["profile"], "host/default")
        self.assertEqual(fact["account_id"], usage.ACCOUNT_ID)
        self.assertEqual(fact["session_id"], "cron_aa11bb22cc33")
        first = self.dry_run("--machine", "worker-1")[1]["facts"][0]
        second = self.dry_run("--machine", "worker-2")[1]["facts"][0]
        self.assertEqual(first["cron_job_id"], "aa11bb22cc33")
        for key in ("account_id", "profile", "session_id"):
            self.assertNotEqual(first[key], second[key])
            self.assertNotEqual(first[key], fact[key])

    def test_invalid_machine(self):
        for name in ("", "a|b", "-A", "host/name", "a" * 65):
            with self.subTest(name=name), contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                usage.parse_args(["--machine", name])

    def test_partial_scan_preserves_good_rows_but_flags_failure(self):
        bad = self.root / "profiles" / "private-name"
        bad.mkdir(parents=True)
        (bad / "state.db").write_bytes(b"broken database")
        code, data, error = self.dry_run()
        self.assertNotEqual(code, 0)
        self.assertEqual(len(data["facts"]), 1)
        self.assertEqual(data["summary"]["failed_sources"], 1)
        self.assertNotIn("private-name", error)
        self.assertNotIn(str(self.root), error)

    def test_no_usage_table_is_not_a_successful_scan(self):
        (self.root / "state.db").unlink()
        (self.root / "state.db").touch()
        code, payload, _ = self.dry_run()
        self.assertNotEqual(code, 0)
        self.assertEqual(payload["summary"]["failed_sources"], 1)

    def test_explicit_unavailable_root_is_partial(self):
        code, data, _ = self.dry_run(str(self.root / "unavailable"))
        self.assertNotEqual(code, 0)
        self.assertEqual(len(data["facts"]), 1)

    def test_database_with_billing_url_is_read_without_selecting_the_url(self):
        db_path = self.root / "state.db"
        with contextlib.closing(sqlite3.connect(db_path)) as db:
            db.execute("ALTER TABLE session_model_usage ADD COLUMN billing_base_url TEXT")
            db.execute("UPDATE session_model_usage SET billing_base_url = 'https://example.invalid/private'")
            db.commit()
        row, = usage.read_usage_rows(db_path, None, None)
        self.assertNotIn("billing_base_url", row)
        code, data, error = self.dry_run()
        self.assertEqual(code, 0)
        self.assertEqual(data["summary"]["count"], 1)
        self.assertNotIn("example.invalid", json.dumps(data) + error)

    def test_urls_are_not_emitted(self):
        fact = usage.row_to_fact("host/a", {"billing_base_url": "https://example.invalid/private"})
        self.assertNotIn("example.invalid", json.dumps(fact))

    def fake_transport(self, replies):
        calls = []

        def send(request, timeout):
            calls.append(json.loads(request.data))
            reply = next(replies)
            if isinstance(reply, Exception):
                raise reply
            response = io.BytesIO(json.dumps(reply).encode())
            response.status = 200
            return response

        stub = patch.object(usage.urllib.request, "build_opener")
        opener = stub.start()
        self.addCleanup(stub.stop)
        opener.return_value.open.side_effect = send
        return calls

    def publish(self):
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors):
            code = usage.main(["--roots", str(self.root), "--mc-url", "https://example.invalid",
                               "--mc-token", "synthetic"])
        return code, errors.getvalue()

    def test_chunk_receipts_and_timestamp(self):
        calls = self.fake_transport(iter([{"ok": True, "written": 2}, {"ok": True, "written": 1}]))
        with patch.object(usage, "BATCH_SIZE", 2, create=True):
            receipt = usage.post_facts("https://example.invalid", "synthetic", [{"id": i} for i in range(3)], "tick")
        self.assertEqual(receipt, {"ok": True, "written": 3})
        self.assertEqual([len(call["facts"]) for call in calls], [2, 1])
        self.assertEqual(len({call["collected_at"] for call in calls}), 1)

    def test_require_non_demo_exact_receipt(self):
        replies = [None, {"ok": False, "written": 1}, {"ok": True, "demo": True, "written": 1},
                   {"ok": True}, {"ok": True, "written": 0}, {"ok": True, "written": True},
                   {"ok": True, "written": 2, "detail": "sensitive"}, OSError("sensitive")]
        calls = self.fake_transport(iter(replies))
        for i in range(len(replies)):
            with self.subTest(index=i):
                code, error = self.publish()
                self.assertNotEqual(code, 0)
                self.assertNotIn("sensitive", error)
        self.assertEqual(len(calls), len(replies))

    def test_partial_publish_keeps_nonzero_exit_status(self):
        bad = self.root / "profiles" / "unavailable"
        bad.mkdir(parents=True)
        (bad / "state.db").write_bytes(b"broken database")
        calls = self.fake_transport(iter([{"ok": True, "written": 1}]))
        code, error = self.publish()
        self.assertNotEqual(code, 0)
        self.assertIn("Partial", error)
        self.assertEqual(len(calls[0]["facts"]), 1)

    def test_failed_batch_stops_subsequent_posts(self):
        calls = self.fake_transport(iter([{"ok": True, "written": 1}, {"ok": False}]))
        with patch.object(usage, "BATCH_SIZE", 1), self.assertRaises(ValueError):
            usage.post_facts("https://example.invalid", "synthetic", [{}, {}, {}], "tick")
        self.assertEqual(len(calls), 2)

    def test_reject_insecure_destinations(self):
        calls = self.fake_transport(iter(()))
        for url in ("http://example.invalid", "https://example.invalid/?key=example", "https://name@example.invalid"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                usage.post_facts(url, "synthetic", [{}], "tick")
        self.assertEqual(calls, [])

"""Scheduled runs. Synthetic inputs and fake HTTPS only."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch
import uuid


SCRIPT = Path(__file__).resolve().parents[2] / "agents" / "run-reporter" / "report_run.py"
SPEC = importlib.util.spec_from_file_location("report_run", SCRIPT)
report = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(report)
RUN = "11111111-1111-4111-8111-111111111111"
ARGS = ["--agent-id", "build-bot", "--run-id", RUN,
        "--started-at", "2026-11-02T13:00:00Z", "--ended-at", "2026-11-02T13:01:00.123Z",
        "--outcome", "completed"]


class RunReporterTest(unittest.TestCase):
    def setUp(self):
        conn = patch.object(report.http.client, "HTTPSConnection")
        self.https = conn.start()
        self.addCleanup(conn.stop)
        sleep = patch.object(report.time, "sleep")
        sleep.start()
        self.addCleanup(sleep.stop)
        self.connection = self.https.return_value
        self.reply = self.connection.getresponse.return_value
        self.reply.status = 200
        self.reply.read.return_value = b'{"ok":true}'
        self.canary = uuid.uuid4().hex
        self.config = {"MC_URL": "https://example.invalid", "MC_TOKEN": self.canary}

    def invoke(self, args, config=None):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = report.main(args, self.config if config is None else config)
            except SystemExit as exc:
                code = exc.code
        self.assertFalse(self.canary in out.getvalue() + err.getvalue())
        return code, out.getvalue()

    def test_utc_fraction_precision_on_all_supported_pythons(self):
        for suffix in ("Z", "+00:00"):
            for digits in ("1", "12", "123", "1234", "12345", "123456"):
                with self.subTest(suffix=suffix, digits=digits):
                    at = report.instant(f"2026-11-02T13:01:00.{digits}{suffix}")
                    self.assertEqual(at.microsecond, int(digits.ljust(6, "0")))
                    self.assertEqual(at.utcoffset().total_seconds(), 0)

    def test_dry_run_without_configuration(self):
        status, raw = self.invoke(ARGS, {})
        self.assertEqual(status, 0)
        row = json.loads(raw)
        self.assertEqual(row["session_id"], "run:build-bot:" + RUN)
        self.assertEqual((row["kind"], row["status"]), ("run_complete", "done"))
        self.assertNotIn("platform", row)
        detail = row["detail"]
        self.assertEqual(detail["schema"], "mc.run.v2")
        self.assertEqual(detail["duration_ms"], 60123)
        self.assertEqual(detail["usage_scope"], "unavailable")
        self.assertFalse(detail["usage_complete"])
        self.assertEqual(detail["model_usage"], [])
        self.https.assert_not_called()

    def test_failure_and_measured_usage(self):
        for outcome in ("failed", "timeout", "unavailable"):
            args = ARGS[:-1] + [outcome, "--project", "example/api", "--routine", "nightly",
                              "--platform", "hermes", "--model", "gpt-example",
                              "--input-tokens", "100", "--output-tokens", "0"]
            row = json.loads(self.invoke(args)[1])
            self.assertEqual((row["status"], row["project"], row["summary"]), ("failed", "example/api", "nightly"))
            self.assertEqual(row["detail"]["outcome"], outcome)
            self.assertTrue(row["detail"]["usage_complete"])
            self.assertEqual(row["detail"]["model_usage"], [
                {"model": "gpt-example", "input_tokens": 100, "output_tokens": 0}
            ])

    def test_invalid_inputs_never_send_or_echo_arguments(self):
        for key, value in [("--agent-id", "two words"), ("--agent-id", "x" * 65),
                           ("--routine", "not a slug"), ("--project", "../local"),
                           ("--run-id", self.canary), ("--outcome", self.canary),
                           ("--started-at", "2026-11-02T13:00:00"),
                           ("--started-at", "2026-11-02T14:00:00Z"),
                           ("--started-at", "2026-10-02T13:00:00Z"),
                           ("--model", "prompt text"), ("--input-tokens", "-2"),
                           ("--output-tokens", "1000000001"), ("--token", self.canary)]:
            with self.subTest(field=key):
                self.assertNotEqual(self.invoke(ARGS + [key, value, "--publish"])[0], 0)
        self.https.assert_not_called()

    def test_require_complete_nonnegative_pair_and_non_sensitive_labels(self):
        for options in [["--input-tokens", "1"], ["--output-tokens", "1"], ["--model", "gpt-example"],
                        ["--input-tokens", "1", "--output-tokens", "1000000001"],
                        ["--routine", "secret-" + self.canary],
                        ["--model", "sk-" + self.canary, "--input-tokens", "1", "--output-tokens", "1"]]:
            self.assertNotEqual(self.invoke(ARGS + options)[0], 0)
        self.https.assert_not_called()

    def test_replay_keeps_payload_identical(self):
        self.connection.getresponse.side_effect = [TimeoutError(self.canary), self.reply]
        status, _ = self.invoke(ARGS + ["--publish"])
        self.assertEqual(status, 0)
        calls = self.connection.request.call_args_list
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0].args[:2], ("POST", "/api/ingest"))
        self.assertEqual(calls[0].kwargs["body"], calls[1].kwargs["body"])
        self.assertEqual(json.loads(calls[0].kwargs["body"])["detail"]["run_id"], RUN)
        self.assertTrue(calls[0].kwargs["headers"]["Authorization"] == "Bearer " + self.canary)

    def test_refuse_redirects_bad_receipts_and_demo(self):
        for status, raw in [(302, b""), (401, b""), (200, b'{"ok":true,"demo":true}'),
                            (200, b'{"ok":true,"dropped":true}'), (200, b'{"ok":false}'),
                            (200, self.canary.encode()), (200, b"x" * 65537)]:
            self.reply.status, self.reply.read.return_value = status, raw
            self.connection.request.reset_mock()
            self.assertNotEqual(self.invoke(ARGS + ["--publish"])[0], 0)
            self.assertEqual(self.connection.request.call_count, 1)

    def test_retry_limit(self):
        self.reply.status = 503
        self.assertNotEqual(self.invoke(ARGS + ["--publish"])[0], 0)
        self.assertEqual(self.connection.request.call_count, 3)

    def test_invalid_configuration(self):
        for url in ["", "http://example.invalid", "https://user@example.invalid",
                    "https://example.invalid/path", "https://example.invalid?key=" + self.canary]:
            self.assertNotEqual(self.invoke(ARGS + ["--publish"], dict(self.config, MC_URL=url))[0], 0)
        self.assertNotEqual(self.invoke(ARGS + ["--publish"], {})[0], 0)
        self.https.assert_not_called()

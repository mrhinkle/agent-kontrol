#!/usr/bin/env python3
"""A worker that exits 0 but is blocked must not be marked done.

Real run_cli and envelope parsing; only the child process (run_contained) is faked,
except in bridge mode, where a fake CLI really runs.
"""
from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_dispatcher_bridge as bridge_tests  # noqa: E402
import test_dispatcher_skills as skills_tests  # noqa: E402

md = skills_tests.md
REAL_RUN_CLI = md.run_cli

SESSION = "0f8c2d1e-5b7a-4c39-9e21-7a4d6b1c2f30"
DENIALS = [{"tool_name": "Bash", "tool_use_id": "t1", "tool_input": {"command": "git push secret-arg"}},
           {"tool_name": "Bash", "tool_use_id": "t2", "tool_input": {}}]


def envelope(text: str, **extra: object) -> str:
    return json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": text,
                       "session_id": SESSION, "permission_denials": [], **extra})


class BlockedReason(unittest.TestCase):
    def test_declared_blocked(self):
        for text in ("RESULT: BLOCKED. No PRs, no commits.", "work\n**RESULT:** BLOCKED", "RESULT:\nBLOCKED",
                     "## RESULT: blocked - no push access", "RESULT: Blocked: permission refused",
                     "RESULT: DONE\nlater\nRESULT: BLOCKED"):
            with self.subTest(text=text):
                self.assertEqual(md.blocked_reason(text), "worker reported BLOCKED")

    def test_not_blocked(self):
        for text in ("RESULT: DONE fixed it", "RESULT: Blocked IPs are now rejected.", "RESULT: ok",
                     "RESULT: Blocked-IP list added", "RESULT: BLOCKED-IP list added", "The old RESULT: BLOCKED report is fixed\nRESULT: DONE",
                     "no marker at all", ""):
            with self.subTest(text=text):
                self.assertIsNone(md.blocked_reason(text))

    def test_fenced_examples(self):
        example = "```text\nRESULT: BLOCKED\n```"
        self.assertIsNone(md.blocked_reason(f"RESULT: DONE\nThe new output is:\n{example}"))
        self.assertEqual(md.blocked_reason(example), "worker reported BLOCKED")
        self.assertEqual(md.blocked_reason("RESULT: BLOCKED\n```\nRESULT: DONE\n```"),
                         "worker reported BLOCKED")

    def test_denials_need_an_explicit_done(self):
        self.assertIsNone(md.blocked_reason("RESULT: DONE", ("Bash",)))
        for text in ("RESULT: ok", "I could not run git.", "RESULT: DONE-ish, could not finish"):
            with self.subTest(text=text):
                self.assertEqual(md.blocked_reason(text, ("Bash", "Bash")),
                                 "2 permission denial(s) (Bash) and no RESULT: DONE")


class WorkerOutcome(skills_tests.Harness):
    def setUp(self):
        super().setUp()
        self.returncode = 0
        self.stdout = envelope("RESULT: DONE changed one file")
        self.timeout = False
        self.roles: list[list[str]] = []
        for p in (mock.patch.object(md, "run_cli", REAL_RUN_CLI),
                  mock.patch.object(md, "run_contained", side_effect=self.fake_contained)):
            p.start()
            self.addCleanup(p.stop)

    def fake_contained(self, cmd, cwd, timeout, *, env):
        self.roles.append(cmd)
        if self.timeout:
            raise subprocess.TimeoutExpired(cmd, timeout)
        return self.returncode, self.stdout, "boom" if self.returncode else ""

    def test_success_records_session(self):
        final = self.dispatch()
        self.assertEqual(final["status"], "done")
        self.assertEqual(final["session_id"], SESSION)

    def test_observed_blocked_run_is_failed(self):
        self.stdout = envelope("RESULT: BLOCKED. No PRs, no commits.", permission_denials=DENIALS)
        final = self.dispatch()
        self.assertEqual(final["status"], "failed")
        self.assertTrue(final["result"].startswith("BLOCKED: worker reported BLOCKED"), final["result"])
        self.assertEqual(final["session_id"], SESSION)

    def test_declared_blocked_without_denials_is_failed(self):
        # run_cli hands blocked_reason the envelope's result text, not the raw JSON.
        self.stdout = envelope("RESULT: BLOCKED. No PRs, no commits.")
        final = self.dispatch()
        self.assertEqual(final["status"], "failed")
        self.assertTrue(final["result"].startswith("BLOCKED: "), final["result"])

    def test_denials_without_done_are_failed_and_leak_no_tool_input(self):
        self.stdout = envelope("I could not push.", permission_denials=DENIALS)
        final = self.dispatch()
        self.assertEqual(final["status"], "failed")
        self.assertIn("2 permission denial(s) (Bash)", final["result"])
        self.assertNotIn("secret-arg", final["result"])

    def test_denials_with_done_are_done(self):
        self.stdout = envelope("RESULT: DONE used another command", permission_denials=DENIALS)
        self.assertEqual(self.dispatch()["status"], "done")

    def test_blocked_skips_review(self):
        self.stdout = envelope("RESULT: BLOCKED")
        with mock.patch.object(md.shutil, "which", return_value="/bin/true"):
            final = self.dispatch(reviewer_platform="codex")
        self.assertEqual(final["status"], "failed")
        self.assertEqual(len(self.roles), 1)
        self.assertNotIn("review", [c[1].get("status") for c in self.patches()])

    def test_crash_with_envelope_is_failed_and_keeps_session(self):
        self.returncode = 1
        final = self.dispatch()
        self.assertEqual(final["status"], "failed")
        self.assertEqual(final["session_id"], SESSION)

    def test_crash_without_output_and_timeout_are_failed(self):
        for returncode, stdout, timeout in ((-9, "", False), (0, "not json", False), (0, "", True)):
            with self.subTest(returncode=returncode, stdout=stdout, timeout=timeout):
                self.returncode, self.stdout, self.timeout = returncode, stdout, timeout
                final = self.dispatch()
                self.assertEqual(final["status"], "failed")
                self.assertNotIn("session_id", final)

    def test_unsafe_session_id_is_dropped(self):
        self.stdout = envelope("RESULT: DONE", session_id="x\nsecret")
        self.assertNotIn("session_id", self.dispatch())


class BridgeBlocked(bridge_tests.BridgeHarness):
    def setUp(self):
        super().setUp()
        cli = self.fakebin / "claude"
        script = cli.read_text()
        old = '"result": text, '
        self.assertIn(old, script)
        script = script.replace(old, old + f'"session_id": "{SESSION}", ')
        cli.write_text(script.replace("RESULT: bridge ok", "RESULT: BLOCKED. Permission refused."))

    def test_bridge_blocked_run_is_failed(self):
        self.poll()
        final = self.result_patches()[-1]
        self.assertEqual(final["status"], "failed")
        self.assertTrue(final["result"].startswith("BLOCKED: "), final["result"])
        self.assertEqual(final["session_id"], SESSION)


class BridgeDenied(bridge_tests.BridgeHarness):
    def setUp(self):
        super().setUp()
        cli = self.fakebin / "claude"
        script = cli.read_text()
        old = '"result": text, '
        self.assertIn(old, script)
        cli.write_text(script.replace(old, old + '"permission_denials": [{"tool_name": "Bash"}], '))

    def test_bridge_denials_without_done_are_failed(self):
        self.poll()
        final = self.result_patches()[-1]
        self.assertEqual(final["status"], "failed")
        self.assertIn("1 permission denial(s) (Bash)", final["result"])


if __name__ == "__main__":
    unittest.main()

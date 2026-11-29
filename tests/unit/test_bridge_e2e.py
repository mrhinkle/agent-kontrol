"""Deterministic unit tests for scripts/run-bridge-e2e.py (#213 L6). No network, no database.

The two-page test drives the real ``dispatch_ready_bridge._list_all`` through the
runner's task transport with an injected ``send``.
"""
from __future__ import annotations

import http.client
import importlib.util
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "agents" / "dispatcher"))

import dispatch_ready_bridge as drb  # noqa: E402

# BRIDGE_E2E_RUNNER lets the same tests run against an older runner to show a fixed bug RED.
_spec = importlib.util.spec_from_file_location(
    "run_bridge_e2e", os.environ.get("BRIDGE_E2E_RUNNER") or ROOT / "scripts" / "run-bridge-e2e.py")
runner = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(runner)

FIELDS = "id,title,description,project,platform,machine,priority,reviewer_platform,created_by,status"
BASE = urllib.parse.urlsplit("http://127.0.0.1:3999")


def row(task_id: str) -> dict:
    return {"id": task_id, "title": "t", "description": "d", "project": "bridge-62", "platform": "claude-code",
            "machine": "m", "priority": 2, "reviewer_platform": None, "created_by": "x", "status": "queued"}


class FakeSend:
    def __init__(self, pages):
        self.pages = list(pages)
        self.calls = []

    def __call__(self, method, path, headers, body):
        self.calls.append({"method": method, "path": path, "headers": dict(headers), "body": body})
        status, payload = self.pages.pop(0)
        return status, json.dumps(payload).encode()


class TwoPageTransport(unittest.TestCase):
    def test_follows_cursor_with_exact_query(self):
        cursor = "eyJrIjpbInF1ZXVlZCIsMl19/+=?&"
        send = FakeSend([(200, {"demo": False, "tasks": [row("1")], "next_cursor": cursor}),
                         (200, {"demo": False, "tasks": [row("2")], "next_cursor": None})])
        transport = runner.TaskTransport(BASE, "tok", send=send)
        kind, rows = drb._list_all(transport)
        self.assertEqual(kind, "ok")
        self.assertEqual([r["id"] for r in rows], ["1", "2"])
        self.assertEqual(len(send.calls), 2)
        for call in send.calls:
            self.assertEqual(call["method"], "GET")
            self.assertEqual(call["headers"]["Authorization"], "Bearer tok")
            path, _, query = call["path"].partition("?")
            self.assertEqual(path, "/api/tasks")
            params = urllib.parse.parse_qs(query, keep_blank_values=True)
            self.assertEqual(params["status"], ["all"])
            self.assertEqual(params["limit"], ["200"])
            self.assertEqual(params["fields"], [FIELDS])
        self.assertNotIn("cursor=", send.calls[0]["path"])
        self.assertTrue(send.calls[1]["path"].endswith("&cursor=" + urllib.parse.quote(cursor, safe="")))
        self.assertEqual(urllib.parse.parse_qs(send.calls[1]["path"].partition("?")[2])["cursor"], [cursor])

    def test_demo_page_is_rejected(self):
        send = FakeSend([(200, {"demo": True, "tasks": [], "next_cursor": None})])
        transport = runner.TaskTransport(BASE, "tok", send=send)
        self.assertEqual(drb._list_all(transport)[0], "list_incomplete")
        self.assertTrue(transport.demo_seen)

    def test_page_without_next_cursor_is_rejected(self):
        send = FakeSend([(200, {"demo": False, "tasks": [row("1")]})])
        self.assertEqual(drb._list_all(runner.TaskTransport(BASE, "tok", send=send))[0], "list_incomplete")

    def test_create_sends_idempotency_key_and_maps_lost_reply(self):
        def dropped(method, path, headers, body):
            self.assertEqual(headers["Idempotency-Key"], "drb1-k")
            self.assertEqual(headers["Authorization"], "Bearer tok")
            raise http.client.RemoteDisconnected("closed")

        transport = runner.TaskTransport(BASE, "tok", send=dropped)
        with self.assertRaises(drb.LostTaskReply):
            transport.create_task({"title": "t"}, "drb1-k")
        self.assertEqual((transport.posts, transport.lost), (1, 1))


class Endpoints(unittest.TestCase):
    def test_mc_url(self):
        runner.check_mc_url("http://127.0.0.1:3999")
        for bad in ("http://u:p@127.0.0.1:3999", "https://127.0.0.1:3999", "http://192.0.2.10:3999",
                    "http://127.0.0.1:3999/api", "http://127.0.0.1"):
            with self.assertRaises(runner.Failure, msg=bad):
                runner.check_mc_url(bad)

    def test_database_url(self):
        runner.check_database_url("postgresql://postgres:pg@127.0.0.1:55462/postgres")
        for bad in ("postgresql://admin:pg@127.0.0.1:5432/x", "postgresql://postgres@127.0.0.1:5432/x",
                    "postgresql://postgres:pg@192.0.2.10:5432/x", "postgresql://postgres:pg@127.0.0.1:5432/x?host=h",
                    "mysql://postgres:pg@127.0.0.1:5432/x"):
            with self.assertRaises(runner.Failure, msg=bad):
                runner.check_database_url(bad)


class CloseReady(unittest.TestCase):
    def passing(self):
        return {"acceptance": {"AC1": True, "AC2": True, "AC3": True}, "all_scenarios_ran": True,
                "scope": {"outside": []},
                "scenarios": {n: {"result": "pass"} for n in runner.ALL_SCENARIOS}, "mutation": None,
                "base": {"is_ancestor": True}, "final_cleanup": {"ok": True, "run_root_removed": True}}

    def test_true_only_when_ac1_to_ac3_pass(self):
        self.assertEqual(runner.close_ready_decision(self.passing())[0], True)
        for key in ("AC1", "AC2", "AC3"):
            report = self.passing()
            report["acceptance"][key] = False
            self.assertFalse(runner.close_ready_decision(report)[0], key)
        for change in (lambda r: r.update(mutation="demo_true"), lambda r: r.update(failure={"code": "x"}),
                       lambda r: r["final_cleanup"].update(ok=False), lambda r: r["scenarios"].pop("safe_stop"),
                       lambda r: r["base"].update(is_ancestor=False)):
            report = self.passing()
            change(report)
            self.assertFalse(runner.close_ready_decision(report)[0])

    def test_guard_rejects_close_ready_beside_a_failed_ac(self):
        report = self.passing()
        report["close_ready"] = True
        self.assertTrue(runner.close_ready_consistent(report))
        report["scope"] = {"outside": ["src/x.ts"]}
        self.assertFalse(runner.close_ready_consistent(report))
        report["scope"] = {"outside": []}
        report["acceptance"]["AC2"] = False
        self.assertFalse(runner.close_ready_consistent(report))


class StubWorkspace:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.bin = root / "bin"
        self.home = root / "home"
        self.config_path = root / "bridge-config.json"


class ReviewMajors(unittest.TestCase):
    """CodeRabbit #216 Majors. Each test fails on the pre-fix runner (BRIDGE_E2E_RUNNER=<old file>)."""

    def test_unauthenticated_work_event_with_the_same_signature_fails(self):
        good = {"id": "1", "principal_kind": "legacy", "principal_id": "mc-token"}
        bad = {"id": "2", "principal_kind": None, "principal_id": None}
        self.assertEqual(runner.work_event_violations([good], 1), [])
        self.assertNotEqual(runner.work_event_violations([good, bad], 1), [])
        self.assertNotEqual(runner.work_event_violations([bad], 1), [])

    def test_raw_dispatcher_log_is_outside_the_report_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            report = Path(tmp) / "report" / "scenarios" / "normal"
            disp = runner.Dispatcher(StubWorkspace(Path(tmp) / "ws"), "http://127.0.0.1:1", "tok",
                                     report / "dispatcher.log")
            self.assertNotIn(str(Path(tmp) / "report"), str(disp.log_path))

    def test_publish_log_never_copies_raw_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            raw, dst = Path(tmp) / "raw.log", Path(tmp) / "out" / "dispatcher.log"
            raw.write_text("Authorization: Bearer Zz9" + "Ab1" * 12 + "\n")
            self.assertTrue(runner.publish_log(raw, dst)["published"])
            self.assertNotIn("Ab1Ab1", dst.read_text())
            missing = runner.publish_log(Path(tmp) / "absent.log", Path(tmp) / "out" / "gone.log")
            self.assertFalse(missing["published"])
            self.assertFalse((Path(tmp) / "out" / "gone.log").exists())

    def test_cleanup_survives_a_dispatcher_that_never_started(self):
        run = runner.Run.__new__(runner.Run)
        with tempfile.TemporaryDirectory() as tmp:
            disp = runner.Dispatcher(StubWorkspace(Path(tmp)), "http://127.0.0.1:1", "tok", Path(tmp) / "d.log")
            run.dispatchers, run.sentinels, run.proxies, run.workspaces = [disp], [], [], []
            run.markers, run.incident, run.incidents = [], None, []
            out = run.cleanup_scenario({})
        self.assertTrue(out["ok"])
        self.assertEqual(out["dispatchers"], [{"pid": None, "launched": False}])

    def test_cleanup_finds_a_recorded_survivor_on_the_failure_path(self):
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True)
        try:
            start = runner.start_identity(child.pid)
            run = runner.Run.__new__(runner.Run)
            run.dispatchers, run.sentinels, run.proxies, run.workspaces = [], [], [], []
            run.markers, run.incident, run.incidents = [], None, []
            ctx = {"tree_snapshots": [{"descendant_starts": {str(child.pid): start}}]}
            out = run.cleanup_scenario(ctx)
            self.assertFalse(out["ok"])
            self.assertIn(child.pid, out["process_check"]["survivors"])
        finally:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()

    def test_stop_tree_refuses_a_pid_whose_launch_identity_does_not_match(self):
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                pidfile = Path(tmp) / "next.pid"
                pidfile.write_text(json.dumps({"pid": child.pid, "pgid": child.pid, "start": "not-this-process"}))
                old = dict(os.environ)
                os.environ.update(REPORT_DIR=tmp, RUN_ID="unit")
                try:
                    self.assertEqual(runner.host_stop_tree(pidfile), 1)
                finally:
                    os.environ.clear()
                    os.environ.update(old)
                time.sleep(0.2)
                self.assertIsNone(child.poll(), "an unverified pid must never be signalled")
        finally:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()


class ReviewRound3(unittest.TestCase):
    def test_cleanup_inspection_failure_is_an_incident_not_a_crash(self):
        run = runner.Run.__new__(runner.Run)
        run.dispatchers, run.sentinels, run.proxies, run.workspaces = [], [], [], []
        run.markers, run.incident, run.incidents = [{"pid": 999999, "pgid": 999999}], None, []
        original = runner.process_table

        def broken():
            raise runner.Failure("process_table_unavailable")

        runner.process_table = broken
        try:
            out = run.cleanup_scenario({})
        finally:
            runner.process_table = original
        self.assertFalse(out["ok"])
        self.assertEqual(out["code"], "cleanup_inspection_failed")
        self.assertEqual(run.incident["code"], "cleanup_inspection_failed")

    def test_scope_allowlist(self):
        v = runner.scope_violations
        self.assertEqual(v(["scripts/run-bridge-e2e.py", "package.json"], [], [], [], None, set())["outside"], [])
        bad = v(["src/lib/store.ts"], [], ["agents/dispatcher/x.py"], [], None, set())
        self.assertEqual(bad["outside"], ["agents/dispatcher/x.py", "src/lib/store.ts"])
        own = v([], [], ["bridge-e2e-report/report.json", "AGENTS.md"], [], "bridge-e2e-report", {"AGENTS.md"})
        self.assertEqual((own["outside"], own["excluded_untracked"]),
                         ([], ["AGENTS.md", "bridge-e2e-report/report.json"]))
        self.assertEqual(v(["AGENTS.md"], [], [], [], None, {"AGENTS.md"})["outside"], ["AGENTS.md"])

    def test_scope_sees_an_uncommitted_tracked_change(self):
        # Codex gap 1: a tracked file modified in the working tree, not committed.
        out = runner.scope_violations([], ["src/lib/actor.ts"], [], [], None, set())
        self.assertEqual(out["outside"], ["src/lib/actor.ts"])

    def test_scope_sees_an_ignored_runtime_file_but_not_bytecode(self):
        # Codex gap 2: an ignored file in a runtime tree; bytecode is build output and is skipped.
        out = runner.scope_violations([], [], [], ["src/generated.ts", "agents/dispatcher/__pycache__/x.pyc"],
                                      None, set())
        self.assertEqual(out["outside"], ["src/generated.ts"])
        self.assertEqual(out["ignored_bytecode_skipped"], 1)
        self.assertIn("node_modules/", out["not_scanned"])

    def test_a_second_incident_is_recorded_not_dropped(self):
        run = runner.Run.__new__(runner.Run)
        run.dispatchers, run.sentinels, run.proxies, run.workspaces = [], [], [], []
        first = {"code": "cleanup_survivor"}
        run.markers, run.incident, run.incidents = [], first, [first]
        original = runner.Run._cleanup_scenario

        def broken(self, ctx):
            raise runner.Failure("process_table_unavailable")

        runner.Run._cleanup_scenario = broken
        try:
            run.cleanup_scenario({})
        finally:
            runner.Run._cleanup_scenario = original
        self.assertEqual([i["code"] for i in run.incidents], ["cleanup_survivor", "cleanup_inspection_failed"])
        self.assertIs(run.incident, first)

    def test_close_ready_refused_when_scope_is_outside(self):
        report = CloseReady().passing()
        report["scope"] = {"outside": ["src/x.ts"]}
        self.assertFalse(runner.close_ready_decision(report)[0])


class ScopeGit(unittest.TestCase):
    """scope_check against a real throwaway git repository (CodeRabbit #216 round 4)."""

    def git(self, *args):
        subprocess.run(["git", "-C", self.repo, "-c", "user.name=t", "-c", "user.email=t@invalid",
                        "-c", "commit.gpgsign=false", *args], check=True, capture_output=True,
                       env={"PATH": os.environ["PATH"], "HOME": self.repo, "GIT_CONFIG_NOSYSTEM": "1"})

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = self.tmp.name
        os.makedirs(f"{self.repo}/src/lib")
        Path(f"{self.repo}/src/lib/actor.ts").write_text("export const a = 1;\n" * 20)
        self.git("init", "-q", "-b", "main")
        self.git("add", ".")
        self.git("commit", "-q", "-m", "base")
        self.base = subprocess.run(["git", "-C", self.repo, "rev-parse", "HEAD"], capture_output=True,
                                   text=True).stdout.strip()
        self.saved = runner.REPO
        runner.REPO = Path(self.repo)

    def tearDown(self):
        runner.REPO = self.saved
        self.tmp.cleanup()

    def test_rename_into_an_allowed_path_shows_its_source(self):
        os.makedirs(f"{self.repo}/docs/evidence/bridge-62")
        self.git("mv", "src/lib/actor.ts", "docs/evidence/bridge-62/actor.ts")
        out = runner.scope_check(self.base, Path(self.repo) / "report")
        self.assertIn("src/lib/actor.ts", out["outside"])
        self.git("commit", "-q", "-m", "move")
        out = runner.scope_check(self.base, Path(self.repo) / "report")
        self.assertIn("src/lib/actor.ts", out["outside"])

    def test_staged_edit_reverted_in_the_working_tree_is_seen(self):
        path = Path(self.repo) / "src/lib/actor.ts"
        original = path.read_text()
        path.write_text(original + "// staged\n")
        self.git("add", "src/lib/actor.ts")
        path.write_text(original)  # worktree equals BASE again; only the index differs
        out = runner.scope_check(self.base, Path(self.repo) / "report")
        self.assertEqual(out["outside"], ["src/lib/actor.ts"])


class ScopeIsInformational(unittest.TestCase):
    """Hotfix for the #216 blast radius: scope never fails an unrelated PR's run unless enforced."""

    def run_main_with(self, outside, enforce):
        report_holder = {}
        saved = {k: getattr(runner, k) for k in ("scope_check", "base_ancestry", "Run", "write_json", "git_head")}

        class FakeRun:
            def __init__(self, env):
                self.origin = self.db_url = type("U", (), {"port": 1})()
                self.api = type("A", (), {"calls": []})()
                self.run_root = Path(tempfile.mkdtemp())
                self.incidents = []

            def preflight(self):
                return {}

            def run_scenario(self, name):
                return {"result": "pass", "cleanup": {"ok": True}}

            incident = None

            def cleanup_scenario(self, ctx):
                return {"ok": True}

        def fake_scope(base, rd):
            if isinstance(outside, BaseException):
                raise outside
            return {"outside": list(outside), "paths": ["package.json", *outside]}

        runner.scope_check = fake_scope
        runner.base_ancestry = lambda base: {"base_sha": base, "is_ancestor": True}
        runner.Run = FakeRun
        runner.git_head = lambda: "0" * 40
        runner.write_json = lambda path, payload: report_holder.update(report=payload)
        env = {"MC_URL": "http://127.0.0.1:1", "MC_TOKEN": "t", "DATABASE_URL": "postgresql://postgres:p@127.0.0.1:1/x",
               "RUN_ID": "unit", "REPORT_DIR": tempfile.mkdtemp()}
        if enforce:
            env["BRIDGE_E2E_SCOPE"] = "enforce"
        old_env = dict(os.environ)
        os.environ.clear()
        os.environ.update(env)
        try:
            code = runner.run_main()
        finally:
            os.environ.clear()
            os.environ.update(old_env)
            for k, v in saved.items():
                setattr(runner, k, v)
        return code, report_holder["report"]

    def test_unrelated_pr_passes_with_close_ready_false_and_scope_recorded(self):
        code, report = self.run_main_with(["scripts/observe-scheduler.py", "pnpm-lock.yaml"], enforce=False)
        self.assertEqual(code, 0)
        self.assertEqual(report["result"], "pass")
        self.assertFalse(report["close_ready"])
        self.assertEqual(report["scope"]["outside"], ["scripts/observe-scheduler.py", "pnpm-lock.yaml"])
        self.assertFalse(report["scope"]["enforced"])

    def test_in_scope_run_is_close_ready(self):
        code, report = self.run_main_with([], enforce=False)
        self.assertEqual((code, report["close_ready"]), (0, True))

    def test_scope_timeout_is_recorded_not_fatal_by_default(self):
        code, report = self.run_main_with(subprocess.TimeoutExpired(["git", "diff"], 60), enforce=False)
        self.assertEqual(code, 0)
        self.assertEqual(report["result"], "pass")
        self.assertFalse(report["close_ready"])
        self.assertTrue(report["scope"]["error"].startswith("TimeoutExpired: "))

    def test_scope_oserror_is_recorded_not_fatal_by_default(self):
        code, report = self.run_main_with(PermissionError("AGENTS.md"), enforce=False)
        self.assertEqual((code, report["result"], report["close_ready"]), (0, "pass", False))
        self.assertTrue(report["scope"]["error"].startswith("PermissionError: "))

    def test_scope_error_under_enforce_is_scope_check_error(self):
        code, report = self.run_main_with(subprocess.TimeoutExpired(["git", "diff"], 60), enforce=True)
        self.assertEqual(code, 1)
        self.assertEqual(report["failure"]["code"], "scope_check_error")
        self.assertFalse(report["close_ready"])

    def test_enforce_still_fails(self):
        code, report = self.run_main_with(["pnpm-lock.yaml"], enforce=True)
        self.assertEqual(code, 1)
        self.assertEqual(report["failure"]["code"], "scope_outside_allowlist")
        self.assertFalse(report["close_ready"])


class Redaction(unittest.TestCase):
    def test_secrets_urls_and_keys(self):
        r = runner.Redactor()
        r.add("s3cr3t-Token-Value", "token")
        text = ("Authorization: Bearer abc.def s3cr3t-Token-Value postgresql://postgres:pg@127.0.0.1:1/x "
                "PASSWORD=hunter2 ghp_ABCDEFGHIJKLMNOPQRSTUV Zx9" + "Ab1" * 12)
        out = r.text(text)
        for leaked in ("abc.def", "s3cr3t", "postgres:pg", "hunter2", "ghp_ABC", "Ab1Ab1"):
            self.assertNotIn(leaked, out)
        sha = "2fc1fde966ba4e2619df7a7b22cfa6d756c6669e"
        self.assertEqual(r.text(sha), sha)
        self.assertEqual(r.text("agent:mc-token:create_task"), "agent:mc-token:create_task")


if __name__ == "__main__":
    unittest.main()

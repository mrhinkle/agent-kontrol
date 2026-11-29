"""Offline fixtures for the inert scheduler observer.

Synthetic credentials, temporary files, and loopback stubs only. These tests
do not call launchctl, read a configured secret, or contact a live host.
"""
import contextlib
import importlib.util
import json
import os
import pathlib
import plistlib
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import http.server
import unittest
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
TOKEN = "synthetic-observer-fixture-token"
RAW = "CANARY-LAUNCHCTL-NOT-FOR-STORAGE"
JOBS = (
    "com.missioncontrol.progress-collector",
    "com.peripety.neuro-independent-review",
)
# The Mini identity, watching two fixture labels. The config default is one job.
MINI = {"agent_id": "mini-observer", "source": "mini-launchd", "jobs": JOBS}
MACBOOK_JOBS = (
    "com.peripety.macbook-alpha",
    "com.peripety.macbook-beta",
    "com.peripety.macbook-gamma",
)
MACBOOK = {"agent_id": "macbook-observer", "source": "macbook-launchd", "jobs": MACBOOK_JOBS}
OBSERVER = ROOT / "scripts" / "observe-scheduler.py"
SWEEP = ROOT / "scripts" / "sweep-once.sh"
EXAMPLE = ROOT / "scripts" / "observe-scheduler.config.example.json"
PLIST = ROOT / "docs" / "examples" / "com.peripety.agent-kontrol-observer.plist"
CHECKER = ROOT / "scripts" / "check-scheduler-observation.ts"
TSX = ROOT / "node_modules" / ".bin" / "tsx"
DEADLINE = 1.6

_spec = importlib.util.spec_from_file_location("observe_scheduler_under_test", OBSERVER)
obs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(obs)


def isolated_env(extra=None):
    env = {}
    for key in ("PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR"):
        if os.environ.get(key):
            env[key] = os.environ[key]
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    if extra:
        env.update(extra)
    return env


def domain_text(uid, services, disabled=None, domain="user"):
    disabled = disabled or {}
    lines = [
        "%s/%d = {" % (domain, uid),
        "  type = %s" % domain,
        "  info = {",
        "    message = " + RAW,
        "  }",
        "  services = {",
    ]
    lines.extend("    %s %s %s" % row for row in services)
    lines.append("  }")
    lines.append("  disabled services = {")
    lines.extend('    "%s" => %s' % item for item in disabled.items())
    lines.extend(["  }", "}"])
    return "\n".join(lines) + "\n"


def linux_state(pid):
    """State character from /proc/PID/stat, or None when it cannot be read.

    The read is capped. comm may contain spaces and parentheses, so the state
    is the byte after the last ')'. Linux kill(pid, 0) is true for a zombie.
    """
    try:
        fd = os.open("/proc/%d/stat" % int(pid), os.O_RDONLY)
    except (OSError, TypeError, ValueError):
        return None
    try:
        raw = os.read(fd, 1024)
    except OSError:
        return None
    finally:
        os.close(fd)
    end = raw.rfind(b")")
    if end < 0 or end + 2 >= len(raw) or not raw[end + 2:end + 3].isalpha():
        return None
    return raw[end + 2:end + 3].decode("ascii")


def alive(pid):
    """True only when pid can still run. A zombie is not alive."""
    try:
        os.kill(int(pid), 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except (OSError, TypeError, ValueError):
        return False
    if linux_state(pid) == "Z":
        return False
    return True


def wait_stopped(pid, seconds=0.5):
    """Bounded poll until pid is gone or a zombie. A live process stays failed."""
    deadline = time.monotonic() + seconds
    while alive(pid):
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.02)
    return True


def reap(pid):
    if not pid:
        return
    if alive(pid):
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    try:
        os.waitpid(pid, os.WNOHANG)
    except (ChildProcessError, OSError):
        pass


def receipt(outcome="applied", observation_id="1"):
    return json.dumps({
        "ok": True,
        "kind": "sweep.scheduler_job",
        "outcome": outcome,
        "observation_id": observation_id,
        "received_at": "2026-11-16T12:00:00Z",
    }).encode()


def sanitize_process_text(raw):
    if isinstance(raw, bytes):
        text = raw.decode("utf-8", "replace")
    else:
        text = "" if raw is None else str(raw)
    return text.replace(TOKEN, "[redacted]")


class QuietHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        return


class BoundServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


@contextlib.contextmanager
def serve(handler):
    server = BoundServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(2)


def call_within(seconds, fn):
    box = {}

    def run():
        try:
            box["value"] = fn()
        except BaseException as exc:
            box["error"] = exc

    worker = threading.Thread(target=run, daemon=True)
    worker.start()
    worker.join(seconds)
    if worker.is_alive():
        raise AssertionError("call exceeded %ss" % seconds)
    if "error" in box:
        raise box["error"]
    return box["value"]


class TestContract(unittest.TestCase):
    def test_defaults_are_the_mini_without_the_retired_collector(self):
        self.assertEqual(obs.DEFAULT_JOBS, ("com.peripety.neuro-independent-review",))
        self.assertNotIn("com.missioncontrol.progress-collector", obs.DEFAULT_JOBS)
        self.assertEqual(obs.STALE_AFTER_MINUTES, 30)
        self.assertEqual(obs.DEFAULT_SOURCE, "mini-launchd")
        self.assertEqual(obs.DEFAULT_AGENT_ID, "mini-observer")
        for name in ("JOBS", "SOURCE", "AGENT_ID"):
            self.assertFalse(hasattr(obs, name), name)
        example = json.loads(EXAMPLE.read_text())
        self.assertIs(example["enabled"], False)
        self.assertEqual(example["jobs"], list(obs.DEFAULT_JOBS))
        self.assertEqual(example["agent_id"], obs.DEFAULT_AGENT_ID)
        self.assertEqual(example["source"], obs.DEFAULT_SOURCE)
        self.assertEqual(example["stale_after_minutes"], 30)
        self.assertEqual(example["domain"], "user")
        self.assertIsNone(example["secret_file"])
        self.assertIsNone(example["state_dir"])
        loaded = obs.load_config(EXAMPLE)
        self.assertFalse(loaded["enabled"])

    def load(self, data):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "config.json"
            path.write_text(json.dumps(data))
            return obs.load_config(path)

    def test_config_validation_table(self):
        example = json.loads(EXAMPLE.read_text())
        many = ["com.peripety.job-%02d" % i for i in range(21)]
        long_ident = "a" * 65
        bad_idents = ["", "Mini-Observer", "-lead", ".lead", long_ident, "has space", "x/y", "tab\there", 7, None, ["mini"]]
        rejected = []
        for value in bad_idents:
            rejected.append(("agent_id=%r" % (value,), {"agent_id": value}))
            rejected.append(("source=%r" % (value,), {"source": value}))
        rejected += [
            ("jobs empty", {"jobs": []}),
            ("jobs duplicated", {"jobs": [MACBOOK_JOBS[0], MACBOOK_JOBS[0]]}),
            ("jobs over 20", {"jobs": many}),
            ("jobs malformed label", {"jobs": ["Com.Peripety.Upper"]}),
            ("jobs label with space", {"jobs": ["com.peripety bad"]}),
            ("jobs label too long", {"jobs": ["c" * 65]}),
            ("jobs empty label", {"jobs": [""]}),
            ("jobs non-string", {"jobs": [1]}),
            ("jobs not a list", {"jobs": MACBOOK_JOBS[0]}),
            ("jobs null", {"jobs": None}),
            ("unknown key", {"hostname": "macbook"}),
            ("domain system", {"domain": "system"}),
            ("domain upper", {"domain": "GUI"}),
            ("domain with uid", {"domain": "gui/501"}),
            ("domain non-string", {"domain": 1}),
            ("domain null", {"domain": None}),
            ("unknown key next to custom identity", {**MACBOOK, "jobs": list(MACBOOK_JOBS), "host": "x"}),
            ("stale_after_minutes still pinned", {"stale_after_minutes": 31}),
            ("enabled without secret or state", {"enabled": True}),
        ]
        for label, change in rejected:
            with self.subTest(label):
                with self.assertRaises(obs.ConfigError):
                    self.load({**example, **change})
        bare = {key: value for key, value in example.items() if key not in obs.IDENTITY_KEYS}
        custom = {**MACBOOK, "jobs": list(MACBOOK_JOBS)}
        for keys in (("agent_id",), ("source",), ("jobs",), ("agent_id", "source"), ("agent_id", "jobs"), ("source", "jobs")):
            with self.subTest("partial identity " + "+".join(keys)):
                with self.assertRaises(obs.ConfigError):
                    self.load({**bare, **{key: custom[key] for key in keys}})
        accepted = [
            ("twenty jobs", {"jobs": many[:20]}),
            ("one-character identity", {"agent_id": "m", "source": "s"}),
            ("64-character identity", {"agent_id": "a" * 64, "source": "b" * 64, "jobs": ["c" * 64]}),
            ("custom host", {**MACBOOK, "jobs": list(MACBOOK_JOBS)}),
            ("custom host on gui", {**MACBOOK, "jobs": list(MACBOOK_JOBS), "domain": "gui"}),
        ]
        for label, change in accepted:
            with self.subTest(label):
                loaded = self.load({**example, **change})
                for key in ("agent_id", "source"):
                    self.assertEqual(loaded[key], change.get(key, example[key]))
                self.assertEqual(loaded["jobs"], tuple(change.get("jobs", example["jobs"])))
                self.assertEqual(loaded["domain"], change.get("domain", "user"))

    def test_missing_identity_keys_fall_back_to_the_defaults(self):
        example = json.loads(EXAMPLE.read_text())
        for key in ("agent_id", "source", "jobs", "domain"):
            example.pop(key)
        loaded = self.load(example)
        self.assertEqual(loaded["agent_id"], "mini-observer")
        self.assertEqual(loaded["source"], "mini-launchd")
        self.assertEqual(loaded["jobs"], ("com.peripety.neuro-independent-review",))
        self.assertEqual(loaded["domain"], "user")
        with self.assertRaises(obs.ConfigError):
            self.load({**example, "source": "macbook-launchd"})

    def test_plist_and_docs_stay_inert(self):
        plist = plistlib.loads(PLIST.read_bytes())
        self.assertEqual(plist["Label"], "com.peripety.agent-kontrol-observer")
        self.assertEqual(plist["StartInterval"], 300)
        self.assertIs(plist["RunAtLoad"], True)
        self.assertNotIn("KeepAlive", plist)
        self.assertNotIn("EnvironmentVariables", plist)
        self.assertNotIn("ThrottleInterval", plist)
        joined = " ".join(plist["ProgramArguments"])
        self.assertNotIn(TOKEN, joined)
        self.assertNotIn("MC_TOKEN", joined)
        source = OBSERVER.read_text()
        self.assertNotIn("86400", source)
        self.assertNotIn("pilot", source.lower())
        self.assertNotIn("/Users/", PLIST.read_text())
        self.assertEqual(
            plist["ProgramArguments"][1:],
            [
                "@HOME@/.local/lib/agent-kontrol-observer/observe-scheduler.py",
                "--config",
                "@HOME@/.local/state/agent-kontrol-observer/observer.config.json",
            ],
        )
        docs = (ROOT / "docs" / "VELOCITY.md").read_text()
        self.assertIn("com.peripety.neuro-independent-review", docs)
        self.assertIn("ledger-mismatch", docs)
        self.assertIn("existing 900-second jobs", docs)
        self.assertIn("no invocation cap and no second enablement gate", docs)
        self.assertIn("`enabled: false`", docs)
        self.assertIn("StartInterval` 300", docs)

    def test_shipped_example_does_no_work(self):
        with tempfile.TemporaryDirectory() as tmp:
            before = set(pathlib.Path(tmp).iterdir())
            proc = subprocess.run(
                [sys.executable, str(OBSERVER), "--config", str(EXAMPLE)],
                cwd=tmp,
                env=isolated_env(),
                capture_output=True,
                text=True,
                timeout=5,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("observe-scheduler: disabled", proc.stderr)
            self.assertEqual(set(pathlib.Path(tmp).iterdir()), before)
            self.assertNotIn(TOKEN, proc.stdout + proc.stderr)


class TestParser(unittest.TestCase):
    def setUp(self):
        self.uid = os.getuid()
        self.idle = ("0", "-3", JOBS[0])
        self.running = ("283", "-", JOBS[1])

    def test_loaded_idle_and_running_are_active(self):
        parsed = obs.parse_domain(domain_text(self.uid, [self.idle, self.running]), self.uid, "user")
        self.assertIsNotNone(parsed)
        self.assertEqual(obs.classify(parsed, JOBS[0]), "active")
        self.assertEqual(obs.classify(parsed, JOBS[1]), "active")

    def test_explicit_disabled_wins_and_absence_is_paused(self):
        both = obs.parse_domain(
            domain_text(self.uid, [self.idle, self.running], {JOBS[0]: "disabled", JOBS[1]: "enabled"}),
            self.uid,
            "user",
        )
        self.assertEqual(obs.classify(both, JOBS[0]), "paused")
        self.assertEqual(obs.classify(both, JOBS[1]), "active")
        absent = obs.parse_domain(
            domain_text(self.uid, [self.idle], {JOBS[0]: "disabled", JOBS[1]: "enabled"}),
            self.uid,
            "user",
        )
        self.assertEqual(obs.classify(absent, JOBS[0]), "paused")
        self.assertEqual(obs.classify(absent, JOBS[1]), "paused")
        missing = obs.parse_domain(domain_text(self.uid, []), self.uid, "user")
        self.assertEqual(obs.classify(missing, JOBS[0]), "paused")
        self.assertEqual(obs.classify(missing, JOBS[1]), "paused")

    def test_gui_domain_is_read_only_as_gui(self):
        gui = domain_text(self.uid, [self.idle, self.running], domain="gui")
        parsed = obs.parse_domain(gui, self.uid, "gui")
        self.assertIsNotNone(parsed)
        self.assertEqual(obs.classify(parsed, JOBS[0]), "active")
        self.assertIsNone(obs.parse_domain(gui, self.uid, "user"))
        self.assertIsNone(obs.parse_domain(domain_text(self.uid, [self.idle]), self.uid, "gui"))
        self.assertIsNone(obs.parse_domain(gui, self.uid, "system"))
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            argv_log = root / "argv"
            launch = root / "launch"
            launch.write_text(
                "#!%s\nimport sys\nfrom pathlib import Path\nPath(%r).write_text(' '.join(sys.argv[1:]))\n"
                "sys.stdout.write(%r)\n" % (sys.executable, str(argv_log), gui)
            )
            launch.chmod(0o700)
            read = obs.read_launchctl(str(launch), "gui", self.uid, 5)
            self.assertEqual(argv_log.read_text(), "print gui/%d" % self.uid)
            self.assertEqual(obs.classify(read, JOBS[1]), "active")
            argv_log.unlink()
            self.assertIsNone(obs.read_launchctl(str(launch), "user", self.uid, 5))
            self.assertEqual(argv_log.read_text(), "print user/%d" % self.uid)
            argv_log.unlink()
            self.assertIsNone(obs.read_launchctl(str(launch), "system", self.uid, 5))
            self.assertFalse(argv_log.exists())

    def test_ambiguous_domain_is_not_an_observation(self):
        good = domain_text(self.uid, [self.idle, self.running])
        duplicate_disabled = domain_text(self.uid, [self.idle], {JOBS[0]: "disabled"})
        duplicate_disabled = duplicate_disabled.replace(
            '    "%s" => disabled\n' % JOBS[0],
            '    "%s" => disabled\n    "%s" => enabled\n' % (JOBS[0], JOBS[0]),
        )
        cases = [
            good.replace("0 -3 " + JOBS[0], "bad row"),
            good.replace("services = {", "services = {\n    0 -3 " + JOBS[0], 1),
            good[:-2],
            good.replace("user/%d" % self.uid, "user/999999", 1),
            duplicate_disabled,
            good.replace("  services = {", "  absent = {", 1),
            good + "trailing\n",
            good.replace(RAW, RAW + "\x00"),
        ]
        self.assertGreaterEqual(len(cases), 6)
        for text in cases:
            self.assertIsNone(obs.parse_domain(text, self.uid, "user"))


class TestLedger(unittest.TestCase):
    def assert_clean(self, label, text):
        self.assertNotIn(TOKEN, text, label)
        self.assertNotIn(RAW, text, label)

    def test_clock_and_first_pause_do_not_invent_history(self):
        with patch.object(obs, "now_iso", return_value="2026-11-16T04:45:00Z"):
            first = obs.fresh_record(MINI, JOBS[0], "paused", None)
            self.assertIsNone(first["paused_at"])
            self.assertEqual(first["transition"], 1)
            body = json.loads(first["pending"])
            self.assertIsNone(body["observation"]["paused_at"])
            self.assertNotIn("paused_reason", body["observation"])
            self.assertNotIn("until", body["observation"])
            self.assertNotIn("decision", body["observation"])
            previous = obs.fresh_record(MINI, JOBS[0], "active", None)
            self.assertEqual(obs.fresh_record(MINI, JOBS[0], "active", previous), "clock-not-advanced")
        with patch.object(obs, "now_iso", return_value="2026-11-16T04:44:00Z"):
            self.assertEqual(obs.fresh_record(MINI, JOBS[0], "active", previous), "clock-not-advanced")
        self.validate_with_server([body])

    def test_failed_save_keeps_exact_pending_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp)
            config = {**MINI, "domain": "user", "http_timeout": 1, "launchctl": "fake", "launch_timeout": 1, "sweep_timeout": 1, "sweep_once": "fake"}
            posts = []
            sweeps = []
            with open(os.devnull, "w") as devnull, \
                    patch.object(obs, "credential", return_value=("http://127.0.0.1:9", TOKEN)), \
                    patch.object(obs, "read_launchctl", return_value={"loaded": set(JOBS), "disabled": set()}), \
                    patch.object(obs, "save_ledger", return_value=False), \
                    patch.object(obs, "post_observation", side_effect=lambda *args: posts.append(args) or "applied"), \
                    patch.object(obs, "run_sweep", side_effect=lambda *args: sweeps.append(True) or "0"), \
                    contextlib.redirect_stderr(devnull):
                self.assertEqual(obs.run_locked(config, state), 1)
            self.assertEqual(posts, [])
            self.assertEqual(sweeps, [True])

            record = obs.fresh_record(MINI, JOBS[0], "active", None)
            jobs = {JOBS[0]: record}
            self.assertTrue(obs.save_ledger(MINI, state, jobs))
            original = record["pending"]
            with patch.object(obs, "post_observation", return_value="applied"), \
                    patch.object(obs, "save_ledger", return_value=False):
                self.assertEqual(
                    obs.deliver(jobs, JOBS[0], record, "http://127.0.0.1:9", TOKEN, config, None, state),
                    "state-unavailable",
                )
            self.assertEqual(obs.load_ledger(MINI, state)[JOBS[0]]["pending"], original)
            seen = []
            with patch.object(obs, "post_observation", side_effect=lambda endpoint, body, *rest: seen.append(body) or "replay"):
                self.assertEqual(
                    obs.deliver(obs.load_ledger(MINI, state), JOBS[0], obs.load_ledger(MINI, state)[JOBS[0]],
                                "http://127.0.0.1:9", TOKEN, config, None, state),
                    "replay",
                )
            self.assertEqual(seen, [original.encode()])
            self.assertIsNone(obs.load_ledger(MINI, state)[JOBS[0]]["pending"])

            halted = []
            for outcome in ("older", "conflict", "rejected", "redirect-denied", "unknown-response", "invalid-response", "lost-response"):
                record = obs.fresh_record(MINI, JOBS[0], "paused", None)
                jobs = {JOBS[0]: record}
                self.assertTrue(obs.save_ledger(MINI, state, jobs))
                with patch.object(obs, "post_observation", return_value=outcome):
                    self.assertEqual(
                        obs.deliver(jobs, JOBS[0], record, "http://127.0.0.1:9", TOKEN, config, None, state),
                        outcome,
                    )
                saved = obs.load_ledger(MINI, state)[JOBS[0]]
                self.assertEqual(saved["pending"], record["pending"])
                if outcome == "lost-response":
                    self.assertFalse(saved["halted"])
                    self.assertIsNone(saved["halt_class"])
                else:
                    self.assertTrue(saved["halted"])
                    self.assertEqual(saved["halt_class"], outcome)
                    halted.append(outcome)
            self.assertEqual(len(halted), 6)

    def test_restart_replay_lock_and_corruption(self):
        uid = os.getuid()
        accepted = []
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            state = root / "state"
            timeline = root / "timeline"
            fixture = root / "domain"
            launch = root / "launch"
            sweep = root / "sweep"
            secret = root / "secret"
            config_path = root / "config.json"
            fixture.write_text(domain_text(uid, [("0", "-3", JOBS[0]), ("283", "-", JOBS[1])]))
            launch.write_text(
                "#!%s\nfrom pathlib import Path\nimport sys\nsys.stdout.write(Path(%r).read_text())\n"
                % (sys.executable, str(fixture))
            )
            launch.chmod(0o700)
            sweep.write_text(
                "#!%s\nfrom pathlib import Path\np = Path(%r)\nwith p.open('a') as handle: handle.write('sweep\\n')\n"
                % (sys.executable, str(timeline))
            )
            sweep.chmod(0o700)
            calls = []
            status = {"first_fault": True, "conflict": False}

            class Handler(QuietHandler):
                def do_POST(self):
                    if self.path != "/api/ingest":
                        raise AssertionError("unexpected ingest path")
                    if self.headers.get("Authorization") != "Bearer " + TOKEN:
                        raise AssertionError("authorization was not the synthetic bearer")
                    raw = self.rfile.read(int(self.headers["Content-Length"]))
                    body = json.loads(raw)
                    job = body["observation"]["job_id"]
                    saved = json.loads((state / "ledger.json").read_text())["jobs"][job]["pending"].encode()
                    if saved != raw:
                        raise AssertionError("pending bytes were not durable before the POST")
                    calls.append(raw)
                    accepted.append(body)
                    with timeline.open("a") as handle:
                        handle.write("ingest:%s\n" % job)
                    if job == JOBS[0] and status["first_fault"]:
                        status["first_fault"] = False
                        code = 503
                        response = {"error": "temporary"}
                    elif job == JOBS[0] and status["conflict"]:
                        code = 409
                        response = {"error": "conflict"}
                    else:
                        code = 200
                        response = {
                            "ok": True,
                            "kind": "sweep.scheduler_job",
                            "outcome": "replay" if len(calls) == 3 else "applied",
                            "observation_id": str(len(calls)),
                            "received_at": "2026-11-16T04:45:00Z",
                        }
                    payload = json.dumps(response).encode()
                    self.send_response(code)
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)

            server = BoundServer(("127.0.0.1", 0), Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            outputs = []
            try:
                origin = "http://127.0.0.1:%d" % server.server_port
                secret.write_text("MC_URL=%s\nMC_TOKEN=%s\n" % (origin, TOKEN))
                secret.chmod(0o600)
                example = json.loads(EXAMPLE.read_text())
                config = {
                    **example,
                    "jobs": list(JOBS),
                    "enabled": True,
                    "target_origin": origin,
                    "secret_file": str(secret),
                    "state_dir": str(state),
                    "launchctl": str(launch),
                    "sweep_once": str(sweep),
                    "http_timeout_seconds": 5,
                    "launchctl_timeout_seconds": 5,
                    "sweep_timeout_seconds": 5,
                }
                config_path.write_text(json.dumps(config))

                def tick(code):
                    before = len(calls)
                    previous = timeline.read_text().splitlines() if timeline.exists() else []
                    proc = subprocess.run(
                        [sys.executable, str(OBSERVER), "--config", str(config_path)],
                        cwd=tmp,
                        env=isolated_env(),
                        capture_output=True,
                        text=True,
                        timeout=8,
                    )
                    outputs.append(proc.stdout + proc.stderr)
                    self.assertEqual(proc.returncode, code, proc.stderr)
                    current = timeline.read_text().splitlines() if timeline.exists() else []
                    new = current[len(previous):]
                    if new:
                        self.assertEqual(new[-1], "sweep", new)
                        self.assertEqual(new.count("sweep"), 1, new)
                    return [json.loads(item) for item in calls[before:]]

                first = tick(1)
                self.assertEqual([item["observation"]["job_id"] for item in first], list(JOBS))
                self.assertTrue(all(item["observation"]["state"] == "active" and item["observation"]["transition"] == 1 for item in first))
                on_disk = json.loads((state / "ledger.json").read_text())["jobs"]
                self.assertIsNotNone(on_disk[JOBS[0]]["pending"])
                self.assertIsNone(on_disk[JOBS[1]]["pending"])
                original = calls[0]

                fixture.write_text(domain_text(uid, [("0", "-3", JOBS[0]), ("283", "-", JOBS[1])], {JOBS[0]: "disabled", JOBS[1]: "disabled"}))
                second = tick(0)
                self.assertEqual(calls[2], original)
                self.assertEqual(second[0]["observation"]["state"], "active")
                self.assertEqual(second[0]["observation"]["transition"], 1)
                self.assertEqual(second[1]["observation"]["state"], "paused")
                self.assertEqual(second[1]["observation"]["transition"], 2)
                paused_at = second[1]["observation"]["paused_at"]

                third = tick(0)
                self.assertEqual(third[0]["observation"]["state"], "paused")
                self.assertEqual(third[0]["observation"]["transition"], 2)
                self.assertEqual(third[0]["observation"]["paused_at"], third[0]["observation"]["observed_at"])
                self.assertEqual(third[1]["observation"]["transition"], 2)
                self.assertEqual(third[1]["observation"]["paused_at"], paused_at)
                self.assertGreater(third[1]["observation"]["observed_at"], second[1]["observation"]["observed_at"])

                status["conflict"] = True
                fourth = tick(1)
                self.assertEqual(len(fourth), 2)
                disk = json.loads((state / "ledger.json").read_text())["jobs"]
                self.assertTrue(disk[JOBS[0]]["halted"])
                self.assertEqual(disk[JOBS[0]]["halt_class"], "conflict")
                self.assertIsNotNone(disk[JOBS[0]]["pending"])
                self.assertFalse(disk[JOBS[1]]["halted"])
                fifth = tick(1)
                self.assertEqual(len(fifth), 1)
                self.assertEqual(fifth[0]["observation"]["job_id"], JOBS[1])
                self.assertEqual(len(calls), 9)

                fixture.write_text("not a complete domain\n")
                self.assertEqual(tick(1), [])
                ledger = state / "ledger.json"
                saved = ledger.read_bytes()
                ledger.write_text("{bad")
                self.assertEqual(tick(1), [])
                self.assertEqual(ledger.read_text(), "{bad")
                ledger.unlink()
                self.assertEqual(tick(1), [])
                self.assertFalse(ledger.exists())
                self.assertTrue((state / "ledger.seal").exists())
                ledger.write_bytes(saved)

                lock = obs.acquire_lock(state / "observer.flock")
                self.assertIsInstance(lock, int)
                try:
                    before_calls = len(calls)
                    before_timeline = timeline.read_text()
                    blocked = subprocess.run(
                        [sys.executable, str(OBSERVER), "--config", str(config_path)],
                        cwd=tmp,
                        env=isolated_env(),
                        capture_output=True,
                        text=True,
                        timeout=3,
                    )
                    outputs.append(blocked.stdout + blocked.stderr)
                    self.assertEqual(blocked.returncode, 1)
                    self.assertIn("lock-busy", blocked.stderr)
                    self.assertEqual(len(calls), before_calls)
                    self.assertEqual(timeline.read_text(), before_timeline)
                finally:
                    os.close(lock)
                self.assertEqual(tick(1), [])

                disabled = {
                    **config,
                    "enabled": False,
                    "state_dir": str(root / "never-created"),
                    "secret_file": str(root / "missing-secret"),
                    "launchctl": str(root / "missing-launch"),
                    "sweep_once": str(root / "missing-sweep"),
                }
                config_path.write_text(json.dumps(disabled))
                before_calls = len(calls)
                inert = subprocess.run(
                    [sys.executable, str(OBSERVER), "--config", str(config_path)],
                    cwd=tmp,
                    env=isolated_env(),
                    capture_output=True,
                    text=True,
                    timeout=3,
                )
                outputs.append(inert.stdout + inert.stderr)
                self.assertEqual(inert.returncode, 0, inert.stderr)
                self.assertIn("disabled", inert.stderr)
                self.assertFalse((root / "never-created").exists())
                self.assertFalse((root / "missing-secret").exists())
                self.assertEqual(len(calls), before_calls)

                for text in outputs:
                    self.assert_clean("output", text)
                for path in state.iterdir():
                    if path.is_file():
                        self.assert_clean(path.name, path.read_text(errors="replace"))
                for body in accepted:
                    observation = body["observation"]
                    self.assertEqual(observation["source"], "mini-launchd")
                    self.assertEqual(observation["stale_after_minutes"], 30)
                    self.assertIn(observation["job_id"], JOBS)
                    self.assertLessEqual(
                        set(observation),
                        {"source", "job_id", "state", "transition", "observed_at", "stale_after_minutes", "paused_at"},
                    )
                    self.assert_clean("observation", json.dumps(body))
            finally:
                server.shutdown()
                server.server_close()
                thread.join(2)
        self.assertEqual(len(accepted), 9)
        self.validate_with_server(accepted)

    def validate_with_server(self, bodies, source=None):
        with tempfile.TemporaryDirectory() as tmp:
            paths = []
            for index, body in enumerate(bodies):
                path = pathlib.Path(tmp) / ("%d.json" % index)
                path.write_text(json.dumps(body))
                paths.append(str(path))
            bad = pathlib.Path(tmp) / "bad.json"
            bad.write_text(json.dumps({"observation": {"job_id": "not a job"}}))
            env = isolated_env()
            flags = [] if source is None else ["--source", source]
            proc = subprocess.run(
                [str(TSX), str(CHECKER), *flags, *paths],
                cwd=str(ROOT),
                env=env,
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(proc.stdout.strip(), str(len(paths)))
            self.assertNotIn(TOKEN, proc.stdout + proc.stderr)
            rejected = subprocess.run(
                [str(TSX), str(CHECKER), str(bad)],
                cwd=str(ROOT),
                env=env,
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(rejected.returncode, 1, rejected.stdout)
            self.assertIn("rejected", rejected.stderr)


class TestHostIdentity(unittest.TestCase):
    """agent_id, source and jobs come from the config (#79, MacBook host)."""

    def tick(self, config, state, loaded=None):
        posts = []
        sweeps = []
        domain = {"loaded": set(config["jobs"]) if loaded is None else loaded, "disabled": set()}
        err = []
        self.launch_calls = []

        def launch(path, name, uid, timeout):
            self.launch_calls.append(name)
            return domain

        def post(endpoint, body, *rest):
            posts.append(json.loads(body))
            return "applied"

        class Capture:
            def write(self, text):
                err.append(text)

            def flush(self):
                pass

        with patch.object(obs, "credential", return_value=("http://127.0.0.1:9", TOKEN)), \
                patch.object(obs, "read_launchctl", side_effect=launch), \
                patch.object(obs, "post_observation", side_effect=post), \
                patch.object(obs, "run_sweep", side_effect=lambda *args: sweeps.append(True) or "0"), \
                contextlib.redirect_stderr(Capture()):
            code = obs.run_locked(config, state)
        self.assertEqual(sweeps, [True])
        return code, posts, "".join(err)

    def runtime(self, identity):
        return {"domain": "user", **identity, "http_timeout": 1, "launchctl": "fake", "launch_timeout": 1, "sweep_timeout": 1, "sweep_once": "fake"}

    def test_custom_host_posts_its_own_identity(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp)
            config = {**self.runtime(MACBOOK), "domain": "gui"}
            code, posts, err = self.tick(config, state, loaded={MACBOOK_JOBS[0], MACBOOK_JOBS[2]})
            self.assertEqual(code, 0, err)
            self.assertEqual(self.launch_calls, ["gui"])
            self.assertEqual([p["observation"]["job_id"] for p in posts], list(MACBOOK_JOBS))
            for body in posts:
                self.assertEqual(body["agent_id"], "macbook-observer")
                self.assertEqual(body["kind"], "sweep.scheduler_job")
                self.assertEqual(body["observation"]["source"], "macbook-launchd")
                self.assertEqual(body["observation"]["stale_after_minutes"], 30)
            self.assertEqual([p["observation"]["state"] for p in posts], ["active", "paused", "active"])
            ledger = json.loads((state / "ledger.json").read_text())
            self.assertEqual(ledger["version"], 2)
            self.assertEqual(ledger["agent_id"], "macbook-observer")
            self.assertEqual(ledger["source"], "macbook-launchd")
            self.assertEqual(sorted(ledger["jobs"]), sorted(MACBOOK_JOBS))
            summary = (state / "summaries.log").read_text()
            self.assertIn("source=macbook-launchd", summary)
            for job in MACBOOK_JOBS:
                self.assertIn(job + "=", summary)
            self.assertNotIn("mini", summary + json.dumps(posts) + json.dumps(ledger))
            self.assertNotIn(TOKEN, summary + err)
            again, posts2, _ = self.tick(config, state, loaded={MACBOOK_JOBS[0], MACBOOK_JOBS[2]})
            self.assertEqual(again, 0)
            self.assertEqual([p["observation"]["transition"] for p in posts2], [1, 1, 1])
        TestLedger.validate_with_server(self, posts, source="macbook-launchd")

    def test_ledger_from_another_identity_is_not_reused(self):
        cases = [
            ("other source and agent", MINI, MACBOOK),
            ("other source only", MINI, {**MINI, "source": "macbook-launchd"}),
            ("other agent only", MINI, {**MINI, "agent_id": "macbook-observer"}),
            ("back to the Mini", MACBOOK, MINI),
        ]
        for label, writer, reader in cases:
            with self.subTest(label), tempfile.TemporaryDirectory() as tmp:
                state = pathlib.Path(tmp)
                written = self.runtime(writer)
                record = obs.fresh_record(written, writer["jobs"][0], "active", None)
                self.assertTrue(obs.save_ledger(written, state, {writer["jobs"][0]: record}))
                before = (state / "ledger.json").read_bytes()
                self.assertEqual(obs.load_ledger(self.runtime(reader), state), "ledger-mismatch")
                code, posts, err = self.tick(self.runtime(reader), state)
                self.assertEqual(code, 1)
                self.assertEqual(posts, [])
                self.assertIn("ledger=ledger-mismatch", err)
                self.assertEqual((state / "ledger.json").read_bytes(), before)
                self.assertEqual(obs.load_ledger(written, state)[writer["jobs"][0]]["pending"], record["pending"])

    def test_version_one_ledger_stays_valid_for_the_mini_only(self):
        legacy_jobs = ("com.missioncontrol.progress-collector", "com.peripety.neuro-independent-review")
        mini_legacy = {**MINI, "jobs": legacy_jobs}
        default = {**MINI, "jobs": ("com.peripety.neuro-independent-review",)}
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp)
            with patch.object(obs, "now_iso", return_value="2026-11-16T04:45:00Z"):
                records = {job: dict(obs.fresh_record(mini_legacy, job, "active", None), pending=None) for job in legacy_jobs}
            records[legacy_jobs[0]]["transition"] = 4
            (state / "ledger.json").write_text(json.dumps({"version": 1, "jobs": records}))
            (state / "ledger.seal").write_text("1\n")
            self.assertEqual(obs.load_ledger(self.runtime(MACBOOK), state), "ledger-mismatch")
            self.assertEqual(set(obs.load_ledger(self.runtime(default), state)), set(legacy_jobs))
            code, posts, err = self.tick(self.runtime(default), state)
            self.assertEqual(code, 0, err)
            self.assertEqual([p["observation"]["job_id"] for p in posts], [legacy_jobs[1]])
            self.assertEqual(posts[0]["observation"]["source"], "mini-launchd")
            self.assertIn("%s=retained:t4" % legacy_jobs[0], err)
            upgraded = json.loads((state / "ledger.json").read_text())
            self.assertEqual((upgraded["version"], upgraded["agent_id"], upgraded["source"]), (2, "mini-observer", "mini-launchd"))
            self.assertEqual(upgraded["jobs"][legacy_jobs[0]], records[legacy_jobs[0]])
            self.assertEqual(obs.load_ledger(self.runtime(MACBOOK), state), "ledger-mismatch")

    def test_stamped_ledger_shape_is_strict(self):
        config = self.runtime(MACBOOK)
        bad = [
            {"version": 2, "jobs": {}},
            {"version": 2, "agent_id": "macbook-observer", "jobs": {}},
            {"version": 2, "agent_id": "Bad Agent", "source": "macbook-launchd", "jobs": {}},
            {"version": 2, "agent_id": "macbook-observer", "source": "macbook-launchd", "jobs": {}, "extra": 1},
            {"version": 3, "agent_id": "macbook-observer", "source": "macbook-launchd", "jobs": {}},
            {"version": 1, "agent_id": "macbook-observer", "source": "macbook-launchd", "jobs": {}},
            {"version": True, "jobs": {}},
            {"version": 2, "agent_id": "macbook-observer", "source": "macbook-launchd", "jobs": {"Bad Job": {}}},
        ]
        for data in bad:
            with self.subTest(json.dumps(data)), tempfile.TemporaryDirectory() as tmp:
                state = pathlib.Path(tmp)
                (state / "ledger.json").write_text(json.dumps(data))
                self.assertEqual(obs.load_ledger(config, state), "ledger-corrupt")
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp)
            record = obs.fresh_record(config, MACBOOK_JOBS[0], "active", None)
            forged = dict(record, pending=record["pending"].replace("macbook-launchd", "mini-launchd"))
            (state / "ledger.json").write_text(json.dumps(
                {"version": 2, "agent_id": "macbook-observer", "source": "macbook-launchd", "jobs": {MACBOOK_JOBS[0]: forged}}))
            self.assertEqual(obs.load_ledger(config, state), "ledger-corrupt")


class TestTickBounds(unittest.TestCase):
    """Ledger capacity, the summary tail, and the per-tick time budget."""

    runtime = TestHostIdentity.runtime
    tick = TestHostIdentity.tick

    def retained_ledger(self, config, count):
        jobs = {}
        for index in range(count):
            label = "com.peripety.old-%02d" % index
            # observed_at runs backwards with the index: old-63 is the oldest.
            stamp = "2026-10-%02dT00:00:%02dZ" % (1 + (count - index) // 60, (count - index) % 60)
            with patch.object(obs, "now_iso", return_value=stamp):
                jobs[label] = dict(obs.fresh_record(config, label, "active", None), pending=None)
        return jobs

    def test_full_ledger_prunes_the_oldest_retained_records(self):
        config = self.runtime(MACBOOK)
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp)
            jobs = self.retained_ledger(config, obs.MAX_LEDGER_JOBS)
            self.assertTrue(obs.save_ledger(config, state, jobs))
            code, posts, err = self.tick(config, state)
            self.assertEqual(code, 0, err)
            self.assertEqual([p["observation"]["job_id"] for p in posts], list(MACBOOK_JOBS))
            loaded = obs.load_ledger(config, state)
            self.assertIsInstance(loaded, dict)
            self.assertEqual(len(loaded), obs.MAX_LEDGER_JOBS)
            for job in MACBOOK_JOBS:
                self.assertIn(job, loaded)
            gone = {"com.peripety.old-61", "com.peripety.old-62", "com.peripety.old-63"}
            self.assertFalse(gone & set(loaded))
            for job in gone:
                self.assertIn(job + "=pruned:t1", err)
            self.assertIn("com.peripety.old-00", loaded)

    def test_save_never_writes_a_ledger_the_loader_rejects(self):
        config = self.runtime(MACBOOK)
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp)
            jobs = self.retained_ledger(config, obs.MAX_LEDGER_JOBS)
            self.assertTrue(obs.save_ledger(config, state, jobs))
            before = (state / "ledger.json").read_bytes()
            extra = dict(jobs)
            extra["com.peripety.one-too-many"] = dict(jobs["com.peripety.old-00"])
            self.assertFalse(obs.save_ledger(config, state, extra))
            big = {job: dict(record, pending="x" * 8000) for job, record in list(jobs.items())[:40]}
            self.assertFalse(obs.save_ledger(config, state, big))
            self.assertEqual((state / "ledger.json").read_bytes(), before)
            self.assertIsInstance(obs.load_ledger(config, state), dict)

    def test_summary_keeps_every_job_and_always_the_tail(self):
        labels = ["com.peripety." + ("j%02d" % i) * 16 for i in range(20)]
        self.assertTrue(all(len(label) <= 64 for label in labels))
        entries = ["source=" + "s" * 64] + ["%s=active:applied:t%d" % (label, 10 ** 9) for label in labels]
        full = obs.summary_line(entries, "0", 0)
        self.assertLessEqual(len(full), obs.MAX_SUMMARY_LINE)
        for entry in entries:
            self.assertIn(entry, full)
        self.assertTrue(full.endswith(" faults=0 sweep=0"))
        flood = entries + ["%s=retained:t%d" % (label + "-r%d" % i, i) for i in range(200) for label in labels[:1]]
        cut = obs.summary_line(flood, "timeout", 3)
        self.assertLessEqual(len(cut), obs.MAX_SUMMARY_LINE)
        self.assertTrue(cut.endswith(" faults=3 sweep=timeout"), cut[-80:])
        self.assertRegex(cut, r" omitted=\d+ faults=3")
        self.assertIn(entries[1], cut)

    def test_one_budget_covers_every_post_in_a_tick(self):
        plist = plistlib.loads(PLIST.read_bytes())
        self.assertEqual(plist["StartInterval"], obs.START_INTERVAL)
        self.assertLess(obs.TICK_POST_BUDGET + obs.SWEEP_TIMEOUT_MAX, obs.START_INTERVAL)
        jobs = tuple("com.peripety.slow-%02d" % i for i in range(20))
        config = {**self.runtime({**MACBOOK, "jobs": jobs}), "http_timeout": obs.HTTP_TIMEOUT_MAX}
        clock = {"now": 1000.0}
        timeouts = []

        def slow_post(endpoint, body, token, timeout, opener):
            timeouts.append((clock["now"], timeout))
            clock["now"] += min(timeout, 13)
            return "applied"

        err = []

        class Capture:
            def write(self, text):
                err.append(text)

            def flush(self):
                pass

        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp)
            with patch.object(obs, "tick_clock", side_effect=lambda: clock["now"]), \
                    patch.object(obs, "credential", return_value=("http://127.0.0.1:9", TOKEN)), \
                    patch.object(obs, "read_launchctl", return_value={"loaded": set(jobs), "disabled": set()}), \
                    patch.object(obs, "post_observation", side_effect=slow_post), \
                    patch.object(obs, "run_sweep", return_value="0"), \
                    contextlib.redirect_stderr(Capture()):
                code = obs.run_locked(config, state)
            text = "".join(err)
            self.assertEqual(code, 1, text)
            self.assertLessEqual(clock["now"] - 1000.0, obs.TICK_POST_BUDGET)
            for started, timeout in timeouts:
                self.assertEqual(timeout, min(obs.HTTP_TIMEOUT_MAX, 1000.0 + obs.TICK_POST_BUDGET - started))
            posted = len(timeouts)
            self.assertLess(posted, len(jobs))
            deferred = [job for job in jobs if job + "=deferred" in text]
            self.assertEqual(deferred, list(jobs[posted:]))
            self.assertIn("faults=%d sweep=0" % len(deferred), text)
            ledger = obs.load_ledger(config, state)
            self.assertEqual(set(ledger), set(jobs[:posted]))

        def slow_launch(path, name, uid, timeout):
            clock["now"] += obs.TICK_POST_BUDGET
            return {"loaded": set(jobs), "disabled": set()}

        timeouts.clear()
        err.clear()
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp)
            with patch.object(obs, "tick_clock", side_effect=lambda: clock["now"]), \
                    patch.object(obs, "credential", return_value=("http://127.0.0.1:9", TOKEN)), \
                    patch.object(obs, "read_launchctl", side_effect=slow_launch), \
                    patch.object(obs, "post_observation", side_effect=slow_post), \
                    patch.object(obs, "run_sweep", return_value="0"), \
                    contextlib.redirect_stderr(Capture()):
                self.assertEqual(obs.run_locked(config, state), 1)
            self.assertEqual(timeouts, [])
            self.assertIn("faults=%d sweep=0" % len(jobs), "".join(err))
            self.assertFalse((state / "ledger.json").exists())

        # Stored pending bodies (replays) share the same budget.
        timeouts.clear()
        err.clear()
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp)
            pending = {job: obs.fresh_record(config, job, "active", None) for job in jobs}
            self.assertTrue(obs.save_ledger(config, state, pending))
            start = clock["now"]
            with patch.object(obs, "tick_clock", side_effect=lambda: clock["now"]), \
                    patch.object(obs, "credential", return_value=("http://127.0.0.1:9", TOKEN)), \
                    patch.object(obs, "read_launchctl", side_effect=AssertionError("no fresh read")), \
                    patch.object(obs, "post_observation", side_effect=slow_post), \
                    patch.object(obs, "run_sweep", return_value="0"), \
                    contextlib.redirect_stderr(Capture()):
                self.assertEqual(obs.run_locked(config, state), 1)
            self.assertLessEqual(clock["now"] - start, obs.TICK_POST_BUDGET)
            self.assertLess(len(timeouts), len(jobs))
            for started, timeout in timeouts:
                self.assertEqual(timeout, min(obs.HTTP_TIMEOUT_MAX, start + obs.TICK_POST_BUDGET - started))
            left = obs.load_ledger(config, state)
            for job in jobs[len(timeouts):]:
                self.assertIn(job + "=deferred", "".join(err))
                self.assertEqual(left[job]["pending"], pending[job]["pending"])

    def test_checker_accepts_any_ident_job_and_a_placed_source(self):
        config = self.runtime({**MACBOOK, "jobs": ("org.example.job",)})
        body = json.loads(obs.fresh_record(config, "org.example.job", "active", None)["pending"])
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "a.json"
            path.write_text(json.dumps(body))

            def check(*args):
                return subprocess.run([str(TSX), str(CHECKER), *args], cwd=str(ROOT), env=isolated_env(),
                                      capture_output=True, text=True, timeout=60)

            self.assertEqual(check(str(path), "--source", "macbook-launchd").returncode, 0)
            self.assertEqual(check("--source", "macbook-launchd", str(path)).returncode, 0)
            self.assertEqual(check(str(path)).returncode, 1)
            self.assertEqual(check(str(path), "--source", "other-launchd").returncode, 1)
            for bad in (["--source", "Bad Source", str(path)], [str(path), "--source"],
                        ["--source", "macbook-launchd", "--source", "macbook-launchd", str(path)],
                        ["--sauce", "x", str(path)], ["--source", "macbook-launchd"]):
                self.assertEqual(check(*bad).returncode, 2, bad)


class TestTransport(unittest.TestCase):
    def test_deadlines_cover_headers_and_later_reads(self):
        class SlowBody(QuietHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                body = json.dumps({
                    "ok": True, "kind": "sweep.scheduler_job", "outcome": "applied",
                    "observation_id": "1", "received_at": "2026-11-16T12:00:00Z",
                }).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    for start in range(0, len(body), 30):
                        time.sleep(0.4)
                        self.wfile.write(body[start:start + 30])
                        self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass

        class SlowHeaders(QuietHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                try:
                    self.wfile.write(b"HTTP/1.1 200 OK\r\n")
                    self.wfile.flush()
                    for number in range(8):
                        time.sleep(0.3)
                        self.wfile.write(("X-Test-%d: x\r\n" % number).encode())
                        self.wfile.flush()
                    self.wfile.write(b"Content-Length: 2\r\n\r\n{}")
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass

        class LaterRead(QuietHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                try:
                    for piece in (b"{", b"}"):
                        time.sleep(0.8)
                        self.wfile.write(piece)
                        self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass

        for handler in (SlowBody, SlowHeaders, LaterRead):
            with serve(handler) as server:
                endpoint = "http://127.0.0.1:%d/api/ingest" % server.server_port
                started = time.monotonic()
                outcome = call_within(
                    3,
                    lambda: obs.post_observation(endpoint, b"{}", TOKEN, 1, obs.request_opener()),
                )
                elapsed = time.monotonic() - started
            self.assertEqual(outcome, "lost-response")
            self.assertGreater(elapsed, 0.75)
            self.assertLess(elapsed, DEADLINE)

    def test_complete_frames_apply_and_short_frames_do_not(self):
        good = receipt()

        class Length(QuietHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.send_response(200)
                self.send_header("Content-Length", str(len(good)))
                self.end_headers()
                self.wfile.write(good)

        class Close(QuietHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.wfile.write(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n" + good)
                self.wfile.flush()
                self.close_connection = True

        class Short(QuietHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                declared = len(good) + 32
                self.wfile.write(
                    (b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\nConnection: close\r\n\r\n" % declared) + good
                )
                self.wfile.flush()
                try:
                    self.connection.shutdown(socket.SHUT_WR)
                except OSError:
                    pass

        class Partial(QuietHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.wfile.write(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{")
                self.wfile.flush()
                self.close_connection = True

        class Oversize(QuietHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                body = b"x" * (obs.MAX_RESPONSE_BYTES + 1)
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    pass

        def post(handler, timeout):
            with serve(handler) as server:
                endpoint = "http://127.0.0.1:%d/api/ingest" % server.server_port
                started = time.monotonic()
                outcome = call_within(
                    timeout + 1,
                    lambda: obs.post_observation(endpoint, b"{}", TOKEN, timeout, obs.request_opener()),
                )
                return outcome, time.monotonic() - started

        for handler in (Length, Close):
            outcome, elapsed = post(handler, 2)
            self.assertEqual(outcome, "applied", handler.__name__)
            self.assertLess(elapsed, 1.0, handler.__name__)

        outcome, elapsed = post(Short, 2)
        self.assertEqual(outcome, "lost-response")
        self.assertLess(elapsed, 1.0)

        outcome, elapsed = post(Partial, 2)
        self.assertEqual(outcome, "unknown-response")
        self.assertLess(elapsed, 1.0)

        outcome, elapsed = post(Oversize, 3)
        self.assertEqual(outcome, "invalid-response")
        self.assertLess(elapsed, 2.0)

    def test_capture_caps_output_and_kills_its_own_group(self):
        started = time.monotonic()
        kind, out, err, _code = obs.capture_process(
            [sys.executable, "-c", "import os\nwhile True:\n os.write(1, b'x'*16384); os.write(2, b'y'*16384)\n"],
            3,
            32768,
            obs.child_env(),
        )
        self.assertEqual(kind, "oversize")
        self.assertEqual(len(out) + len(err), 32768)
        self.assertLess(time.monotonic() - started, 1)

        kind, out, _err, code = obs.capture_process(
            [sys.executable, "-c", "print('ok')"],
            3,
            32768,
            obs.child_env(),
        )
        self.assertEqual((kind, code, out), ("exited", 0, b"ok\n"))

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            pidfile = root / "child.pid"
            marker = root / "acted"
            child = root / "child.py"
            parent = root / "parent.py"
            child.write_text(
                "import os, pathlib, time\n"
                "pathlib.Path(%r).write_text(str(os.getpid()))\n"
                "time.sleep(1.15)\n"
                "pathlib.Path(%r).write_text('acted')\n"
                "time.sleep(30)\n" % (str(pidfile), str(marker))
            )
            parent.write_text("import subprocess, sys\nsubprocess.Popen([sys.executable, %r])\n" % str(child))
            started = time.monotonic()
            kind, _out, _err, code = obs.capture_process([sys.executable, str(parent)], 1, 32768, obs.child_env())
            elapsed = time.monotonic() - started
            pid = int(pidfile.read_text()) if pidfile.exists() else None
            try:
                self.assertEqual(kind, "timeout")
                self.assertIsNotNone(pid)
                self.assertGreater(elapsed, 0.75)
                self.assertLess(elapsed, DEADLINE)
                while time.monotonic() < started + 1.55:
                    time.sleep(0.02)
                self.assertFalse(marker.exists(), "descendant acted after capture returned")
                self.assertTrue(wait_stopped(pid), "descendant still running")
            finally:
                reap(pid)

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            pidfile = root / "grand.pid"
            marker = root / "acted"
            script = root / "slow.py"
            script.write_text(
                "#!%s\nimport os, pathlib, subprocess, sys, time\n"
                "subprocess.Popen([sys.executable, '-c', %r])\n"
                "time.sleep(30)\n" % (
                    sys.executable,
                    "import os, pathlib, time\n"
                    "pathlib.Path(%r).write_text(str(os.getpid()))\n"
                    "time.sleep(1.15)\n"
                    "pathlib.Path(%r).write_text('acted')\n"
                    "time.sleep(30)\n" % (str(pidfile), str(marker)),
                )
            )
            script.chmod(0o700)
            started = time.monotonic()
            outcome = obs.run_sweep({"sweep_once": str(script), "sweep_timeout": 1}, "http://127.0.0.1:9", TOKEN)
            elapsed = time.monotonic() - started
            deadline = time.monotonic() + 1
            while not pidfile.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            pid = int(pidfile.read_text()) if pidfile.exists() else None
            try:
                self.assertEqual(outcome, "timeout")
                self.assertIsNotNone(pid)
                self.assertGreater(elapsed, 0.75)
                self.assertLess(elapsed, DEADLINE)
                while time.monotonic() < started + 1.55:
                    time.sleep(0.02)
                self.assertFalse(marker.exists(), "descendant acted after capture returned")
                self.assertTrue(wait_stopped(pid), "descendant still running")
                self.assertNotIn(TOKEN, outcome)
            finally:
                reap(pid)

    def test_pipe_eof_waits_for_the_leader(self):
        kind, out, _err, code = obs.capture_process(
            [sys.executable, "-c", "print('ok')"],
            1,
            32768,
            obs.child_env(),
        )
        self.assertEqual((kind, code, out), ("exited", 0, b"ok\n"))

        # dup2 drops the capture pipes (EOF) and leaves the child a live stdout,
        # so the interpreter can still exit 0 after the pipes are closed.
        close_pipes = (
            "import os, time\n"
            "null = os.open('/dev/null', os.O_WRONLY)\n"
            "os.dup2(null, 1)\n"
            "os.dup2(null, 2)\n"
            "os.close(null)\n"
        )
        started = time.monotonic()
        kind, _out, _err, code = obs.capture_process(
            [sys.executable, "-c", close_pipes + "time.sleep(0.05)\nraise SystemExit(0)\n"],
            1,
            32768,
            obs.child_env(),
        )
        elapsed = time.monotonic() - started
        self.assertEqual((kind, code), ("exited", 0))
        self.assertGreater(elapsed, 0.04)
        self.assertLess(elapsed, 0.6)

        started = time.monotonic()
        kind, _out, _err, code = obs.capture_process(
            [sys.executable, "-c", close_pipes + "time.sleep(5)\n"],
            0.3,
            32768,
            obs.child_env(),
        )
        elapsed = time.monotonic() - started
        self.assertEqual(kind, "timeout")
        self.assertEqual(code, -9)
        self.assertGreater(elapsed, 0.2)
        self.assertLess(elapsed, 0.8)

    def test_sweep_bounds_body_blocks_redirects_and_hides_the_token(self):
        received = []

        class Target(QuietHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                received.append(self.headers.get("Authorization"))
                body = b'{"checks":[],"retention":{"state":"ok"}}'
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        class Redirect(QuietHandler):
            target_port = 0

            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.send_response(302)
                self.send_header("Location", "http://127.0.0.1:%d/elsewhere" % self.target_port)
                self.send_header("Content-Length", "0")
                self.end_headers()

        with tempfile.TemporaryDirectory() as tmp, serve(Target) as target:
            home = pathlib.Path(tmp)
            (home / ".curlrc").write_text("location\nlocation-trusted\n")
            Redirect.target_port = target.server_port
            base = obs.child_env()

            def hostile(extra=None):
                env = dict(base)
                env.update({"HOME": tmp, "TMPDIR": tmp, "http_proxy": "http://127.0.0.1:9", "https_proxy": "http://127.0.0.1:9"})
                if extra:
                    env.update(extra)
                return env

            with serve(Redirect) as origin, patch.object(obs, "child_env", hostile):
                outcome = obs.run_sweep(
                    {"sweep_once": str(SWEEP), "sweep_timeout": 5},
                    "http://127.0.0.1:%d" % origin.server_port,
                    TOKEN,
                )
            self.assertEqual(received, [])
            self.assertEqual(outcome, "failed")

            self.assertEqual(
                obs.run_sweep({"sweep_once": str(home / "missing"), "sweep_timeout": 1}, "http://127.0.0.1:9", TOKEN),
                "missing",
            )
            noop = home / "noop.sh"
            noop.write_text("#!/bin/sh\nexit 0\n")
            noop.chmod(0o700)
            seen = []
            original = obs.capture_process

            def capture(argv, timeout, limit, env):
                seen.append((argv, env))
                return original(argv, timeout, limit, env)

            with patch.object(obs, "capture_process", capture):
                quiet = obs.run_sweep({"sweep_once": str(noop), "sweep_timeout": 1}, "http://127.0.0.1:9", TOKEN)
            self.assertEqual(quiet, "0")
            self.assertEqual(len(seen), 1)
            argv, env = seen[0]
            self.assertEqual(env.get("MC_TOKEN"), TOKEN)
            self.assertTrue(all(TOKEN not in arg for arg in argv))

        with serve(Target) as target:
            captured = {}
            original = obs.capture_process

            def capture(argv, timeout, limit, env):
                result = original(argv, timeout, limit, env)
                captured["result"] = result
                return result

            with patch.object(obs, "capture_process", capture):
                outcome = obs.run_sweep(
                    {"sweep_once": str(SWEEP), "sweep_timeout": 5},
                    "http://127.0.0.1:%d" % target.server_port,
                    TOKEN,
                )
            kind, _out, err, code = captured.get("result", (None, b"", b"", None))
            detail = "kind=%s code=%s stderr=%s" % (kind, code, sanitize_process_text(err))
            self.assertNotIn(TOKEN, detail)
            self.assertEqual(outcome, "0", detail)
            self.assertEqual(len(received), 1)
            self.assertNotIn(TOKEN, outcome)

        class Large(QuietHandler):
            framing = "close"

            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.send_response(200)
                self.send_header("Connection", "close")
                if self.framing == "length":
                    body = b'{"checks":[],"retention":{"state":"ok"},"padding":"%s"}' % (b"x" * (2 * 1024 * 1024))
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    try:
                        self.wfile.write(body)
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                    return
                if self.framing == "chunked":
                    self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                try:
                    for _ in range(128):
                        chunk = b"x" * 8192
                        if self.framing == "chunked":
                            self.wfile.write(b"2000\r\n" + chunk + b"\r\n")
                        else:
                            self.wfile.write(chunk)
                        self.wfile.flush()
                    if self.framing == "chunked":
                        self.wfile.write(b"0\r\n\r\n")
                except (BrokenPipeError, ConnectionResetError):
                    pass

        for framing in ("length", "close", "chunked"):
            handler = type("Handler", (Large,), {"framing": framing})
            with tempfile.TemporaryDirectory() as tmp, serve(handler) as server:
                root = pathlib.Path(tmp)
                bindir = root / "bin"
                bindir.mkdir()
                mark = root / "size"
                jq_mark = root / "jq"
                shim = bindir / "python3"
                shim.write_text(
                    "#!%s\nimport pathlib, subprocess, sys\n"
                    "proc = subprocess.run([%r, *sys.argv[1:]])\n"
                    "pathlib.Path(%r).write_text(str(pathlib.Path(sys.argv[4]).stat().st_size))\n"
                    "raise SystemExit(proc.returncode)\n" % (sys.executable, sys.executable, str(mark))
                )
                shim.chmod(0o700)
                jq = bindir / "jq"
                jq.write_text("#!%s\nimport pathlib\npathlib.Path(%r).write_text('called')\nraise SystemExit(99)\n" % (sys.executable, str(jq_mark)))
                jq.chmod(0o700)
                base = obs.child_env()

                def env(extra=None):
                    merged = dict(base)
                    merged["TMPDIR"] = tmp
                    merged["PATH"] = str(bindir) + os.pathsep + base.get("PATH", "")
                    if extra:
                        merged.update(extra)
                    return merged

                with patch.object(obs, "child_env", env):
                    started = time.monotonic()
                    outcome = obs.run_sweep(
                        {"sweep_once": str(SWEEP), "sweep_timeout": 5},
                        "http://127.0.0.1:%d" % server.server_port,
                        TOKEN,
                    )
                    elapsed = time.monotonic() - started
                size = int(mark.read_text())
                self.assertEqual(outcome, "failed", framing)
                self.assertGreater(size, obs.MAX_SWEEP_CAPTURE - 8192, framing)
                self.assertLessEqual(size, obs.MAX_SWEEP_CAPTURE, framing)
                self.assertFalse(jq_mark.exists(), framing)
                self.assertLess(elapsed, 5, framing)


if __name__ == "__main__":
    unittest.main()

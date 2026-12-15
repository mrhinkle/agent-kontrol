#!/usr/bin/env python3
"""Prepare one completed scheduler run for AgentKontrol. Dry run unless --publish."""
import argparse
import datetime as dt
import http.client
import json
import os
import re
import sys
import time
from urllib.parse import urlsplit


class Parser(argparse.ArgumentParser):
    def error(self, message):
        # argparse normally repeats rejected arguments in logs.
        self.exit(2, "Invalid arguments. See --help.\n")


def instant(text):
    if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)", text):
        raise ValueError
    # Python 3.9 and 3.10 fromisoformat accept only three or six fractional digits.
    fmt = "%Y-%m-%dT%H:%M:%S" + (".%f" if "." in text else "") + "Z"
    return dt.datetime.strptime(text.replace("+00:00", "Z"), fmt).replace(tzinfo=dt.timezone.utc)


def slug(text):
    if len(text) > 64 or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", text):
        raise ValueError
    return text


def payload(args):
    for label in (args.agent_id, args.project, args.routine, args.model):
        if label and re.search(r"(?:^|[-_/])(?:sk|pk|gh[opusr]|github_pat|akc|secret|password|api.?key|bearer)[-_][\w-]{12,}", label, re.I):
            raise ValueError
    if not re.fullmatch(r"[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}", args.run_id):
        raise ValueError
    elapsed = args.ended_at - args.started_at
    if args.started_at.year < 1970 or not dt.timedelta() <= elapsed <= dt.timedelta(days=7):
        raise ValueError

    counts = {"input_tokens": args.input_tokens, "output_tokens": args.output_tokens}
    usage = []
    if args.model is not None or any(n is not None for n in counts.values()):
        if any(n is None or not 0 <= n <= 1_000_000_000 for n in counts.values()):
            raise ValueError
        model = args.model if args.model is not None else "unknown"
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._/+:\-]{0,119}", model):
            raise ValueError
        usage.append({"model": model, **counts})

    row = {
        "agent_id": args.agent_id,
        "session_id": f"run:{args.agent_id}:{args.run_id}",
        "kind": "run_complete",
        "status": "done" if args.outcome == "completed" else "failed",
        "detail": {
            "schema": "mc.run.v2", "role": args.role, "run_id": args.run_id,
            "started_at": args.started_at.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "ended_at": args.ended_at.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "duration_ms": elapsed // dt.timedelta(milliseconds=1),
            "outcome": args.outcome,
            "error_class": args.outcome if args.outcome in ("timeout", "unavailable") else None,
            "usage_scope": "run" if usage else "unavailable",
            "usage_complete": bool(usage), "model_usage": usage,
        },
    }
    if args.project:
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/[a-zA-Z0-9._-]{1,100}", args.project):
            raise ValueError
        if args.project.split("/")[1] in (".", ".."):
            raise ValueError
        row["project"] = args.project
    if args.platform:
        row["platform"] = args.platform
    if args.routine:
        row["summary"] = args.routine
    return row


def publish(body, config):
    origin = config.get("MC_URL", "")
    token = config.get("MC_TOKEN", "")
    if not re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]{1,5})?/?", origin):
        raise ValueError
    target = urlsplit(origin)
    if target.port == 0 or not re.fullmatch(r"[!-~]{1,16384}", token):
        raise ValueError

    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
    for attempt in range(3):
        # A direct HTTPSConnection follows neither redirects nor environment proxies.
        conn = http.client.HTTPSConnection(target.hostname, target.port, timeout=8)
        try:
            conn.request("POST", "/api/ingest", body=body, headers=headers)
            response = conn.getresponse()
            if response.status == 200:
                raw = response.read(4097)
                if len(raw) > 4096:
                    return False
                receipt = json.loads(raw)
                return (isinstance(receipt, dict) and receipt.get("ok") is True
                        and receipt.get("demo", False) is False and receipt.get("dropped", False) is False)
            if response.status not in (408, 429, 500, 502, 503, 504):
                return False
        except (OSError, http.client.HTTPException):
            pass
        finally:
            conn.close()
        if attempt < 2:
            time.sleep(2 ** attempt)
    return False


def main(argv=None, config=None):
    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--agent-id", required=True, type=slug)
    parser.add_argument("--run-id", required=True, type=str.lower, help="Stable UUID for this run and all its retries")
    parser.add_argument("--started-at", required=True, type=instant, help="UTC, e.g. 2026-11-02T13:00:00Z")
    parser.add_argument("--ended-at", required=True, type=instant, help="UTC, e.g. 2026-11-02T13:01:00Z")
    parser.add_argument("--outcome", required=True, choices=("completed", "failed", "timeout", "unavailable"))
    parser.add_argument("--platform", choices=("claude-code", "cowork-cloud", "cowork-local",
                                               "chatgpt-work", "codex", "grok", "hermes", "other"))
    parser.add_argument("--role", default="worker", choices=("worker", "review"))
    parser.add_argument("--project", help="Public-safe owner/repository identifier")
    parser.add_argument("--routine", type=slug, help="Short non-sensitive routine slug")
    parser.add_argument("--model")
    parser.add_argument("--input-tokens", type=int)
    parser.add_argument("--output-tokens", type=int)
    parser.add_argument("--publish", action="store_true", help="Use existing MC_URL and MC_TOKEN")
    args = parser.parse_args(argv)
    try:
        body = json.dumps(payload(args), separators=(",", ":"))
    except ValueError:
        parser.error("invalid run")
    if not args.publish:
        print(body)
        return 0

    try:
        if publish(body.encode(), os.environ if config is None else config):
            print("Run accepted.")
            return 0
    except (ValueError, OSError, RecursionError, http.client.HTTPException):
        pass
    print("Delivery unconfirmed. Check configuration and retry with the same run ID.", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())

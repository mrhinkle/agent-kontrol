"""Offline project totals. Emits one bounded, metadata-only Agent Kontrol batch."""
import argparse
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import sys


UTC = timezone.utc
MAX_SAFE = 2**53 - 1
BAD_ROW = (OSError, ValueError, AttributeError, TypeError, KeyError, OverflowError, RecursionError)


def checked(condition):
    if not condition:
        raise ValueError()


def alias(value):
    checked(re.fullmatch(r"[a-zA-Z0-9_-]{1,48}", value))
    return value


def identifier(value):
    checked(isinstance(value, str) and value.strip())
    return value


def count(value):
    checked(type(value) is int and 0 <= value <= MAX_SAFE)
    return value


def parse(value):
    # Python 3.9 and 3.10 require a three or six digit fraction.
    value = re.sub(r"(?<=:\d\d)\.(\d+)", lambda m: "." + m[1][:6].ljust(6, "0"), identifier(value))
    stamp = datetime.fromisoformat(value.removesuffix("Z") + ("+00:00" if value.endswith("Z") else ""))
    checked(stamp.tzinfo is not None)
    return stamp.astimezone(UTC)


def iso(stamp):
    return stamp.isoformat().replace("+00:00", "Z")


def absolute(value):
    path = Path(os.path.normpath(identifier(value)))
    checked(path.is_absolute())
    return path


class Scan:
    def __init__(self, args):
        self.provider = args.provider
        self.until = parse(args.until) if args.until else datetime.now(UTC)
        checked(1 <= args.days <= 30 and self.until <= datetime.now(UTC))
        self.since = self.until - timedelta(days=args.days)
        self.mapping = {absolute(k): alias(v) for k, v in json.loads(args.map.read_text()).items()}
        self.projects = {}
        self.seen = set()
        self.accounts = set()
        self.claude_rows = {}
        self.windows = {}
        self.partial = False

    def add(self, key, cwd, fresh, cached, output):
        path = absolute(cwd)
        project = next((self.mapping[p] for p in (path, *path.parents) if p in self.mapping), "Unassigned")
        if key in self.seen:
            return
        row = self.projects.get(project, dict(project=project, fresh=0, cached=0, output=0, records=0))
        self.projects[project] = dict(project=project, fresh=count(row["fresh"] + count(fresh)),
                                      cached=count(row["cached"] + cached), output=count(row["output"] + output),
                                      records=row["records"] + 1)
        self.seen.add(key)

    def quota(self, limits, stamp):
        if not limits or limits.get("limit_id") != "codex":
            return
        for slot in ("primary", "secondary"):
            window = limits.get(slot)
            if not window:
                continue
            try:
                minutes = count(window["window_minutes"])
                used = window["used_percent"]
                checked(minutes and type(used) in (float, int) and 0 <= used <= 100)
                reset = datetime.fromtimestamp(count(window["resets_at"]), UTC)
                checked(reset > stamp)
            except BAD_ROW:
                self.partial = True
                continue
            previous = self.windows.get(minutes)
            if previous is None or stamp > previous[0]:
                self.windows[minutes] = (stamp, dict(window_minutes=minutes, used_percent=used,
                                                    observed_at=iso(stamp), resets_at=iso(reset),
                                                    origin="observed"))

    def transcript(self, path):
        codex = self.provider == "codex"
        meta = {}
        saw_usage_event = saw_usage_record = False
        with path.open("rb") as stream:
            for line in stream:
                # Exclude tool output and prompt text before decoding large logs.
                if not line.rstrip().endswith(b"}"):
                    self.partial = True
                    continue
                if codex:
                    if b'"type":"response_item"' in line[:128]:
                        continue
                    if not any(tag in line for tag in (b'"session_meta"', b'"token_usage_record"', b'"token_count"')):
                        continue
                elif b'"usage"' not in line:
                    continue
                try:
                    obj = json.loads(line)
                    kind = obj.get("type")
                    if codex and kind == "session_meta":
                        meta = obj["payload"]
                        continue
                    if kind not in (("token_usage_record", "event_msg") if codex else ("assistant",)):
                        continue
                    stamp = parse(obj["timestamp"])
                    if not self.since <= stamp < self.until:
                        continue
                    if codex:
                        p = obj["payload"]
                        account = identifier(meta["creator_account_id"])
                        self.accounts.add(account)
                        if kind == "event_msg":
                            if p.get("type") == "token_count":
                                self.quota(p.get("rate_limits"), stamp)
                                info = p.get("info") or {}
                                if info.get("total_token_usage") or info.get("last_token_usage"):
                                    saw_usage_event = True
                            continue
                        u = p["usage"]
                        cached = count(u.get("cached_input_tokens", 0))
                        self.add(identifier(p["response_id"]), meta["cwd"],
                                 count(u["input_tokens"]) - cached, cached, count(u["output_tokens"]))
                        saw_usage_record = True
                    else:
                        message = obj["message"]
                        u = message["usage"]
                        key = identifier(message["id"])
                        cwd = str(absolute(obj["cwd"]))
                        fresh = count(u["input_tokens"]) + count(u.get("cache_creation_input_tokens", 0))
                        cached = count(u.get("cache_read_input_tokens", 0))
                        output = count(u["output_tokens"])
                        # A later content block can carry a more complete count.
                        # Copies can omit requestId, so keep the stable message identity.
                        if key not in self.claude_rows or output > self.claude_rows[key][-1]:
                            self.claude_rows[key] = (cwd, fresh, cached, output)
                except BAD_ROW:
                    self.partial = True

        # Legacy cumulative events lack response IDs. Check each rollout once,
        # after reading it, since modern records can follow the same usage event.
        if saw_usage_event and not saw_usage_record:
            self.partial = True

    def grok(self, path):
        data = json.loads(path.read_bytes())
        summary = path.with_name("summary.json")
        checked(not summary.is_symlink())
        cwd = json.loads(summary.read_bytes())["info"]["cwd"]
        identifier(data["sessionId"])
        for turn in data["turns"]:
            try:
                if not self.since <= parse(turn["endedAt"]) < self.until:
                    continue
                number = count(turn["turnNumber"])
                checked(number and turn["modelUsage"])
                for model, u in turn["modelUsage"].items():
                    cached = count(u.get("cachedReadTokens", 0))
                    # Match the Grok collector: forks can inherit a turn under a new session ID.
                    self.add((turn["endedAt"], number, identifier(model)), cwd,
                             count(u["inputTokens"]) - cached, cached, count(u["outputTokens"]))
            except BAD_ROW:
                self.partial = True

    def run(self, root):
        def failed(_):
            self.partial = True

        grok = self.provider == "grok"
        for folder, dirs, files in os.walk(root, onerror=failed):
            dirs.sort()
            for name in sorted(files):
                if not (name == "usage.json" if grok else name.endswith(".jsonl")):
                    continue
                path = Path(folder) / name
                try:
                    checked(not path.is_symlink() and path.is_file())
                    if path.stat().st_mtime < self.since.timestamp():
                        continue
                    if grok:
                        self.grok(path)
                    else:
                        self.transcript(path)
                except BAD_ROW:
                    self.partial = True
        for key, entry in self.claude_rows.items():
            self.add(key, *entry)
        if len(self.accounts) > 1:
            sys.exit("Mixed Codex accounts. Select a separate root per account.")
        rows = sorted(self.projects.values(), key=lambda r: (-(r["fresh"] + r["output"]), r["project"]))
        quotas = [self.windows[m][1] for m in sorted(self.windows)]
        partial = self.partial or len(rows) > 200 or len(quotas) > 8
        status = "partial" if partial else ("observed" if rows else "unavailable")
        return dict(version=1, provider=self.provider, since=iso(self.since), until=iso(self.until),
                    projects=rows[:200], quotas=quotas[:8], status=status)


if __name__ == "__main__":
    class PrivateParser(argparse.ArgumentParser):
        def error(self, message):
            self.exit(2, "Invalid collector arguments. See --help.\n")

    parser = PrivateParser(description=__doc__)
    parser.add_argument("--source", required=True, help="Unique operator alias for one host and account")
    parser.add_argument("--provider", required=True, choices=["codex", "claude", "grok"])
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--map", required=True, type=Path, help="JSON object from absolute directory to project alias")
    parser.add_argument("--days", type=int, default=7)
    parser.add_argument("--until", help="Exclusive UTC end timestamp (default now)")
    args = parser.parse_args()
    try:
        account_id = "project-usage:" + alias(args.source)
        detail = Scan(args).run(args.root)
        print(json.dumps(dict(facts=[], snapshot=dict(account_id=account_id,
                         collected_at=iso(datetime.now(UTC)), quota_detail=detail)), separators=(",", ":")))
    except BAD_ROW:
        sys.exit("Invalid configuration or unreadable source. Check aliases, UTC cutoff, root and mapping.")

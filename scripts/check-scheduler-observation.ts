import { readFileSync } from "node:fs";
import { checkSchedulerObservation } from "../src/lib/sweep-evidence";

// Usage: check-scheduler-observation.ts [--source <source>] FILE...
// --source may appear anywhere, at most once, and must be a valid source
// identifier. The expected source defaults to the observer's Mini default.
const IDENT = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function usage(): never {
  process.stderr.write("missing\n");
  process.exit(2);
}

let expectedSource: string | null = null;
const files: string[] = [];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--source") {
    const value = args[i + 1];
    if (expectedSource !== null || value === undefined || !IDENT.test(value)) usage();
    expectedSource = value;
    i++;
  } else if (args[i].startsWith("--")) {
    usage();
  } else {
    files.push(args[i]);
  }
}
if (files.length === 0) usage();
const source = expectedSource ?? "mini-launchd";

for (const file of files) {
  const body = JSON.parse(readFileSync(file, "utf8")) as { observation?: unknown };
  const checked = checkSchedulerObservation(body.observation);
  if (!checked.ok) {
    process.stderr.write("rejected " + JSON.stringify(checked.fields) + "\n");
    process.exit(1);
  }
  if (checked.value.source !== source || checked.value.stale_after_minutes !== 30 || !IDENT.test(checked.value.job_id)) {
    process.stderr.write("rejected\n");
    process.exit(1);
  }
}

process.stdout.write(String(files.length) + "\n");

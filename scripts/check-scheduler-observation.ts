import { readFileSync } from "node:fs";
import { checkSchedulerObservation } from "../src/lib/sweep-evidence";

// Usage: check-scheduler-observation.ts [--source <source>] FILE...
// The expected source defaults to the observer's Mini default, mini-launchd.
const args = process.argv.slice(2);
let expectedSource = "mini-launchd";
if (args[0] === "--source") {
  if (args.length < 2) {
    process.stderr.write("missing\n");
    process.exit(2);
  }
  expectedSource = args[1];
  args.splice(0, 2);
}
const files = args;
if (files.length === 0) {
  process.stderr.write("missing\n");
  process.exit(2);
}

for (const file of files) {
  const body = JSON.parse(readFileSync(file, "utf8")) as { observation?: unknown };
  const checked = checkSchedulerObservation(body.observation);
  if (!checked.ok) {
    process.stderr.write("rejected " + JSON.stringify(checked.fields) + "\n");
    process.exit(1);
  }
  if (checked.value.source !== expectedSource || checked.value.stale_after_minutes !== 30) {
    process.stderr.write("rejected\n");
    process.exit(1);
  }
  if (!checked.value.job_id.startsWith("com.")) {
    process.stderr.write("rejected\n");
    process.exit(1);
  }
}

process.stdout.write(String(files.length) + "\n");

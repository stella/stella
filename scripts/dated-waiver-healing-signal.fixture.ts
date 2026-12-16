// A healing probe run spawned by dated-waiver-healing.test.ts. Each due
// waiver's probe appends its id to the log; the "stopped" probe then reports
// through the FIFO that it is running and waits, so the test can signal this
// process while that probe is active. Given a PID file, the "stopped" probe
// first starts a descendant in a process group of its own that keeps the
// probe's output open, and records that descendant's PID for the test to end.
import { panic } from "better-result";

import {
  collectProbeReport,
  executeProbeCommand,
  runHealingBoundary,
} from "./dated-waiver-healing";
import { runWaiverProbe } from "./dated-waiver-probes";
import type { DatedWaiver } from "./dated-waivers";

const [log, ready, escapedPid] = process.argv.slice(2);
if (log === undefined || ready === undefined) {
  panic(
    "Usage: dated-waiver-healing-signal.fixture.ts <log> <ready-fifo> [escaped-pid-file]",
  );
}
const escape =
  escapedPid === undefined
    ? ""
    : `"$2" -e 'const held = Bun.spawn(["sleep", "900"], { detached: true, stdout: "inherit", stderr: "inherit" }); await Bun.write(process.argv.at(-1), String(held.pid)); held.unref();' "$3"; `;
const waiver = (id: string, then: string): DatedWaiver => ({
  source: "bunfig.toml",
  line: 1,
  id,
  kind: "release-age-exclusion",
  expiresAt: "2999-01-01T00:00:00.000Z",
  probe: {
    command: [
      "sh",
      "-c",
      `echo ${id} >> "$0"; ${then}`,
      log,
      ready,
      process.execPath,
      escapedPid ?? "",
    ],
    attempts: 1,
  },
});

const completed = await runHealingBoundary(async () => {
  await collectProbeReport({
    due: [
      waiver("failing", "exit 1"),
      waiver("stopped", `${escape}echo running > "$1"; exec sleep 30`),
      waiver("later", "exit 0"),
    ],
    sha: "fixture",
    now: new Date(),
    reopenBudget: () => panic("No probe was cut off"),
    probe: async (entry) => {
      await runWaiverProbe(entry, {
        run: async (command) =>
          executeProbeCommand({
            command,
            // Outlasts any test timeout: only the stop signal may end the
            // run while the escaped descendant holds the probe's output.
            timeoutMs: 600_000,
            cwd: import.meta.dir,
            env: { PATH: process.env["PATH"] },
            secrets: [],
          }),
      });
      return { status: "unavailable" };
    },
  });
});
process.exitCode = completed.exitCode;
if (completed.status !== "complete") {
  console.error(completed.output);
}

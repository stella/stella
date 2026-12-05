// A healing probe run spawned by dated-waiver-healing.test.ts. Each due
// waiver's probe appends its id to the log; the "stopped" probe then reports
// through the FIFO that it is running and waits, so the test can signal this
// process while that probe is active.
import { panic } from "better-result";

import {
  collectProbeReport,
  executeProbeCommand,
  runHealingBoundary,
} from "./dated-waiver-healing";
import { runWaiverProbe } from "./dated-waiver-probes";
import type { DatedWaiver } from "./dated-waivers";

const [log, ready] = process.argv.slice(2);
if (log === undefined || ready === undefined) {
  panic("Usage: dated-waiver-healing-signal.fixture.ts <log> <ready-fifo>");
}
const waiver = (id: string, then: string): DatedWaiver => ({
  source: "bunfig.toml",
  line: 1,
  id,
  kind: "release-age-exclusion",
  expiresAt: "2999-01-01T00:00:00.000Z",
  probe: {
    command: ["sh", "-c", `echo ${id} >> "$0"; ${then}`, log, ready],
    attempts: 1,
  },
});

const completed = await runHealingBoundary(async () => {
  await collectProbeReport({
    due: [
      waiver("failing", "exit 1"),
      waiver("stopped", 'echo running > "$1"; exec sleep 30'),
      waiver("later", "exit 0"),
    ],
    sha: "fixture",
    now: new Date(),
    probe: async (entry) => {
      await runWaiverProbe(entry, {
        run: async (command) =>
          executeProbeCommand({
            command,
            timeoutMs: 60_000,
            cwd: import.meta.dir,
            env: { PATH: process.env["PATH"] },
            secrets: [],
          }),
      });
      return { status: "unavailable" };
    },
    failedProbe: () => ({ status: "unavailable" }),
  });
});
process.exitCode = completed.exitCode;
if (completed.status !== "complete") {
  console.error(completed.output);
}

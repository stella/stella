import { panic } from "better-result";
import { expect, test } from "bun:test";

import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  discardScaleViolations,
  scaleViolations,
  scheduledJobBudgetProblems,
  statementScaleViolations,
  writeScaleViolations,
} from "@/api/tests/query-perf/measurement";
import { measureOwedWorkRunHistory } from "@/api/tests/query-perf/owed-work-run";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

// timeout: seeds and measures four queues of up to 20,000 rows.
test.skipIf(!enabled)(
  "owed work stays within its budget (postgres)",
  async () => {
    await withGatedTestClients(
      process.env["DATABASE_URL"] ?? panic("Missing PostgreSQL test URL"),
      async ({ openClient }) => {
        const runs = await measureOwedWorkRunHistory(openClient);
        const problems: string[] = [];
        for (const run of runs) {
          process.stdout.write(`OWED ${JSON.stringify(run)}\n`);
          problems.push(
            ...scheduledJobBudgetProblems("scheduled.owedWork.run", run),
          );
        }
        for (let at = 0; at < runs.length; at += 2) {
          const size = runs.at(at) ?? panic("Missing small run");
          const double = runs.at(at + 1) ?? panic("Missing large run");
          problems.push(
            ...scaleViolations({
              size: size.readMetrics.sharedBlocks,
              double: double.readMetrics.sharedBlocks,
            }),
            ...writeScaleViolations({ size, double }),
            ...statementScaleViolations({
              size: size.statements,
              double: double.statements,
            }),
            ...discardScaleViolations({
              size: size.discardedRows,
              double: double.discardedRows,
            }),
          );
        }
        expect(runs).toHaveLength(4);
        expect(problems).toEqual([]);
      },
    );
  },
  200_000,
);

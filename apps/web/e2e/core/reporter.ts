import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
} from "@playwright/test/reporter";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { e2eEnv } from "../helpers/env";
import {
  unregisteredWorkflows,
  workflowFailures,
  workflowVerdicts,
} from "./workflows";

// Only the complete run has authority to check the inventory: an unsharded
// run, or the merged reports of every part. A part runs without this reporter.
export default class WorkflowReporter implements Reporter {
  private tests: TestCase[] = [];

  onBegin(_config: FullConfig, suite: Suite) {
    this.tests = suite.allTests();
  }

  async onEnd(result: FullResult): Promise<Pick<FullResult, "status">> {
    const failures = workflowFailures(this.tests);
    for (const failure of failures) {
      process.stderr.write(`${failure}\n`);
    }
    const file = e2eEnv.coreVerdictFile;
    if (file) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        JSON.stringify({
          status: result.status,
          verdicts: workflowVerdicts(this.tests),
          unregistered: unregisteredWorkflows(this.tests),
        }),
      );
    }
    return { status: failures.length ? "failed" : result.status };
  }
}

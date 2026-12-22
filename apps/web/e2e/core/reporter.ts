import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
} from "@playwright/test/reporter";

import { workflowFailures } from "./workflows";

// Only the complete, unsharded nightly run has authority to check the inventory.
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
    return await Promise.resolve({
      status: failures.length ? "failed" : result.status,
    });
  }
}

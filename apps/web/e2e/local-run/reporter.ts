import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
} from "@playwright/test/reporter";

import { localRunReport } from "./verdict";

/**
 * Judges the whole suite by its list of scenarios. A run of some of its files
 * reports the others as missing: pass `--reporter=list` for such a run.
 */
export default class LocalRunReporter implements Reporter {
  private tests: TestCase[] = [];

  onBegin(_config: FullConfig, suite: Suite) {
    this.tests = suite.allTests();
  }

  async onEnd(result: FullResult): Promise<Pick<FullResult, "status">> {
    const { passed, lines } = localRunReport(this.tests);
    process.stdout.write(`\nLocal run scenarios\n${lines.join("\n")}\n`);
    return await Promise.resolve({
      status: passed ? result.status : "failed",
    });
  }
}

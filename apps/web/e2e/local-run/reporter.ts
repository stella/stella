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
import { localRunReport } from "./verdict";

/**
 * Judges the whole suite by its list of scenarios: an undivided run, or the
 * merged reports of every part. A run of some of its files reports the others
 * as missing: pass `--reporter=list` for such a run.
 */
export default class LocalRunReporter implements Reporter {
  private tests: TestCase[] = [];

  onBegin(_config: FullConfig, suite: Suite) {
    this.tests = suite.allTests();
  }

  async onEnd(result: FullResult): Promise<Pick<FullResult, "status">> {
    const { passed, lines, verdicts, unlisted } = localRunReport(this.tests);
    process.stdout.write(`\nLocal run scenarios\n${lines.join("\n")}\n`);
    const file = e2eEnv.localRunVerdictFile;
    if (file) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        JSON.stringify({ status: result.status, verdicts, unlisted }),
      );
    }
    return { status: passed ? result.status : "failed" };
  }
}

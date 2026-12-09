/**
 * Runs every harness eval against a list of models on one commit and adds a
 * row per eval and model to `results.csv`. It calls paid models, so a person
 * starts it; it runs in no workflow. See "Suite and results table" in the
 * README.
 *
 * Run from `apps/api/`:
 *   bun run eval:suite -- --models gpt-5.6-luna --max-usd 5
 *   bun run eval:suite -- --models gpt-5.6-luna,gpt-6-sol --evals extraction,template-fill --runs 1
 */
import { Result } from "better-result";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import { apiSourceReader, evalVersion } from "./lib/eval-version";
import { writeAndFlush } from "./lib/harness";
import { RESULTS_REPO_PATH, runSuite } from "./lib/suite";
import { SUITE_EVALS } from "./lib/suite-evals";
import {
  openSuiteOutDir,
  readGitWorkingCopy,
  suiteEvalProcess,
} from "./lib/suite-process";

const apiRoot = nodePath.join(import.meta.dir, "..");
const repoRoot = nodePath.join(apiRoot, "..", "..");
const resultsPath = nodePath.join(repoRoot, RESULTS_REPO_PATH);
const readSource = apiSourceReader(apiRoot);

process.exitCode = await runSuite(process.argv.slice(2), {
  now: () => new Date(),
  readWorkingCopy: async () => await readGitWorkingCopy(repoRoot),
  readResults: () =>
    existsSync(resultsPath) ? readFileSync(resultsPath, "utf-8") : null,
  appendResults: (text) => {
    appendFileSync(resultsPath, text);
  },
  evalVersion: (evalId) =>
    evalVersion(`evals/${SUITE_EVALS[evalId].file}`, readSource),
  openOutDir: openSuiteOutDir,
  runEval: suiteEvalProcess(apiRoot, process.stderr),
  writeReport: async (text) => {
    const written = await writeAndFlush(process.stdout, text);
    if (Result.isError(written)) {
      process.stderr.write(`${written.error.message}\n`);
    }
  },
  log: (line) => {
    process.stderr.write(`${line}\n`);
  },
});

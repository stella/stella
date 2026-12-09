import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  reportedCensusWork,
  runSourceWriteCensus,
} from "./test-source-write-census";

test("a census reports the work it did on its last output line", () => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-census-work-"));
  const entrypoint = path.join(root, "census.ts");
  const work = { files: 2, bytes: 40 };
  try {
    writeFileSync(
      entrypoint,
      `process.stdout.write("note\\n" + ${JSON.stringify(JSON.stringify(work))} + "\\n");`,
    );
    expect(runSourceWriteCensus({ entrypoint })).toEqual({ issues: [], work });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a work line that is not a complete count of integers reports no work", () => {
  for (const line of [
    "",
    "not json",
    '{"files":1}',
    '{"files":1,"bytes":1.5}',
    '{"files":"1","bytes":2}',
  ]) {
    expect(reportedCensusWork(`${line}\n`)).toBeUndefined();
  }
});

test("a failed census preserves ledger failures and cannot become a pass", () => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-census-failure-"));
  const entrypoint = path.join(root, "census.ts");
  const diagnostic =
    "Source-write exceptions may only shrink: unexpected write";
  try {
    writeFileSync(
      entrypoint,
      `process.stderr.write(${JSON.stringify(diagnostic)});\nprocess.exitCode = 1;`,
    );
    expect(runSourceWriteCensus({ entrypoint }).issues).toEqual([
      `Source-write census failed: ${diagnostic}`,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

import { describe, expect, test } from "bun:test";
import nodePath from "node:path";

import {
  apiSourceReader,
  evalVersion,
  SHARED_RUNNER_FILES,
} from "./eval-version";
import type { EvalSourceReader } from "./eval-version";
import { SUITE_EVAL_IDS, SUITE_EVAL_TYPE, SUITE_EVALS } from "./suite-evals";

const ENTRY = "evals/lease-terms.ts";

const SOURCES = {
  [ENTRY]: [
    'import { runEvalCli } from "./lib/harness";',
    'import { EVAL_JUDGE } from "./lib/judge-model";',
    'import type { LeaseDetail } from "./lib/lease-types";',
    'import { scoreLease } from "./lib/lease-score";',
    'import { LEASE_EXCERPT } from "@/api/tests/fixtures/lease-excerpt";',
    'import { streamChatChunks } from "@/api/lib/chat/runtime";',
    "await runEvalCli({ judge: EVAL_JUDGE, scoreLease, LEASE_EXCERPT, streamChatChunks });",
  ].join("\n"),
  "evals/lib/harness.ts": 'import { usdPriceFor } from "./run-cost";',
  "evals/lib/run-cost.ts": "export const usdPriceFor = () => null;",
  "evals/lib/judge-model.ts":
    'import { JUDGE_CRITERIA } from "./judge-criteria";',
  "evals/lib/judge-criteria.ts": "export const JUDGE_CRITERIA = {};",
  "evals/lib/lease-score.ts":
    'import terms from "../fixtures/lease-terms.json";',
  "evals/lib/lease-score.test.ts": "test('scores a lease', () => {});",
  "evals/lib/lease-types.ts": "export type LeaseDetail = { rent: number };",
  "evals/fixtures/lease-terms.json": '{ "rent": 18500 }',
  "src/tests/fixtures/lease-excerpt.ts":
    'export const LEASE_EXCERPT = "§ 2201";',
  "src/lib/chat/runtime.ts": "export const streamChatChunks = () => {};",
};

type SourcePath = keyof typeof SOURCES;

const reading =
  (
    changes: Partial<Record<SourcePath, string | null>> = {},
  ): EvalSourceReader =>
  (path) => {
    const sources: Record<string, string | null | undefined> = {
      ...SOURCES,
      ...changes,
    };
    return sources[path] ?? null;
  };

const version = (changes?: Partial<Record<SourcePath, string | null>>) =>
  evalVersion(ENTRY, reading(changes)).unwrap();

describe("the eval version", () => {
  const original = version();

  test("is twelve hex characters and the same on every reading", () => {
    expect(original).toMatch(/^[0-9a-f]{12}$/u);
    expect(version()).toBe(original);
  });

  test.each([
    ["the entry file", ENTRY],
    ["an imported scoring file", "evals/lib/lease-score.ts"],
    ["a fixture a scoring file imports", "evals/fixtures/lease-terms.json"],
    [
      "a fixture under src/tests/fixtures",
      "src/tests/fixtures/lease-excerpt.ts",
    ],
    [
      "the judge criteria, reached only through a shared runner file",
      "evals/lib/judge-criteria.ts",
    ],
  ] as const)("changes with %s", (_name, path) => {
    expect(version({ [path]: `${SOURCES[path]}\n// edited` })).not.toBe(
      original,
    );
  });

  test.each([
    ["the harness", "evals/lib/harness.ts"],
    ["another shared runner file", "evals/lib/judge-model.ts"],
    ["a test file next to an imported file", "evals/lib/lease-score.test.ts"],
    ["a file imported for its types only", "evals/lib/lease-types.ts"],
    ["product code the eval imports", "src/lib/chat/runtime.ts"],
  ] as const)("stays the same when %s changes", (_name, path) => {
    expect(version({ [path]: `${SOURCES[path]}\n// edited` })).toBe(original);
  });

  test("an imported file that cannot be read is an error naming it", () => {
    const result = evalVersion(
      ENTRY,
      reading({ "evals/fixtures/lease-terms.json": null }),
    );

    expect(result.isErr() && result.error.message).toBe(
      'Cannot read "../fixtures/lease-terms.json", imported by evals/lib/lease-score.ts',
    );
  });

  test("product code that cannot be read is not looked at", () => {
    expect(version({ "src/lib/chat/runtime.ts": null })).toBe(original);
  });
});

describe("the versions of the suite evals", () => {
  const apiRoot = nodePath.join(import.meta.dir, "..", "..");
  const read = apiSourceReader(apiRoot);

  test("every shared runner file exists", () => {
    for (const path of SHARED_RUNNER_FILES) {
      expect([path, read(path) !== null]).toEqual([path, true]);
    }
  });

  test("every eval has a version, and no two evals share one", () => {
    const versions = SUITE_EVAL_IDS.map((id) =>
      evalVersion(`evals/${SUITE_EVALS[id].file}`, read).unwrap(),
    );

    expect(new Set(versions).size).toBe(SUITE_EVAL_IDS.length);
  });

  test("a judged eval's version covers the judge criteria", () => {
    const criteria = "evals/lib/judge-criteria.ts";
    const edited: EvalSourceReader = (path) => {
      const text = read(path);
      return path === criteria && text !== null ? `${text}\n// edited` : text;
    };

    for (const id of SUITE_EVAL_IDS) {
      const entry = `evals/${SUITE_EVALS[id].file}`;
      const changed =
        evalVersion(entry, edited).unwrap() !==
        evalVersion(entry, read).unwrap();
      const asksJudge = SUITE_EVALS[id].type !== SUITE_EVAL_TYPE.tested;
      expect([id, changed]).toEqual([id, asksJudge]);
    }
  });

  test("a judged eval's version covers the judge's instructions and verdict format", () => {
    const judge = "evals/lib/judge.ts";
    const edited: EvalSourceReader = (path) => {
      const text = read(path);
      return path === judge && text !== null ? `${text}\n// edited` : text;
    };

    // A tested eval may import the verdict type too, so only judged ones
    // are checked.
    for (const id of SUITE_EVAL_IDS) {
      if (SUITE_EVALS[id].type === SUITE_EVAL_TYPE.tested) {
        continue;
      }
      const entry = `evals/${SUITE_EVALS[id].file}`;
      expect([
        id,
        evalVersion(entry, edited).unwrap() !==
          evalVersion(entry, read).unwrap(),
      ]).toEqual([id, true]);
    }
  });
});

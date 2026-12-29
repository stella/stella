import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as v from "valibot";

import { isRepositoryCheckoutAction } from "./ci-job-classification/checkout-actions";
import { WORKFLOW_ACTIONS_PATH } from "./workflow-actions";

const workflowJobs = (source: string) =>
  v.parse(
    v.object({ jobs: v.record(v.string(), v.unknown()) }),
    Bun.YAML.parse(source),
  ).jobs;

/**
 * The history depth a checkout step requests. The action reads the
 * input as a trimmed string, an empty one meaning its default of 1, and floors
 * `Number()` of it, so a quoted "0" fetches full history like a bare 0.
 */
const checkoutFetchDepth = (value: unknown): number => {
  if (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim() === "")
  ) {
    return 1;
  }
  return typeof value === "number" || typeof value === "string"
    ? Math.floor(Number(value))
    : Number.NaN;
};

/**
 * `bun --filter @stll/api test`, however the filter is spelled, with what
 * follows it on the line.
 */
const API_TEST_RUN =
  /\bbun\s+(?:run\s+)?(?:--filter[\s=]+["']?[^\s"']+["']?\s+)*?--filter[\s=]+["']?@stll\/api["']?(?:\s+--filter[\s=]+["']?[^\s"']+["']?)*\s+test(?![\w:-])(?<rest>[^\n]*)/gu;

// What may follow the script without naming files: a flag, a shell
// operator, a redirect, a comment or a closing quote.
const NOT_A_PATTERN = /^(?:-|[;&|<>#)"'`]|\d*>)/u;

/**
 * An API unit suite run over every test file: `bun --filter @stll/api test`
 * whose next token is not a positional pattern (nothing, a flag, `--` runner
 * flags, or a shell operator), or the CI shard planner. A positional
 * pattern selects files, not the suite. Line continuations are joined first.
 */
const runsApiSuite = (command: string): boolean => {
  const joined = command.replace(/\\\r?\n[ \t]*/gu, " ");
  if (/\bscripts\/test-shards\.ts --filters\b/u.test(joined)) {
    return true;
  }
  return [...joined.matchAll(API_TEST_RUN)].some((match) => {
    const next = (match.groups?.["rest"] ?? "").trim().split(/\s+/u)[0] ?? "";
    return next === "" || NOT_A_PATTERN.test(next);
  });
};

/**
 * Jobs that run the whole API unit suite, and whether every checkout in them
 * fetches full history. Suite tests compare a change with the commits before
 * HEAD (the MCP surface ratchet, the parser and baseline guards), so every
 * such checkout fetches the full history the pull request shards do.
 */
const apiSuiteJobCheckouts = (
  file: string,
  source: string,
): { job: string; fullHistory: boolean }[] =>
  Object.entries(workflowJobs(source)).flatMap(([name, job]) => {
    const parsed = v.safeParse(
      v.object({
        steps: v.array(
          v.looseObject({
            uses: v.optional(v.string()),
            run: v.optional(v.string()),
            with: v.optional(v.record(v.string(), v.unknown())),
          }),
        ),
      }),
      job,
    );
    if (!parsed.success) {
      return [];
    }
    const { steps } = parsed.output;
    const runsSuite = steps.some((step) => runsApiSuite(step.run ?? ""));
    if (!runsSuite) {
      return [];
    }
    const checkouts = steps.filter(
      (step) =>
        isRepositoryCheckoutAction(step.uses) &&
        step.with?.["path"] !== WORKFLOW_ACTIONS_PATH,
    );
    return [
      {
        job: `${file}#${name}`,
        fullHistory:
          checkouts.length > 0 &&
          checkouts.every(
            (step) => checkoutFetchDepth(step.with?.["fetch-depth"]) === 0,
          ),
      },
    ];
  });

test("every job running the API suite checks out full history", () => {
  const files = [
    ...new Bun.Glob(".github/workflows/*.{yml,yaml}").scanSync(
      fileURLToPath(new URL("..", import.meta.url)),
    ),
  ].toSorted();
  const suiteJobs = files.flatMap((file) =>
    apiSuiteJobCheckouts(
      file,
      readFileSync(new URL(`../${file}`, import.meta.url), "utf-8"),
    ),
  );
  // The census reaches the jobs it is about.
  expect(suiteJobs.map(({ job }) => job)).toEqual(
    expect.arrayContaining([
      ".github/workflows/ci.yml#ci-tests",
      ".github/workflows/nightly-test.yml#full-test",
      ".github/workflows/api-test-memory.yml#measure",
    ]),
  );
  expect(
    suiteJobs.filter(({ fullHistory }) => !fullHistory).map(({ job }) => job),
  ).toEqual([]);
});

test("the full-history check finds a shallow API suite job", () => {
  const planted = `jobs:
  shallow:
    steps:
      - uses: actions/checkout@v7
      - run: bun --filter @stll/api test -- --measure-rss
  sharded:
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 1
      - run: read -r -a args <<<"$(bun scripts/test-shards.ts --filters api-1)"
  full:
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - run: bun --filter @stll/api test -- --concurrency=2
  quoted-full:
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: "0"
      - run: bun --filter @stll/api test -- --concurrency=2
  empty-depth:
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: ""
      - run: bun --filter @stll/api test -- --concurrency=2
  argument-free:
    steps:
      - uses: actions/checkout@v7
      - run: |
          bun --filter @stll/api test
  argument-free-chained:
    steps:
      - uses: actions/checkout@v7
      - run: bun --filter @stll/api test && echo done
  single-file:
    steps:
      - uses: actions/checkout@v7
      - run: bun --filter @stll/api test scripts/one.test.ts
  other-script:
    steps:
      - uses: actions/checkout@v7
      - run: bun --filter @stll/api test:e2e:browser
  continued:
    steps:
      - uses: actions/checkout@v7
      - run: |
          bun --filter @stll/api test \\
            --concurrency=2
  piped:
    steps:
      - uses: actions/checkout@v7
      - run: bun --filter @stll/api test 2>&1 | tee test.log
  redirected:
    steps:
      - uses: actions/checkout@v7
      - run: bun --filter @stll/api test > out.txt
  commented:
    steps:
      - uses: actions/checkout@v7
      - run: bun --filter @stll/api test # whole suite
  wrapped:
    steps:
      - uses: actions/checkout@v7
      - run: bash -c "bun --filter @stll/api test"
  name-filtered:
    steps:
      - uses: actions/checkout@v7
      - run: bun --filter @stll/api test -t ratchet
  spelled-filter:
    steps:
      - uses: actions/checkout@v7
      - run: bun run --filter="@stll/api"  test
  blank-depth:
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: " "
      - run: bun --filter @stll/api test
`;
  expect(apiSuiteJobCheckouts("x.yml", planted)).toEqual([
    { job: "x.yml#shallow", fullHistory: false },
    { job: "x.yml#sharded", fullHistory: false },
    { job: "x.yml#full", fullHistory: true },
    { job: "x.yml#quoted-full", fullHistory: true },
    { job: "x.yml#empty-depth", fullHistory: false },
    { job: "x.yml#argument-free", fullHistory: false },
    { job: "x.yml#argument-free-chained", fullHistory: false },
    { job: "x.yml#continued", fullHistory: false },
    { job: "x.yml#piped", fullHistory: false },
    { job: "x.yml#redirected", fullHistory: false },
    { job: "x.yml#commented", fullHistory: false },
    { job: "x.yml#wrapped", fullHistory: false },
    { job: "x.yml#name-filtered", fullHistory: false },
    { job: "x.yml#spelled-filter", fullHistory: false },
    { job: "x.yml#blank-depth", fullHistory: false },
  ]);
});

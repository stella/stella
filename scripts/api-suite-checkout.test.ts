import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as v from "valibot";

const workflowJobs = (source: string) =>
  v.parse(
    v.object({ jobs: v.record(v.string(), v.unknown()) }),
    Bun.YAML.parse(source),
  ).jobs;

/**
 * The history depth an actions/checkout step requests. The action reads the
 * input as a string, an empty one meaning its default of 1, and floors
 * `Number()` of it, so a quoted "0" fetches full history like a bare 0.
 */
const checkoutFetchDepth = (value: unknown): number => {
  if (value === undefined || value === null || value === "") {
    return 1;
  }
  return typeof value === "number" || typeof value === "string"
    ? Math.floor(Number(value))
    : Number.NaN;
};

/**
 * An API unit suite run over every test file: `bun --filter @stll/api test`
 * with no positional pattern (bare, or followed by `--` runner flags), or
 * the CI shard planner. A positional pattern selects files, not the suite.
 */
const runsApiSuite = (command: string): boolean =>
  /\bbun --filter @stll\/api test(?: --|[ \t]*(?:$|[;&|)]))|\bscripts\/test-shards\.ts --filters\b/mu.test(
    command,
  );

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
    const checkouts = steps.filter((step) =>
      step.uses?.startsWith("actions/checkout@"),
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
`;
  expect(apiSuiteJobCheckouts("x.yml", planted)).toEqual([
    { job: "x.yml#shallow", fullHistory: false },
    { job: "x.yml#sharded", fullHistory: false },
    { job: "x.yml#full", fullHistory: true },
    { job: "x.yml#quoted-full", fullHistory: true },
    { job: "x.yml#empty-depth", fullHistory: false },
    { job: "x.yml#argument-free", fullHistory: false },
    { job: "x.yml#argument-free-chained", fullHistory: false },
  ]);
});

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
    const runsSuite = steps.some((step) =>
      /\bbun --filter @stll\/api test --|\bscripts\/test-shards\.ts --filters\b/u.test(
        step.run ?? "",
      ),
    );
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
          checkouts.every((step) => step.with?.["fetch-depth"] === 0),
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
  single-file:
    steps:
      - uses: actions/checkout@v7
      - run: bun --filter @stll/api test scripts/one.test.ts
`;
  expect(apiSuiteJobCheckouts("x.yml", planted)).toEqual([
    { job: "x.yml#shallow", fullHistory: false },
    { job: "x.yml#sharded", fullHistory: false },
    { job: "x.yml#full", fullHistory: true },
  ]);
});

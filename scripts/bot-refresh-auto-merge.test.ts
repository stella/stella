import { TaggedError } from "better-result";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import * as v from "valibot";

import {
  GENERATED_FILES,
  PIN_IDS,
  PIN_SOURCE_FILES,
  REFRESH_PASSED,
  REVIEWED_PINS,
} from "./refresh-upstream-pins";
import { workflowJobSteps, workflowStepByName } from "./workflow-steps";

const MEMORY_REFRESH = v.parse(
  v.object({
    jobs: v.object({
      refresh: v.object({
        env: v.object({
          PEAK_RSS_TABLE: v.string(),
          REFRESH_BRANCH: v.string(),
        }),
      }),
    }),
  }),
  Bun.YAML.parse(
    readFileSync(
      new URL("../.github/workflows/api-test-memory.yml", import.meta.url),
      "utf-8",
    ),
  ),
).jobs.refresh.env;

const BRANCHES = [
  "chore/provenance-update",
  "bot/model-catalog-refresh",
  "bot/upstream-pins-refresh",
  MEMORY_REFRESH.REFRESH_BRANCH,
];

const workflow = v.parse(
  v.looseObject({ on: v.record(v.string(), v.unknown()) }),
  Bun.YAML.parse(
    readFileSync(
      new URL(
        "../.github/workflows/bot-refresh-auto-merge.yml",
        import.meta.url,
      ),
      "utf-8",
    ),
  ),
);
test("queues only for generated-refresh CI branches", () => {
  expect(workflow.on["workflow_run"]).toEqual({
    workflows: ["CI Checks"],
    branches: BRANCHES,
    types: ["completed"],
  });
});

const steps = workflowJobSteps(workflow, "arm");
const step = (name: string) => workflowStepByName(steps, name);
const selection = v.parse(
  v.object({ script: v.string() }),
  step("Select generated refresh")["with"],
).script;
const script = new Script(`(async () => { ${selection} })()`);
const passingBody: string | null =
  `Moves pinned upstream inputs.\n\n${REFRESH_PASSED}\n`;
const fixture = (branch = "chore/provenance-update") => {
  const summary = {
    number: 42,
    state: "open",
    draft: false,
    user: { type: "Bot", login: "stella-provenance-updater[bot]" },
    head: {
      sha: "current-head",
      ref: branch,
      repo: { full_name: "stella/stella" },
    },
    base: { ref: "main", repo: { full_name: "stella/stella" } },
  };
  const pull = {
    ...structuredClone(summary),
    changed_files: 1,
    body: passingBody as string | null,
  };
  const file: { filename: string; status: string; patch?: string } = {
    filename:
      {
        "chore/provenance-update": "provenance/projects/root/sbom.cdx.json",
        "bot/model-catalog-refresh":
          "packages/ai-catalog/src/model-rates.gen.ts",
        [MEMORY_REFRESH.REFRESH_BRANCH]: MEMORY_REFRESH.PEAK_RSS_TABLE,
      }[branch] ?? "packages/api-contract/src/us-reporters.LICENSE",
    status: "modified",
  };
  return {
    summary,
    pull,
    file,
    run: { head_sha: "current-head", head_branch: branch },
    pulls: [summary],
    latest: structuredClone(pull),
    files: [file],
    timelinePages: [
      [{ event: "committed" }, { event: "added_to_merge_queue" }],
    ] as { event: string }[][],
    timelineFailure: null as TimelineReadFailure | null,
  };
};
class TimelineReadFailure extends TaggedError("TimelineReadFailure")<{
  message: string;
}> {}
const select = async (input: ReturnType<typeof fixture>) => {
  const outputs: Record<string, string> = {};
  const routes: string[] = [];
  const summary: string[] = [];
  let detailReads = 0;
  const run: unknown = script.runInNewContext({
    context: {
      repo: { owner: "stella", repo: "stella" },
      payload: { workflow_run: input.run },
    },
    core: {
      setOutput: (name: string, value: string) => {
        outputs[name] = value;
      },
      summary: {
        addRaw: (text: string) => ({
          write: async () => {
            summary.push(text);
          },
        }),
      },
    },
    github: {
      paginate: async (route: string, params: Record<string, unknown>) => {
        routes.push(route);
        expect(params["per_page"]).toBe(100);
        if (route.endsWith("/timeline")) {
          expect(params["issue_number"]).toBe(input.pull.number);
          if (input.timelineFailure) {
            throw input.timelineFailure;
          }
          return input.timelinePages.flat();
        }
        return route.endsWith("/pulls") ? input.pulls : input.files;
      },
      rest: {
        // A single request answers with the first page alone.
        issues: {
          listEventsForTimeline: async () => ({
            data: input.timelinePages.at(0),
          }),
        },
        pulls: {
          get: async ({ pull_number }: { pull_number: number }) => {
            expect(pull_number).toBe(input.pull.number);
            routes.push("GET /repos/{owner}/{repo}/pulls/{pull_number}");
            detailReads += 1;
            return { data: detailReads === 1 ? input.pull : input.latest };
          },
        },
      },
    },
  });
  const failure = await Promise.resolve(run).then(
    () => null,
    (error: unknown) => error,
  );
  return { failure, outputs, routes, summary };
};

for (const branch of BRANCHES) {
  test(`only a current generated refresh is selected: ${branch}`, async () => {
    const input = fixture(branch);
    expect(input.summary).not.toHaveProperty("changed_files");
    expect(input.pull.changed_files).toBe(1);
    const result = await select(input);
    expect(result.failure).toBeNull();
    expect(result.outputs).toEqual({ number: "42", head: "current-head" });
    expect(result.summary).toEqual([]);
    expect(result.routes).toEqual([
      "GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls",
      "GET /repos/{owner}/{repo}/pulls/{pull_number}",
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/files",
      "GET /repos/{owner}/{repo}/pulls/{pull_number}",
      "GET /repos/{owner}/{repo}/issues/{issue_number}/timeline",
    ]);
  });

  const queued = { event: "added_to_merge_queue" };
  const removed = { event: "removed_from_merge_queue" };
  for (const { name, pages } of [
    { name: "removed once", pages: [[queued, removed]] },
    {
      name: "removed, then a new head",
      pages: [[queued, removed, { event: "committed" }]],
    },
    {
      name: "removed, then queued again by hand",
      pages: [[queued, removed, queued]],
    },
    {
      name: "removal on the second page",
      pages: [
        Array.from({ length: 100 }, () => ({ event: "labeled" })),
        [removed],
      ],
    },
  ]) {
    test(`a refresh that left the queue waits for a person: ${branch}, ${name}`, async () => {
      const input = fixture(branch);
      input.timelinePages = pages;
      const result = await select(input);
      expect(result.failure).toBeNull();
      expect(result.outputs).toEqual({});
      expect(result.summary).toEqual([
        "Pull request #42 left the queue before, a person has to look.",
      ]);
    });
  }

  test(`a refresh with an unreadable timeline is not armed: ${branch}`, async () => {
    const input = fixture(branch);
    input.timelineFailure = new TimelineReadFailure({
      message: "timeline unavailable",
    });
    const result = await select(input);
    expect(result.failure).toBe(input.timelineFailure);
    expect(result.outputs).toEqual({});
  });
}

type Fixture = ReturnType<typeof fixture>;
const invalid: { name: string; change: (input: Fixture) => void }[] = [
  {
    name: "wrong author",
    change: ({ pull }) => {
      pull.user.login = "other[bot]";
    },
  },
  {
    name: "human author",
    change: ({ pull }) => {
      pull.user.type = "User";
    },
  },
  {
    name: "fork head",
    change: ({ pull }) => {
      pull.head.repo.full_name = "fork/stella";
    },
  },
  {
    name: "fork base",
    change: ({ pull }) => {
      pull.base.repo.full_name = "fork/stella";
    },
  },
  {
    name: "wrong base",
    change: ({ pull }) => {
      pull.base.ref = "release";
    },
  },
  {
    name: "wrong branch",
    change: ({ pull }) => {
      pull.head.ref = "feature";
    },
  },
  {
    name: "unknown matching branch",
    change: (input) => {
      input.run.head_branch = "feature";
      input.pull.head.ref = "feature";
    },
  },
  {
    name: "wrong path",
    change: ({ file }) => {
      file.filename = ".provenance.yml";
    },
  },
  {
    name: "other refresh class",
    change: (input) => {
      input.file.filename =
        input.run.head_branch === "chore/provenance-update"
          ? "packages/ai-catalog/src/capabilities.gen.ts"
          : "provenance/report.json";
    },
  },
  {
    name: "mixed paths",
    change: (input) => {
      input.files.push({
        filename: "apps/api/src/index.ts",
        status: "modified",
      });
      input.pull.changed_files = 2;
    },
  },
  {
    name: "deletion",
    change: ({ file }) => {
      file.status = "removed";
    },
  },
  {
    name: "rename",
    change: ({ file }) => {
      file.status = "renamed";
    },
  },
  {
    name: "incomplete pagination",
    change: ({ pull }) => {
      pull.changed_files = 2;
    },
  },
  {
    name: "no files",
    change: (input) => {
      input.files = [];
      input.pull.changed_files = 0;
    },
  },
  {
    name: "draft",
    change: ({ pull }) => {
      pull.draft = true;
    },
  },
  {
    name: "closed",
    change: ({ pull }) => {
      pull.state = "closed";
    },
  },
  {
    name: "stale run",
    change: ({ pull }) => {
      pull.head.sha = "new-head";
    },
  },
  {
    name: "head changed during selection",
    change: ({ latest }) => {
      latest.head.sha = "new-head";
    },
  },
  {
    name: "became draft",
    change: ({ latest }) => {
      latest.draft = true;
    },
  },
  {
    name: "closed during selection",
    change: ({ latest }) => {
      latest.state = "closed";
    },
  },
  {
    name: "ambiguous proposals",
    change: (input) => {
      input.pulls.push(structuredClone(input.summary));
    },
  },
];
for (const branch of BRANCHES) {
  for (const { name, change } of invalid) {
    test(`unsafe generated refresh is rejected: ${branch}, ${name}`, async () => {
      const input = fixture(branch);
      change(input);
      expect((await select(input)).outputs).toEqual({});
    });
  }
}

test("a memory refresh may only modify the table", async () => {
  for (const change of [
    { status: "added" },
    { status: "changed" },
    { filename: "apps/api/scripts/test-batch-plan.ts" },
    { filename: `${MEMORY_REFRESH.PEAK_RSS_TABLE}.ts` },
    { filename: `other/${MEMORY_REFRESH.PEAK_RSS_TABLE}` },
  ]) {
    const input = fixture(MEMORY_REFRESH.REFRESH_BRANCH);
    Object.assign(input.file, change);
    expect((await select(input)).outputs).toEqual({});
  }
});

const pinPatch = (...lines: string[]) =>
  [
    '@@ -34,7 +34,7 @@ const UPSTREAM_REPO = "freelawproject/reporters-db";',
    ...lines,
  ].join("\n");
const pinSource = (patch: string | undefined) => {
  const input = fixture("bot/upstream-pins-refresh");
  input.file.filename = "scripts/generate-us-reporters.ts";
  if (patch !== undefined) {
    input.file.patch = patch;
  }
  return input;
};

test("an upstream pin refresh may change only pin lines in hand-written sources", async () => {
  const moved = pinPatch(
    ` const UPSTREAM_REPO = "freelawproject/reporters-db";`,
    `-const UPSTREAM_COMMIT = "${"e".repeat(40)}";`,
    `+const UPSTREAM_COMMIT = "${"f".repeat(40)}";`,
  );
  expect((await select(pinSource(moved))).outputs).toEqual({
    number: "42",
    head: "current-head",
  });
  for (const patch of [
    undefined,
    pinPatch(`+const UPSTREAM_COMMIT = "main";`),
    `${moved}\n+console.log("extra");`,
  ]) {
    expect((await select(pinSource(patch))).outputs).toEqual({});
  }
});

test("the upstream pin allowlist mirrors what the refresh script may change, except reviewed pins", () => {
  const reviewed: ReadonlySet<string> = new Set(REVIEWED_PINS);
  for (const pin of PIN_IDS) {
    const listed = !reviewed.has(pin);
    for (const pattern of GENERATED_FILES[pin]) {
      expect(selection.includes(`/${pattern.source}/u`)).toBe(listed);
    }
    for (const file of PIN_SOURCE_FILES[pin]) {
      expect(selection.includes(`'${file}'`)).toBe(listed);
    }
  }
  expect(selection).toContain(`'${REFRESH_PASSED}'`);
});

test("a refresh that changes a reviewed pin's files is never armed", async () => {
  for (const [filename, patch] of [
    ["packages/legal-morphology/src/snowball/czech.gen.ts", undefined],
    [
      "packages/legal-morphology/src/snowball/base-stemmer.ts",
      pinPatch(
        `-export const SNOWBALL_RELEASE = "v3.1.1";`,
        `+export const SNOWBALL_RELEASE = "v3.1.2";`,
      ),
    ],
    [
      "scripts/generate-snowball-stemmers.ts",
      pinPatch(
        `-const SNOWBALL_COMMIT = "${"a".repeat(40)}";`,
        `+const SNOWBALL_COMMIT = "${"b".repeat(40)}";`,
      ),
    ],
  ] as const) {
    const input = fixture("bot/upstream-pins-refresh");
    input.file.filename = filename;
    if (patch !== undefined) {
      input.file.patch = patch;
    }
    expect((await select(input)).outputs).toEqual({});
  }
});

test("an upstream pin refresh is armed only with its run's passing verdict", async () => {
  for (const body of [null, "These steps failed in the refresh run."]) {
    const input = fixture("bot/upstream-pins-refresh");
    input.latest.body = body;
    expect((await select(input)).outputs).toEqual({});
  }
});

test("automatic merging uses only API actions and pins the validated head", () => {
  expect(
    steps.some(
      (candidate) =>
        typeof candidate["uses"] === "string" &&
        candidate["uses"].includes("checkout"),
    ),
  ).toBe(false);
  const token = v.parse(
    v.record(v.string(), v.unknown()),
    step("Mint merge token")["with"],
  );
  expect(
    Object.fromEntries(
      Object.entries(token).filter(([name]) => name.startsWith("permission-")),
    ),
  ).toEqual({
    "permission-contents": "write",
    "permission-pull-requests": "write",
  });
  const merge = step("Enable automatic refresh merge");
  expect(merge["run"]).toBe(
    'gh pr merge "$PR_NUMBER" --repo "$GITHUB_REPOSITORY" --auto --match-head-commit "$EXPECTED_HEAD"',
  );
  expect(merge["env"]).toMatchObject({
    GH_TOKEN: `\${{ steps.app-token.outputs.token }}`,
    PR_NUMBER: `\${{ steps.refresh.outputs.number }}`,
    EXPECTED_HEAD: `\${{ steps.refresh.outputs.head }}`,
  });
  expect(merge["if"]).toBe("steps.refresh.outputs.number != ''");
});

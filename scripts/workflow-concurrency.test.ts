import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

// A superseded pull request run keeps its runners busy until it finishes.
// GitHub has no shared `concurrency` across workflows, so every workflow a
// pull request triggers declares its own, and this is the one rule they share:
// a top-level group keyed per pull request, cancelling in progress.
// Main-push workflows may supersede branch analysis or preserve per-commit checks.

const WORKFLOWS_URL = new URL("../.github/workflows/", import.meta.url);
const PULL_REQUEST_EVENTS = new Set([
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
]);
/**
 * PR numbers survive every pull request event. `head_ref` never
 * counts: two forks can push branches of the same name.
 */
const PULL_REQUEST_NUMBER = [
  /\bgithub\.event\.pull_request\.number\b/u,
  /\bgithub\.event\.number\b/u,
];
/** On an issue_comment trigger, the pull request is the commented issue. */
const COMMENTED_ISSUE_NUMBER = /\bgithub\.event\.issue\.number\b/u;
/** The pull request workflows today. Fewer means the scan broke. */
const MINIMUM_PULL_REQUEST_WORKFLOWS = 9;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const triggers = (on: unknown): string[] => {
  if (typeof on === "string") {
    return [on];
  }
  if (Array.isArray(on)) {
    return on.filter((event): event is string => typeof event === "string");
  }
  return isRecord(on) ? Object.keys(on) : [];
};

const runsOnPullRequests = (workflow: unknown) =>
  isRecord(workflow) &&
  triggers(workflow["on"]).some((event) => PULL_REQUEST_EVENTS.has(event));

const HEAVY_BRANCH_GROUP = `\${{ github.workflow }}-\${{ github.event_name == 'push' && !startsWith(github.event.head_commit.message, 'chore: release v') && github.run_id || github.ref }}`;

const hasMainBranchConcurrency = (workflow: unknown) => {
  if (
    !isRecord(workflow) ||
    !isRecord(workflow["on"]) ||
    !isRecord(workflow["concurrency"])
  ) {
    return false;
  }
  const push = workflow["on"]["push"];
  return (
    isRecord(push) &&
    Array.isArray(push["branches"]) &&
    push["branches"].includes("main") &&
    (workflow["concurrency"]["group"] ===
      `\${{ github.workflow }}-\${{ github.ref }}` ||
      (workflow["name"] === "Main heavy suites" &&
        workflow["concurrency"]["group"] === HEAVY_BRANCH_GROUP))
  );
};

type ConcurrencyProblemsOptions = {
  supersedingEvents?: readonly string[];
  mode?: "supersede" | "preserve-events" | "serialize";
};

/** Why a pull request workflow's runs would not supersede each other. */
const concurrencyProblems = (
  workflow: unknown,
  {
    supersedingEvents = [],
    mode = "supersede",
  }: ConcurrencyProblemsOptions = {},
): string[] => {
  if (!isRecord(workflow) || !runsOnPullRequests(workflow)) {
    return [];
  }
  const concurrency = workflow["concurrency"];
  if (!isRecord(concurrency)) {
    return [
      "declares no top-level `concurrency` with `group` and `cancel-in-progress`",
    ];
  }
  const events = triggers(workflow["on"]);
  const keys = [
    ...PULL_REQUEST_NUMBER,
    ...(events.includes("issue_comment") ? [COMMENTED_ISSUE_NUMBER] : []),
  ];
  const mixed = events.some((event) => !PULL_REQUEST_EVENTS.has(event));
  const group = concurrency["group"];
  const cancel = concurrency["cancel-in-progress"];
  // Disarming consumes individual push events. A later trusted autofix must
  // never supersede an earlier invalidation, including a pending run.
  if (mode === "preserve-events") {
    return [
      ...(group === `\${{ github.workflow }}-\${{ github.run_id }}`
        ? []
        : ["event-preserving workflow needs a unique run group"]),
      ...(cancel === false
        ? []
        : ["event-preserving workflow must not cancel runs"]),
    ];
  }
  // A workflow that acts on main's state for every event queues all its
  // runs in one group and never stops one mid-run.
  if (mode === "serialize") {
    return [
      ...(group === `\${{ github.workflow }}-refs/heads/main`
        ? []
        : ["serialized workflow needs one group for every event"]),
      ...(cancel === false ? [] : ["serialized workflow must not cancel runs"]),
    ];
  }
  if (hasMainBranchConcurrency(workflow)) {
    return [
      ...(!events.includes("issue_comment") &&
      events
        .filter((event) => PULL_REQUEST_EVENTS.has(event))
        .every((event) => event === "pull_request")
        ? []
        : [
            "branch concurrency does not identify review pull requests or commented issues",
          ]),
      ...(cancel === true
        ? []
        : ["branch concurrency must cancel superseded analysis runs"]),
    ];
  }
  const protectedEvents = [
    "push",
    "merge_group",
    "release",
    "schedule",
    "workflow_dispatch",
  ];
  const conditionalCancellation =
    typeof cancel === "string" &&
    protectedEvents.every(
      (event) =>
        supersedingEvents.includes(event) ||
        !cancel.includes(`github.event_name == '${event}'`),
    ) &&
    events
      .filter((event) => PULL_REQUEST_EVENTS.has(event))
      .every((event) => cancel.includes(`github.event_name == '${event}'`));
  return [
    ...(typeof group === "string" && keys.some((key) => key.test(group))
      ? []
      : ["concurrency group is not keyed per pull request"]),
    ...(mixed && (typeof group !== "string" || !group.includes("github.run_id"))
      ? ["non-PR runs need a unique concurrency group"]
      : []),
    ...((mixed ? conditionalCancellation : cancel === true)
      ? []
      : ["concurrency must cancel only superseded PR runs"]),
  ];
};

const repositoryWorkflows = async () => {
  const root = fileURLToPath(WORKFLOWS_URL);
  const files = [...new Bun.Glob("*.{yml,yaml}").scanSync({ cwd: root })];
  return Promise.all(
    files.toSorted().map(async (file) => ({
      file,
      workflow: Bun.YAML.parse(
        await Bun.file(new URL(file, WORKFLOWS_URL)).text(),
      ),
    })),
  );
};

const TURBO_CACHE_ACTION = "rharkor/caching-for-turbo@";

const turboCacheSites = (workflow: unknown) => {
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) {
    return [];
  }
  return Object.entries(workflow["jobs"]).flatMap(([job, value]) => {
    if (!isRecord(value) || !Array.isArray(value["steps"])) {
      return [];
    }
    return value["steps"].flatMap((step: unknown, index) => {
      if (
        !isRecord(step) ||
        typeof step["uses"] !== "string" ||
        !step["uses"].startsWith(TURBO_CACHE_ACTION)
      ) {
        return [];
      }
      return [
        {
          job,
          index,
          port: isRecord(step["with"])
            ? step["with"]["server-port"]
            : undefined,
          optional: step["continue-on-error"] === true,
        },
      ];
    });
  });
};

const turboCachePortProblems = (workflow: unknown) =>
  turboCacheSites(workflow).filter(({ port }) => port !== "0");

describe("Turbo cache server", () => {
  test("no workflow cache server can fail its job", async () => {
    const workflows = await repositoryWorkflows();
    expect(
      workflows.flatMap(({ file, workflow }) =>
        turboCacheSites(workflow)
          .filter(({ optional }) => !optional)
          .map(
            ({ job, index }) =>
              `${file}: ${job} step ${index} needs continue-on-error: true`,
          ),
      ),
    ).toEqual([]);
  });

  test("every workflow cache server requests an available port", async () => {
    const workflows = await repositoryWorkflows();
    const sites = workflows.flatMap(({ workflow }) =>
      turboCacheSites(workflow),
    );
    expect(sites.length).toBeGreaterThan(0);
    expect(
      workflows.flatMap(({ file, workflow }) =>
        turboCachePortProblems(workflow).map(
          ({ job, index }) =>
            `${file}: ${job} step ${index} needs server-port: "0"`,
        ),
      ),
    ).toEqual([]);
  });

  test.each([
    ["missing inputs", "", false],
    ["missing port", "with: {}", false],
    ["fixed port", 'with: {server-port: "41230"}', false],
    ["ephemeral port", 'with: {server-port: "0"}', true],
  ])("detects %s in every job", (_name, inputs, isolated) => {
    const workflow: unknown = Bun.YAML.parse(`
jobs:
  first:
    steps:
      - uses: actions/checkout@fixture
      - uses: rharkor/caching-for-turbo@fixture
        ${inputs}
  second:
    steps:
      - uses: rharkor/caching-for-turbo@fixture
        ${inputs}
`);
    const sites = turboCacheSites(workflow);
    expect(sites.map(({ job, index }) => ({ job, index }))).toEqual([
      { job: "first", index: 1 },
      { job: "second", index: 0 },
    ]);
    expect(turboCachePortProblems(workflow)).toHaveLength(isolated ? 0 : 2);
  });
});

const concurrencyModes: Record<
  string,
  NonNullable<ConcurrencyProblemsOptions["mode"]>
> = {
  "disarm-auto-merge.yml": "preserve-events",
  "merge-group-hold.yml": "preserve-events",
  "migration-restamp-armed.yml": "serialize",
};

describe("pull request workflow concurrency", () => {
  const supersedingEventsFor = (file: string) => {
    if (file === "ci.yml") {
      return ["workflow_dispatch", "push"];
    }
    return [];
  };

  test("every pull request workflow cancels its superseded runs", async () => {
    const workflows = await repositoryWorkflows();
    const pullRequestWorkflows = workflows.filter(({ workflow }) =>
      runsOnPullRequests(workflow),
    );

    expect(pullRequestWorkflows.length).toBeGreaterThanOrEqual(
      MINIMUM_PULL_REQUEST_WORKFLOWS,
    );
    expect(
      pullRequestWorkflows.flatMap(({ file, workflow }) =>
        concurrencyProblems(workflow, {
          supersedingEvents: supersedingEventsFor(file),
          mode: concurrencyModes[file] ?? "supersede",
        }).map((problem) => `${file}: ${problem}`),
      ),
    ).toEqual([]);
  });

  test("event-preserving concurrency rejects shared groups and cancellation", () => {
    const workflow = {
      on: { pull_request: { types: ["synchronize"] } },
      concurrency: {
        group: `\${{ github.workflow }}-\${{ github.run_id }}`,
        "cancel-in-progress": false,
      },
    };
    expect(concurrencyProblems(workflow, { mode: "preserve-events" })).toEqual(
      [],
    );
    expect(concurrencyProblems(workflow)).not.toEqual([]);
    for (const concurrency of [
      {
        ...workflow.concurrency,
        group: `\${{ github.event.pull_request.number }}`,
      },
      { ...workflow.concurrency, "cancel-in-progress": true },
      { ...workflow.concurrency, "cancel-in-progress": `\${{ true }}` },
    ]) {
      expect(
        concurrencyProblems(
          { ...workflow, concurrency },
          { mode: "preserve-events" },
        ),
      ).not.toEqual([]);
    }
  });

  test("protected events cancel only in explicit supersession groups", async () => {
    const workflows = await repositoryWorkflows();
    const problems = workflows.flatMap(({ file, workflow }) => {
      if (!isRecord(workflow)) {
        return [];
      }
      const protectedEvents = triggers(workflow["on"]).filter((event) =>
        [
          "push",
          "merge_group",
          "release",
          "schedule",
          "workflow_dispatch",
        ].includes(event),
      );
      if (protectedEvents.length === 0) {
        return [];
      }
      const jobs = isRecord(workflow["jobs"])
        ? Object.values(workflow["jobs"])
        : [];
      return [workflow, ...jobs].flatMap((owner) => {
        if (!isRecord(owner) || !isRecord(owner["concurrency"])) {
          return [];
        }
        const concurrency = owner["concurrency"];
        const group = concurrency["group"];
        if (owner === workflow && hasMainBranchConcurrency(workflow)) {
          return [];
        }
        // These workflows deliberately supersede builds/deploys or manual
        // CI on one branch. Staging builds supersede only a build of the
        // same commit. Promotion itself still must finish.
        const deliberate =
          (file === "deploy-staging.yml" &&
            [
              `staging-api-build-\${{ needs.resolve.outputs.sha }}`,
              `staging-web-build-\${{ needs.resolve.outputs.sha }}`,
            ].includes(String(group))) ||
          (file === "deploy-landing.yml" &&
            group === `deploy-landing-\${{ github.ref }}`) ||
          (file === "manual-checks.yml" &&
            group === `manual-check-\${{ github.ref }}-\${{ inputs.check }}`);
        if (deliberate) {
          return [];
        }
        const cancel = concurrency["cancel-in-progress"];
        return cancel === true ||
          (typeof cancel === "string" &&
            protectedEvents.some(
              (event) =>
                !(
                  (file === "ci.yml" || file === "release-rehearsal.yml") &&
                  owner === workflow &&
                  event === "workflow_dispatch"
                ) && cancel.includes(`github.event_name == '${event}'`),
            ))
          ? [`${file}: protected event can cancel a run`]
          : [];
      });
    });
    expect(problems).toEqual([]);
  });

  test("reads every trigger spelling", () => {
    expect(runsOnPullRequests({ on: "pull_request" })).toBe(true);
    expect(runsOnPullRequests({ on: ["push", "pull_request_review"] })).toBe(
      true,
    );
    expect(runsOnPullRequests({ on: { pull_request: null } })).toBe(true);
    expect(runsOnPullRequests({ on: { push: null, schedule: [] } })).toBe(
      false,
    );
  });

  test("main analysis supersedes its branch while review events retain pull request identity", () => {
    const workflow = {
      on: { push: { branches: ["main"] }, pull_request: null, schedule: [] },
      concurrency: {
        group: `\${{ github.workflow }}-\${{ github.ref }}`,
        "cancel-in-progress": true,
      },
    };
    expect(concurrencyProblems(workflow)).toEqual([]);
    for (const event of [
      "pull_request_review",
      "pull_request_review_comment",
      "issue_comment",
    ]) {
      expect(
        concurrencyProblems({
          ...workflow,
          on: { ...workflow.on, [event]: null },
        }),
      ).toEqual([expect.stringContaining("does not identify")]);
    }
    expect(
      concurrencyProblems({
        ...workflow,
        on: { pull_request: null, schedule: [] },
      }),
    ).not.toEqual([]);
    expect(
      concurrencyProblems({
        ...workflow,
        concurrency: { ...workflow.concurrency, "cancel-in-progress": false },
      }),
    ).toEqual([expect.stringContaining("cancel superseded analysis")]);
  });

  test("rejects a workflow whose runs would not supersede each other", () => {
    const on = { pull_request: null };
    expect(concurrencyProblems({ on })).toHaveLength(1);
    // The string form never cancels a run in progress.
    expect(
      concurrencyProblems({ on, concurrency: `ci-\${{ github.ref }}` }),
    ).toHaveLength(1);
    // One group for every pull request: each run cancels another's.
    expect(
      concurrencyProblems({
        on,
        concurrency: { group: "guard", "cancel-in-progress": true },
      }),
    ).toEqual([expect.stringContaining("not keyed per pull request")]);
    expect(
      concurrencyProblems({
        on,
        concurrency: {
          group: `\${{ github.workflow }}-\${{ github.event.pull_request.number }}`,
          "cancel-in-progress": false,
        },
      }),
    ).toEqual([expect.stringContaining("cancel only")]);
  });

  test.each([
    ["pull_request", `\${{ github.workflow }}-\${{ github.ref }}`],
    // Two forks can push branches of the same name.
    ["pull_request", `\${{ github.workflow }}-\${{ github.head_ref }}`],
    // Only the branch name, shared by every pull request from it.
    ["pull_request", `\${{ github.workflow }}-\${{ github.ref_name }}`],
    // The issue number identifies a pull request only on a comment trigger.
    [
      "pull_request",
      `\${{ github.workflow }}-\${{ github.event.issue.number }}`,
    ],
  ])("rejects a %s group keyed as %s", (event, group) => {
    expect(
      concurrencyProblems({
        on: { [event]: null },
        concurrency: { group, "cancel-in-progress": true },
      }),
    ).toEqual([expect.stringContaining("not keyed per pull request")]);
  });

  test.each([
    [
      ["pull_request"],
      `\${{ github.workflow }}-\${{ github.event.pull_request.number }}`,
    ],
    [["pull_request"], `\${{ github.workflow }}-\${{ github.event.number }}`],
  ])("accepts %p grouped as %s", (events, group) => {
    expect(
      concurrencyProblems({
        on: events,
        concurrency: { group, "cancel-in-progress": true },
      }),
    ).toEqual([]);
  });

  test("isolates protected events from superseded PR runs", () => {
    for (const event of [
      "push",
      "merge_group",
      "release",
      "schedule",
      "workflow_dispatch",
    ]) {
      const workflow = {
        on: { pull_request: null, [event]: null },
        concurrency: {
          group: `\${{ github.workflow }}-\${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || format('run-{0}', github.run_id) }}`,
          "cancel-in-progress": `\${{ github.event_name == 'pull_request' }}`,
        },
      };
      expect(concurrencyProblems(workflow)).toEqual([]);
      expect(
        concurrencyProblems({
          ...workflow,
          concurrency: { ...workflow.concurrency, "cancel-in-progress": true },
        }),
      ).toEqual([expect.stringContaining("cancel only")]);
      expect(
        concurrencyProblems({
          ...workflow,
          concurrency: {
            ...workflow.concurrency,
            group: `pr-\${{ github.event.pull_request.number }}`,
          },
        }),
      ).toEqual([expect.stringContaining("unique concurrency group")]);
    }
  });

  test("accepts a per pull request group that cancels in progress", () => {
    expect(
      concurrencyProblems({
        on: { pull_request: { types: ["labeled"] } },
        concurrency: {
          group: `\${{ github.workflow }}-\${{ github.event.pull_request.number }}`,
          "cancel-in-progress": true,
        },
      }),
    ).toEqual([]);
  });
});

type ConcurrencyContext = {
  workflow: string;
  event_name: string;
  ref: string;
  run_id: number;
  run_attempt?: string;
  inputs?: { base_ref?: string };
  event: {
    action?: string;
    pull_request?: { number: number; head: { sha: string } };
    label?: { name: string };
  };
};
const concurrencyValueFor = async (
  file: string,
  key: "group" | "cancel-in-progress",
  github: ConcurrencyContext,
) => {
  const workflow: unknown = Bun.YAML.parse(
    await Bun.file(new URL(file, WORKFLOWS_URL)).text(),
  );
  if (!isRecord(workflow) || !isRecord(workflow["concurrency"])) {
    throw new Error("Missing concurrency");
  }
  const value = workflow["concurrency"][key];
  if (typeof value !== "string") {
    return value;
  }
  // These group expressions use the same short-circuit/string operations
  // as JavaScript. Execute the actual file, rather than a copied key.
  return value.replace(/\$\{\{(.*?)\}\}/gu, (_match, expression: string) =>
    String(
      new Script(expression).runInNewContext({
        github,
        inputs: { base_ref: github.inputs?.base_ref ?? "" },
        contains: (members: readonly string[], candidate: string) =>
          members.includes(candidate),
        fromJSON: (serialized: string) => JSON.parse(serialized),
        format: (template: string, ...values: (string | number)[]) =>
          template.replace(/\{(\d+)\}/gu, (_placeholder, index: string) =>
            String(values.at(Number(index)) ?? ""),
          ),
      }),
    ),
  );
};
const groupFor = async (file: string, github: ConcurrencyContext) =>
  concurrencyValueFor(file, "group", github);
const recording = {
  workflow: "Record network baseline",
  event_name: "pull_request",
  ref: "refs/pull/12/merge",
  run_id: 1,
  event: {
    pull_request: { number: 12, head: { sha: "head-one" } },
    label: { name: "baseline:record" },
  },
};

test.each([
  ["local-run-e2e.yml", "Local run browser suite"],
  ["release-rehearsal.yml", "Release rehearsal"],
])(
  "%s keeps each main push independent of later pushes",
  async (file, workflow) => {
    const push = {
      workflow,
      event_name: "push",
      ref: "refs/heads/main",
      run_id: 1,
      event: {},
    };
    expect(await groupFor(file, push)).not.toBe(
      await groupFor(file, { ...push, run_id: 2 }),
    );
    expect(
      String(await concurrencyValueFor(file, "cancel-in-progress", push)),
    ).toBe("false");
  },
);

test("local browser runs supersede only the same pull request", async () => {
  const file = "local-run-e2e.yml";
  const request = { ...recording, workflow: "Local run browser suite" };
  const key = await groupFor(file, request);
  expect(
    await groupFor(file, {
      ...request,
      run_id: 2,
      event: { pull_request: { number: 12, head: { sha: "head-two" } } },
    }),
  ).toBe(key);
  expect(
    String(await concurrencyValueFor(file, "cancel-in-progress", request)),
  ).toBe("true");
  expect(
    await groupFor(file, {
      ...request,
      ref: "refs/pull/13/merge",
      event: { pull_request: { number: 13, head: { sha: "head-two" } } },
    }),
  ).not.toBe(key);
  expect(
    await groupFor(file, {
      ...request,
      event_name: "push",
      ref: "refs/heads/main",
      event: {},
      run_id: 12,
    }),
  ).not.toBe(key);
});

// A called workflow sees its caller's name and event. In the caller's own
// group it would wait for the run that waits for it.
test("the nightly call of the local browser runs never waits for its caller", async () => {
  for (const event_name of ["schedule", "workflow_dispatch"]) {
    const night = {
      workflow: "Core journeys",
      event_name,
      ref: "refs/heads/main",
      run_id: 1,
      event: {},
    };
    const called = await groupFor("local-run-e2e.yml", night);
    expect(called).not.toBe(await groupFor("core-journeys.yml", night));
    expect(called).not.toBe(
      await groupFor("local-run-e2e.yml", { ...night, run_id: 2 }),
    );
    expect(
      String(
        await concurrencyValueFor(
          "local-run-e2e.yml",
          "cancel-in-progress",
          night,
        ),
      ),
    ).toBe("false");
  }
});

test("manual release rehearsals supersede only dispatches on the same ref", async () => {
  const file = "release-rehearsal.yml";
  const dispatch = {
    workflow: "Release rehearsal",
    event_name: "workflow_dispatch",
    ref: "refs/heads/main",
    run_id: 1,
    event: {},
  };
  const key = await groupFor(file, dispatch);
  expect(await groupFor(file, { ...dispatch, run_id: 2 })).toBe(key);
  expect(
    String(await concurrencyValueFor(file, "cancel-in-progress", dispatch)),
  ).toBe("true");
  expect(
    await groupFor(file, { ...dispatch, ref: "refs/heads/topic" }),
  ).not.toBe(key);
  expect(await groupFor(file, { ...dispatch, event_name: "push" })).not.toBe(
    key,
  );
});

test("main recordings serialize without cancelling a committed baseline", async () => {
  const source = await Bun.file(
    new URL("network-baseline-record.yml", WORKFLOWS_URL),
  ).text();
  const parsed: unknown = Bun.YAML.parse(source);
  expect(isRecord(parsed) && parsed["concurrency"]).toMatchObject({
    "cancel-in-progress": false,
  });
  const main = {
    ...recording,
    event_name: "push",
    ref: "refs/heads/main",
    event: {},
  };
  expect(await groupFor("network-baseline-record.yml", main)).toBe(
    await groupFor("network-baseline-record.yml", { ...main, run_id: 2 }),
  );
});

test("unrelated labels cannot supersede baseline recording requests", async () => {
  const file = "network-baseline-request.yml";
  const request = {
    ...recording,
    workflow: "Request network baseline",
    event_name: "pull_request",
  };
  const group = await groupFor(file, request);
  expect(group).toBe("Request network baseline-pr-12");
  expect(await groupFor(file, { ...request, run_id: 2 })).toBe(group);
  const unrelated = {
    ...request,
    event: { ...request.event, label: { name: "unrelated" } },
  };
  expect(await groupFor(file, unrelated)).not.toBe(group);
  expect(await groupFor(file, { ...unrelated, run_id: 2 })).not.toBe(
    await groupFor(file, unrelated),
  );
});

test("manual CI replaces the same branch while PRs and merge groups stay isolated", async () => {
  const file = "ci.yml";
  const dispatch = {
    ...recording,
    workflow: "CI Checks",
    event_name: "workflow_dispatch",
    ref: "refs/heads/topic",
    event: {},
  };
  const key = await groupFor(file, dispatch);
  expect(await groupFor(file, { ...dispatch, run_id: 2 })).toBe(key);
  expect(
    await groupFor(file, { ...dispatch, ref: "refs/heads/other" }),
  ).not.toBe(key);
  expect(
    await groupFor(file, {
      ...dispatch,
      event_name: "pull_request",
      event: recording.event,
    }),
  ).not.toBe(key);
  const merge = { ...dispatch, event_name: "merge_group" };
  expect(await groupFor(file, { ...merge, run_id: 2 })).not.toBe(
    await groupFor(file, merge),
  );
});

test("CI metadata events cannot cancel the code run for the same head", async () => {
  const file = "ci.yml";
  const codeRun = {
    ...recording,
    workflow: "CI Checks",
    run_attempt: "1",
    event: { ...recording.event, action: "synchronize" },
  };
  const metadataRun = {
    ...codeRun,
    event: { ...codeRun.event, action: "labeled" },
  };

  expect(await groupFor(file, codeRun)).toBe("CI Checks-pr-12");
  expect(await groupFor(file, metadataRun)).toBe(
    "CI Checks-pr-12-head-one-meta",
  );
  expect(await concurrencyValueFor(file, "cancel-in-progress", codeRun)).toBe(
    "true",
  );
  expect(
    await concurrencyValueFor(file, "cancel-in-progress", metadataRun),
  ).toBe("false");
  expect(
    await groupFor(file, {
      ...metadataRun,
      event: {
        ...metadataRun.event,
        pull_request: { number: 12, head: { sha: "head-two" } },
      },
    }),
  ).not.toBe(await groupFor(file, metadataRun));
  // Re-run attempts of metadata runs of one head never share a group, so
  // none of them replaces another while pending.
  const reruns = await Promise.all(
    [2, 3, 4].map(async (run_id) =>
      groupFor(file, { ...metadataRun, run_id, run_attempt: "2" }),
    ),
  );
  expect(new Set([...reruns, await groupFor(file, metadataRun)]).size).toBe(4);
  expect(
    await concurrencyValueFor(file, "cancel-in-progress", {
      ...metadataRun,
      run_attempt: "2",
    }),
  ).toBe("false");
  // A draft runs no CI, so ready_for_review is the first code run, and a
  // prove-fix label changes the suites: both stay in the code-run group.
  for (const event of [
    { ...codeRun.event, action: "ready_for_review" },
    { ...codeRun.event, action: "labeled", label: { name: "prove-fix" } },
  ]) {
    expect(await groupFor(file, { ...codeRun, event })).toBe("CI Checks-pr-12");
    expect(
      await concurrencyValueFor(file, "cancel-in-progress", {
        ...codeRun,
        event,
      }),
    ).toBe("true");
  }
  for (const event of [
    { ...codeRun.event, action: "auto_merge_enabled" },
    { ...codeRun.event, action: "labeled", label: { name: "merge-armed" } },
    { ...codeRun.event, action: "unlabeled", label: { name: "merge-armed" } },
  ]) {
    const armed = { ...codeRun, event };
    expect(await groupFor(file, armed)).toBe("CI Checks-pr-12-head-one-meta");
    expect(await concurrencyValueFor(file, "cancel-in-progress", armed)).toBe(
      "false",
    );
  }
});

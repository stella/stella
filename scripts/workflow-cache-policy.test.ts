import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { API } from "tsrs/async";
import { toRootedFilePath } from "tsrs/path";
import * as v from "valibot";

import { CACHE_SAVE_REVISION } from "./ci-store-save";
import { storeSaverCensus } from "./ci-store-save-policy";
import { guardEnforcesLine } from "./guard-rollouts";
import { CI_INSTALL_ACTION, CI_STORE_SAVE_ACTION } from "./workflow-actions";
import {
  BUN_SETUP_EXEMPTIONS,
  CACHE_SAVE_EXEMPTIONS,
  jobCachePolicy,
  jobLines,
  MAIN_ONLY_BUN_CACHE_SAVE,
  MAIN_ONLY_CACHE_SAVE_GUARD,
  usedBunSetupExemptions,
  usedCacheSaveExemptions,
  workflowCacheProblems,
} from "./workflow-cache-policy.ts";

const raw = { uses: "oven-sh/setup-bun@fixture", with: { "no-cache": true } };
const cached = {
  uses: "stella/.github/actions/setup-bun-cached@fixture",
  with: { "install-cache": "none" },
};
const NO_CACHE_PROBLEM =
  "job 'fixture': oven-sh/setup-bun no-cache: true only turns off the cached Bun executable (setup-bun has no package cache), so every run downloads Bun from GitHub releases and fails whenever they do; drop it, or list the job in CACHE_FREE_BUN_JOBS (scripts/workflow-cache-policy.ts) with why it must restore no cache";

test("setup-bun no-cache is allowed only where a job must restore no cache", () => {
  const job = (fields: Record<string, unknown> = {}) => ({
    ...fields,
    steps: [raw],
  });
  const problems = (
    on: string[],
    fields: Record<string, unknown> = {},
    file?: string,
  ) => workflowCacheProblems({ on, jobs: { fixture: job(fields) } }, file);
  // An ordinary job keeps the cached executable; no-cache would only make it
  // download Bun from GitHub releases on every run.
  expect(problems(["pull_request"])).toEqual([NO_CACHE_PROBLEM]);
  expect(
    problems(["merge_group"], { permissions: { contents: "read" } }),
  ).toEqual([NO_CACHE_PROBLEM]);
  // Default-scope and publish-chain jobs restore no cache by structure.
  expect(problems(["workflow_run"])).toEqual([]);
  expect(problems(["push"], { permissions: { "id-token": "write" } })).toEqual(
    [],
  );
  expect(problems(["push"], { permissions: { contents: "write" } })).toEqual(
    [],
  );
  // A listed job is exempt only under its own file and job id.
  const listed = ".github/workflows/release-rehearsal.yml";
  expect(problems(["push"], {}, listed)).toEqual([NO_CACHE_PROBLEM]);
  expect(
    workflowCacheProblems({ on: ["push"], jobs: { rehearse: job() } }, listed),
  ).toEqual([]);
  expect(
    workflowCacheProblems(
      { on: ["push"], jobs: { rehearse: job() } },
      ".github/workflows/ci.yml",
    ),
  ).toEqual([NO_CACHE_PROBLEM.replace("'fixture'", "'rehearse'")]);
});

test("raw Bun setup outside the shared install owner needs a listed reason", () => {
  const setup = {
    uses: raw.uses,
    with: { "bun-version-file": "package.json" },
  };
  const workflow = {
    on: ["pull_request"],
    jobs: { "regenerate-scope": { steps: [setup] } },
  };
  const problem =
    "job 'regenerate-scope': raw Bun setup needs the shared install-cache action";
  expect(workflowCacheProblems(workflow)).toEqual([problem]);
  expect(
    workflowCacheProblems(workflow, ".github/workflows/autofix.yml"),
  ).toEqual([]);
  expect(workflowCacheProblems(workflow, ".github/workflows/ci.yml")).toEqual([
    problem,
  ]);
});

test("the simulator installs only the frozen mobile closure", () => {
  const file = ".github/workflows/mobile-share-journey.yml";
  const install =
    "bash scripts/retry.sh bun install --frozen-lockfile --ignore-scripts --filter '@stll/mobile...' --filter '!stella'";
  const problems = (...commands: string[]) =>
    workflowCacheProblems(
      {
        on: ["workflow_dispatch"],
        jobs: {
          share: {
            steps: [{ uses: raw.uses }, ...commands.map((run) => ({ run }))],
          },
        },
      },
      file,
    );
  expect(problems(install)).toEqual([]);
  expect(problems()).toHaveLength(1);
  expect(problems(install.replace("@stll/mobile...", "*"))).toHaveLength(1);
  expect(problems(install, "bun install")).toHaveLength(1);
});

test("parallel groups cannot hide cache writers from protected jobs", () => {
  const cache = { uses: "actions/cache@fixture", with: { path: "dist" } };
  const workflow = {
    on: ["workflow_run"],
    jobs: { fixture: { steps: [{ parallel: [{ parallel: [cache] }] }] } },
  };
  expect(workflowCacheProblems(workflow)).toHaveLength(1);
  expect(workflowCacheProblems(workflow).at(0)).toContain("saves a cache");
});

test("raw setup and cache prohibition share the same job classification", () => {
  for (const protection of [
    "default-scope",
    "cold-install",
    "no-cache",
  ] as const) {
    const workflow = {
      on: protection === "default-scope" ? ["workflow_run"] : ["pull_request"],
    };
    const contract =
      protection === "cold-install"
        ? [{ uses: "./.github/actions/safe-chain" }]
        : [];
    const job = { steps: [...contract, raw] };
    expect(jobCachePolicy({ workflow, job })).toBe(protection);
    // Only default-scope jobs may skip the Bun executable cache by structure.
    expect(
      workflowCacheProblems({ ...workflow, jobs: { fixture: job } }),
    ).toEqual(protection === "default-scope" ? [] : [NO_CACHE_PROBLEM]);
    // Preserve explicit runtime policy when replacing its setup implementation.
    const mutated = {
      steps: [
        ...contract,
        { ...cached, with: { ...raw.with, ...cached.with } },
      ],
    };
    expect(jobCachePolicy({ workflow, job: mutated })).toBe(protection);
    expect(
      workflowCacheProblems({ ...workflow, jobs: { fixture: mutated } }),
    ).toHaveLength(1);
  }
});

test("ordinary installs reject raw setup and accept the cached owner", () => {
  const workflow = { on: ["pull_request"] };
  const job = { steps: [{ uses: raw.uses }] };
  expect(jobCachePolicy({ workflow, job })).toBe("install-cache");
  expect(
    workflowCacheProblems({ ...workflow, jobs: { fixture: job } }),
  ).toHaveLength(1);
  expect(
    workflowCacheProblems({
      ...workflow,
      jobs: { fixture: { steps: [cached] } },
    }),
  ).toEqual([]);
});

test("Windows and macOS jobs let main alone save the Bun executable", () => {
  const problems = (runner: string, step: object, matrix?: object) =>
    workflowCacheProblems({
      on: ["pull_request"],
      jobs: {
        fixture: {
          "runs-on": runner,
          strategy: { matrix },
          steps: [step, { uses: CI_INSTALL_ACTION }],
        },
      },
    });
  const warm = {
    ...cached,
    with: { ...cached.with, "executable-cache": "warm" },
  };
  const perRef = { uses: raw.uses };
  const matrix = { include: [{ os: "windows-latest" }] };
  for (const [runner, rows] of [
    ["windows-latest"],
    ["macos-15"],
    ["xcode-27"],
    [`\${{ matrix.os }}`, matrix],
  ] as const) {
    expect(problems(runner, perRef, rows), runner).toHaveLength(1);
    expect(problems(runner, cached, rows), runner).toHaveLength(1);
    expect(problems(runner, warm, rows), runner).toEqual([]);
  }
  expect(problems("ubuntu-latest", perRef)).toEqual([]);
});

test("raw pinned Bun setup is allowed only alongside the scoped install owner", () => {
  const pinnedRaw = {
    uses: "oven-sh/setup-bun@0123456789abcdef0123456789abcdef01234567",
  };
  const owner = { uses: CI_INSTALL_ACTION };
  const installWorkflow = { on: ["pull_request"] };
  expect(
    workflowCacheProblems({
      ...installWorkflow,
      jobs: { fixture: { steps: [pinnedRaw] } },
    }),
  ).toContain(
    "job 'fixture': raw Bun setup needs the shared install-cache action",
  );
  expect(
    workflowCacheProblems({
      ...installWorkflow,
      jobs: {
        fixture: {
          steps: [pinnedRaw, { uses: `${CI_INSTALL_ACTION}/` }],
        },
      },
    }),
  ).not.toEqual([]);
  expect(
    workflowCacheProblems({
      ...installWorkflow,
      jobs: { fixture: { steps: [pinnedRaw, owner] } },
    }),
  ).toEqual([]);
  const forbidden = [
    {
      workflow: { on: ["workflow_run"] },
      steps: [pinnedRaw, owner],
      policy: "default-scope",
    },
    {
      workflow: { on: ["pull_request"] },
      steps: [{ uses: "./.github/actions/safe-chain" }, pinnedRaw, owner],
      policy: "cold-install",
    },
    {
      workflow: { on: ["pull_request"] },
      steps: [{ ...raw, uses: pinnedRaw.uses }, owner],
      policy: "no-cache",
    },
    {
      workflow: { on: ["pull_request"] },
      steps: [pinnedRaw, owner],
      policy: "publish-chain",
      permissions: { contents: "write" },
    },
  ] as const;
  for (const { workflow, steps, policy, ...jobFields } of forbidden) {
    const job = { ...jobFields, steps };
    expect(jobCachePolicy({ workflow, job })).toBe(policy);
    expect(
      workflowCacheProblems({ ...workflow, jobs: { fixture: job } }),
    ).toContain(
      `job 'fixture': scoped install cache is forbidden by ${policy} policy`,
    );
  }
});

test("all committed workflows and composite actions obey the shared cache policy", () => {
  const enforcesSaves = (file: string, source: string) => (job: string) =>
    jobLines(source, job).some((line) =>
      guardEnforcesLine({ guard: MAIN_ONLY_CACHE_SAVE_GUARD, file, line }),
    );
  const root = fileURLToPath(new URL("../", import.meta.url));
  const files = [
    ...new Bun.Glob(".github/workflows/*.{yml,yaml}").scanSync({ cwd: root }),
  ];
  expect(files.length).toBeGreaterThan(0);
  const exemptions: string[] = [];
  const saveExemptions: string[] = [];
  const problems = files.flatMap((file) => {
    const source = readFileSync(`${root}/${file}`, "utf-8");
    const workflow: unknown = Bun.YAML.parse(source);
    exemptions.push(...usedBunSetupExemptions(file, workflow));
    saveExemptions.push(...usedCacheSaveExemptions(file, workflow));
    return workflowCacheProblems(
      workflow,
      file,
      enforcesSaves(file, source),
    ).map((problem) => `${file}: ${problem}`);
  });
  const actions = [
    ...new Bun.Glob(".github/actions/**/action.{yml,yaml}").scanSync({
      cwd: root,
    }),
  ];
  for (const file of actions) {
    const source = readFileSync(`${root}/${file}`, "utf-8");
    const action: unknown = Bun.YAML.parse(source);
    if (typeof action !== "object" || action === null) {
      continue;
    }
    const runs: unknown = Reflect.get(action, "runs");
    if (
      typeof runs !== "object" ||
      runs === null ||
      Reflect.get(runs, "using") !== "composite"
    ) {
      continue;
    }
    const workflow = {
      jobs: { composite: { steps: Reflect.get(runs, "steps") } },
    };
    exemptions.push(...usedBunSetupExemptions(file, workflow));
    saveExemptions.push(...usedCacheSaveExemptions(file, workflow));
    problems.push(
      ...workflowCacheProblems(workflow, file, enforcesSaves(file, source)).map(
        (problem) => `${file}: ${problem}`,
      ),
    );
  }
  expect(problems).toEqual([]);
  // A listed exemption that no committed job needs any more must go.
  expect(exemptions.toSorted()).toEqual(BUN_SETUP_EXEMPTIONS.toSorted());
  expect(saveExemptions.toSorted()).toEqual(CACHE_SAVE_EXEMPTIONS.toSorted());
});

test("the main-only rollout reads a job's own lines and narrows no other rule", () => {
  const source = [
    "on: [pull_request]",
    "jobs:",
    "  first:",
    "    steps:",
    "      - uses: actions/cache/save@fixture",
    "",
    "  # A note between jobs.",
    "  second:",
    "    steps:",
    "      - uses: actions/cache/save@fixture",
    "",
  ].join("\n");
  expect(jobLines(source, "first")).toEqual([3, 4, 5, 6, 7]);
  expect(jobLines(source, "second")).toEqual([8, 9, 10, 11]);
  const action = "runs:\n  using: composite\n  steps: []";
  expect(jobLines(action, "composite")).toEqual([1, 2, 3]);

  const saves: unknown = Bun.YAML.parse(source);
  expect(workflowCacheProblems(saves)).toHaveLength(2);
  expect(
    workflowCacheProblems(saves, undefined, (job) => job === "second"),
  ).toEqual([expect.stringContaining("job 'second'")]);
  const bunStore = {
    uses: "actions/cache/save@fixture",
    with: { path: "~/.bun/install/cache" },
  };
  expect(
    workflowCacheProblems(
      { on: ["pull_request"], jobs: { fixture: { steps: [bunStore] } } },
      undefined,
      () => false,
    ),
  ).toEqual(["job 'fixture': Bun install cache saves must be main-only"]);
});

const COMBINED_CACHE_PROBLEM =
  "job 'fixture': actions/cache@fixture saves a cache on every ref; split it into actions/cache/restore and an actions/cache/save step whose if requires github.ref == 'refs/heads/main'";
const unguardedSaveProblem = (reason: string) =>
  `job 'fixture': ${reason}, which must be main-only; require github.ref == 'refs/heads/main' in the step's if (or make cache-to empty elsewhere), or list the step in UNGUARDED_CACHE_SAVES (scripts/workflow-cache-policy.ts) with why it may run on other refs`;

test("ordinary jobs restore a cache on every ref and save it on main alone", () => {
  const path = "target";
  const problems = (step: object, job: object = {}, file?: string) =>
    workflowCacheProblems(
      { on: ["pull_request"], jobs: { fixture: { ...job, steps: [step] } } },
      file,
    );
  expect(
    problems({ uses: "actions/cache/restore@fixture", with: { path } }),
  ).toEqual([]);
  // A main-only combined step would not restore anywhere else.
  for (const condition of [undefined, "github.ref == 'refs/heads/main'"]) {
    expect(
      problems({
        uses: "actions/cache@fixture",
        if: condition,
        with: { path },
      }),
    ).toEqual([COMBINED_CACHE_PROBLEM]);
  }
  const writers = [
    [{ uses: "actions/cache/save@fixture" }, "saves a cache"],
    [{ uses: CI_STORE_SAVE_ACTION }, "saves a cache"],
    [{ uses: "Swatinem/rust-cache@fixture" }, "saves a cache"],
    [
      { uses: "baptiste0928/cargo-install@fixture" },
      "saves the binaries it installs",
    ],
    [
      { uses: "actions/setup-go@fixture" },
      "caches by default unless cache is false",
    ],
    [
      { uses: "actions/setup-node@fixture", with: { cache: "npm" } },
      "saves a cache through its cache input",
    ],
  ] as const;
  for (const [writer, effect] of writers) {
    const problem = unguardedSaveProblem(`${writer.uses} ${effect}`);
    for (const condition of [
      "github.ref == 'refs/heads/main'",
      MAIN_ONLY_BUN_CACHE_SAVE,
      "github.ref == 'refs/heads/main' && steps.cache.outputs.cache-hit != 'true'",
      "always() && (github.ref == 'refs/heads/main' && success())",
    ]) {
      expect(problems({ ...writer, if: condition }), condition).toEqual([]);
      // Every step of a main-only job is main-only.
      expect(problems(writer, { if: condition }), condition).toEqual([]);
    }
    for (const condition of [
      undefined,
      "success()",
      "steps.cache.outputs.cache-hit != 'true'",
      "github.event_name == 'push'",
      "github.ref != 'refs/heads/main'",
      "github.ref == 'refs/heads/main' || github.event_name == 'merge_group'",
      "!startsWith(github.ref, 'refs/pull/')",
      "startsWith(github.ref, 'refs/heads/main')",
      "contains(github.ref, 'main')",
      "github.ref == 'refs/heads/master'",
      // Any other test of the ref may hold on some ref, whichever it names.
      "github.ref == 'refs/heads/main' || github.ref == 'refs/heads/release'",
      "github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/heads/release/')",
      "github.ref == 'refs/heads/main' || contains(fromJSON('[\"refs/heads/release\"]'), github.ref)",
      "github.ref == 'refs/heads/main' || (startsWith(github.ref, 'refs/heads/r') && endsWith(github.ref, 'e'))",
      "!(github.ref == 'refs/heads/main')",
      "github.ref_name == 'main'",
    ]) {
      expect(problems({ ...writer, if: condition }), condition).toEqual([
        problem,
      ]);
    }
  }
  // Steps that write no cache need no guard.
  for (const step of [
    { uses: "actions/setup-go@fixture", with: { cache: false } },
    { uses: "actions/setup-node@fixture" },
    { uses: "docker/build-push-action@fixture" },
    {
      uses: "docker/build-push-action@fixture",
      with: { "cache-from": "type=gha", "cache-to": "type=registry,ref=x" },
    },
  ]) {
    expect(problems(step), step.uses).toEqual([]);
  }
  // A listed save is exempt only under its own file, job and step.
  const listed = CACHE_SAVE_EXEMPTIONS.at(0)?.split("#") ?? [];
  const [file, job, name] = listed;
  if (file === undefined || job === undefined || name === undefined) {
    expect.unreachable("Missing listed cache save");
  }
  const save = { name, uses: "actions/cache/save@fixture" };
  const listedProblems = (step: object, jobId: string, workflowFile: string) =>
    workflowCacheProblems(
      { on: ["pull_request"], jobs: { [jobId]: { steps: [step] } } },
      workflowFile,
    );
  expect(listedProblems(save, job, file)).toEqual([]);
  expect(
    listedProblems({ ...save, name: `${name} again` }, job, file),
  ).toHaveLength(1);
  expect(listedProblems(save, "other", file)).toHaveLength(1);
  expect(listedProblems(save, job, "other.yml")).toHaveLength(1);
});

test("BuildKit cache-to type=gha is forbidden on every ref, in both action inputs and shell steps", () => {
  const problems = (step: object) =>
    workflowCacheProblems({
      on: ["push"],
      jobs: {
        fixture: {
          steps: [step],
        },
      },
    });
  const expression = (body: string) => `\${{ ${body} }}`;
  const main = "github.ref == 'refs/heads/main'";
  const expected = [
    "job 'fixture': BuildKit cache-to type=gha is forbidden; exporting image layers to the Actions cache stalls builds and exhausts the shared cache quota (use type=registry or omit cache-to)",
  ];
  for (const cacheTo of [
    "type=gha,mode=max",
    expression(`${main} && 'type=gha,mode=max' || ''`),
    "mode=max,scope=legal-atlas-runner,type=gha",
    "type=registry,ref=ghcr.io/stella/x:cache\ntype=gha,mode=max",
  ]) {
    expect(
      problems({
        uses: "docker/build-push-action@fixture",
        with: { "cache-to": cacheTo },
      }),
      cacheTo,
    ).toEqual(expected);
  }
  for (const run of [
    "docker buildx build --cache-to type=gha,mode=max .",
    "docker buildx build --cache-to=mode=max,type=gha .",
  ]) {
    expect(problems({ run }), run).toEqual(expected);
  }
  for (const allowed of [
    {
      uses: "docker/build-push-action@fixture",
      with: { "cache-to": "type=registry,ref=ghcr.io/stella/x:cache,mode=max" },
    },
    { uses: "docker/build-push-action@fixture", with: { push: false } },
    {
      run: "docker buildx build --cache-to type=registry,ref=ghcr.io/stella/x:cache .",
    },
  ]) {
    expect(problems(allowed)).toEqual([]);
  }
});

test("every committed cache save writes the paths its job restores", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const jobSchema = v.object({
    steps: v.optional(
      v.array(
        v.object({
          uses: v.optional(v.string(), ""),
          with: v.optional(v.record(v.string(), v.unknown()), {}),
        }),
      ),
      [],
    ),
  });
  const documentSchema = v.object({
    jobs: v.optional(v.record(v.string(), jobSchema), {}),
    runs: v.optional(jobSchema),
  });
  const files = [
    ".github/workflows/*.{yml,yaml}",
    ".github/actions/**/action.{yml,yaml}",
  ].flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: root })]);
  const saves = files.flatMap((file) => {
    const { jobs, runs } = v.parse(
      documentSchema,
      Bun.YAML.parse(readFileSync(`${root}/${file}`, "utf-8")),
    );
    return [
      ...Object.entries(jobs),
      ...(runs === undefined ? [] : [["composite", runs] as const]),
    ].flatMap(([id, { steps }]) => {
      const restored = steps
        .filter(({ uses }) => uses.startsWith("actions/cache/restore@"))
        .map((step) => step.with["path"]);
      return steps
        .filter(({ uses }) => uses.startsWith("actions/cache/save@"))
        .map((step) => ({
          save: `${file}#${id}`,
          path: step.with["path"],
          restored,
        }));
    });
  });
  expect(saves.length).toBeGreaterThan(0);
  for (const { save, path, restored } of saves) {
    expect(restored, save).toContain(path);
  }
});

test("the Bun setup keeps no package store", () => {
  for (const mode of [undefined, "actions", "runner"]) {
    expect(
      workflowCacheProblems({
        on: ["pull_request"],
        jobs: {
          fixture: {
            steps: [
              {
                ...cached,
                with: { "install-cache": mode, save: MAIN_ONLY_BUN_CACHE_SAVE },
              },
            ],
          },
        },
      }),
    ).toEqual(["job 'fixture': set install-cache: none on the Bun setup"]);
  }
});

test("a workflow's own Bun store saves need the exact main boundary", () => {
  for (const path of [
    "~/.bun",
    "~/.bun/install",
    "~/.bun/install/",
    "~\\.bun\\install",
    "~/.bun/install/cache",
    "~/.bun/install/cache/package/archive",
    "~\\.bun\\install\\cache",
    "other/cache\n~/.bun/install/cache",
  ]) {
    const restore = { uses: "actions/cache/restore@fixture", with: { path } };
    const save = { uses: "actions/cache/save@fixture", with: { path } };
    expect(
      workflowCacheProblems({
        jobs: {
          fixture: {
            steps: [restore, { ...save, if: MAIN_ONLY_BUN_CACHE_SAVE }],
          },
        },
      }),
    ).toEqual([]);
    expect(
      workflowCacheProblems({ jobs: { fixture: { steps: [save] } } }),
    ).toEqual(["job 'fixture': Bun install cache saves must be main-only"]);
    expect(
      workflowCacheProblems({
        jobs: {
          fixture: {
            steps: [
              {
                ...save,
                uses: "actions/cache@fixture",
                if: MAIN_ONLY_BUN_CACHE_SAVE,
              },
            ],
          },
        },
      }),
    ).toEqual(["job 'fixture': split Bun cache restore from main-only save"]);
  }
  for (const path of ["~/.bun/bin", "~/.bun/install/other", "~/.bun-other"]) {
    expect(
      workflowCacheProblems({
        jobs: {
          fixture: {
            steps: [{ uses: "actions/cache@fixture", with: { path } }],
          },
        },
      }),
    ).toEqual([COMBINED_CACHE_PROBLEM]);
  }
});

test("dropping install-cache from a real Bun caller violates the repository contract", () => {
  const workflow = v.parse(
    v.looseObject({
      jobs: v.record(
        v.string(),
        v.looseObject({
          steps: v.optional(
            v.array(
              v.looseObject({
                uses: v.optional(v.string()),
                with: v.optional(v.record(v.string(), v.unknown())),
              }),
            ),
          ),
        }),
      ),
    }),
    Bun.YAML.parse(
      readFileSync(
        new URL("../.github/workflows/ci.yml", import.meta.url),
        "utf-8",
      ),
    ),
  );
  const caller = Object.entries(workflow.jobs)
    .flatMap(([id, job]) =>
      (job.steps ?? [])
        .filter((candidate) =>
          candidate.uses?.startsWith(
            "stella/.github/actions/setup-bun-cached@",
          ),
        )
        .map((step) => ({ id, step })),
    )
    .at(0);
  if (caller === undefined) {
    expect.unreachable("Missing real Bun cache caller");
  }
  const { step, id } = caller;
  if (!step.with) {
    expect.unreachable("Missing real Bun cache caller");
  }
  const file = ".github/workflows/ci.yml";
  expect(workflowCacheProblems(workflow, file)).toEqual([]);
  delete step.with["install-cache"];
  expect(workflowCacheProblems(workflow, file)).toContain(
    `job '${id}': set install-cache: none on the Bun setup`,
  );
});

const storeWorkflows = () =>
  Object.fromEntries(
    readdirSync(new URL("../.github/workflows", import.meta.url))
      .filter((file) => /\.ya?ml$/u.test(file))
      .map((file) => [
        file,
        Bun.YAML.parse(
          readFileSync(
            new URL(`../.github/workflows/${file}`, import.meta.url),
            "utf-8",
          ),
        ),
      ]),
  );
const census = (workflows: Record<string, unknown>) =>
  storeSaverCensus({
    workflows,
    root: fileURLToPath(new URL("..", import.meta.url)),
  });

test("no install store is saved while the shared cache has no room for them", () => {
  const groups = census(storeWorkflows());
  expect(groups.length).toBeGreaterThan(0);
  // The dispatched install benchmark measures its own save.
  expect(
    groups
      .flatMap((group) => group.savers)
      .filter((saver) => !saver.startsWith("manual-checks.yml/")),
  ).toEqual([]);
  // Browser jobs install everything on Linux x64, where a restore is slower.
  expect(
    groups.find((group) => group.callers.includes("ci.yml/ci-browser"))
      ?.archive,
  ).toBe("none");
});

test("the census catches duplicate writers, missing writers and per-row mode drift", () => {
  const install = (write: string) => ({
    uses: CI_INSTALL_ACTION,
    with: {
      flags: '["--frozen-lockfile","--ignore-scripts"]',
      "cache-write": write,
    },
  });
  const job = (write: string) => ({
    "runs-on": "ubuntu-latest",
    steps: [
      {
        uses: "oven-sh/setup-bun@fixture",
        with: { "bun-version-file": "package.json" },
      },
      install(write),
    ],
  });
  expect(
    census({
      fixture: { jobs: { first: job("save"), second: job("save") } },
    }).at(0)?.savers,
  ).toHaveLength(2);
  expect(
    census({ fixture: { jobs: { first: job("restore") } } }).at(0)?.savers,
  ).toHaveLength(0);
  expect(
    census({
      fixture: {
        jobs: {
          first: { ...job("save"), if: "github.ref != 'refs/heads/main'" },
          second: job("restore"),
        },
      },
    }).at(0)?.savers,
  ).toHaveLength(0);
  expect(() =>
    census({
      fixture: {
        jobs: {
          first: {
            ...job("save"),
            steps: [
              {
                uses: "oven-sh/setup-bun@fixture",
                with: { "bun-version": "different" },
              },
              install("save"),
            ],
          },
        },
      },
    }),
  ).toThrow("must share the pinned package.json Bun runtime");
  const matrixJob = {
    ...job("save"),
    strategy: { matrix: { mode: ["0", "1"] } },
    env: { BUN_INSTALL_GLOBAL_STORE: `\${{ matrix.mode }}` },
  };
  expect(
    census({ fixture: { jobs: { matrix: matrixJob } } }).map(
      (group) => group.savers.length,
    ),
  ).toEqual([1, 1]);
  expect(
    census({
      fixture: {
        jobs: {
          matrix: { ...matrixJob, env: { BUN_INSTALL_GLOBAL_STORE: "0" } },
        },
      },
    }).at(0)?.savers,
  ).toHaveLength(2);
  const dynamicJob = {
    ...job("save"),
    strategy: {
      matrix: {
        shard: `\${{ fromJSON(needs.plan.outputs.matrix).shard }}`,
      },
    },
  };
  expect(() => census({ fixture: { jobs: { dynamic: dynamicJob } } })).toThrow(
    "dynamic matrices must only restore stores",
  );
});

test("scoped store saves are non-fatal in-step saves, and containers cannot restore a gzip-only version", async () => {
  const action = v.parse(
    v.object({
      inputs: v.object({
        "cache-write": v.object({ default: v.literal("restore") }),
      }),
      runs: v.object({ steps: v.array(v.record(v.string(), v.unknown())) }),
    }),
    Bun.YAML.parse(
      readFileSync(
        new URL("../.github/actions/ci-install/action.yml", import.meta.url),
        "utf-8",
      ),
    ),
  );
  const save = action.runs.steps.find(
    (step) => step["uses"] === CI_STORE_SAVE_ACTION,
  );
  expect(save).toBeDefined();
  expect(save?.["continue-on-error"]).toBe(true);
  expect(save).not.toHaveProperty("timeout-minutes");
  expect(save?.["if"]).toContain("inputs.cache-write == 'save'");
  expect(save?.["if"]).toContain("github.ref == 'refs/heads/main'");
  expect(save?.["if"]).toContain("steps.cache.outputs.cache-hit != 'true'");
  expect(
    action.runs.steps.some((step) =>
      String(step["uses"]).startsWith("actions/cache/save@"),
    ),
  ).toBe(false);
  const compression = action.runs.steps.find(
    (step) => step["id"] === "compression",
  );
  const restore = action.runs.steps.find((step) => step["id"] === "cache");
  expect(restore?.["uses"]).toBe(
    `actions/cache/restore@${CACHE_SAVE_REVISION}`,
  );
  expect(compression?.["run"]).toContain(
    "apt-get install -y --no-install-recommends zstd",
  );
  expect(compression?.["run"]).toContain("zstd --version");
  expect(compression?.["continue-on-error"]).toBe(true);
  // A store that is not archived skips the archive tool, and with it the rest.
  expect(compression?.["if"]).toBe(
    "steps.identity.outputs.archive == 'cached'",
  );
  expect(save?.["if"]).toContain("steps.compression.outcome == 'success'");
  expect(restore?.["if"]).toBe("steps.compression.outcome == 'success'");
  // One phase: the save runs inside the install step, never as a post hook.
  const cleanup = v.parse(
    v.object({
      runs: v.strictObject({
        using: v.literal("node24"),
        main: v.string(),
      }),
    }),
    Bun.YAML.parse(
      readFileSync(
        new URL("../.github/actions/ci-store-save/action.yml", import.meta.url),
        "utf-8",
      ),
    ),
  );
  expect(cleanup.runs.main).toBe("index.mjs");
  const api = new API({ cwd: fileURLToPath(new URL("..", import.meta.url)) });
  const project = await (async () => {
    try {
      return await api.parseConfigFile(
        fileURLToPath(new URL("../tsconfig.scripts.json", import.meta.url)),
      );
    } finally {
      await api.close();
    }
  })();
  expect(project.errors.map(({ text }) => text)).toEqual([]);
  expect(project.options.allowJs).toBe(true);
  expect(project.options.checkJs).toBe(true);
  expect(project.fileNames).toContain(
    toRootedFilePath(
      fileURLToPath(
        new URL(
          `../.github/actions/ci-store-save/${cleanup.runs.main}`,
          import.meta.url,
        ),
      ),
      undefined,
    ),
  );
});

// Git does not compare stored files with their names again, so what users get is
// always built from a fresh download.
test("only checking workflows start from the stored checkout copy", () => {
  const root = new URL("../.github/", import.meta.url);
  const holding = (text: string) =>
    readdirSync(root, { recursive: true, encoding: "utf-8" })
      .filter((file) => /\.ya?ml$/u.test(file))
      .filter((file) =>
        readFileSync(new URL(file, root), "utf-8").includes(text),
      )
      .toSorted();
  expect(holding("stored-copy:")).toEqual([
    "workflows/ci.yml",
    "workflows/query-perf.yml",
  ]);
  expect(holding("partial-clone-store@")).toEqual([
    "workflows/checkout-store.yml",
  ]);
});

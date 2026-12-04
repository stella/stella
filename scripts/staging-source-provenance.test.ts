import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { isRepositoryCheckoutAction } from "./ci-job-classification/checkout-actions";
import { type Context, contextFromNested, evaluate } from "./github-expression";

const evaluateInput = (input: unknown, context: Context) => {
  if (typeof input !== "string") {
    throw new TypeError("Promotion input must be an expression string");
  }
  return evaluate(input, context);
};

const ROOT = path.resolve(import.meta.dir, "..");
const RESOLVER = path.join(ROOT, "scripts/resolve-staging-deploy-sha.sh");
const PREDICATE = path.join(ROOT, "scripts/staging-source-predicate.sh");
const SOURCE = `\${{ needs.resolve.outputs.sha }}`;
const MAIN = `\${{ needs.resolve.outputs.main-sha }}`;
const DIGEST = `\${{ steps.build.outputs.digest }}`;
const WORKFLOW_SHA = `\${{ github.workflow_sha }}`;
const STAGING_PREDICATE_TYPE =
  "https://github.com/stella/stella/attestations/staging-source/v1";

type RunOptions = {
  cwd: string;
  command: string[];
  env?: Record<string, string>;
};
const run = ({ cwd, command, env = {} }: RunOptions) => {
  const result = Bun.spawnSync(command, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      ...env,
    },
    timeout: 10_000,
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString(),
  };
};
const git = (cwd: string, ...args: string[]) => {
  const result = run({
    cwd,
    command: [
      "git",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
  });
  if (result.exitCode !== 0) {
    throw new TypeError(`Fixture Git operation failed: ${result.stderr}`);
  }
  return result.stdout;
};
const commit = (cwd: string, message: string) => {
  git(cwd, "commit", "--allow-empty", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
};
const withRepository = async (
  body: (fixture: {
    seed: string;
    checkout: string;
    base: string;
    old: string;
    side: string;
    other: string;
    tip: string;
  }) => void | Promise<void>,
  shallow = false,
) => {
  const workspace = mkdtempSync(path.join(tmpdir(), "staging-source-"));
  const seed = path.join(workspace, "seed");
  const checkout = path.join(workspace, "checkout");
  const remote = path.join(workspace, "remote.git");
  try {
    git(workspace, "init", "-q", "--initial-branch=main", seed);
    const base = commit(seed, "base");
    const old = commit(seed, "main source");
    git(seed, "switch", "-q", "-c", "side", base);
    const side = commit(seed, "side source");
    git(seed, "switch", "-q", "main");
    commit(seed, "main update");
    git(seed, "merge", "--no-ff", "-qm", "merge side", "side");
    const tip = git(seed, "rev-parse", "HEAD");
    git(seed, "switch", "-q", "-c", "other", base);
    const other = commit(seed, "other source");
    git(seed, "switch", "-q", "main");
    git(workspace, "clone", "-q", "--bare", seed, remote);
    git(seed, "remote", "add", "origin", remote);
    git(
      workspace,
      "clone",
      "-q",
      ...(shallow ? ["--depth=1"] : []),
      pathToFileURL(remote).href,
      checkout,
    );
    await body({ seed, checkout, base, old, side, other, tip });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
};
const resolve = (checkout: string, sha: string) =>
  run({ cwd: checkout, command: ["bash", RESOLVER, "--sha", sha] });
const outputs = (stdout: string) =>
  Object.fromEntries(stdout.split("\n").map((line) => line.split("=")));
type PredicateOptions = {
  checkout: string;
  sha: string;
  main: string;
  env?: Record<string, string>;
};
const predicate = ({ checkout, sha, main, env = {} }: PredicateOptions) =>
  run({
    cwd: checkout,
    command: ["bash", PREDICATE, "--sha", sha, "--main-sha", main],
    env: { GITHUB_REPOSITORY: "stella/stella", ...env },
  });
const expectRefused = (result: ReturnType<typeof run>) => {
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const record = (value: unknown) => {
  if (!isRecord(value)) {
    throw new TypeError("Workflow fixture must contain an object");
  }
  return value;
};
const steps = (scope: Record<string, unknown>) => {
  const value = scope["steps"];
  if (!Array.isArray(value)) {
    throw new TypeError("Workflow fixture must contain steps");
  }
  return value.map(record);
};
const document = (file: string) =>
  record(Bun.YAML.parse(readFileSync(path.join(ROOT, file), "utf-8")));

describe("provenance subject validation", () => {
  test("subject validation runs first and receives inputs only through its environment", () => {
    const first = steps(
      record(document(".github/actions/provenance/action.yml")["runs"]),
    ).at(0);
    if (!first) {
      throw new TypeError("Provenance subject validation must exist");
    }
    expect(first["name"]).toBe("Validate provenance subject");
    expect(first["if"]).toBeUndefined();
    expect(first["continue-on-error"]).toBeUndefined();
    expect(first["shell"]).toBe("bash");
    expect(first["env"]).toEqual({
      SUBJECT_PATH: `\${{ inputs.subject-path }}`,
      SUBJECT_NAME: `\${{ inputs.subject-name }}`,
      SUBJECT_DIGEST: `\${{ inputs.subject-digest }}`,
    });
    expect(typeof first["run"]).toBe("string");
    expect(first["run"]).not.toContain("${{");
  });

  test("only a file path alone or a complete image identity can be attested", () => {
    const validation = steps(
      record(document(".github/actions/provenance/action.yml")["runs"]),
    ).at(0);
    if (!validation || typeof validation["run"] !== "string") {
      throw new TypeError("Provenance subject validation script must exist");
    }
    const cases = [
      { path: "", name: "", digest: "", accepted: false },
      { path: "dist/release.zip", name: "", digest: "", accepted: true },
      { path: "", name: "ghcr.io/stella/image", digest: "", accepted: false },
      { path: "", name: "", digest: "sha256:1234", accepted: false },
      {
        path: "",
        name: "ghcr.io/stella/image",
        digest: "sha256:1234",
        accepted: true,
      },
      {
        path: "dist/release.zip",
        name: "ghcr.io/stella/image",
        digest: "",
        accepted: false,
      },
      {
        path: "dist/release.zip",
        name: "",
        digest: "sha256:1234",
        accepted: false,
      },
      {
        path: "dist/release.zip",
        name: "ghcr.io/stella/image",
        digest: "sha256:1234",
        accepted: false,
      },
    ];
    expect(cases).toHaveLength(8);
    expect(
      new Set(
        cases.map(({ path: subjectPath, name, digest }) =>
          [subjectPath, name, digest].map((value) => value !== "").join(","),
        ),
      ).size,
    ).toBe(8);
    for (const subject of cases) {
      const executed = run({
        cwd: ROOT,
        command: ["bash", "-e", "-o", "pipefail", "-c", validation["run"]],
        env: {
          SUBJECT_PATH: subject.path,
          SUBJECT_NAME: subject.name,
          SUBJECT_DIGEST: subject.digest,
        },
      });
      const label = JSON.stringify(subject);
      if (subject.accepted) {
        expect(executed.exitCode, label).toBe(0);
      } else {
        expect(executed.exitCode, label).not.toBe(0);
        expect(executed.stderr, label).toContain("subject-path");
        expect(executed.stderr, label).toContain("subject-name");
        expect(executed.stderr, label).toContain("subject-digest");
      }
    }
  });
});

describe("staging source selection", () => {
  test("the tip and every older first-parent source share the fresh main anchor", async () => {
    await withRepository(({ checkout, tip }) => {
      for (const candidate of [
        "",
        ...git(checkout, "rev-list", "--first-parent", tip).split("\n"),
      ]) {
        const resolved = resolve(checkout, candidate);
        expect(resolved.exitCode).toBe(0);
        expect(outputs(resolved.stdout)).toEqual({
          sha: candidate || tip,
          tip: candidate === "" || candidate === tip ? "true" : "false",
          "main-sha": tip,
        });
      }
    });
  });

  test("merged second-parent sources and commits outside main are refused", async () => {
    await withRepository(({ checkout, side, other, tip }) => {
      expect(
        run({
          cwd: checkout,
          command: ["git", "merge-base", "--is-ancestor", side, tip],
        }).exitCode,
      ).toBe(0);
      expect(
        git(checkout, "rev-list", "--first-parent", tip).split("\n"),
      ).not.toContain(side);
      for (const candidate of [side, other]) {
        expectRefused(resolve(checkout, candidate));
      }
    });
  });

  test("selection refreshes main instead of retaining the checkout's tracking tip", async () => {
    await withRepository(({ seed, checkout, tip }) => {
      const updated = commit(seed, "new main source");
      git(seed, "push", "-q", "origin", "main");
      expect(git(checkout, "rev-parse", "origin/main")).toBe(tip);
      const resolved = resolve(checkout, "");
      expect(resolved.exitCode).toBe(0);
      expect(outputs(resolved.stdout)).toEqual({
        sha: updated,
        tip: "true",
        "main-sha": updated,
      });
    });
  });

  test("source selection uses only Git and Bash on a minimal runner path", async () => {
    await withRepository(({ checkout, old, tip }) => {
      const tools = path.join(checkout, "fixture-tools");
      mkdirSync(tools);
      for (const tool of ["git", "bash"]) {
        const executable = Bun.which(tool);
        if (!executable) {
          throw new TypeError(`Fixture requires ${tool}`);
        }
        symlinkSync(executable, path.join(tools, tool));
      }
      const resolved = run({
        cwd: checkout,
        command: ["bash", RESOLVER, "--sha", old],
        env: { PATH: tools },
      });
      expect(resolved.exitCode, resolved.stderr).toBe(0);
      expect(outputs(resolved.stdout)).toEqual({
        sha: old,
        tip: "false",
        "main-sha": tip,
      });
    });
  });

  test("a shallow checkout resolves older first-parent sources using full history", async () => {
    await withRepository(({ checkout, old, tip }) => {
      expect(git(checkout, "rev-parse", "--is-shallow-repository")).toBe(
        "true",
      );
      const resolved = resolve(checkout, old);
      expect(resolved.exitCode).toBe(0);
      expect(outputs(resolved.stdout)).toEqual({
        sha: old,
        tip: "false",
        "main-sha": tip,
      });
      expect(git(checkout, "rev-parse", "--is-shallow-repository")).toBe(
        "false",
      );
    }, true);
  });

  test("a rewritten remote main refuses cached sources removed from its history", async () => {
    await withRepository(({ seed, checkout, old, tip }) => {
      git(seed, "switch", "-q", "--orphan", "replacement");
      const replacement = commit(seed, "replacement main");
      git(seed, "push", "-q", "--force", "origin", "HEAD:main");
      expect(git(checkout, "cat-file", "-t", old)).toBe("commit");
      expectRefused(resolve(checkout, old));
      expectRefused(resolve(checkout, tip));
      expect(git(checkout, "rev-parse", "origin/main")).toBe(replacement);
    });
  });

  test("only full commit IDs can be explicitly selected", async () => {
    await withRepository(({ checkout, old }) => {
      for (const invalid of [
        old.slice(0, 12),
        "main",
        "origin/main",
        "f".repeat(40),
        "z".repeat(40),
      ]) {
        expectRefused(resolve(checkout, invalid));
      }
    });
  });
});

describe("staging source predicates", () => {
  test("the predicate records the checked-out source and supplied main anchor independently of the event SHA", async () => {
    await withRepository(({ checkout, old, tip, other }) => {
      git(checkout, "checkout", "-q", "--detach", old);
      const generated = predicate({
        checkout,
        sha: old,
        main: tip,
        env: { GITHUB_SHA: other },
      });
      expect(generated.exitCode).toBe(0);
      expect(JSON.parse(generated.stdout)).toEqual({
        repository: "https://github.com/stella/stella",
        commit: old,
        mainCommit: tip,
      });
      expect(old).not.toBe(other);
    });
  });

  test("a different checkout, malformed commit or repository cannot produce a predicate", async () => {
    await withRepository(({ checkout, old, tip }) => {
      expect(git(checkout, "rev-parse", "HEAD")).toBe(tip);
      expectRefused(
        predicate({ checkout, sha: old, main: tip, env: { GITHUB_SHA: old } }),
      );
      for (const invalid of ["", old.slice(0, 12), "main", "z".repeat(40)]) {
        expectRefused(predicate({ checkout, sha: invalid, main: tip }));
        expectRefused(predicate({ checkout, sha: tip, main: invalid }));
      }
      expectRefused(
        predicate({
          checkout,
          sha: tip,
          main: tip,
          env: { GITHUB_REPOSITORY: "other/project" },
        }),
      );
      expectRefused(
        predicate({
          checkout,
          sha: tip,
          main: tip,
          env: { GITHUB_REPOSITORY: "" },
        }),
      );
    });
  });

  test("the composite action generates its predicate from the source checkout using trusted tooling", async () => {
    await withRepository(async ({ checkout, old, tip, other }) => {
      git(checkout, "checkout", "-q", "--detach", old);
      const actionSteps = steps(
        record(document(".github/actions/provenance/action.yml")["runs"]),
      );
      const generated = actionSteps.find(
        (step) =>
          typeof step["run"] === "string" &&
          step["run"].includes("staging-source-predicate.sh"),
      );
      if (!generated || typeof generated["run"] !== "string") {
        throw new TypeError("Source predicate step must exist");
      }
      const output = path.join(checkout, "predicate-output");
      await Bun.write(output, "");
      const executed = run({
        cwd: checkout,
        command: ["bash", "-e", "-o", "pipefail", "-c", generated["run"]],
        env: {
          GITHUB_ACTION_PATH: path.join(ROOT, ".github/actions/provenance"),
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "stella/stella",
          GITHUB_SHA: other,
          SOURCE_SHA: old,
          MAIN_SHA: tip,
        },
      });
      expect(executed.exitCode).toBe(0);
      const emitted = readFileSync(output, "utf-8").trim();
      expect(emitted.startsWith("predicate=")).toBe(true);
      expect(JSON.parse(emitted.slice("predicate=".length))).toEqual({
        repository: "https://github.com/stella/stella",
        commit: old,
        mainCommit: tip,
      });
      for (const [sourceSha, mainSha] of [
        [old, ""],
        ["", tip],
      ] as const) {
        const refused = run({
          cwd: checkout,
          command: ["bash", "-e", "-o", "pipefail", "-c", generated["run"]],
          env: {
            GITHUB_ACTION_PATH: path.join(ROOT, ".github/actions/provenance"),
            GITHUB_OUTPUT: output,
            GITHUB_REPOSITORY: "stella/stella",
            SOURCE_SHA: sourceSha,
            MAIN_SHA: mainSha,
          },
        });
        expectRefused(refused);
        expect(readFileSync(output, "utf-8").trim()).toBe(emitted);
      }
    });
  });
});

/**
 * A workflow that builds an image and signs its source binding: the resolve
 * job outputs it must expose, the expressions its image jobs read the source
 * and history anchor from, and which jobs build images.
 */
type SourceBoundImageWorkflow = {
  path: string;
  resolveOutputs: Readonly<Record<string, string>>;
  source: string;
  main: string;
  imageJobs: (jobs: Record<string, unknown>) => readonly string[];
};

const DEPLOY_STAGING_BINDING: SourceBoundImageWorkflow = {
  path: ".github/workflows/deploy-staging.yml",
  resolveOutputs: { "main-sha": `\${{ steps.resolve.outputs.main-sha }}` },
  source: SOURCE,
  main: MAIN,
  imageJobs: (jobs) =>
    Object.entries(jobs)
      .filter(
        ([, job]) =>
          isRecord(job) &&
          isRecord(job["outputs"]) &&
          typeof job["outputs"]["digest"] === "string",
      )
      .map(([name]) => name),
};

const API_IMAGE_BUILD_BINDING: SourceBoundImageWorkflow = {
  path: ".github/workflows/build-api-image.yml",
  resolveOutputs: {
    main_sha: `\${{ steps.source.outputs.main_sha }}`,
    source_sha: `\${{ steps.source.outputs.sha }}`,
  },
  source: `\${{ needs.resolve.outputs.source_sha }}`,
  main: `\${{ needs.resolve.outputs.main_sha }}`,
  imageJobs: () => ["build"],
};

/** Every workflow whose images are verified against their source checkout. */
const SOURCE_BOUND_IMAGE_WORKFLOWS = [
  DEPLOY_STAGING_BINDING,
  API_IMAGE_BUILD_BINDING,
] as const;

const assertImageJobBinding = (
  job: Record<string, unknown>,
  { main, source }: SourceBoundImageWorkflow,
) => {
  const jobSteps = steps(job);
  const buildIndex = jobSteps.findIndex((step) => step["id"] === "build");
  expect(buildIndex).toBeGreaterThanOrEqual(0);
  const build = jobSteps.at(buildIndex);
  if (!build) {
    throw new TypeError("Every image must have a build step");
  }
  const checkout = jobSteps
    .slice(0, buildIndex)
    .find(
      (step) =>
        typeof step["uses"] === "string" &&
        isRepositoryCheckoutAction(step["uses"]) &&
        record(step["with"])["ref"] === source,
    );
  expect(checkout).toBeDefined();
  const buildInputs = record(build["with"]);
  if (
    typeof build["uses"] === "string" &&
    build["uses"].startsWith("docker/build-push-action@")
  ) {
    expect(buildInputs["build-args"]).toContain(`STELLA_COMMIT_SHA=${source}`);
  } else {
    expect(buildInputs["release-sha"]).toBe(source);
  }
  const trustedCheckout = jobSteps
    .slice(buildIndex + 1)
    .find(
      (step) =>
        typeof step["uses"] === "string" &&
        isRepositoryCheckoutAction(step["uses"]) &&
        record(step["with"])["path"] === ".workflow-actions",
    );
  if (!trustedCheckout) {
    throw new TypeError(
      "Attestation tooling must be checked out after the image build",
    );
  }
  const trustedInputs = record(trustedCheckout["with"]);
  expect(trustedInputs["ref"]).toBe(WORKFLOW_SHA);
  expect(trustedInputs["persist-credentials"]).toBe(false);
  expect(trustedInputs["sparse-checkout"]).toContain(
    ".github/actions/provenance",
  );
  expect(trustedInputs["sparse-checkout"]).toContain(
    "scripts/staging-source-predicate.sh",
  );
  const attestations = jobSteps.filter(
    (step) =>
      typeof step["uses"] === "string" &&
      step["uses"].endsWith("/.github/actions/provenance"),
  );
  expect(attestations).toHaveLength(1);
  for (const attestation of attestations) {
    expect(attestation["uses"]).toBe(
      "./.workflow-actions/.github/actions/provenance",
    );
    expect(jobSteps.indexOf(attestation)).toBeGreaterThan(
      jobSteps.indexOf(trustedCheckout),
    );
    const inputs = record(attestation["with"]);
    expect(inputs["subject-digest"]).toBe(DIGEST);
    expect(inputs["source-sha"]).toBe(source);
    expect(inputs["main-sha"]).toBe(main);
  }
};

const assertSourceBinding = (
  workflow: Record<string, unknown>,
  binding: SourceBoundImageWorkflow,
) => {
  const jobs = record(workflow["jobs"]);
  const resolveOutputs = record(record(jobs["resolve"])["outputs"]);
  for (const [output, expression] of Object.entries(binding.resolveOutputs)) {
    expect(resolveOutputs[output]).toBe(expression);
  }
  const imageJobs = binding.imageJobs(jobs);
  expect(imageJobs.length).toBeGreaterThan(0);
  for (const name of imageJobs) {
    assertImageJobBinding(record(jobs[name]), binding);
  }
};

const assertImageBindings = (workflow: Record<string, unknown>) => {
  assertSourceBinding(workflow, DEPLOY_STAGING_BINDING);
  const jobs = record(workflow["jobs"]);
  const imageJobs = DEPLOY_STAGING_BINDING.imageJobs(jobs);
  const promoted = steps(record(jobs["promote-staging"])).find(
    (step) => step["uses"] === "./.github/actions/promote-dispatch",
  );
  if (!promoted) {
    throw new TypeError("Staging promotion must exist");
  }
  const promotionInputs = record(promoted["with"]);
  const sourceCommit = "a".repeat(40);
  const builtImages = Object.fromEntries(
    imageJobs.map((name) => [name, { outputs: { digest: `built-${name}` } }]),
  );
  const synthetic = contextFromNested({
    inputs: { release_ref: "" },
    needs: {
      resolve: { outputs: { sha: sourceCommit } },
      "rc-manifest": { outputs: { api: "", web: "" } },
      ...builtImages,
    },
  });
  const candidate = contextFromNested({
    inputs: { release_ref: "v1.2.3-rc.1" },
    needs: {
      resolve: { outputs: { sha: sourceCommit } },
      "rc-manifest": { outputs: { api: "rc-api", web: "rc-web" } },
      ...builtImages,
    },
  });
  expect(evaluateInput(promotionInputs["git-sha"], synthetic)).toBe(
    sourceCommit,
  );
  expect(
    evaluateInput(promotionInputs["git-sha"], candidate),
    "RC promotion must resolve its tag instead of supplying git-sha",
  ).toBe("");
  expect(
    evaluateInput(promotionInputs["image-digest"], candidate),
    "RC API promotion must use the manifest digest",
  ).toBe("rc-api");
  expect(
    evaluateInput(promotionInputs["web-image-digest"], candidate),
    "RC web promotion must use the manifest digest",
  ).toBe("rc-web");
  for (const name of imageJobs) {
    expect(record(record(jobs[name])["outputs"])["digest"]).toBe(DIGEST);
    expect(
      [
        promotionInputs["image-digest"],
        promotionInputs["web-image-digest"],
      ].some((input) => evaluateInput(input, synthetic) === `built-${name}`),
    ).toBe(true);
  }
};

describe("staging image source bindings", () => {
  test("every staging image uses one source, anchor and digest through build, attestation and promotion", () => {
    assertImageBindings(document(DEPLOY_STAGING_BINDING.path));
  });

  for (const binding of SOURCE_BOUND_IMAGE_WORKFLOWS) {
    test(`${binding.path} signs each image's source checkout and history anchor with workflow-revision tooling`, () => {
      assertSourceBinding(document(binding.path), binding);
    });
  }

  test("the API image build's binding census detects a missing anchor, an unbound attestation and source-revision tooling", () => {
    const apiImageAttestation = (workflow: Record<string, unknown>) => {
      const attestation = steps(record(record(workflow["jobs"])["build"])).find(
        (step) =>
          step["uses"] === "./.workflow-actions/.github/actions/provenance",
      );
      if (!attestation) {
        throw new TypeError("Fixture attestation must exist");
      }
      return attestation;
    };
    // Each mutation and the expectation it must break, named by its expected
    // value so an unrelated failure cannot satisfy it.
    const mutations: readonly [
      (workflow: Record<string, unknown>) => void,
      string,
    ][] = [
      [
        (workflow) => {
          delete record(record(record(workflow["jobs"])["resolve"])["outputs"])[
            "main_sha"
          ];
        },
        `\${{ steps.source.outputs.main_sha }}`,
      ],
      [
        (workflow) => {
          record(apiImageAttestation(workflow)["with"])["source-sha"] =
            `\${{ github.sha }}`;
        },
        API_IMAGE_BUILD_BINDING.source,
      ],
      [
        (workflow) => {
          record(apiImageAttestation(workflow)["with"])["main-sha"] =
            `\${{ github.sha }}`;
        },
        API_IMAGE_BUILD_BINDING.main,
      ],
      [
        (workflow) => {
          apiImageAttestation(workflow)["uses"] =
            "./.github/actions/provenance";
        },
        "./.workflow-actions/.github/actions/provenance",
      ],
    ];
    for (const [mutate, expected] of mutations) {
      const workflow = document(API_IMAGE_BUILD_BINDING.path);
      mutate(workflow);
      expect(() =>
        assertSourceBinding(workflow, API_IMAGE_BUILD_BINDING),
      ).toThrow(expected);
    }
  });

  test("the image binding census detects changed source, anchor, digest and tooling inputs", () => {
    for (const [input, replacement, expected] of [
      ["source-sha", `\${{ github.sha }}`, SOURCE],
      ["main-sha", `\${{ github.sha }}`, MAIN],
      ["subject-digest", "sha256:other", DIGEST],
    ] as const) {
      const workflow = document(".github/workflows/deploy-staging.yml");
      const job = record(record(workflow["jobs"])["build-api"]);
      const attestation = steps(job).find(
        (step) =>
          step["uses"] === "./.workflow-actions/.github/actions/provenance",
      );
      if (!attestation) {
        throw new TypeError("Fixture attestation must exist");
      }
      record(attestation["with"])[input] = replacement;
      expect(() => assertImageBindings(workflow)).toThrow(expected);
    }
    const workflow = document(".github/workflows/deploy-staging.yml");
    const job = record(record(workflow["jobs"])["build-api"]);
    const checkout = steps(job).find(
      (step) =>
        isRecord(step["with"]) && step["with"]["path"] === ".workflow-actions",
    );
    if (!checkout) {
      throw new TypeError("Fixture tooling checkout must exist");
    }
    record(checkout["with"])["ref"] = SOURCE;
    expect(() => assertImageBindings(workflow)).toThrow(WORKFLOW_SHA);
  });

  test("the promotion census rejects an RC that overrides its tag or ignores manifest digests", () => {
    for (const [input, replacement, message] of [
      ["git-sha", SOURCE, "RC promotion must resolve its tag"],
      [
        "image-digest",
        `\${{ needs.build-api.outputs.digest }}`,
        "RC API promotion must use the manifest digest",
      ],
      [
        "web-image-digest",
        `\${{ needs.build-web.outputs.digest }}`,
        "RC web promotion must use the manifest digest",
      ],
    ] as const) {
      const workflow = document(".github/workflows/deploy-staging.yml");
      const promotion = steps(
        record(record(workflow["jobs"])["promote-staging"]),
      ).find((step) => step["uses"] === "./.github/actions/promote-dispatch");
      if (promotion === undefined) {
        throw new TypeError("Fixture promotion must exist");
      }
      record(promotion["with"])[input] = replacement;
      expect(() => assertImageBindings(workflow)).toThrow(message);
    }
  });

  test("ordinary and custom provenance attestations bind the same image digest", () => {
    const action = document(".github/actions/provenance/action.yml");
    const actionSteps = steps(record(action["runs"]));
    const attestations = actionSteps.filter(
      (step) =>
        typeof step["uses"] === "string" &&
        step["uses"].startsWith("actions/attest@"),
    );
    const custom = attestations.filter(
      (step) =>
        record(step["with"])["predicate-type"] === STAGING_PREDICATE_TYPE,
    );
    const ordinary = attestations.filter(
      (step) => record(step["with"])["predicate-type"] === undefined,
    );
    expect(custom.length).toBeGreaterThan(0);
    expect(ordinary.length).toBeGreaterThan(0);
    for (const attestation of attestations) {
      expect(attestation["uses"]).toMatch(/^actions\/attest@[a-f0-9]{40}$/u);
      const inputs = record(attestation["with"]);
      expect(inputs["subject-name"]).toBe(`\${{ inputs.subject-name }}`);
      expect(inputs["subject-digest"]).toBe(`\${{ inputs.subject-digest }}`);
      expect(inputs["push-to-registry"]).toBe(
        inputs["predicate-type"] === undefined
          ? `\${{ inputs.subject-path == '' }}`
          : true,
      );
      if (inputs["predicate-type"] === undefined) {
        expect(inputs["subject-path"]).toBe(`\${{ inputs.subject-path }}`);
      }
    }
    const generated = actionSteps.find(
      (step) =>
        typeof step["run"] === "string" &&
        step["run"].includes("staging-source-predicate.sh"),
    );
    if (!generated) {
      throw new TypeError("Custom provenance must generate a source predicate");
    }
    const env = record(generated["env"]);
    expect(Object.values(env)).toContain(`\${{ inputs.source-sha }}`);
    expect(Object.values(env)).toContain(`\${{ inputs.main-sha }}`);
    expect(generated["run"]).toContain("GITHUB_ACTION_PATH");
    expect(generated["run"]).not.toContain("GITHUB_SHA");
    expect(generated["if"]).toBe(
      "inputs.source-sha != '' || inputs.main-sha != ''",
    );
    for (const attestation of custom) {
      expect(record(attestation["with"])["predicate"]).toBe(
        `\${{ steps.source.outputs.predicate }}`,
      );
    }
  });
});

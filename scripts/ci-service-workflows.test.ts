import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";
import images from "./ci-service-images.json" with { type: "json" };
import { expressionValueSources } from "./github-expression";

const root = path.resolve(import.meta.dir, "..");
const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Expected workflow object");
  }
  return Object.fromEntries(Object.entries(value));
};
const readWorkflow = (file: string) =>
  record(Bun.YAML.parse(readFileSync(path.join(root, file), "utf-8")));
const assertResolverBoundary = (job: Record<string, unknown>) => {
  const steps = job["steps"];
  if (!Array.isArray(steps)) {
    throw new TypeError("Expected resolver steps");
  }
  expect(job).toHaveProperty("permissions.packages", "read");
  const login = steps.map(record).find((step) => step["id"] === "registry");
  expect(login).toHaveProperty(
    "if",
    expect.stringContaining("head.repo.fork != true"),
  );
  expect(login).toHaveProperty(
    "if",
    expect.stringContaining("github.token != ''"),
  );
  expect(login).toHaveProperty("continue-on-error", true);
  expect(login).toHaveProperty("with.password", `\${{ secrets.GITHUB_TOKEN }}`);
  const resolve = steps.map(record).find((step) => step["id"] === "images");
  expect(resolve).toHaveProperty(
    "env.CI_IMAGE_MIRROR_ENABLED",
    expect.stringContaining("steps.registry.outcome == 'success'"),
  );
  expect(resolve).toHaveProperty(
    "env.CI_IMAGE_MIRROR_ENABLED",
    expect.stringContaining("head.repo.fork != true"),
  );
  expect(resolve).toHaveProperty(
    "run",
    expect.stringContaining('--resolve >> "$GITHUB_OUTPUT"'),
  );
};

const resolverOutputs = (job: Record<string, unknown>) => {
  const outputs = job["outputs"] === undefined ? {} : record(job["outputs"]);
  return Object.entries(outputs).flatMap(([name, value]) => {
    if (typeof value !== "string") {
      return [];
    }
    const imageName = /^\$\{\{ steps\.images\.outputs\.([\w-]+) \}\}$/u
      .exec(value)
      ?.at(1);
    return imageName === undefined ? [] : [{ name, imageName }];
  });
};

test("planner image outputs bind every consumer to the inventory and authorized resolution", () => {
  let resolverCount = 0;
  for (const file of new Bun.Glob(".github/workflows/*.{yml,yaml}").scanSync({
    cwd: root,
  })) {
    const jobs = record(readWorkflow(file)["jobs"]);
    for (const [id, rawJob] of Object.entries(jobs)) {
      const job = record(rawJob);
      const outputs = resolverOutputs(job);
      if (outputs.length === 0) {
        continue;
      }
      resolverCount += 1;
      assertResolverBoundary(job);
      for (const { name, imageName } of outputs) {
        expect(
          images.map(({ name: inventoryName }) => inventoryName),
        ).toContain(imageName);
        expect(
          Object.values(jobs).some((consumer) =>
            JSON.stringify(consumer).includes(`needs.${id}.outputs.${name}`),
          ),
          `${file}: ${id}.${name}`,
        ).toBe(true);
      }
    }
  }
  expect(resolverCount).toBeGreaterThan(0);
});

test("the converter pulls from the authorized mirror or the same upstream pin before starting", () => {
  const jobs = record(
    readWorkflow(".github/workflows/converter-tests.yml")["jobs"],
  );
  const job = record(jobs["converter-tests"]);
  const steps = job["steps"];
  if (!Array.isArray(steps)) {
    throw new TypeError("Expected converter steps");
  }
  const [login, pull, logout, start] = steps
    .map(record)
    .filter((step) =>
      [
        "Log in to the CI image mirror",
        "Pull the pinned converter image",
        "Log out of the CI image mirror",
        "Start the converter",
      ].includes(String(step["name"])),
    );
  expect(job).toHaveProperty("permissions.packages", "read");
  expect(login).toHaveProperty(
    "if",
    expect.stringContaining("head.repo.fork != true"),
  );
  expect(login).toHaveProperty("continue-on-error", true);
  expect(login).toHaveProperty("uses", "./.github/actions/docker-login");
  expect(pull).toHaveProperty(
    "env.CI_IMAGE_MIRROR_ENABLED",
    expect.stringContaining("steps.registry.outcome == 'success'"),
  );
  expect(pull).toHaveProperty(
    "run",
    expect.stringContaining(
      '--pull-large-inventory gotenberg >> "$GITHUB_ENV"',
    ),
  );
  expect(logout).toHaveProperty("run", "docker logout ghcr.io");
  expect(start).toHaveProperty(
    "run",
    expect.stringContaining("docker run --pull=never"),
  );
});

test.each([
  [".github/workflows/ci.yml", "postgres-service-suites"],
  [".github/workflows/nightly-test.yml", "postgres-suites"],
])("isolated PostgreSQL fixtures use the prepared image in %s", (file, job) => {
  const jobs = record(readWorkflow(file)["jobs"]);
  const steps = record(jobs[job])["steps"];
  if (!Array.isArray(steps)) {
    throw new TypeError("Expected PostgreSQL suite steps");
  }
  const consumer = steps.map(record).find((step) => {
    const env = step["env"];
    return (
      typeof env === "object" &&
      env !== null &&
      "STELLA_ISOLATED_POSTGRES_IMAGE" in env
    );
  });
  expect(consumer).toHaveProperty(
    "env.STELLA_ISOLATED_POSTGRES_IMAGE",
    `\${{ steps.test-services.outputs.postgres_image }}`,
  );
});

test("corpus engine suites use the prepared Postgres metastore image", () => {
  const jobs = record(readWorkflow(".github/workflows/ci.yml")["jobs"]);
  const steps = record(jobs["service-suites"])["steps"];
  if (!Array.isArray(steps)) {
    throw new TypeError("Expected service suite steps");
  }
  const consumer = steps.map(record).find((step) => {
    const env = step["env"];
    return (
      typeof env === "object" &&
      env !== null &&
      "STELLA_CORPUS_METASTORE_IMAGE" in env
    );
  });
  expect(consumer).toHaveProperty(
    "env.STELLA_CORPUS_METASTORE_IMAGE",
    `\${{ steps.test-services.outputs.postgres_image }}`,
  );
});

test("nightly passes every planned Postgres shard to the full runner", () => {
  const jobs = record(
    readWorkflow(".github/workflows/nightly-test.yml")["jobs"],
  );
  const plan = record(jobs["full-test-plan"]);
  const job = record(jobs["postgres-suites"]);
  expect(plan["steps"]).toContainEqual(
    expect.objectContaining({
      id: "postgres-plan",
      run: "bun scripts/ci-postgres-shard-plan.ts",
    }),
  );
  expect(plan["outputs"]).toHaveProperty(
    "postgres_shards",
    `\${{ steps.postgres-plan.outputs.postgres_shards }}`,
  );
  expect(job["strategy"]).toMatchObject({
    "fail-fast": false,
    matrix: {
      shard: `\${{ fromJSON(needs.full-test-plan.outputs.postgres_shards) }}`,
    },
  });
  const steps = job["steps"];
  if (!Array.isArray(steps)) {
    throw new TypeError("Expected nightly Postgres suite steps");
  }
  const runner = steps
    .map(record)
    .find((step) => step["run"] === "bun run test:postgres");
  expect(runner).toHaveProperty(
    "env.CI_POSTGRES_TEST_SHARD",
    `\${{ matrix.shard }}`,
  );
  expect(runner).not.toHaveProperty("env.CI_POSTGRES_TEST_SELECTION_ENCODED");
});

test("planner resolution guard rejects authentication without the fork boundary", () => {
  const source = readFileSync(
    path.join(root, ".github/workflows/ci.yml"),
    "utf-8",
  );
  const mutation = source.replaceAll(
    "github.event.pull_request.head.repo.fork != true",
    "true",
  );
  expect(mutation).not.toBe(source);
  const jobs = record(record(Bun.YAML.parse(mutation))["jobs"]);
  const planner = Object.values(jobs)
    .map(record)
    .find((job) => resolverOutputs(job).length > 0);
  if (planner === undefined) {
    throw new TypeError("Expected image planner");
  }
  expect(() => assertResolverBoundary(planner)).toThrow(
    "head.repo.fork != true",
  );
});

const assertWorkflowImages = (jobs: Record<string, unknown>) => {
  for (const [jobName, rawJob] of Object.entries(jobs)) {
    const job = record(rawJob);
    const serialized = JSON.stringify(job);
    for (const reference of serialized.matchAll(
      /needs\.([\w-]+)\.outputs\.([\w-]+)/gu,
    )) {
      const producerName = reference.at(1);
      const outputName = reference.at(2);
      if (
        producerName === undefined ||
        outputName === undefined ||
        jobs[producerName] === undefined
      ) {
        continue;
      }
      const producer = record(jobs[producerName]);
      if (!resolverOutputs(producer).some(({ name }) => name === outputName)) {
        continue;
      }
      const needs = job["needs"];
      expect(Array.isArray(needs) ? needs : [needs], jobName).toContain(
        producerName,
      );
    }
    if (
      job["container"] === undefined &&
      (serialized.includes("run-in-image.sh") ||
        serialized.includes('uses":"./.github/actions/setup-playwright'))
    ) {
      expect(job).toHaveProperty("permissions.packages", "read");
      expect(job).toHaveProperty(
        "env.CI_IMAGE_MIRROR_ENABLED",
        expect.stringContaining("head.repo.fork != true"),
      );
      const steps = job["steps"];
      if (!Array.isArray(steps)) {
        throw new TypeError("Expected browser steps");
      }
      const browserIndex = steps.findIndex((step) => {
        const text = JSON.stringify(step);
        return (
          text.includes("run-in-image.sh") ||
          text.includes("./.github/actions/setup-playwright")
        );
      });
      const loginIndex = steps.findIndex(
        (step) =>
          record(step)["name"] ===
          "Login to GitHub Container Registry for browser images",
      );
      const stackIndex = steps.findIndex(
        (step) => record(step)["uses"] === "./.github/actions/setup-e2e-stack",
      );
      if (stackIndex !== -1 && browserIndex < stackIndex) {
        // The stack logs out of the registry when it is up, so a browser
        // image pulled before it must be pulled in prepare mode, which runs
        // no browser command and logs out itself.
        expect(record(steps[browserIndex])["run"], jobName).toEqual(
          expect.stringMatching(/run-in-image\.sh"? --prepare$/u),
        );
      } else {
        expect(loginIndex, jobName).toBeGreaterThan(stackIndex);
      }
      expect(loginIndex, jobName).toBeLessThan(browserIndex);
      expect(steps[loginIndex]).toHaveProperty(
        "if",
        expect.stringContaining("head.repo.fork != true"),
      );
      expect(steps[loginIndex]).toHaveProperty(
        "with.password",
        `\${{ secrets.GITHUB_TOKEN }}`,
      );
    }
    expect(job, jobName).not.toHaveProperty("container");
    expect(job, jobName).not.toHaveProperty("services");
    const steps = Array.isArray(job["steps"]) ? job["steps"].map(record) : [];
    const start = steps.find((step) => step["id"] === "test-services");
    if (start === undefined) {
      continue;
    }
    expect(start).toHaveProperty(
      "run",
      expect.stringMatching(
        /^bash (?:\.workflow-tooling\/)?scripts\/ci\/start-service-containers\.sh$/u,
      ),
    );
    expect(start).toHaveProperty("timeout-minutes", 6);
    const login = steps.find((step) =>
      [
        "Log in to the test service registry",
        "Login to GitHub Container Registry",
      ].includes(String(step["name"])),
    );
    const logout = steps.find((step) =>
      [
        "Log out of the test service registry",
        "Drop the registry credential",
      ].includes(String(step["name"])),
    );
    const serviceImages = Object.entries(record(start["env"])).filter(([key]) =>
      key.endsWith("_IMAGE"),
    );
    expect(serviceImages.length).toBeGreaterThan(0);
    for (const [key, image] of serviceImages) {
      if (typeof image !== "string") {
        throw new TypeError("Expected image reference");
      }
      expect(image, jobName).not.toContain("ghcr.io/stella/ci-mirror/");
      if (!image.includes("${{")) {
        expect(
          images.some(({ source }) => source === image) || image === "",
          jobName,
        ).toBe(true);
        continue;
      }
      for (const source of expressionValueSources(image)) {
        if (source.type === "literal") {
          expect(
            source.value === "" ||
              images.some(({ source: pinned }) => pinned === source.value),
            `${jobName}: unregistered image fallback (${key})`,
          ).toBe(true);
          continue;
        }
        if (source.type === "computed") {
          throw new TypeError(`${jobName}: unproven computed image`);
        }
        const reference = /^needs\.([\w-]+)\.outputs\.([\w-]+)$/u.exec(
          source.path,
        );
        const producerName = reference?.at(1);
        const outputName = reference?.at(2);
        if (producerName === undefined || outputName === undefined) {
          throw new TypeError("Expected image output reference");
        }
        const producer = record(jobs[producerName]);
        const output = resolverOutputs(producer).find(
          ({ name }) => name === outputName,
        );
        if (output === undefined) {
          throw new TypeError(
            `${jobName}: unresolved image output ${source.path}`,
          );
        }
        expect(images.map(({ name }) => name)).toContain(output.imageName);
        const needs = job["needs"];
        expect(Array.isArray(needs) ? needs : [needs], jobName).toContain(
          producerName,
        );
        expect(job).toHaveProperty("permissions.packages", "read");
        expect(login).toHaveProperty(
          "if",
          expect.stringContaining("head.repo.fork != true"),
        );
        expect(login).toHaveProperty(
          jobName === "migration-upgrade-rehearsal"
            ? "env.INPUT_PASSWORD"
            : "with.password",
          `\${{ secrets.GITHUB_TOKEN }}`,
        );
        expect(steps.indexOf(login ?? {})).toBeLessThan(steps.indexOf(start));
        expect(logout).toHaveProperty("run", "docker logout ghcr.io");
        expect(steps.indexOf(logout ?? {})).toBeGreaterThan(
          steps.indexOf(start),
        );
      }
    }
  }
};

test("every CI mirror service uses resolved images, required dependencies and registry-specific credentials", () => {
  for (const file of new Bun.Glob(".github/workflows/*.{yml,yaml}").scanSync({
    cwd: root,
  })) {
    const jobs = record(readWorkflow(file)["jobs"]);
    assertWorkflowImages(jobs);
  }
});

test("CI service guard rejects runner-managed pulls", () => {
  expect(() =>
    assertWorkflowImages({
      services: {
        services: {
          database: { image: "ghcr.io/stella/ci-mirror/postgres:18" },
        },
      },
    }),
  ).toThrow("services");
});

// Keep the fixture's resolver, dependencies and credentials coupled to the real
// workflow; each case changes only the expression being guarded.
const imageWorkflowFixture = (image: string) => {
  const jobs = record(readWorkflow(".github/workflows/ci.yml")["jobs"]);
  const consumer = record(jobs["postgres-service-suites"]);
  const steps = consumer["steps"];
  if (!Array.isArray(steps)) {
    throw new TypeError("Expected service setup steps");
  }
  const database = { DEV_SEED_POSTGRES_IMAGE: image };
  const consumerSteps = steps
    .map(record)
    .filter(
      (step) =>
        step["id"] === "test-services" ||
        String(step["name"]).endsWith("the test service registry"),
    )
    .map((step) =>
      record(
        step["id"] === "test-services"
          ? { ...step, env: database }
          : { ...step },
      ),
    );
  const job = record({ ...consumer, steps: consumerSteps });
  return {
    jobs: { "ci-plan": jobs["ci-plan"], "postgres-service-suites": job },
    consumer: job,
    login: consumerSteps.find(
      (step) => step["name"] === "Log in to the test service registry",
    ),
  };
};

test.each([
  "",
  `\${{ '' }}`,
  `\${{ false && needs.ci-plan.outputs.missing || '' }}`,
  `\${{ needs.ci-plan.outputs.postgres }}`,
  `\${{ matrix.shard == 1 && needs.ci-plan.outputs.dev_seed_required == 'true' && needs.ci-plan.outputs.postgres || '' }}`,
  `\${{ (matrix.shard == 1 && needs.ci-plan.outputs.dev_seed_required == 'true') && needs.ci-plan.outputs.postgres || '' }}`,
  `\${{ needs.ci-plan.outputs.dev_seed_required != 'needs.missing.outputs.fake' && needs.ci-plan.outputs.postgres || '' }}`,
])(
  "service image provenance accepts resolved value branches in %s",
  (image) => {
    assertWorkflowImages(imageWorkflowFixture(image).jobs);
  },
);

test.each([
  [`\${{ false }}`, "unregistered image fallback"],
  [
    `\${{ matrix.shard == 1 && needs.ci-plan.outputs.dev_seed_required == 'true' && needs.ci-plan.outputs.missing || '' }}`,
    "unresolved image output",
  ],
  [
    `\${{ needs.ci-plan.outputs.dev_seed_required || needs.ci-plan.outputs.postgres }}`,
    "unresolved image output",
  ],
  [
    `\${{ needs.ci-plan.outputs.postgres || needs.ci-plan.outputs.missing }}`,
    "unresolved image output",
  ],
  [
    `\${{ needs.ci-plan.outputs.postgres || matrix.image }}`,
    "Expected image output reference",
  ],
  [`\${{ needs.unknown.outputs.image }}`, "Expected workflow object"],
  [
    `\${{ format('{0}', needs.ci-plan.outputs.postgres) }}`,
    "unproven computed image",
  ],
  [
    `\${{ needs.ci-plan.outputs.postgres || 'unregistered:latest' }}`,
    "unregistered image fallback",
  ],
  [
    `\${{ needs.ci-plan.outputs.dev_seed_required == 'true' || needs.ci-plan.outputs.postgres }}`,
    "unregistered image fallback",
  ],
])(
  "service image provenance rejects unproven result branches in %s",
  (image, message) => {
    expect(() =>
      assertWorkflowImages(imageWorkflowFixture(image).jobs),
    ).toThrow(message);
  },
);

test("conditional service images retain dependency, permission and credential requirements", () => {
  const image = `\${{ needs.ci-plan.outputs.dev_seed_required == 'true' && needs.ci-plan.outputs.postgres || '' }}`;
  const missingDependency = imageWorkflowFixture(image);
  delete missingDependency.consumer["needs"];
  expect(() => assertWorkflowImages(missingDependency.jobs)).toThrow("ci-plan");

  const missingPermission = imageWorkflowFixture(image);
  delete missingPermission.consumer["permissions"];
  expect(() => assertWorkflowImages(missingPermission.jobs)).toThrow(
    "permissions.packages",
  );

  const missingCredentials = imageWorkflowFixture(image);
  if (missingCredentials.login === undefined) {
    throw new TypeError("Expected login step");
  }
  delete missingCredentials.login["with"];
  expect(() => assertWorkflowImages(missingCredentials.jobs)).toThrow(
    "with.password",
  );
});

test("mirror credentials are cleared before stack application and browser execution, including failures", () => {
  const action = record(
    readWorkflow(".github/actions/setup-e2e-stack/action.yml")["runs"],
  );
  const rawSteps = action["steps"];
  if (!Array.isArray(rawSteps)) {
    throw new TypeError("Expected stack steps");
  }
  const steps = rawSteps.map(record);
  const stack = steps.findIndex((step) => step["id"] === "stack");
  const logout = steps.findIndex(
    (step) => step["run"] === "docker logout ghcr.io",
  );
  const application = steps.findIndex(
    (step) => step["name"] === "Prepare API runtime sources",
  );
  expect(logout).toBeGreaterThan(stack);
  expect(logout).toBeLessThan(application);
  expect(steps[logout]).toHaveProperty("if", "always()");
  const browser = readFileSync(
    path.join(root, ".github/actions/setup-playwright/run-in-image.sh"),
    "utf-8",
  );
  expect(browser).toContain("trap 'docker logout ghcr.io' EXIT");
  expect(browser.indexOf("trap 'docker logout ghcr.io' EXIT")).toBeLessThan(
    browser.indexOf('--pull-large-image "$image"'),
  );
  expect(browser.indexOf('--pull-large-image "$image"')).toBeLessThan(
    browser.indexOf("\ndocker logout ghcr.io\n"),
  );
  expect(browser.indexOf("\ndocker logout ghcr.io\n")).toBeLessThan(
    browser.indexOf("exec docker "),
  );
  expect(browser).toContain("--pull=never");
});

// Extracting the multi-browser image is disk-bound and slows sharply on a
// loaded runner, so every step that may pull it gets the same limit: the
// lookup and large-image pull retry budget (scripts/ci-service-images.ts)
// plus the minute scripts/check-ci-network-steps.ts keeps for the step.
test("every browser image pull step has the same step limit", () => {
  const limits = new Map<string, unknown>();
  for (const file of new Bun.Glob(".github/workflows/*.{yml,yaml}").scanSync({
    cwd: root,
  })) {
    for (const [jobName, rawJob] of Object.entries(
      record(readWorkflow(file)["jobs"]),
    )) {
      const steps = record(rawJob)["steps"];
      if (!Array.isArray(steps)) {
        continue;
      }
      for (const step of steps.map(record)) {
        const run = step["run"];
        if (
          step["uses"] === "./.github/actions/setup-playwright" ||
          (typeof run === "string" &&
            /run-in-image\.sh"? --prepare$/u.test(run.trim()))
        ) {
          limits.set(
            `${file}: ${jobName}: ${String(step["name"])}`,
            step["timeout-minutes"],
          );
        }
      }
    }
  }
  expect(limits.size).toBeGreaterThan(0);
  for (const [step, limit] of limits) {
    expect(limit, step).toBe(10);
  }
});

test("staging promotion treats browser mirror authentication as optional", () => {
  const jobs = record(
    readWorkflow(".github/workflows/deploy-staging.yml")["jobs"],
  );
  const job = record(jobs["promote-staging"]);
  const rawSteps = job["steps"];
  if (!Array.isArray(rawSteps)) {
    throw new TypeError("Expected promotion steps");
  }
  const login = rawSteps
    .map(record)
    .find(
      (step) =>
        step["name"] ===
        "Login to GitHub Container Registry for browser images",
    );
  expect(login).toHaveProperty("continue-on-error", true);
});

// Attestations push to GHCR with the job's registry login, so a job logs out
// only after its last attestation; a login in between re-authenticates.
test("GHCR attestations run before the job logs out of GHCR", () => {
  const files = [
    ...new Bun.Glob(".github/workflows/*.{yml,yaml}").scanSync({ cwd: root }),
  ];
  const violations: string[] = [];
  for (const file of files) {
    const document = readWorkflow(file);
    for (const [name, rawJob] of Object.entries(record(document["jobs"]))) {
      const steps = record(rawJob)["steps"];
      if (!Array.isArray(steps)) {
        continue;
      }
      let loggedIn = false;
      for (const step of steps.map(record)) {
        const uses = typeof step["uses"] === "string" ? step["uses"] : "";
        const run = typeof step["run"] === "string" ? step["run"] : "";
        if (
          uses.startsWith("docker/login-action@") ||
          uses.endsWith("/docker-login") ||
          uses.endsWith("/build-web-image") ||
          run.includes("scripts/docker-login-action.ts")
        ) {
          loggedIn = true;
        }
        if (run.includes("docker logout ghcr.io")) {
          loggedIn = false;
        }
        const attests =
          (uses.endsWith("/provenance") &&
            !record(step["with"] ?? {})["subject-path"]) ||
          (uses.startsWith("actions/attest@") &&
            record(step["with"] ?? {})["push-to-registry"] === true);
        if (attests && !loggedIn) {
          violations.push(`${file} ${name}: ${String(step["name"])}`);
        }
      }
    }
  }
  // The shared web image action leaves its login to the caller, which
  // attests the pushed image before logging out.
  expect(
    readFileSync(
      path.join(root, ".github/actions/build-web-image/action.yml"),
      "utf-8",
    ),
  ).not.toContain("docker logout");
  expect(violations).toEqual([]);
});

test("multiline step outputs are written in one append after they are computed", () => {
  // An opening delimiter appended before a command that can fail is left
  // unterminated, and the runner then reports a delimiter error instead. The
  // only accepted form is one printf whose format also holds the closer.
  const files = trackedPaths(root, { pathspecs: [".github"] }).filter((file) =>
    /\.ya?ml$/u.test(file),
  );
  expect(files.length).toBeGreaterThan(0);
  const opener = /\b[\w-]+<<([\w-]+)/u;
  const violations = files.flatMap((file) =>
    readFileSync(path.join(root, file), "utf-8")
      .split("\n")
      .flatMap((line, index) => {
        const match = opener.exec(line);
        if (match === null || !/GITHUB_(OUTPUT|ENV|STATE)/u.test(line)) {
          return [];
        }
        const delimiter = match[1] ?? "";
        const atomic =
          /^\s*printf\s/u.test(line) && line.includes(`\\n${delimiter}\\n`);
        return atomic ? [] : [`${file}:${String(index + 1)}`];
      }),
  );
  expect(violations).toEqual([]);
});

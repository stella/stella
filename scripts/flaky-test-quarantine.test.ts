import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { expiryInstant } from "./dated-waivers";
import {
  DAY_MS,
  expiredAnnotations,
  expiresAtMs,
  isExpired,
  MAX_QUARANTINE_DAYS,
  parseRegistry,
  quarantineDigest,
  type QuarantineEntry,
  REGISTRY_FILE,
  REPOSITORY_ROOT,
  serializeRegistry,
  splitTestId,
} from "./flaky-test-quarantine";
import {
  includesBunTestCommand,
  QUARANTINE_ACTION,
  unownedBunTestSteps,
} from "./flaky-test-workflow";
import { evaluate } from "./github-expression";
import { workflowJobSteps } from "./workflow-steps";

const committed = readFileSync(
  path.join(REPOSITORY_ROOT, REGISTRY_FILE),
  "utf-8",
);
const actionSource = readFileSync(
  path.join(
    REPOSITORY_ROOT,
    ".github/actions/flaky-test-quarantine/action.yml",
  ),
  "utf-8",
);

test("the shared action authenticates history reads by default", () => {
  expect(actionSource).toMatch(
    /inputs:\n {2}token:\n(?: {4}.*\n)*? {4}default: \$\{\{ github\.token \}\}/u,
  );
});

const entry = (overrides: Partial<QuarantineEntry> = {}): QuarantineEntry => ({
  id: "apps/web/src/a.test.ts::group > case",
  owner: "octocat",
  reason: "Fails intermittently under load.",
  created: "2026-10-01",
  expires: "2026-10-15",
  ...overrides,
});

const errorsOf = (value: unknown): readonly string[] => {
  const parsed = parseRegistry(value);
  return parsed.status === "invalid" ? parsed.errors : [];
};

describe("committed quarantine registry", () => {
  const parsed = parseRegistry(JSON.parse(committed));

  test("matches the schema and the canonical serialization", () => {
    expect(parsed).toMatchObject({ status: "valid" });
    if (parsed.status === "valid") {
      expect(committed).toBe(serializeRegistry(parsed.registry));
    }
  });

  test("names Bun test files that exist and contain the quarantined test title", () => {
    const entries = parsed.status === "valid" ? parsed.registry.entries : [];
    for (const { id } of entries) {
      const identity = splitTestId(id);
      expect(identity).toBeDefined();
      if (identity === undefined) {
        continue;
      }
      const file = path.join(REPOSITORY_ROOT, identity.file);
      expect(existsSync(file)).toBe(true);
      // A renamed test would leave the entry quarantining nothing.
      const title = identity.name.split(" > ").at(-1) ?? identity.name;
      expect(readFileSync(file, "utf-8")).toContain(title);
    }
  });
});

describe("registry schema", () => {
  test("accepts a complete entry", () => {
    expect(parseRegistry({ entries: [entry()] }).status).toBe("valid");
  });

  test.each([
    ["an unknown field", { ...entry(), retries: 2 }, "retries"],
    ["an owner written as a mention", entry({ owner: "@octocat" }), "owner"],
    ["an empty reason", entry({ reason: "" }), "reason"],
    ["an impossible date", entry({ expires: "2026-02-30" }), "expires"],
    ["an out-of-range month", entry({ expires: "2026-13-01" }), "expires"],
    ["an out-of-range day", entry({ created: "2026-10-99" }), "created"],
    ["a Playwright spec", entry({ id: "apps/web/e2e/a.spec.ts::case" }), "id"],
    ["a Rust test", entry({ id: "apps/desktop/src/lib.rs::case" }), "id"],
    ["an absolute path", entry({ id: "/repo/a.test.ts::case" }), "id"],
    ["a parent path", entry({ id: "../a.test.ts::case" }), "id"],
    [
      "an id without a test name",
      entry({ id: "apps/web/src/a.test.ts" }),
      "id",
    ],
    ["an issue field", { ...entry(), issue: "https://example.com" }, "issue"],
  ])("rejects %s", (_label, value, field) => {
    expect(errorsOf({ entries: [value] }).join("\n")).toContain(field);
  });

  test("rejects an expiry before creation or beyond the maximum span", () => {
    expect(
      errorsOf({
        entries: [entry({ created: "2026-10-02", expires: "2026-10-01" })],
      }),
    ).toEqual([`${entry().id}: expires before it was created`]);
    const limit = new Date(
      Date.parse("2026-10-01T00:00:00Z") + MAX_QUARANTINE_DAYS * DAY_MS,
    )
      .toISOString()
      .slice(0, 10);
    const beyond = new Date(Date.parse(`${limit}T00:00:00Z`) + DAY_MS)
      .toISOString()
      .slice(0, 10);
    expect(errorsOf({ entries: [entry({ expires: limit })] })).toEqual([]);
    expect(errorsOf({ entries: [entry({ expires: beyond })] })).toEqual([
      `${entry().id}: quarantine spans more than ${MAX_QUARANTINE_DAYS} days`,
    ]);
  });

  test("rejects unsorted and duplicate entries", () => {
    const later = entry({ id: "apps/web/src/b.test.ts::case" });
    expect(errorsOf({ entries: [later, entry()] })).toHaveLength(1);
    expect(errorsOf({ entries: [entry(), entry()] })).toHaveLength(1);
    expect(errorsOf({ entries: [entry(), later] })).toEqual([]);
  });
});

describe("quarantine expiry", () => {
  test("admits the whole expiry day in UTC and lapses at its end", () => {
    const value = entry({ expires: "2026-10-15" });
    expect(isExpired(value, new Date("2026-10-15T23:59:59.999Z"))).toBe(false);
    expect(isExpired(value, new Date("2026-10-16T00:00:00.000Z"))).toBe(true);
  });

  test("agrees with the dated-waiver inventory on every day of a leap year", () => {
    for (let day = 0; day < 366; day += 1) {
      const expires = new Date(
        Date.parse("2028-01-01T00:00:00Z") + day * DAY_MS,
      )
        .toISOString()
        .slice(0, 10);
      expect(expiresAtMs({ expires })).toBe(Date.parse(expiryInstant(expires)));
    }
  });

  test("annotates each expired entry at its registry line with its owner", () => {
    const value = entry();
    const content = serializeRegistry({ entries: [value] });
    const [annotation] = expiredAnnotations([value], content);
    expect(annotation).toStartWith(`::error file=${REGISTRY_FILE},line=4,`);
    expect(annotation).toContain("owner: octocat");
  });
});

test("the cache digest changes with the registry", () => {
  const read = (registry: string) => (file: string) =>
    file === REGISTRY_FILE ? registry : "source";
  expect(quarantineDigest(read(committed))).toBe(
    quarantineDigest(read(committed)),
  );
  expect(quarantineDigest(read(committed))).not.toBe(
    quarantineDigest(read(serializeRegistry({ entries: [entry()] }))),
  );
});

describe("workflow quarantine ownership", () => {
  test("every Bun test step is preceded by the shared quarantine action", () => {
    const workflows = path.join(REPOSITORY_ROOT, ".github/workflows");
    const violations = readdirSync(workflows)
      .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
      .flatMap((file) => {
        const workflowPath = `.github/workflows/${file}`;
        const source = readFileSync(
          path.join(REPOSITORY_ROOT, workflowPath),
          "utf-8",
        );
        return unownedBunTestSteps(Bun.YAML.parse(source), workflowPath);
      });

    expect(violations).toEqual([]);
  });

  test("reports a Postgres package test without the shared owner", () => {
    const fixture = {
      jobs: {
        postgres: {
          steps: [
            { uses: "actions/checkout@v4" },
            { run: "bun run test:postgres" },
          ],
        },
      },
    };
    expect(unownedBunTestSteps(fixture, "fixture.yml")).toEqual([
      "fixture.yml: jobs.postgres.steps[1]",
    ]);

    fixture.jobs.postgres.steps.splice(1, 0, { uses: QUARANTINE_ACTION });
    expect(unownedBunTestSteps(fixture, "fixture.yml")).toEqual([]);
  });

  test.each([
    [undefined, "!cancelled()", false],
    ["failure()", "failure()", false],
    ["success()", "always()", false],
    ["!cancelled()", "always()", false],
    ["always()", "!cancelled()", true],
    ["!cancelled()", undefined, true],
    [undefined, undefined, true],
    [
      "!cancelled() && steps.checkout.outcome == 'success'",
      "!cancelled() && steps.checkout.outcome == 'success'",
      true,
    ],
    ["contains('failure()', 'failure')", "!cancelled()", false],
    ["!cancelled() && inputs.enabled", "!cancelled()", false],
  ])(
    "setup condition %s covers later condition %s: %s",
    (setup, consumer, covered) => {
      const fixture = {
        jobs: {
          check: {
            steps: [
              { id: "checkout", run: "exit 1" },
              { uses: QUARANTINE_ACTION, if: setup },
              { run: "bun test", if: consumer },
            ],
          },
        },
      };
      expect(unownedBunTestSteps(fixture, "fixture.yml")).toEqual(
        covered ? [] : ["fixture.yml: jobs.check.steps[2]"],
      );
    },
  );

  test("each repeated setup owns the tests that follow it", () => {
    const fixture = {
      jobs: {
        check: {
          steps: [
            { uses: QUARANTINE_ACTION, if: "always()" },
            { run: "bun test" },
            { uses: QUARANTINE_ACTION },
            { run: "bun test", if: "!cancelled()" },
          ],
        },
      },
    };
    expect(unownedBunTestSteps(fixture, "fixture.yml")).toEqual([
      "fixture.yml: jobs.check.steps[3]",
    ]);
  });

  test.each([
    "bun --filter @stll/api test",
    "bun --filter=@stll/api test:e2e:browser",
    "bun --cwd apps/api test",
    "bun --cwd=apps/api test:postgres",
  ])("recognises a test command after value-taking Bun options: %s", (run) => {
    const fixture = { jobs: { check: { steps: [{ run }] } } };

    expect(unownedBunTestSteps(fixture, "fixture.yml")).toEqual([
      "fixture.yml: jobs.check.steps[0]",
    ]);
  });
});

// A shell `${...}` or GitHub `${{ ... }}` around `body`.
const dollarBraces = (body: string) => ["$", "{", body, "}"].join("");

describe("chained Bun test commands", () => {
  test.each([
    "bun run generate:runtime && bun scripts/run-tests.ts src/lib/files/converted-formats.converter.test.ts",
    "bun install; bun test",
    "bun run lint || bun run test:postgres",
    "bun run test src | tee test.log",
    "cd apps/api && (bun --cwd=. test)",
    "bun run generate:runtime\nPROVIDER_REQUEST_SHARD=1/2 bun scripts/run-tests.ts src/x",
    "PROVIDER_REQUEST_SHARD=1/2 \\\n  bun scripts/run-tests.ts src/x",
    "bun \\\n  run test",
    `bun run lint ${dollarBraces("{ inputs.flag == 'a b' }")} && bun test`,
    "# setup notes end in a backslash \\\nbun test",
    "bun run build a#b\nbun test",
    // The executable is read after quote removal, as the shell reads it.
    '"bun" test',
    "\\bun test",
    "$'bun' test",
    // A backslash escapes a quote inside an ANSI-C string.
    "echo $'it\\'s'\nbun test",
    // The tokenizer decodes ANSI-C escapes, so an escaped spelling counts.
    "$'\\x62un' test",
    "bun $'\\164est'",
    // An expression ends at the first `}}` outside its quoted strings.
    `echo ${dollarBraces("{ '}}' }")} && bun test`,
    `echo ${dollarBraces("{ 'it''s }}' }")} && bun test`,
  ])("sees a test run in any command of the chain: %j", (run) => {
    expect(includesBunTestCommand(run)).toBe(true);
    const fixture = { jobs: { check: { steps: [{ run }] } } };
    expect(unownedBunTestSteps(fixture, "fixture.yml")).toEqual([
      "fixture.yml: jobs.check.steps[0]",
    ]);
  });

  test.each([
    "bun run generate:runtime && bun run lint",
    "echo 'bun test' && bun run build",
    "bun run build # bun test",
    "bun run build && echo test",
    `bun run build ${dollarBraces("{ matrix.x }")} && echo "a; bun test b"`,
    "echo $'bun test'",
    `echo ${dollarBraces("{ ' && bun test }}' }")}`,
  ])("finds no test run in a chain without one: %j", (run) => {
    expect(includesBunTestCommand(run)).toBe(false);
  });

  // `${a b}` is not a substitution the tokenizer can read.
  test("counts an unreadable script as a test run only for a bun word", () => {
    const unreadable = dollarBraces("a b");
    expect(includesBunTestCommand(`echo ${unreadable} && bun run build`)).toBe(
      true,
    );
    expect(
      includesBunTestCommand(`echo ${unreadable} && "bun" run build`),
    ).toBe(true);
    expect(includesBunTestCommand(`echo ${unreadable} "bun test"`)).toBe(false);
  });

  test("the repository's chained test steps are seen, and owned", () => {
    const workflows = path.join(REPOSITORY_ROOT, ".github/workflows");
    const chained = readdirSync(workflows)
      .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"))
      .flatMap((file) => {
        const workflow: unknown = Bun.YAML.parse(
          readFileSync(path.join(workflows, file), "utf-8"),
        );
        const jobs =
          typeof workflow === "object" && workflow !== null
            ? Object.values(Reflect.get(workflow, "jobs") ?? {})
            : [];
        return jobs.flatMap((job: unknown) => {
          const steps: unknown =
            typeof job === "object" && job !== null
              ? Reflect.get(job, "steps")
              : undefined;
          return Array.isArray(steps)
            ? steps.flatMap((step: unknown) => {
                const run: unknown =
                  typeof step === "object" && step !== null
                    ? Reflect.get(step, "run")
                    : undefined;
                return typeof run === "string" &&
                  /generate:runtime\s*&&\s*bun scripts\/run-tests\.ts/u.test(
                    run,
                  )
                  ? [{ file, run }]
                  : [];
              })
            : [];
        });
      });

    expect(chained.map(({ file }) => file).toSorted()).toEqual([
      "converter-tests.yml",
      "nightly-property-test.yml",
      "nightly-property-test.yml",
    ]);
    expect(chained.every(({ run }) => includesBunTestCommand(run))).toBe(true);
  });
});

describe("Playwright image quarantine forwarding", () => {
  test("forwards the preload and mounts reports for the post step", () => {
    const source = readFileSync(
      path.join(
        REPOSITORY_ROOT,
        ".github/actions/setup-playwright/run-in-image.sh",
      ),
      "utf-8",
    );

    expect(source).toContain(
      "for key in BUN_OPTIONS FLAKY_TEST_QUARANTINE_REPORT_DIR",
    );
    expect(source).toContain(
      'args+=(--volume "$FLAKY_TEST_QUARANTINE_REPORT_DIR:$FLAKY_TEST_QUARANTINE_REPORT_DIR:rw")',
    );
    expect(source).toContain('--volume "$workspace:$workspace"');
  });
});

test("independent suites retain quarantine setup after an earlier step fails", () => {
  const workflow = Bun.YAML.parse(
    readFileSync(
      path.join(REPOSITORY_ROOT, ".github/workflows/ci.yml"),
      "utf-8",
    ),
  );
  const steps = workflowJobSteps(workflow, "service-suites");
  const index = steps.findIndex(
    (step) => step["name"] === "Run Valkey-gated API suites",
  );
  const setup = steps
    .slice(0, index)
    .findLast((step) => step["uses"] === QUARANTINE_ACTION);
  const suite = steps.at(index);
  if (setup === undefined || suite === undefined) {
    throw new TypeError("Suite and preceding quarantine setup are required");
  }
  for (const [checkout, retry] of [
    ["success", "skipped"],
    ["failure", "success"],
    ["failure", "failure"],
    ["failure", "skipped"],
    ["skipped", "skipped"],
  ] as const) {
    for (const failure of [false, true]) {
      for (const cancelled of [false, true]) {
        const context = {
          values: {
            "steps.checkout.outcome": checkout,
            "steps.checkout-retry.outcome": retry,
            "steps.test-services.outcome": "success",
            "needs.ci-plan.outputs.valkey_suites_required": "true",
            "github.event_name": "workflow_dispatch",
            "needs.ci-plan.outputs.suite_depth": "full",
          },
          status: {
            always: true,
            success: !failure && !cancelled,
            failure,
            cancelled,
          },
        };
        const runnable =
          (checkout === "success" || retry === "success") && !cancelled;
        expect(evaluate(String(suite["if"]), context)).toBe(runnable);
        expect(
          evaluate(
            typeof setup["if"] === "string" ? setup["if"] : "success()",
            context,
          ),
        ).toBe(runnable);
      }
    }
  }
});

test("quoted replay instructions do not run test commands", () => {
  expect(
    unownedBunTestSteps(
      {
        jobs: {
          summary: { steps: [{ run: 'echo "bun test"', if: "failure()" }] },
        },
      },
      "fixture.yml",
    ),
  ).toEqual([]);
});

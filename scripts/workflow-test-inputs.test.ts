import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { CheckPoolJob } from "./ci-check-pool-registry";
import { checkPoolStepRun } from "./ci-check-pool-registry";
import { PLAN_ARTIFACTS, testsWithoutInputs } from "./workflow-test-inputs";

const ROOT = path.resolve(import.meta.dirname, "..");
const E2E = "bun --filter @stll/web test:e2e -- route-smoke.spec.ts";
const DOWNLOAD =
  "bash scripts/download-run-artifact.sh --name e2e-web-build --path apps/web/dist";

const job = (steps: Record<string, unknown>[]) => ({
  jobs: { smoke: { "timeout-minutes": 5, steps } },
});

const violations = (
  value: unknown,
  root = ROOT,
  readPool?: (job: CheckPoolJob) => string,
) =>
  testsWithoutInputs({
    value,
    file: "workflow.yml",
    root,
    ...(readPool === undefined ? {} : { readPool }),
  }).map(({ test: name, input }) => `${name} <- ${input}`);

describe("browser tests require the steps that bring their inputs", () => {
  test("a test gated only on checkout runs after the build download failed", () => {
    expect(
      violations(
        job([
          { name: "Checkout", id: "checkout", uses: "actions/checkout@v6" },
          { name: "Download build", id: "build", run: DOWNLOAD },
          {
            name: "Browser tests",
            if: "!cancelled() && steps.checkout.outcome == 'success'",
            run: E2E,
          },
        ]),
      ),
    ).toEqual(["Browser tests <- Download build"]);
  });

  test("a test that requires the download or keeps the success default is accepted", () => {
    expect(
      violations(
        job([
          { name: "Download build", id: "build", run: DOWNLOAD },
          {
            name: "Required",
            if: "!cancelled() && steps.build.outcome == 'success'",
            run: E2E,
          },
          { name: "Default", run: E2E },
        ]),
      ),
    ).toEqual([]);
  });

  test("a server start is required through the wait step it skips", () => {
    const steps = [
      {
        name: "Start web",
        run: "nohup bun dist/runtime.js > /tmp/web.log 2>&1 &",
      },
      {
        name: "Wait for web",
        id: "web",
        run: "bash scripts/ci/wait-for-web-dev-server.sh",
      },
    ];
    expect(
      violations(
        job([...steps, { name: "Browser tests", if: "always()", run: E2E }]),
      ),
    ).toEqual(["Browser tests <- Start web"]);
    expect(
      violations(
        job([
          ...steps,
          {
            name: "Browser tests",
            if: "always() && steps.web.outcome == 'success'",
            run: E2E,
          },
        ]),
      ),
    ).toEqual([]);
  });

  test("a continue-on-error input still needs its outcome required", () => {
    expect(
      violations(
        job([
          {
            name: "Download build",
            id: "build",
            "continue-on-error": true,
            run: DOWNLOAD,
          },
          { name: "Browser tests", run: E2E },
        ]),
      ),
    ).toEqual(["Browser tests <- Download build"]);
  });

  test("a readiness output of the input step is an explicit gate", () => {
    expect(
      violations(
        job([
          {
            name: "Watch staging",
            id: "ready",
            "continue-on-error": true,
            run: "bun ready.ts wait\nnohup bun ready.ts monitor &",
          },
          {
            name: "Browser tests",
            if: "!cancelled() && steps.ready.outputs.status == 'ready'",
            run: E2E,
          },
        ]),
      ),
    ).toEqual([]);
  });

  test("what a failed input's own condition implies is pinned through its required steps", () => {
    const steps = (testCondition: string) =>
      job([
        {
          name: "Mode",
          id: "mode",
          if: "!cancelled() && inputs.project == 'local'",
          run: "true",
        },
        {
          name: "Start stack",
          id: "stack",
          if: "!cancelled() && steps.mode.outcome == 'success'",
          run: "nohup bun server.ts &",
        },
        {
          name: "Browser tests",
          if: testCondition,
          run: E2E,
        },
      ]);
    expect(
      violations(
        steps(
          "!cancelled() && (inputs.project == 'deployed' || steps.stack.outcome == 'success')",
        ),
      ),
    ).toEqual([]);
    expect(violations(steps("!cancelled()"))).toEqual([
      "Browser tests <- Start stack",
    ]);
  });

  test("quoted commands are not consumers, and a server only feeds browser tests", () => {
    expect(
      violations(
        job([
          { name: "Download build", run: DOWNLOAD },
          {
            name: "Explain",
            if: "always()",
            run: `echo "rerun with ${E2E}"`,
          },
        ]),
      ),
    ).toEqual([]);
    expect(
      violations(
        job([
          { name: "Start web", run: "nohup bun server.ts &" },
          { name: "Unit", if: "always()", run: "bun test scripts" },
        ]),
      ),
    ).toEqual([]);
  });

  test("a local composite action that downloads the build is an input", () => {
    const root = mkdtempSync(path.join(tmpdir(), "workflow-test-inputs-"));
    try {
      const action = path.join(root, ".github/actions/setup");
      mkdirSync(action, { recursive: true });
      writeFileSync(
        path.join(action, "action.yml"),
        `name: Setup\ndescription: Setup\nruns:\n  using: composite\n  steps:\n    - name: Download\n      shell: bash\n      run: ${DOWNLOAD}\n`,
      );
      expect(
        violations(
          job([
            {
              name: "Setup stack",
              id: "stack",
              uses: "./.github/actions/setup",
            },
            { name: "Browser tests", if: "!cancelled()", run: E2E },
          ]),
          root,
        ),
      ).toEqual(["Browser tests <- Setup stack"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const INSTALLED = "!cancelled() && steps.install.outcome == 'success'";
const GENERATED_DOWNLOAD =
  'bash scripts/download-run-artifact.sh --name "$ARTIFACT_NAME" --path "$RUNNER_TEMP/generated-sources"';
const RESTORE =
  'bun scripts/ci-generated-sources.ts restore "$RUNNER_TEMP/generated-sources"';
const POOL = "ci-checks-rest";
const pooledCheck = (condition: string) =>
  `checks:\n  - name: Pooled check\n    if: \${{ ${condition} }}\n    run: bun test scripts/example.test.ts\n`;

/** A checks job: install, hydrate generated sources, then run checks. */
const checksJob = ({
  restoreIf,
  checkIf,
  poolIf,
}: {
  restoreIf: string;
  checkIf: string;
  poolIf: string;
}) =>
  job([
    { name: "Install dependencies", id: "install", run: "bun install" },
    {
      name: "Download generated sources",
      id: "generated_sources_download",
      if: INSTALLED,
      run: GENERATED_DOWNLOAD,
    },
    {
      name: "Restore generated sources",
      id: "generated_sources",
      if: restoreIf,
      run: RESTORE,
    },
    { name: "Inline check", if: checkIf, run: "bun scripts/check.ts" },
    { name: "Run repository checks", if: poolIf, run: checkPoolStepRun(POOL) },
  ]);

describe("checks require the artifacts they read", () => {
  const readPool = () => pooledCheck(INSTALLED);

  test("checks gated only on the install run after the generated sources download failed", () => {
    expect(
      violations(
        checksJob({
          restoreIf: INSTALLED,
          checkIf: INSTALLED,
          poolIf: "!cancelled() && steps.install.outcome != 'failure'",
        }),
        ROOT,
        readPool,
      ),
    ).toEqual([
      "Restore generated sources <- Download generated sources",
      "Inline check <- Download generated sources",
      "Run repository checks <- Download generated sources",
      "Pooled check <- Download generated sources",
    ]);
  });

  test("a restore that requires the download skips every check that requires the restore", () => {
    expect(
      violations(
        checksJob({
          restoreIf: `${INSTALLED} && (steps.generated_sources_download.outcome == 'success')`,
          checkIf: `${INSTALLED} && steps.generated_sources.outcome == 'success'`,
          poolIf:
            "!cancelled() && steps.install.outcome != 'failure' && (steps.install.outcome != 'success' || steps.generated_sources.outcome == 'success')",
        }),
        ROOT,
        readPool,
      ),
    ).toEqual([]);
  });

  test("a skipped pool step skips the checks it runs, whatever their own condition", () => {
    const value = (poolIf: string) =>
      job([
        { name: "Download build", id: "build", run: DOWNLOAD },
        {
          name: "Run repository checks",
          if: poolIf,
          run: checkPoolStepRun(POOL),
        },
      ]);
    const pool = () => pooledCheck("!cancelled()");
    expect(
      violations(
        value("!cancelled() && steps.build.outcome == 'success'"),
        ROOT,
        pool,
      ),
    ).toEqual([]);
    expect(violations(value("!cancelled()"), ROOT, pool)).toEqual([
      "Run repository checks <- Download build",
      "Pooled check <- Download build",
    ]);
  });

  test("a shell script handed to bash -c runs repository code", () => {
    expect(
      violations(
        job([
          { name: "Download build", run: DOWNLOAD },
          {
            name: "Bounded check",
            if: "always()",
            run: "timeout 30s bash -c 'bun test scripts/example.test.ts'",
          },
        ]),
      ),
    ).toEqual(["Bounded check <- Download build"]);
  });

  test("a step handed the download's outcome decides for itself", () => {
    expect(
      violations(
        job([
          {
            name: "Download markers",
            id: "download",
            "continue-on-error": true,
            uses: "actions/download-artifact@v8",
          },
          {
            name: "Require markers",
            env: { DOWNLOAD_OUTCOME: `\${{ steps.download.outcome }}` },
            run: 'bun check.ts --download-outcome "$DOWNLOAD_OUTCOME"',
          },
          { name: "Other", run: "bun other.ts" },
        ]),
      ),
    ).toEqual(["Other <- Download markers"]);
  });

  test("a plan artifact only balances work, so its readers may run without it", () => {
    const [plan] = [...PLAN_ARTIFACTS];
    expect(
      violations(
        job([
          {
            name: "Download plan",
            run: `bash scripts/download-run-artifact.sh --name ${String(plan)} --path "$RUNNER_TEMP"`,
          },
          { name: "Tests", if: "!cancelled()", run: "bun test" },
        ]),
      ),
    ).toEqual([]);
    expect(
      violations(
        job([
          {
            name: "Download unnamed",
            run: 'bash scripts/download-run-artifact.sh --path "$RUNNER_TEMP"',
          },
          { name: "Tests", if: "!cancelled()", run: "bun test" },
        ]),
      ),
    ).toEqual(["Tests <- Download unnamed"]);
    expect(
      violations(
        job([
          {
            name: "Download plan and sources",
            run: [
              `bash scripts/download-run-artifact.sh --name ${String(plan)} --path "$RUNNER_TEMP"`,
              "bash scripts/download-run-artifact.sh \\",
              '  --pattern "generated-*" --path "$RUNNER_TEMP/generated"',
            ].join("\n"),
          },
          { name: "Tests", if: "!cancelled()", run: "bun test" },
        ]),
      ),
    ).toEqual(["Tests <- Download plan and sources"]);
  });

  test("every plan artifact is one a workflow downloads", () => {
    const workflows = readFileSync(
      path.join(ROOT, ".github/workflows/ci.yml"),
      "utf-8",
    );
    for (const plan of PLAN_ARTIFACTS) {
      expect(workflows, plan).toMatch(
        new RegExp(
          String.raw`download-run-artifact\.sh\s+--name ${plan}\b`,
          "u",
        ),
      );
    }
  });

  test("the CI workflow passes, and fails without the generated sources gates", () => {
    const source = readFileSync(
      path.join(ROOT, ".github/workflows/ci.yml"),
      "utf-8",
    );
    const audit = (text: string) =>
      testsWithoutInputs({
        value: Bun.YAML.parse(text),
        file: ".github/workflows/ci.yml",
        root: ROOT,
      });
    expect(audit(source)).toEqual([]);
    const ungated = source
      .replaceAll(" && steps.generated_sources.outcome == 'success'", "")
      .replaceAll(
        " && (steps.install.outcome != 'success' || steps.generated_sources.outcome == 'success')",
        "",
      )
      .replaceAll(
        " && steps.generated_sources_download.outcome == 'success'",
        "",
      );
    expect(ungated).not.toBe(source);
    const jobs = new Set(audit(ungated).map(({ job: id }) => id));
    expect(jobs).toEqual(
      new Set(["ci-checks-generated", "ci-checks-policy", "ci-checks-rest"]),
    );
  });
});

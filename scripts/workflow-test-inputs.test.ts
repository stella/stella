import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { testsWithoutInputs } from "./workflow-test-inputs";

const ROOT = path.resolve(import.meta.dirname, "..");
const E2E = "bun --filter @stll/web test:e2e -- route-smoke.spec.ts";
const DOWNLOAD =
  "bash scripts/download-run-artifact.sh --name e2e-web-build --path apps/web/dist";

const job = (steps: Record<string, unknown>[]) => ({
  jobs: { smoke: { "timeout-minutes": 5, steps } },
});

const violations = (value: unknown, root = ROOT) =>
  testsWithoutInputs({ value, file: "workflow.yml", root }).map(
    ({ test: name, input }) => `${name} <- ${input}`,
  );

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

  test("quoted test commands and non-browser tests are not browser test steps", () => {
    expect(
      violations(
        job([
          { name: "Download build", run: DOWNLOAD },
          {
            name: "Explain",
            if: "always()",
            run: `echo "rerun with ${E2E}"`,
          },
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

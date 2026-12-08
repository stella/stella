import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  checkWorkflowPrivilegeSource,
  unusedWorkflowPrivilegeExemptions,
} from "./check-workflow-pr-write-token";
import {
  NPM_RELEASE_TARGET,
  npmReleaseWorkflow,
} from "./generate-npm-release-jobs";
import { stellaSharedCallPattern } from "./stella-shared-call-pattern";
import {
  stellaSharedBumpSteps,
  stellaSharedCommit,
  stellaSharedCommitIn,
  stellaSharedRef,
  stellaSharedShift,
} from "./stella-shared-ref";
import { workflowCacheProblems } from "./workflow-cache-policy";

const ROOT = path.resolve(import.meta.dirname, "..");
const ACTION = ".github/actions/signed-commit";
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});
const repository = (files: Record<string, string>) => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-shared-ref-"));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
};
const caller = (ref: string) => `
on: push
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: stella/.github/${ACTION}@${ref}
`;

describe("the stella/.github pin read from the workflow YAML", () => {
  test("is the one SHA every workflow and action calls the shared ref at", () => {
    const root = repository({
      ".github/workflows/publish.yml": caller(OLD),
      ".github/workflows/other.yaml": `jobs:\n  x:\n    steps:\n      - name: Push\n        uses: "stella/.github/${ACTION}@${OLD}" # v1\n`,
      ".github/actions/composite/action.yml": `runs:\n  steps:\n    - uses: stella/.github/${ACTION}@${OLD}\n`,
      // Another shared ref at another commit is not this ref's pin.
      ".github/workflows/unrelated.yml": `jobs:\n  y:\n    uses: stella/.github/.github/workflows/other.yml@${NEW}\n`,
    });
    expect(stellaSharedRef(ACTION, root)).toBe(
      `stella/.github/${ACTION}@${OLD}`,
    );
  });

  // Reading a pin succeeds only while every caller holds one full SHA.
  test("the repository's own callers agree on each pin the code reads", () => {
    for (const target of [NPM_RELEASE_TARGET, ACTION]) {
      expect(stellaSharedRef(target)).toMatch(stellaSharedCallPattern(target));
    }
  });

  test("fails when no workflow or action calls the shared ref", () => {
    const root = repository({
      ".github/workflows/publish.yml": caller(OLD).replace(
        "signed-commit",
        "other-action",
      ),
      // A comment or a script naming the ref is not a call.
      ".github/workflows/notes.yml": `# uses: stella/.github/${ACTION}@${OLD}\non: push\n`,
    });
    expect(() => stellaSharedRef(ACTION, root)).toThrow(
      `No workflow or action YAML calls stella/.github/${ACTION}`,
    );
  });

  test("fails when callers hold two SHAs, naming each and its files", () => {
    const root = repository({
      ".github/workflows/publish.yml": caller(OLD),
      ".github/actions/composite/action.yml": `runs:\n  steps:\n    - uses: stella/.github/${ACTION}@${NEW}\n`,
    });
    expect(() => stellaSharedRef(ACTION, root)).toThrow(
      `stella/.github/${ACTION} must be called at one full commit SHA, found ${NEW} (.github/actions/composite/action.yml); ${OLD} (.github/workflows/publish.yml)`,
    );
  });

  test("fails on a branch or tag instead of a commit SHA", () => {
    const root = repository({
      ".github/workflows/publish.yml": caller("main"),
    });
    expect(() => stellaSharedRef(ACTION, root)).toThrow(
      "must be called at one full commit SHA, found main",
    );
  });

  test("ignores the ref's text inside a run script", () => {
    const root = repository({
      ".github/workflows/publish.yml": `${caller(OLD)}      - run: |
          uses: stella/.github/${ACTION}@${NEW}
          echo "uses: stella/.github/${ACTION}@${NEW}"
`,
    });
    expect(stellaSharedRef(ACTION, root)).toBe(
      `stella/.github/${ACTION}@${OLD}`,
    );
  });

  test("catches a divergent call written in flow style, quoted or through an alias", () => {
    for (const [label, text] of [
      [
        "flow-style step",
        `jobs:\n  x:\n    steps: [{ "uses": "stella/.github/${ACTION}@${NEW}" }]\n`,
      ],
      [
        "quoted key",
        `jobs:\n  x:\n    steps:\n      - "uses": 'stella/.github/${ACTION}@${NEW}'\n`,
      ],
      [
        "aliased scalar",
        `x-pin: &pin stella/.github/${ACTION}@${NEW}\njobs:\n  x:\n    steps:\n      - uses: *pin\n`,
      ],
      [
        "parallel group",
        `jobs:\n  y:\n    steps:\n      - parallel:\n          - { uses: "stella/.github/${ACTION}@${NEW}" }\n`,
      ],
      [
        "composite action",
        `runs:\n  using: composite\n  steps: [{ uses: "stella/.github/${ACTION}@${NEW}" }]\n`,
      ],
    ] as const) {
      const root = repository({
        ".github/workflows/publish.yml": caller(OLD),
        [label === "composite action"
          ? ".github/actions/other/action.yml"
          : ".github/workflows/other.yml"]: text,
      });
      expect(() => stellaSharedRef(ACTION, root), label).toThrow(
        `must be called at one full commit SHA, found ${NEW}`,
      );
    }
  });

  test("fails on a file it cannot parse rather than skipping its calls", () => {
    const root = repository({
      ".github/workflows/publish.yml": caller(OLD),
      ".github/workflows/broken.yml": "jobs:\n  x: [unclosed\n",
    });
    expect(() => stellaSharedRef(ACTION, root)).toThrow(
      ".github/workflows/broken.yml is not valid YAML",
    );
  });
});

describe("the one stella/.github commit the repository calls", () => {
  // The stella-shared group moves every call together; a second commit is a
  // call added at a pin from before the last bump.
  test("every workflow and action calls stella/.github at one commit", () => {
    expect(stellaSharedCommit()).toMatch(/^[0-9a-f]{40}$/u);
  });

  // Dependabot updates a list of directories with one pull request per
  // directory, so a shared pin inside .github/actions would move apart from
  // the workflows' pins. Only "/" (.github/workflows) may call stella/.github;
  // a composite action leaves that setup to the workflow that calls it.
  test("no composite action calls stella/.github", () => {
    const actions = [
      ...new Bun.Glob(".github/actions/**/*.{yml,yaml}").scanSync({
        cwd: ROOT,
      }),
    ].toSorted();
    expect(actions).toContain(".github/actions/marketing-capture/action.yml");
    expect(() =>
      stellaSharedCommitIn(
        actions.map((file) => ({
          file,
          text: readFileSync(path.join(ROOT, file), "utf-8"),
        })),
      ),
    ).toThrow("found none");
  });

  test("names each commit and its files when two shared calls disagree", () => {
    const root = repository({
      ".github/workflows/publish.yml": caller(OLD),
      ".github/workflows/unrelated.yml": `jobs:\n  y:\n    uses: stella/.github/.github/workflows/other.yml@${NEW}\n`,
    });
    expect(() => stellaSharedCommit(root)).toThrow(
      `Every stella/.github call must pin the same full commit SHA, found ${OLD} (.github/workflows/publish.yml); ${NEW} (.github/workflows/unrelated.yml)`,
    );
  });

  test("fails when nothing calls stella/.github", () => {
    const root = repository({
      ".github/workflows/publish.yml":
        "on: push\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n",
    });
    expect(() => stellaSharedCommit(root)).toThrow("found none");
  });
});

describe("a per-SHA review after a stella-shared bump", () => {
  const bumped = npmReleaseWorkflow().replace(
    /@[0-9a-f]{40}$/u,
    () => `@${NEW}`,
  );
  const publishSource = readFileSync(
    path.join(ROOT, ".github/workflows/publish-npm.yml"),
    "utf-8",
  ).replaceAll(npmReleaseWorkflow(), () => bumped);
  const steps = (reviewFile: string) =>
    stellaSharedBumpSteps(
      stellaSharedShift(npmReleaseWorkflow(), bumped) ?? { from: "", to: "" },
      reviewFile,
    );

  test("names the compare range, the pin to move and the snapshot command", () => {
    // The pin is a validated 40-character commit SHA at the end of the call.
    const sha = npmReleaseWorkflow().slice(-40);
    expect(steps("scripts/example.ts")).toBe(
      `on a stella-shared bump, review https://github.com/stella/.github/compare/${sha}...${NEW}, then move the reviewed pin in scripts/example.ts to ${NEW}, and refresh the job classification snapshots with bun scripts/ci-job-classification/snapshots.ts --write --source stella/.github@${NEW}=<checkout>`,
    );
    expect(stellaSharedShift(npmReleaseWorkflow(), npmReleaseWorkflow())).toBe(
      undefined,
    );
    expect(
      stellaSharedShift(
        npmReleaseWorkflow(),
        `example/other/.github/workflows/npm-independent-release.yml@${NEW}`,
      ),
    ).toBe(undefined);
  });

  test("the cache review still refuses the call and says how to move its pin", () => {
    const problems = workflowCacheProblems(
      Bun.YAML.parse(publishSource),
      ".github/workflows/publish-npm.yml",
    );
    expect(problems.length).toBeGreaterThan(0);
    for (const problem of problems) {
      expect(problem).toContain(`calls ${bumped}, which is not reviewed`);
      expect(problem).toContain(
        steps("scripts/workflow-cache-policy.ts (REVIEWED_REUSABLE_WORKFLOWS)"),
      );
    }
  });

  test("the privilege allowlist still refuses the call and says how to move its pin", () => {
    const allowlist =
      "scripts/check-workflow-pr-write-token.ts (WORKFLOW_PRIVILEGE_ALLOWLIST)";
    const findings = checkWorkflowPrivilegeSource(
      ".github/workflows/publish-npm.yml",
      publishSource,
    );
    expect(findings.length).toBeGreaterThan(0);
    for (const finding of findings) {
      expect(finding.step).toContain(steps(allowlist));
    }

    const root = repository({});
    cpSync(
      path.join(ROOT, ".github/workflows"),
      path.join(root, ".github/workflows"),
      { recursive: true },
    );
    writeFileSync(
      path.join(root, ".github/workflows/publish-npm.yml"),
      publishSource,
    );
    expect(unusedWorkflowPrivilegeExemptions(root)).toEqual([
      `.github/workflows/publish-npm.yml:release-*: no job at the approved revision (.github/workflows/publish-npm.yml:release-* approves ${npmReleaseWorkflow()}; ${steps(allowlist)})`,
    ]);
  });
});

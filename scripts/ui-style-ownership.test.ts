import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createTestState } from "@stll/test-state";

import {
  backlogFromDiagnostics,
  diffDesignBacklog,
  emptyBacklog,
} from "./design-lint-baseline.ts";
import {
  UI_STYLE_OWNERSHIP_JS_PLUGINS,
  UI_STYLE_OWNERSHIP_RULES,
} from "./design-lint-policy.ts";
import { shouldReportUnderRollout } from "./oxlint-presets/with-guard-rollout.ts";

const testState = createTestState({ file: import.meta.path, config: {} });

const REPO_ROOT = path.resolve(import.meta.dir, "..");

const OWNER_STUBS = [
  "packages/ui/src/components/loader.tsx",
  "packages/ui/src/components/button-classes.ts",
  "packages/ui/src/components/button.native-classes.ts",
  "packages/ui/src/components/control-face.tsx",
  "packages/ui/src/components/list.tsx",
  "packages/ui/src/components/table-shell.tsx",
  "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/calendar/calendar-day-cell.tsx",
] as const;

const lintSample = (relativePath: string, source: string) => {
  const root = mkdtempSync(path.join(tmpdir(), "ui-style-rule-"));
  try {
    for (const ownerPath of OWNER_STUBS) {
      if (ownerPath === relativePath) {
        continue;
      }
      const stub = path.join(root, ownerPath);
      mkdirSync(path.dirname(stub), { recursive: true });
      writeFileSync(stub, "export {};\n");
    }
    const filePath = path.join(root, relativePath);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, source);
    const configPath = path.join(root, "oxlint.config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        categories: { correctness: "off" },
        jsPlugins: UI_STYLE_OWNERSHIP_JS_PLUGINS.map((plugin) =>
          path.resolve(REPO_ROOT, plugin),
        ),
        rules: UI_STYLE_OWNERSHIP_RULES,
      }),
    );
    const result = Bun.spawnSync(
      ["bun", "lint", "--no-script", "-c", configPath, relativePath],
      { cwd: root },
    );
    return {
      status: result.exitCode,
      output: `${result.stdout.toString()}${result.stderr.toString()}`,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

describe("UI style ownership Oxlint rules", () => {
  test.each([
    [
      "no-raw-backdrop-filter",
      'export const A = () => <div className="backdrop-blur-md" />;\n',
    ],
    [
      "no-raw-shadow",
      'export const A = () => <div className="shadow-[0_4px_12px_black]" />;\n',
    ],
    [
      "text-scale",
      'export const A = () => <span className="text-[13px]" />;\n',
    ],
    [
      "no-raw-easing",
      'export const A = () => <div className="ease-[cubic-bezier(0.22,1,0.36,1)]" />;\n',
    ],
    [
      "no-adhoc-loader",
      'export const A = () => <span className="animate-spin" />;\n',
    ],
    [
      "no-thinned-neutral",
      'export const A = () => <div className="bg-muted/40" />;\n',
    ],
  ])("rejects %s outside owner files", (ruleName, source) => {
    const res = lintSample("apps/web/src/sample.tsx", source);
    expect(res.status).toBe(1);
    expect(res.output).toContain(ruleName);
  });

  test("allows accepted owner files for no-adhoc-loader and no-thinned-neutral", () => {
    const loader = lintSample(
      "packages/ui/src/components/loader.tsx",
      'export const Loader = () => <span className="animate-spin" />;\n',
    );
    expect(loader.status).toBe(0);

    const button = lintSample(
      "packages/ui/src/components/button-classes.ts",
      'export const cls = "active:bg-secondary/80";\n',
    );
    expect(button.status).toBe(0);
  });

  test("during the changed-lines rollout, wrapped Oxlint rules fail on changed lines and stay quiet on untouched lines", () => {
    testState.setEnv("STELLA_GUARD_SCOPE", "");
    const file = "apps/web/src/sample.tsx";
    const changedLines = new Map([[file, new Set([10])]]);
    for (const rollout of [
      "no-raw-backdrop-filter",
      "no-raw-shadow",
      "text-scale",
      "no-raw-easing",
      "no-thinned-neutral",
    ]) {
      const changedLinesRollout = [
        {
          id: rollout,
          type: "changed-lines" as const,
          expiresAt: "2027-01-07T00:00:00.000Z",
          check: ["bun", "scripts/lint.ts"],
        },
      ];
      const fullRollout = [
        {
          id: rollout,
          type: "full" as const,
          check: ["bun", "scripts/lint.ts"],
        },
      ];
      expect(
        shouldReportUnderRollout({
          rollout,
          file: path.join(REPO_ROOT, file),
          line: 3,
          changedLines,
          rollouts: changedLinesRollout,
        }),
      ).toBe(false);
      expect(
        shouldReportUnderRollout({
          rollout,
          file: path.join(REPO_ROOT, file),
          line: 10,
          changedLines,
          rollouts: changedLinesRollout,
        }),
      ).toBe(true);
      expect(
        shouldReportUnderRollout({
          rollout,
          file: path.join(REPO_ROOT, file),
          line: 3,
          changedLines,
          rollouts: fullRollout,
        }),
      ).toBe(true);

      testState.setEnv("STELLA_GUARD_SCOPE", "all");
      expect(
        shouldReportUnderRollout({
          rollout,
          file: path.join(REPO_ROOT, file),
          line: 3,
          changedLines,
          rollouts: changedLinesRollout,
        }),
      ).toBe(true);
      testState.setEnv("STELLA_GUARD_SCOPE", "");
    }
  });

  test("Oxlint design-lint-baseline flags a new hit above an old baselined hit in the same file", () => {
    const file = "apps/web/src/components/sample.tsx";
    const baseline = emptyBacklog();
    baseline["no-raw-shadow/no-raw-shadow"][file] = 1;
    // File has 1 old hit + 1 new hit above it -> count 2 > baseline 1 -> regressed.
    const current = backlogFromDiagnostics(
      [
        { code: "no-raw-shadow(no-raw-shadow)", filename: file },
        { code: "no-raw-shadow(no-raw-shadow)", filename: file },
      ],
      new Set([file]),
    );
    const diff = diffDesignBacklog(current, baseline);
    expect(diff.regressed).toEqual([
      `no-raw-shadow/no-raw-shadow ${file} (2, baseline 1)`,
    ]);
  });
});

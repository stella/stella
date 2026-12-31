import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { scanAstroFiles } from "@stll/oxlint-plugin/template-classes/astro";
import { createTestState } from "@stll/test-state";

import {
  buildAstroBaselineRows,
  evaluateAstroFindings,
} from "./lint-astro-templates.ts";

const testState = createTestState({ file: import.meta.path, config: {} });

describe("Astro template UI style ownership guard", () => {
  test.each([
    [
      "template-classes/no-raw-backdrop-filter",
      '<div class="backdrop-blur-md"></div>\n',
    ],
    [
      "template-classes/no-raw-shadow",
      '<div class="shadow-[0_4px_12px_black]"></div>\n',
    ],
    ["template-classes/text-scale", '<span class="text-[13px]">Hi</span>\n'],
    [
      "template-classes/no-raw-easing",
      '<div class="ease-[cubic-bezier(0.22,1,0.36,1)]"></div>\n',
    ],
    [
      "template-classes/no-adhoc-loader",
      '<span class="animate-spin"></span>\n',
    ],
    [
      "template-classes/no-thinned-neutral",
      '<div class="bg-muted/40"></div>\n',
    ],
  ])("rejects %s in an Astro template", async (expectedRule, source) => {
    const root = mkdtempSync(path.join(tmpdir(), "astro-ui-style-"));
    try {
      const file = "sample.astro";
      writeFileSync(path.join(root, file), source);
      const findings = await scanAstroFiles({ rootDir: root, files: [file] });
      expect(findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ rule: expectedRule }),
        ]),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("during the changed-lines rollout, evaluateAstroFindings enforces changed lines and non-violations, and widens under full / STELLA_GUARD_SCOPE=all", () => {
    testState.setEnv("STELLA_GUARD_SCOPE", "");
    const file = "apps/landing/src/components/HomePage.astro";
    const changedLinesRollout = [
      {
        id: "ui-style-astro-templates",
        type: "changed-lines" as const,
        expiresAt: "2027-01-07T00:00:00.000Z",
        check: ["bun", "scripts/lint-astro-templates.ts"],
      },
    ];
    const fullRollout = [
      {
        id: "ui-style-astro-templates",
        type: "full" as const,
        check: ["bun", "scripts/lint-astro-templates.ts"],
      },
    ];
    const rawFindings = [
      {
        file,
        line: 145,
        rule: "template-classes/text-scale",
        text: "old hit on untouched line",
        kind: "violation" as const,
      },
      {
        file,
        line: 200,
        rule: "template-classes/no-raw-shadow",
        text: "new hit on changed line",
        kind: "violation" as const,
      },
    ];
    const baselineFindings = [
      ...rawFindings,
      {
        file,
        line: 1,
        rule: "template-classes/text-scale",
        text: "stale baseline row",
        kind: "stale-baseline" as const,
      },
    ];
    const changed = evaluateAstroFindings({
      rawFindings,
      baselineFindings,
      changedLines: new Map([[file, new Set([200])]]),
      rollouts: changedLinesRollout,
    });
    expect(
      changed.map(({ line, rule, kind }) => ({ line, rule, kind })),
    ).toEqual([
      { line: 1, rule: "template-classes/text-scale", kind: "stale-baseline" },
      { line: 200, rule: "template-classes/no-raw-shadow", kind: "violation" },
    ]);

    const full = evaluateAstroFindings({
      rawFindings,
      baselineFindings,
      changedLines: new Map([[file, new Set([200])]]),
      rollouts: fullRollout,
    });
    expect(full).toHaveLength(3);

    testState.setEnv("STELLA_GUARD_SCOPE", "all");
    const widened = evaluateAstroFindings({
      rawFindings,
      baselineFindings,
      changedLines: new Map([[file, new Set([200])]]),
      rollouts: changedLinesRollout,
    });
    expect(widened).toHaveLength(3);
  });

  test("during the changed-lines rollout, a new Astro hit above a baselined hit still fails", () => {
    testState.setEnv("STELLA_GUARD_SCOPE", "");
    const file = "apps/landing/src/components/HomePage.astro";
    const changedLinesRollout = [
      {
        id: "ui-style-astro-templates",
        type: "changed-lines" as const,
        expiresAt: "2027-01-07T00:00:00.000Z",
        check: ["bun", "scripts/lint-astro-templates.ts"],
      },
    ];
    // Raw scan finds new hit on changed line 10 + old baselined hit on line 145;
    // baseline scan spends the 1 exception on line 10 and reports line 145.
    const findings = evaluateAstroFindings({
      changedLines: new Map([[file, new Set([10])]]),
      rollouts: changedLinesRollout,
      rawFindings: [
        {
          file,
          line: 10,
          rule: "template-classes/text-scale",
          text: "new hit",
          kind: "violation",
        },
        {
          file,
          line: 145,
          rule: "template-classes/text-scale",
          text: "old hit",
          kind: "violation",
        },
      ],
      baselineFindings: [
        {
          file,
          line: 145,
          rule: "template-classes/text-scale",
          text: "old hit",
          kind: "violation",
        },
      ],
    });
    expect(
      findings.map(({ line, rule, kind }) => ({ line, rule, kind })),
    ).toEqual([
      { line: 10, rule: "template-classes/text-scale", kind: "violation" },
    ]);
  });

  test("lint-astro-templates --write refuses non-violation findings such as parse errors", () => {
    expect(() =>
      buildAstroBaselineRows([
        {
          file: "apps/landing/src/components/Broken.astro",
          line: 1,
          rule: "template-classes/parse-error",
          text: 'Unsupported <style lang="scss">',
          kind: "parse-error",
        },
      ]),
    ).toThrow(/non-violation Astro finding/u);
  });
});

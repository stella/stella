import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { scanAstroFiles } from "@stll/oxlint-plugin/template-classes/astro";

import { filterAstroFindingsForRollout } from "./lint-astro-templates.ts";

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

  test("during the changed-lines rollout, Astro style hits fail only on changed lines", () => {
    const file = "apps/landing/src/components/HomePage.astro";
    const findings = [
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
    const filtered = filterAstroFindingsForRollout(findings, {
      changedLines: new Map([[file, new Set([200])]]),
    });
    expect(filtered.map(({ line, rule }) => ({ line, rule }))).toEqual([
      { line: 200, rule: "template-classes/no-raw-shadow" },
    ]);
  });
});

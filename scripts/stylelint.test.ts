import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import stylelint from "stylelint";

import { createTestState } from "@stll/test-state";

import stylelintConfig from "../stylelint.config.mjs";
import {
  buildStylelintBaselineRows,
  evaluateStylelintFindings,
} from "./lint-css.ts";

const testState = createTestState({ file: import.meta.path, config: {} });

const configFile = fileURLToPath(
  new URL("../stylelint.config.mjs", import.meta.url),
);
const repositoryRoot = path.dirname(configFile);

const lintCss = async (code: string, codeFilename = "guard.css") =>
  await stylelint.lint({
    code,
    codeFilename: path.join(repositoryRoot, codeFilename),
    configFile,
  });

// The only stylesheets that may write a raw colour, each with its reason. Every
// other stylesheet takes colour from their tokens with `var(--token)`.
const THEME_STYLESHEETS = [
  {
    file: "packages/ui/src/styles/theme.css",
    reason: "The design system's theme: every palette's semantic tokens.",
  },
  {
    file: "apps/landing/src/styles/global.css",
    reason:
      "The marketing site's own tokens; it does not load the app theme, whose base layer would restyle the site.",
  },
  {
    file: "apps/landing/src/styles/docs.css",
    reason: "Starlight's `--sl-*` tokens, mapped onto the landing palette.",
  },
  {
    file: "apps/extension/src/entrypoints/popup/theme.gen.css",
    reason:
      "The generated browser extension popup tokens spell out the shared semantic tokens; the popup loads no app stylesheet.",
  },
  {
    file: "apps/mobile/ui-theme.gen.css",
    reason:
      "The generated native theme resolves the shared semantic tokens to sRGB.",
  },
] as const;

const COLOUR_RULES = [
  "color-named",
  "color-no-hex",
  "function-disallowed-list",
] as const;

describe("CSS correctness guard", () => {
  test.each([
    ["color-no-invalid-hex", ".sample { color: #12; }"],
    [
      "declaration-block-no-duplicate-properties",
      ".sample { display: block; display: block; }",
    ],
    ["declaration-property-value-no-unknown", ".sample { display: blcok; }"],
    [
      "declaration-property-value-disallowed-list",
      ".sample { text-transform: uppercase; }",
    ],
    [
      "declaration-property-value-disallowed-list",
      ".sample { text-transform: UPPERCASE; }",
    ],
    // `DottedDetail` owns the dotted underline.
    [
      "declaration-property-value-disallowed-list",
      ".sample { text-decoration: underline dotted; }",
    ],
    [
      "declaration-property-value-disallowed-list",
      ".sample { text-decoration-style: DOTTED; }",
    ],
    ["value-no-invalid", ".sample { top: calc(1px + 2); }"],
    [
      "declaration-property-value-no-unknown",
      ":root { --offset: block; } .sample { top: var(--offset); }",
    ],
    ["property-no-unknown", ".sample { colro: red; }"],
    ["selector-no-unmatchable", "label:checked { color: red; }"],
    // conventions-ux: never `transition: all`, animate transform/opacity only.
    [
      "declaration-property-value-disallowed-list",
      ".sample { transition: all; }",
    ],
    [
      "declaration-property-value-disallowed-list",
      ".sample { transition: all 150ms ease; }",
    ],
    [
      "declaration-property-value-disallowed-list",
      ".sample { transition-property: opacity, all; }",
    ],
    [
      "declaration-property-value-disallowed-list",
      ".sample { transition: height 150ms; }",
    ],
    [
      "declaration-property-value-disallowed-list",
      ".sample { transition: opacity 150ms, margin-inline 150ms; }",
    ],
    [
      "declaration-property-value-disallowed-list",
      ".sample { transition-property: max-height; }",
    ],
    [
      "rule-selector-property-disallowed-list",
      "@keyframes grow { from { height: 0; } to { height: 100%; } }",
    ],
    [
      "rule-selector-property-disallowed-list",
      '.reader [data-slot="composer-veil"] {display:none;}',
    ],
    [
      "rule-selector-property-disallowed-list",
      "[data-slot=docked-chat-column] {background:var(--background);}",
    ],
    [
      "rule-selector-property-disallowed-list",
      "[data-slot='composer-veil'] {backdrop-filter:none;}",
    ],
    // conventions-ux: touch reveals use `pointer: coarse`, never `hover: none`.
    [
      "media-feature-name-value-allowed-list",
      "@media (hover: none) { .sample { opacity: 1; } }",
    ],
    [
      "media-feature-name-value-allowed-list",
      "@media (any-hover: none) { .sample { opacity: 1; } }",
    ],
    // conventions-ux: dynamic viewport units, never the largest viewport.
    ["unit-disallowed-list", ".sample { max-height: calc(100vh - 3rem); }"],
    // DESIGN.md, Colour Discipline: colour is a theme token.
    ["color-no-hex", ".sample { color: #59a1d4; }"],
    ["color-no-hex", ".sample { color: var(--ink, #fff); }"],
    ["color-named", ".sample { border-color: white; }"],
    [
      "color-named",
      ".sample { background: color-mix(in srgb, black 8%, transparent); }",
    ],
    ["function-disallowed-list", ".sample { box-shadow: 0 1px rgb(0 0 0); }"],
    ["function-disallowed-list", ".sample { color: oklch(0.7 0.1 240); }"],
    [
      "function-disallowed-list",
      ".sample { color: rgb(from var(--info) r g b / 0.12); }",
    ],
    [
      "rule-selector-property-disallowed-list",
      "@keyframes shift { 0%, 40% { inset-inline-start: 0; } 100% { inset-inline-start: 1rem; } }",
    ],
    // UI style ownership (@stll/oxlint-plugin/stylelint-ui-styles).
    ["stll/no-raw-backdrop-filter", ".sample { backdrop-filter: blur(8px); }"],
    [
      "stll/no-raw-shadow",
      ".sample { box-shadow: 0 2px 8px color-mix(in srgb, var(--color-black) 10%, transparent); }",
    ],
    ["stll/text-scale", ".sample { font-size: 13px; }"],
    [
      "stll/no-raw-easing",
      ".sample { transition-timing-function: cubic-bezier(0.22, 1, 0.36, 1); }",
    ],
  ])("rejects %s through the production config", async (rule, code) => {
    const result = await lintCss(code);
    expect(result.errored).toBe(true);
    expect(result.results.flatMap((file) => file.warnings)).toEqual(
      expect.arrayContaining([expect.objectContaining({ rule })]),
    );
  });

  test("accepts Tailwind v4 directives, modern CSS, and deliberate fallbacks", async () => {
    const result = await lintCss(`
      @import "tailwindcss";
      @theme { --color-surface: var(--background); }
      @custom-variant dark (&:where(.dark, .dark *));
      @utility content-auto { content-visibility: auto; }
      .sample {
        @apply flex;
        color: var(--color-brand);
        color: color-mix(in oklch, var(--color-brand), transparent 20%);
        background: color-mix(in srgb, var(--color-black) 8%, transparent);
        box-shadow: var(--shadow-sm);
        padding-inline: 1rem;
        max-height: calc(100dvh - 3rem);
        min-height: 100svh;
        &:focus-visible { outline: 2px solid currentColor; }
      }
    `);
    expect(result.errored).toBe(false);
    expect(result.results.flatMap((file) => file.warnings)).toEqual([]);
  });

  test("accepts dotted borders and underlines of another style", async () => {
    const result = await lintCss(`
      .sample {
        border-bottom: 1px dotted currentcolor;
        text-decoration: underline wavy;
      }
    `);
    expect(result.results.flatMap((file) => file.warnings)).toEqual([]);
  });

  test("accepts transform and opacity motion", async () => {
    const result = await lintCss(`
      .sample {
        transition: opacity 150ms, transform 150ms;
      }
      .reduced { transition: none !important; }
      @keyframes rise {
        from { opacity: 0; transform: translateY(4px); }
        to { opacity: 1; transform: none; }
      }
    `);
    expect(result.errored).toBe(false);
    expect(result.results.flatMap((file) => file.warnings)).toEqual([]);
  });

  test("the colour rules are off in exactly the theme stylesheets", () => {
    expect(stylelintConfig).toMatchObject({
      overrides: expect.arrayContaining([
        {
          files: THEME_STYLESHEETS.map(({ file }) => file),
          rules: Object.fromEntries(COLOUR_RULES.map((rule) => [rule, null])),
        },
        expect.objectContaining({
          files: ["packages/decision-reader/**/*.css"],
        }),
      ]),
    });
  });

  test("UI style owner stylesheets may define their owned raw values", async () => {
    const blur = await lintCss(
      ".sample { backdrop-filter: blur(8px); }",
      "packages/ui/src/styles/soft-surface.css",
    );
    expect(blur.results.flatMap((entry) => entry.warnings)).toEqual([]);

    const shadow = await lintCss(
      ".sample { box-shadow: 0 1px 2px color-mix(in srgb, var(--color-black) 8%, transparent); }",
      "packages/ui/src/styles/shadows.css",
    );
    expect(shadow.results.flatMap((entry) => entry.warnings)).toEqual([]);

    const easing = await lintCss(
      ".sample { transition-timing-function: cubic-bezier(0.22, 1, 0.36, 1); }",
      "packages/ui/src/styles/motion-theme.css",
    );
    expect(easing.results.flatMap((entry) => entry.warnings)).toEqual([]);
  });

  test.each(THEME_STYLESHEETS)(
    "$file may define raw colours: $reason",
    async ({ file }) => {
      const result = await lintCss(
        ":root { --ink: #171717; --scrim: rgb(0 0 0 / 0.4); --paper: white; }",
        file,
      );
      expect(result.results.flatMap((entry) => entry.warnings)).toEqual([]);
    },
  );

  test.each(["hyphens: auto", "-webkit-hyphens: auto"])(
    "rejects automatic hyphenation in decision reader CSS: %s",
    async (declaration) => {
      const result = await lintCss(
        `.sample { ${declaration}; }`,
        "packages/decision-reader/src/guard.css",
      );
      expect(result.errored).toBe(true);
      expect(result.results.flatMap((file) => file.warnings)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            rule: "declaration-property-value-allowed-list",
          }),
        ]),
      );
    },
  );

  test("retains the motion guard in decision reader CSS", async () => {
    const result = await lintCss(
      ".sample { transition: all 150ms; }",
      "packages/decision-reader/src/guard.css",
    );
    expect(result.errored).toBe(true);
    expect(result.results.flatMap((file) => file.warnings)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule: "declaration-property-value-disallowed-list",
        }),
      ]),
    );
  });

  test("accepts manual hyphenation in decision reader CSS", async () => {
    const result = await lintCss(
      ".sample { hyphens: manual; -webkit-hyphens: none; }",
      "packages/decision-reader/src/guard.css",
    );
    expect(result.errored).toBe(false);
    expect(result.results.flatMap((file) => file.warnings)).toEqual([]);
  });

  test("does not silently retain stale suppressions", async () => {
    const result = await lintCss(`
      /* stylelint-disable-next-line color-no-invalid-hex -- deliberate fixture */
      .sample { color: #fff; }
    `);
    expect(result.errored).toBe(true);
  });

  test("requires CSS suppressions to name the rule", async () => {
    const result = await lintCss(`
      /* stylelint-disable -- deliberate fixture */
      .sample { color: #12; }
    `);
    expect(result.errored).toBe(true);
  });

  test("lint-css --write only baselines stll/* rules and refuses other CSS findings", () => {
    const rows = buildStylelintBaselineRows(
      [
        {
          source: path.join(repositoryRoot, "apps/web/src/sample.css"),
          warnings: [
            { line: 4, rule: "stll/no-raw-shadow", text: "raw shadow" },
            { line: 9, rule: "stll/no-raw-shadow", text: "raw shadow" },
          ],
        },
      ],
      repositoryRoot,
    );
    expect(rows).toEqual([
      {
        rule: "stll/no-raw-shadow",
        file: "apps/web/src/sample.css",
        count: 2,
        reason: "Legacy CSS value predating UI style ownership adoption.",
      },
    ]);

    expect(() =>
      buildStylelintBaselineRows(
        [
          {
            source: path.join(repositoryRoot, "apps/web/src/sample.css"),
            warnings: [
              { line: 4, rule: "stll/no-raw-shadow", text: "raw shadow" },
              { line: 8, rule: "color-no-hex", text: "raw hex colour" },
            ],
          },
        ],
        repositoryRoot,
      ),
    ).toThrow(/non-stll\/\*.*color-no-hex/su);
  });

  test("during the changed-lines rollout, evaluateStylelintFindings enforces changed stll/* lines, stale rows, and old CSS rules, and widens under full / STELLA_GUARD_SCOPE=all", () => {
    testState.setEnv("STELLA_GUARD_SCOPE", "");
    const root = mkdtempSync(path.join(tmpdir(), "stylelint-eval-"));
    try {
      const file = "apps/web/src/sample.css";
      const staleFile = "apps/web/src/stale.css";
      const baselineFile = "stylelint-baseline.json";
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), ".sample {}\n");
      writeFileSync(path.join(root, staleFile), ".stale {}\n");
      writeFileSync(
        path.join(root, baselineFile),
        JSON.stringify([
          {
            rule: "stll/no-raw-shadow",
            file: staleFile,
            count: 1,
            reason: "legacy shadow already removed",
          },
        ]),
      );
      const changedLinesRollout = [
        {
          id: "ui-style-css",
          type: "changed-lines" as const,
          expiresAt: "2027-01-07T00:00:00.000Z",
          check: ["bun", "scripts/lint-css.ts"],
        },
      ];
      const fullRollout = [
        {
          id: "ui-style-css",
          type: "full" as const,
          check: ["bun", "scripts/lint-css.ts"],
        },
      ];
      const results = [
        {
          source: path.join(root, file),
          warnings: [
            {
              line: 3,
              rule: "stll/no-raw-shadow",
              text: "old shadow on untouched line",
            },
            {
              line: 10,
              rule: "stll/no-raw-shadow",
              text: "new shadow on changed line",
            },
            {
              line: 5,
              rule: "color-no-hex",
              text: "raw hex colour on untouched line",
            },
          ],
        },
        {
          source: path.join(root, staleFile),
          warnings: [],
        },
      ];
      const changed = evaluateStylelintFindings({
        results,
        rootDir: root,
        baselineFile,
        changedLines: new Map([[file, new Set([10])]]),
        rollouts: changedLinesRollout,
      });
      expect(
        changed.map(({ file: f, line, rule, kind }) => ({
          file: f,
          line,
          rule,
          kind,
        })),
      ).toEqual([
        {
          file,
          line: 5,
          rule: "stylelint/color-no-hex",
          kind: "violation",
        },
        {
          file: staleFile,
          line: 1,
          rule: "stll/no-raw-shadow",
          kind: "stale-baseline",
        },
        {
          file,
          line: 10,
          rule: "stll/no-raw-shadow",
          kind: "violation",
        },
      ]);

      const full = evaluateStylelintFindings({
        results,
        rootDir: root,
        baselineFile,
        changedLines: new Map([[file, new Set([10])]]),
        rollouts: fullRollout,
      });
      expect(full).toHaveLength(4);

      testState.setEnv("STELLA_GUARD_SCOPE", "all");
      const widened = evaluateStylelintFindings({
        results,
        rootDir: root,
        baselineFile,
        changedLines: new Map([[file, new Set([10])]]),
        rollouts: changedLinesRollout,
      });
      expect(widened).toHaveLength(4);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("during the changed-lines rollout, a new CSS hit above a baselined hit still fails", () => {
    testState.setEnv("STELLA_GUARD_SCOPE", "");
    const root = mkdtempSync(path.join(tmpdir(), "stylelint-rollout-"));
    try {
      const file = "apps/web/src/sample.css";
      const baselineFile = "stylelint-baseline.json";
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), ".sample {}\n");
      writeFileSync(
        path.join(root, baselineFile),
        JSON.stringify([
          {
            rule: "stll/no-raw-shadow",
            file,
            count: 1,
            reason: "legacy shadow",
          },
        ]),
      );
      const changedLinesRollout = [
        {
          id: "ui-style-css",
          type: "changed-lines" as const,
          expiresAt: "2027-01-07T00:00:00.000Z",
          check: ["bun", "scripts/lint-css.ts"],
        },
      ];
      // New hit on changed line 4 above old baselined hit on untouched line 10.
      const findings = evaluateStylelintFindings({
        rootDir: root,
        baselineFile,
        changedLines: new Map([[file, new Set([4])]]),
        rollouts: changedLinesRollout,
        results: [
          {
            source: path.join(root, file),
            warnings: [
              { line: 4, rule: "stll/no-raw-shadow", text: "new shadow" },
              { line: 10, rule: "stll/no-raw-shadow", text: "old shadow" },
            ],
          },
        ],
      });
      expect(
        findings.map(({ line, rule, kind }) => ({ line, rule, kind })),
      ).toEqual([{ line: 4, rule: "stll/no-raw-shadow", kind: "violation" }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

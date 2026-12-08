import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

import config from "../../oxlint.config.ts";
import { DESIGN_LINT_BACKLOG_RULES } from "../../scripts/design-lint-policy.ts";
import { DESIGN_SYSTEM_CONSUMER_FILES } from "../../scripts/product-frontend-files.ts";
import { directiveRuleIds, UNWAIVABLE_RULES } from "../suppression-hygiene.ts";
import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (source: string) =>
  lintSingleRule("no-unwaivable-suppression", source, {
    plugin: "suppression-hygiene",
    sourcePath: "source.tsx",
  });

describe("no-unwaivable-suppression", () => {
  test("rejects every spelling of a waiver for an unwaivable rule", async () => {
    const rules = Object.keys(UNWAIVABLE_RULES);
    expect(rules).toContain("no-native-ui/no-native-button");
    expect(rules).toContain("no-nested-interactive/no-nested-interactive");
    const source = rules.flatMap((rule) => [
      `// oxlint-disable-next-line ${rule} -- the row hosts cells`,
      `// oxlint-disable-next-line no-console, ${rule}`,
      `/* oxlint-disable ${rule} */`,
      `void 0; // oxlint-disable-line ${rule} -- inline`,
    ]);
    // A block directive may list its rules over several lines.
    const multiLine = `/* oxlint-disable\n   no-console,\n   ${rules[0] ?? ""}\n */`;
    expect(await lint([...source, multiLine].join("\n"))).toEqual(
      source.map((_, index) => index + 1).concat(source.length + 1),
    );
  });

  test("accepts waivers of other rules and prose naming a rule", async () => {
    expect(
      await lint(
        [
          "// oxlint-disable-next-line no-console -- dev output",
          "// Never write oxlint-disable no-native-ui/no-native-button here.",
          'const rule = "no-nested-interactive/no-nested-interactive";',
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("every unwaivable rule is a rule the repository enables", () => {
    const enabled = new Set(
      config.overrides.flatMap(({ rules }) => Object.keys(rules ?? {})),
    );
    for (const rule of Object.keys(UNWAIVABLE_RULES)) {
      expect(enabled.has(rule), rule).toBe(true);
    }
  });

  // A directive silences what is reported on the lines it covers, so one
  // naming this rule would silence the waiver after it, and a same-line or
  // block directive silences its own report. The tree is read for every
  // directive shape instead, comment by comment, from the parser's comments
  // (a `//` inside a string, such as a URL, starts none).
  const forbidden = new Set([
    ...Object.keys(UNWAIVABLE_RULES),
    "suppression-hygiene/no-unwaivable-suppression",
  ]);
  const waivers = (file: string, source: string): string[] =>
    parseSync(file, source)
      .comments.map((comment) => comment.value)
      .filter((comment) =>
        directiveRuleIds(comment).some((rule) => forbidden.has(rule)),
      )
      .map((comment) => comment.trim());

  test("a waiver after a URL on its line is still read", () => {
    const directive = `oxlint-disable-line ${[...forbidden].join(", ")} -- x`;
    expect(
      waivers(
        "source.tsx",
        [
          `const a = <Button><a href="https://example.com">Open</a></Button>; // ${directive}`,
          'const b = <a href="https://example.com">Open</a>;',
        ].join("\n"),
      ),
    ).toEqual([directive]);
  });

  test("no file in scope waives an unwaivable rule or this rule", () => {
    const root = path.resolve(import.meta.dir, "../..");
    const excluded = /(?:^|\/)(?:__tests__|__fixtures__|node_modules)\//u;
    const offenders = [
      ...DESIGN_SYSTEM_CONSUMER_FILES,
      "packages/ui/src/**/*.tsx",
    ].flatMap((pattern) =>
      [...new Bun.Glob(pattern).scanSync(root)]
        .filter((file) => !excluded.test(file))
        .flatMap((file) =>
          waivers(file, readFileSync(path.join(root, file), "utf-8")).map(
            (comment) => `${file}: ${comment}`,
          ),
        ),
    );
    expect(offenders).toEqual([]);
    expect(
      directiveRuleIds(
        " oxlint-disable\n  suppression-hygiene/no-unwaivable-suppression\n ",
      ),
    ).toEqual(["suppression-hygiene/no-unwaivable-suppression"]);
  });

  test("no baseline can hold a backlog for an unwaivable rule", () => {
    const baseline: unknown = JSON.parse(
      readFileSync(
        path.resolve(
          import.meta.dir,
          "../../scripts/design-lint-baseline.json",
        ),
        "utf-8",
      ),
    );
    const listed = Object.keys(baseline ?? {});
    expect(listed.length).toBeGreaterThan(0);
    for (const rule of Object.keys(UNWAIVABLE_RULES)) {
      expect(listed).not.toContain(rule);
      expect<readonly string[]>(DESIGN_LINT_BACKLOG_RULES).not.toContain(rule);
    }
  });

  test("no configuration turns an unwaivable rule off outside the fixtures", () => {
    const isOff = (setting: unknown): boolean => {
      const level = Array.isArray(setting) ? setting[0] : setting;
      return level === "off" || level === 0 || level === "allow";
    };
    const rules = [...forbidden];
    // The backlog's exemptions are overrides of this config too.
    const offenders = [
      ...rules
        .filter((rule) => isOff(Reflect.get(config.rules, rule)))
        .map((rule) => `${rule} off everywhere`),
      ...config.overrides.flatMap(({ files, rules: overrideRules }) =>
        rules
          .filter((rule) => isOff(Reflect.get(overrideRules ?? {}, rule)))
          .filter(
            () =>
              !files.every((glob) =>
                glob.startsWith(".oxlint-plugins/__fixtures__/"),
              ),
          )
          .map((rule) => `${rule} off in ${files.join(", ")}`),
      ),
    ];
    expect(offenders).toEqual([]);
  });
});

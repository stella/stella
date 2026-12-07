import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import config from "../../oxlint.config.ts";
import { DESIGN_SYSTEM_CONSUMER_FILES } from "../../scripts/product-frontend-files.ts";
import { UNWAIVABLE_RULES } from "../suppression-hygiene.ts";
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
    expect(await lint(source.join("\n"))).toEqual(
      source.map((_, index) => index + 1),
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

  // A directive silences what is reported on the lines it covers, so a
  // directive naming this rule would silence the waiver after it. The tree
  // is read for that shape instead.
  test("no file in scope silences the rule itself", () => {
    const root = path.resolve(import.meta.dir, "../..");
    const silencesSelf =
      /(?:oxlint|eslint)-disable\S*\s.*suppression-hygiene\/no-unwaivable-suppression/u;
    const excluded = /(?:^|\/)(?:__tests__|__fixtures__|node_modules)\//u;
    const offenders = [
      ...DESIGN_SYSTEM_CONSUMER_FILES,
      "packages/ui/src/**/*.tsx",
    ].flatMap((pattern) =>
      [...new Bun.Glob(pattern).scanSync(root)]
        .filter((file) => !excluded.test(file))
        .flatMap((file) =>
          readFileSync(path.join(root, file), "utf-8")
            .split("\n")
            .flatMap((line, index) =>
              silencesSelf.test(line) ? [`${file}:${index + 1}`] : [],
            ),
        ),
    );
    expect(offenders).toEqual([]);
    expect(
      silencesSelf.test(
        "{/* oxlint-disable-next-line suppression-hygiene/no-unwaivable-suppression -- x */}",
      ),
    ).toBe(true);
    expect(silencesSelf.test("/* oxlint-disable no-console */")).toBe(false);
  });
});

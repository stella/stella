import { describe, expect, test } from "bun:test";

import {
  fixtureHasExpectedError,
  inspectPluginSource,
  newGuardRolloutErrors,
  NON_PLUGIN_MODULES,
  productionEnabledRuleIds,
  redeclaredSharedHelpers,
} from "./check-oxlint-plugin-registry.ts";

test("Bun plugins keep createOnce and reset file state without runtime SDK imports", () => {
  const source = `
    import type { Plugin } from "@oxlint/plugins";
    export default { rules: { example: {
      createOnce(context) {
        return { before() { return context.filename.endsWith(".ts"); } };
      },
    } } } satisfies Plugin;
  `;
  expect(inspectPluginSource(source).problems).toEqual([]);
  const factory = source
    .replace("export default {", "export const build = () => ({")
    .replace("} satisfies Plugin", "}) satisfies Plugin");
  expect(inspectPluginSource(factory).problems).toEqual([]);
  for (const invalid of [
    source.replace("import type", "import"),
    source.replace("satisfies Plugin", ""),
    source.replace("createOnce(context)", "create(ctx)"),
    source.replace("createOnce(context)", "create() {}, createOnce(context)"),
  ]) {
    expect(inspectPluginSource(invalid).problems.length).toBeGreaterThan(0);
  }
});

test("a new rule must ship a registered repair or dated changed-lines scope", () => {
  const rule = "no-raw-path-relative/no-raw-path-relative";
  const options = { rules: [rule], now: new Date("2026-10-13T00:00:00.000Z") };
  expect(newGuardRolloutErrors({ ...options, rollouts: [] })).toHaveLength(1);
  expect(
    newGuardRolloutErrors({
      ...options,
      rollouts: [
        {
          id: "fixture",
          rules: [rule],
          type: "changed-lines",
          expiresAt: "2026-10-20T00:00:00.000Z",
          check: [],
        },
      ],
    }),
  ).toEqual([]);
  expect(
    newGuardRolloutErrors({
      ...options,
      rollouts: [{ id: "path", rules: [rule], type: "full", check: [] }],
    }),
  ).toHaveLength(1);
  expect(
    newGuardRolloutErrors({
      ...options,
      rollouts: [
        {
          id: "path",
          rules: [rule],
          type: "autofix",
          generator: "unknown",
          check: [],
        },
      ],
    }),
  ).toHaveLength(1);
  expect(
    newGuardRolloutErrors({
      ...options,
      rollouts: [
        {
          id: "path",
          rules: [rule],
          type: "autofix",
          generator: "cloud-setup",
          check: [],
        },
      ],
    }),
  ).toEqual([]);
  for (const expiresAt of [
    "invalid",
    "2026-10-13T00:00:00.000Z",
    "2026-10-20T00:00:00.001Z",
  ]) {
    expect(
      newGuardRolloutErrors({
        ...options,
        rollouts: [
          {
            id: "path",
            rules: [rule],
            type: "changed-lines",
            expiresAt,
            check: [],
          },
        ],
      }),
    ).toHaveLength(1);
  }
});

describe("plugin rule census", () => {
  test("a rule enabled only on its own fixture is not enabled in production", () => {
    const rule = "no-ad-hoc-file-delivery/no-ad-hoc-file-delivery";
    const fixtureScope = {
      files: [
        ".oxlint-plugins/__fixtures__/no-ad-hoc-file-delivery.fixture.ts",
      ],
      rules: { [rule]: "error" },
    };
    expect(productionEnabledRuleIds([fixtureScope]).has(rule)).toBe(false);
    expect(
      productionEnabledRuleIds([
        fixtureScope,
        { files: ["apps/api/src/mcp/**/*.ts"], rules: { [rule]: "error" } },
      ]).has(rule),
    ).toBe(true);
  });

  test("recognizes suppression-free expect-error markers for the named rule", () => {
    const source =
      "// expect-error: searchable-long-select/searchable-long-select\nconst x = 1;";
    expect(
      fixtureHasExpectedError(
        source,
        "searchable-long-select/searchable-long-select",
      ),
    ).toBe(true);
    expect(fixtureHasExpectedError(source, "some-other-plugin/some-rule")).toBe(
      false,
    );
  });

  test("keeps shared rule data and detector helpers out of the plugin census", () => {
    expect(
      NON_PLUGIN_MODULES.has("public-law-decision-surface-modules.ts"),
    ).toBe(true);
    expect(NON_PLUGIN_MODULES.has("network-call.ts")).toBe(true);
  });

  test("derives literal and computed rule names independently of formatting or factory nesting", () => {
    for (const indentation of ["", "  ", "    ", "      ", "\t"]) {
      const rules = `rules: {\n${indentation}"literal-rule": {},\n${indentation}[RULE_NAME]: {}\n}`;
      for (const source of [
        `const RULE_NAME = "computed-rule"; export default { ${rules} };`,
        `export const RULE_NAME = "computed-rule"; export default { ${rules} };`,
        `const RULE_NAME = "computed-rule"; const createPlugin = () => ({ ${rules} }); export default createPlugin();`,
      ]) {
        expect(inspectPluginSource(source).ruleNames).toEqual([
          "literal-rule",
          "computed-rule",
        ]);
      }
    }
  });

  test("does not derive rules from comments, strings, other objects or unresolved keys", () => {
    expect(
      inspectPluginSource(`
      // rules: { "comment-rule": {} }
      const text = 'rules: { "string-rule": {} }';
      const messages = { "message-rule": {} };
      export default { rules: { [UNKNOWN]: {} } };
    `).ruleNames,
    ).toEqual([]);
  });
});

describe("shared helper redeclarations", () => {
  const helpers = ["AstNode", "isAstNode", "resolveVariable"];

  test("reports local declarations of shared helper names", () => {
    const source = [
      "type AstNode = { type: string };",
      "const isAstNode = (node: unknown) => true;",
      "function resolveVariable(identifier) {}",
    ].join("\n");
    expect(redeclaredSharedHelpers(source, helpers)).toEqual(helpers);
  });

  test("accepts imports of shared helper names", () => {
    const source =
      'import { type AstNode, isAstNode } from "./utils.ts";\nisAstNode(x);';
    expect(redeclaredSharedHelpers(source, helpers)).toEqual([]);
  });
});

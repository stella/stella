import { panic } from "better-result";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { pushEach } from "@stll/collections";

import oxlintConfig from "../oxlint.config.ts";
import {
  type Node,
  parseSource,
  walk,
} from "../packages/scripts/src/syntax-tree";
import { GENERATORS } from "./generated-files";
import {
  GUARD_ROLLOUT_DIRECTORY,
  GUARD_ROLLOUTS,
  type GuardRollout,
} from "./guard-rollout-policy.ts";
import { readScopes, type ScopeConfig } from "./oxlint-config-scopes.ts";
import { severityOf } from "./oxlint-effective-config.ts";

const PLUGIN_DIRECTORY = ".oxlint-plugins";
const FIXTURE_DIRECTORY = path.join(PLUGIN_DIRECTORY, "__fixtures__");
const CONFIG_PATH = "oxlint.config.ts";
const README_PATH = path.join(PLUGIN_DIRECTORY, "README.md");
export const NON_PLUGIN_MODULES: ReadonlySet<string> = new Set([
  "aggregate-lock-sites.ts",
  "budget-ledger.ts",
  "case-law-replay-imports.ts",
  "case-law-replay-writer-registry.ts",
  "css-capitals.ts",
  "database-access.ts",
  "disabled-control-needs-reason.logic.ts",
  "api-client-chain.ts",
  "icon-ownership.ts",
  "lint-source.ts",
  "module-id.ts",
  "network-call.ts",
  "no-native-ui-registry.ts",
  "physical-properties.ts",
  "public-law-decision-surface-modules.ts",
  "public-read-io-provenance.ts",
  "raw-hash-from-source-fingerprint-scope.ts",
  "regex-sources.ts",
  "restricted-import.ts",
  "retained-promise-sites.ts",
  "utils.ts",
  "test-determinism-rule.ts",
  "test-time-resolver.ts",
]);

const pluginFiles = readdirSync(PLUGIN_DIRECTORY)
  .filter((file) => file.endsWith(".ts") && !NON_PLUGIN_MODULES.has(file))
  .toSorted();
const fixtureFiles = readdirSync(FIXTURE_DIRECTORY).filter((file) =>
  file.includes(".fixture."),
);
const config = readFileSync(CONFIG_PATH, "utf-8");
// A scope that covers only rule fixtures proves the rule fires, not that it
// guards any product file, so it does not count as enabling the rule.
export const productionEnabledRuleIds = (
  scopes: readonly Pick<ScopeConfig, "files" | "rules">[],
): ReadonlySet<string> =>
  new Set(
    scopes
      .filter(({ files }) =>
        files.some((file) => !file.startsWith(`${FIXTURE_DIRECTORY}/`)),
      )
      .flatMap((scope) =>
        Object.entries(scope.rules)
          .filter(([, value]) => severityOf(value) === "error")
          .map(([ruleId]) => ruleId),
      ),
  );

const enabledRuleIds = productionEnabledRuleIds(readScopes(oxlintConfig));
const readme = readFileSync(README_PATH, "utf-8");
const errors: string[] = [];
let ruleCount = 0;

const isPluginLiteral = (node: Node): boolean =>
  node.type === "ObjectExpression" ||
  (node.type === "ParenthesizedExpression" && isPluginLiteral(node.expression));

const isTypedPlugin = (node: Node) =>
  node.type === "TSSatisfiesExpression" &&
  isPluginLiteral(node.expression) &&
  node.typeAnnotation.type === "TSTypeReference" &&
  node.typeAnnotation.typeName.type === "Identifier" &&
  node.typeAnnotation.typeName.name === "Plugin";

export const inspectPluginSource = (source: string) => {
  const tree = parseSource("plugin.ts", source).program;
  const constants = new Map<string, string>();
  const problems: string[] = [];
  const hooks = new Set<string>();
  const imports = tree.body.filter(
    (entry) =>
      entry.type === "ImportDeclaration" &&
      entry.source.value === "@oxlint/plugins",
  );
  if (
    imports.length === 0 ||
    !imports.every(
      (entry) =>
        entry.type === "ImportDeclaration" && entry.importKind === "type",
    )
  ) {
    problems.push("use import type for @oxlint/plugins");
  }
  for (const entry of tree.body) {
    const statement =
      entry.type === "ExportNamedDeclaration" && entry.declaration
        ? entry.declaration
        : entry;
    if (statement.type !== "VariableDeclaration") {
      continue;
    }
    for (const declaration of statement.declarations) {
      if (
        declaration.id.type === "Identifier" &&
        declaration.init?.type === "Literal" &&
        typeof declaration.init.value === "string"
      ) {
        constants.set(declaration.id.name, declaration.init.value);
      }
    }
  }
  const names = new Set<string>();
  let pluginObjects = 0;
  walk(tree, (node) => {
    if (isTypedPlugin(node)) {
      pluginObjects += 1;
    }
    if (
      node.type === "Property" &&
      node.key.type === "Identifier" &&
      (node.method ||
        node.value.type === "ArrowFunctionExpression" ||
        node.value.type === "FunctionExpression")
    ) {
      hooks.add(node.key.name);
    }
    if (
      node.type !== "Property" ||
      node.computed ||
      node.method ||
      node.shorthand ||
      node.kind !== "init" ||
      !(
        (node.key.type === "Identifier" && node.key.name === "rules") ||
        (node.key.type === "Literal" && node.key.value === "rules")
      ) ||
      node.value.type !== "ObjectExpression"
    ) {
      return;
    }
    for (const property of node.value.properties) {
      if (
        property.type !== "Property" ||
        property.method ||
        property.shorthand ||
        property.kind !== "init"
      ) {
        continue;
      }
      const name = property.key;
      let ruleName: string | undefined;
      if (property.computed) {
        if (name.type === "Identifier") {
          ruleName = constants.get(name.name);
        }
      } else if (name.type === "Identifier") {
        ruleName = name.name;
      } else if (name.type === "Literal" && typeof name.value === "string") {
        ruleName = name.value;
      }
      if (ruleName !== undefined) {
        names.add(ruleName);
      }
    }
  });
  if (pluginObjects === 0) {
    problems.push("check the plugin object with satisfies Plugin");
  }
  if (!hooks.has("createOnce")) {
    problems.push("no createOnce rule implementation found");
  }
  if (hooks.has("create")) {
    problems.push(
      "use createOnce with before() for per-file state instead of create()",
    );
  }
  return { ruleNames: [...names], problems };
};

const DISABLE_DIRECTIVE_PREFIXES = [
  "oxlint-disable-next-line ",
  "oxlint-disable-line ",
  "oxlint-disable ",
  "eslint-disable-next-line ",
  "eslint-disable-line ",
  "eslint-disable ",
] as const;

const commentBodyFromLine = (line: string): string | undefined => {
  const trimmedLine = line.trimStart();
  if (trimmedLine.startsWith("{/*")) {
    return trimmedLine.slice(3).trimStart();
  }
  if (trimmedLine.startsWith("/*")) {
    return trimmedLine.slice(2).trimStart();
  }
  const lineCommentStart = line.lastIndexOf("//");
  if (lineCommentStart !== -1) {
    return line.slice(lineCommentStart + 2).trimStart();
  }
  return undefined;
};

const stripBlockCommentEnd = (ruleList: string): string => {
  if (ruleList.endsWith("*/}")) {
    return ruleList.slice(0, -3);
  }
  if (ruleList.endsWith("*/")) {
    return ruleList.slice(0, -2);
  }
  return ruleList;
};

const fixtureHasRuleDisable = (source: string, ruleId: string): boolean =>
  source.split("\n").some((line) => {
    const commentBody = commentBodyFromLine(line);
    if (commentBody === undefined) {
      return false;
    }
    const directivePrefix = DISABLE_DIRECTIVE_PREFIXES.find((prefix) =>
      commentBody.startsWith(prefix),
    );
    if (directivePrefix === undefined) {
      return false;
    }

    const directiveBody = commentBody.slice(directivePrefix.length);
    const rationaleStart = directiveBody.indexOf(" --");
    const ruleList = (
      rationaleStart === -1
        ? directiveBody
        : directiveBody.slice(0, rationaleStart)
    ).trimEnd();
    const rules = stripBlockCommentEnd(ruleList);

    return rules.split(",").some((rule) => rule.trim() === ruleId);
  });

export const fixtureHasExpectedError = (
  source: string,
  ruleId: string,
): boolean =>
  source.split("\n").some((line) => {
    const marker = /(?:\/\/|\/\*)\s*expect-error:\s*(?<rules>[^*]+)/u.exec(line)
      ?.groups?.["rules"];
    return marker?.split(",").some((rule) => rule.trim() === ruleId) === true;
  });

// Names exported by the shared helper module. A plugin declaring one of them
// keeps a private copy that drifts from the shared behaviour.
export const sharedHelperNames = (utilsSource: string): string[] =>
  Array.from(
    utilsSource.matchAll(
      /^export (?:const|function|type) (?<name>[A-Za-z_$][\w$]*)/gmu,
    ),
    (match) => match.groups?.["name"],
  ).filter((name): name is string => name !== undefined);

export const redeclaredSharedHelpers = (
  source: string,
  helperNames: readonly string[],
): string[] =>
  helperNames.filter((name) =>
    new RegExp(
      `(?:^|[\\s;])(?:const|let|function|type)\\s+${name.replaceAll("$", "\\$")}\\s*[=<(:]`,
      "u",
    ).test(source),
  );

const helperNames = sharedHelperNames(
  readFileSync(path.join(PLUGIN_DIRECTORY, "utils.ts"), "utf-8"),
);

type NewGuardRolloutOptions = {
  rules: readonly string[];
  rollouts: readonly GuardRollout[];
  now?: Date;
};

export const newGuardRolloutErrors = ({
  rules,
  rollouts,
  now = new Date(),
}: NewGuardRolloutOptions): string[] =>
  rules.flatMap((rule) => {
    const rollout = rollouts.find((entry) => entry.rules?.includes(rule));
    if (
      rollout?.type === "changed-lines" &&
      Date.parse(rollout.expiresAt) > now.getTime() &&
      Date.parse(rollout.expiresAt) <= now.getTime() + 7 * 86_400_000
    ) {
      return [];
    }
    if (
      rollout?.type === "autofix" &&
      GENERATORS.some(({ id, autofix }) => id === rollout.generator && autofix)
    ) {
      return [];
    }
    return [
      `${rule}: new guards require a registered PR Autofix generator or a dated changed-lines rollout in ${GUARD_ROLLOUT_DIRECTORY}/<id>.json`,
    ];
  });

const checkNewGuardRollouts = (): string[] => {
  const base = execFileSync("git", ["merge-base", "origin/main", "HEAD"], {
    encoding: "utf-8",
    maxBuffer: 2 ** 30,
  }).trim();
  const changed = new Set(
    execFileSync("git", ["diff", "--name-only", base, "--", PLUGIN_DIRECTORY], {
      encoding: "utf-8",
      maxBuffer: 2 ** 30,
    })
      .trim()
      .split("\n"),
  );
  const addedRules: string[] = [];
  for (const file of pluginFiles) {
    const filename = `${PLUGIN_DIRECTORY}/${file}`;
    if (!changed.has(filename)) {
      continue;
    }
    const previous = spawnSync("git", ["show", `${base}:${filename}`], {
      encoding: "utf-8",
      maxBuffer: 2 ** 30,
    });
    if (previous.status !== 0 && previous.status !== 128) {
      panic(`Cannot read guard baseline: ${filename}`);
    }
    const oldRules = new Set(
      inspectPluginSource(previous.status === 0 ? previous.stdout : "")
        .ruleNames,
    );
    for (const rule of inspectPluginSource(readFileSync(filename, "utf-8"))
      .ruleNames) {
      if (!oldRules.has(rule)) {
        addedRules.push(`${path.basename(file, ".ts")}/${rule}`);
      }
    }
  }
  return newGuardRolloutErrors({ rules: addedRules, rollouts: GUARD_ROLLOUTS });
};

// A case the rule must accept, checked line by line by
// scripts/check-oxlint-fixture-counts.ts.
export const fixtureHasCleanCase = (source: string, ruleId: string): boolean =>
  source.split("\n").some((line) => {
    const marker = /(?:\/\/|\/\*)\s*expect-clean:\s*(?<rules>[^*]+)/u.exec(line)
      ?.groups?.["rules"];
    return marker?.split(",").some((rule) => rule.trim() === ruleId) === true;
  });

for (const file of pluginFiles) {
  const pluginName = path.basename(file, ".ts");
  const source = readFileSync(path.join(PLUGIN_DIRECTORY, file), "utf-8");
  for (const name of redeclaredSharedHelpers(source, helperNames)) {
    errors.push(
      `${file}: redeclares \`${name}\`; import it from ./utils.ts instead`,
    );
  }
  const specifier = `./${PLUGIN_DIRECTORY}/${file}`;
  const { ruleNames, problems } = inspectPluginSource(source);
  const fixtureSources = fixtureFiles
    .filter((fixture) => fixture.startsWith(`${pluginName}.fixture.`))
    .map((fixture) =>
      readFileSync(path.join(FIXTURE_DIRECTORY, fixture), "utf-8"),
    );

  if (!config.includes(JSON.stringify(specifier))) {
    errors.push(`${file}: missing from ${CONFIG_PATH} jsPlugins`);
  }
  for (const problem of problems) {
    errors.push(`${file}: ${problem}`);
  }

  const literalMetaName = /meta: \{ name: "(?<name>[a-z0-9-]+)" \}/u.exec(
    source,
  )?.groups?.["name"];
  const usesMatchingRuleNameConstant =
    source.includes("meta: { name: RULE_NAME }") &&
    source.includes(`const RULE_NAME = "${pluginName}";`);
  if (literalMetaName !== pluginName && !usesMatchingRuleNameConstant) {
    errors.push(`${file}: plugin meta.name must match its filename`);
  }
  if (ruleNames.length === 0) {
    errors.push(`${file}: no exported rule IDs could be derived`);
  }
  if (fixtureSources.length === 0) {
    errors.push(`${file}: missing module-named fixture`);
  }
  const readmeLink = `](./${file})`;
  const readmeLinkCount = readme.split(readmeLink).length - 1;
  if (readmeLinkCount !== 1) {
    errors.push(
      `${file}: expected one linked catalogue entry in ${README_PATH}, found ${readmeLinkCount}`,
    );
  }

  for (const ruleName of ruleNames) {
    ruleCount += 1;
    const fullRuleId = `${pluginName}/${ruleName}`;
    if (!enabledRuleIds.has(fullRuleId)) {
      errors.push(`${file}: ${fullRuleId} is not enabled in production config`);
    }
    if (
      !fixtureSources.some(
        (fixture) =>
          fixtureHasRuleDisable(fixture, fullRuleId) ||
          fixtureHasExpectedError(fixture, fullRuleId),
      )
    ) {
      errors.push(
        `${file}: fixture has no suppression or expect-error marker for ${fullRuleId}`,
      );
    }
    if (
      !fixtureSources.some((fixture) =>
        fixtureHasCleanCase(fixture, fullRuleId),
      )
    ) {
      errors.push(
        `${file}: fixture has no \`expect-clean: ${fullRuleId}\` case`,
      );
    }
    if (!readme.includes(`\`${ruleName}\``)) {
      errors.push(`${file}: README does not name rule \`${ruleName}\``);
    }
  }
}

for (const match of readme.matchAll(/\]\(\.\/(?<file>[a-z0-9-]+\.ts)\)/gu)) {
  const file = match.groups?.["file"];
  if (file !== undefined && !existsSync(path.join(PLUGIN_DIRECTORY, file))) {
    errors.push(`${README_PATH}: broken local plugin link ./${file}`);
  }
}

if (import.meta.main) {
  pushEach(errors, checkNewGuardRollouts());
  if (errors.length > 0) {
    console.error("Oxlint plugin registry check failed:");
    for (const error of errors) {
      console.error(`- ${error}`);
    }
    console.error(
      "Fix: register new plugins/rules in oxlint.config.ts, .oxlint-plugins/README.md, fixtures, and scripts/guard-rollouts/, then re-run `bun scripts/check-oxlint-plugin-registry.ts`.",
    );
    process.exitCode = 1;
  } else {
    console.log(
      `Oxlint plugin registry OK (${pluginFiles.length} plugins, ${ruleCount} rules, ${fixtureFiles.length} fixtures).`,
    );
  }
}

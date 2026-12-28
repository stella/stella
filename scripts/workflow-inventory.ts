import { panic } from "better-result";
// bun scripts/workflow-inventory.ts --report [--details]
// A source inventory. A tag reference or a file on disk says nothing about
// execution. Only the core reporter checks ordered runtime evidence.
import { existsSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import * as v from "valibot";

import { pushEach } from "@stll/collections";

import {
  ACTION_KIND_COUNTED_BY,
  ACTION_KINDS,
  ACTION_SERVICE_CREDENTIALS,
  BACKGROUND_ACTION_KIND,
  QUEUED_ACTION_KIND,
} from "../apps/api/src/lib/rate-limit/action-kinds";
import { NAMED_WINDOWS } from "../apps/desktop/src/mainview/named-windows";
import {
  CORE_WORKFLOW,
  REQUIRED_EVIDENCE,
} from "../apps/web/e2e/core/workflows";
import { MOBILE_REDIRECT_SCHEMES } from "../packages/api-contract/src/mobile-client";
import {
  isObjectLiteralProperty,
  locator,
  parseSource,
  staticPropertyName,
  walk,
} from "../packages/scripts/src/syntax-tree";
import { writeCapabilities } from "./capability-document";
import { registeredWorkflow, workflowTest } from "./workflow-evidence";

const root = nodePath.resolve(import.meta.dir, "..");
const read = (file: string) =>
  readFileSync(nodePath.resolve(root, file), "utf-8");
const files = (pattern: string) =>
  [
    ...new Bun.Glob(pattern).scanSync({ cwd: root, onlyFiles: true }),
  ].toSorted();

const reference = "packages/cli/src/generated/tool-reference.json";
const settings = "apps/desktop/src/mainview/settings-pages.ts";
const windows = "apps/desktop/src/mainview/named-windows.ts";
const coverage = "docs/capability-coverage.md";

export const writeInventory = (
  writes: readonly string[],
  source: (file: string) => string | undefined,
) =>
  writes.map((id) => {
    const paths = [workflowTest(id), workflowTest(id, true)];
    const found: string[] = [];
    const invalid: string[] = [];
    for (const file of paths) {
      const text = source(file);
      if (text !== undefined) {
        const group = registeredWorkflow(id, file, text) ? found : invalid;
        group.push(file);
      }
    }
    return { id, paths, found, invalid };
  });

// A registry entry with no direct reference still needs tracing through
// aliases, queued work or dynamic dispatch. Never infer test coverage here.
export const modelActionInventory = (
  paths: readonly string[],
  source: (file: string) => string,
) => {
  const parents = new Map<string, string>(
    Object.entries(ACTION_KIND_COUNTED_BY),
  );
  const owners = new Map<string, Set<string>>();
  for (const [kind, definition] of Object.entries(ACTION_KINDS)) {
    if (
      definition.serviceCredentials ===
      ACTION_SERVICE_CREDENTIALS.organizationModel
    ) {
      owners.set(kind, new Set());
    }
  }
  const unresolved: string[] = [];
  const aliases = new Map<string, string>();
  for (const [name, kinds] of Object.entries({
    BACKGROUND_ACTION_KIND,
    QUEUED_ACTION_KIND,
  })) {
    for (const [key, kind] of Object.entries(kinds)) {
      aliases.set(`${name}.${key}`, kind);
    }
  }
  for (const file of paths) {
    if (file.endsWith(".test.ts")) {
      continue;
    }
    const text = source(file);
    if (!text.includes("actionKind")) {
      continue;
    }
    const names = new Map(aliases);
    const locate = locator(text);
    walk(parseSource(file, text).program, (node, ancestors) => {
      if (
        node.type === "VariableDeclarator" &&
        node.id.type === "Identifier" &&
        node.id.name.endsWith("_ACTION_KIND") &&
        node.init?.type === "Literal" &&
        typeof node.init.value === "string"
      ) {
        names.set(node.id.name, node.init.value);
      }
      if (
        !isObjectLiteralProperty(node, ancestors.at(-1)) ||
        staticPropertyName(node) !== "actionKind"
      ) {
        return;
      }
      const value = node.value;
      const kind =
        value.type === "Literal" && typeof value.value === "string"
          ? value.value
          : names.get(text.slice(value.start, value.end));
      if (kind === undefined || !Object.hasOwn(ACTION_KINDS, kind)) {
        unresolved.push(`${file}:${String(locate(node.start).line)}`);
      } else {
        owners.get(kind)?.add(file);
      }
    });
  }
  const actions = [...owners].map(([kind, references]) => ({
    kind,
    parent: parents.get(kind) ?? kind,
    references: [...references].toSorted(),
  }));
  return { actions, unresolved };
};

const modelActionReport = (
  details: boolean,
  section: (name: string, rows: string[]) => void,
) => {
  const { actions, unresolved } = modelActionInventory(
    files("apps/api/src/{handlers,lib,mcp}/**/*.ts").filter(
      (file) => !file.endsWith("/rate-limit/action-kinds.ts"),
    ),
    read,
  );
  const lines: string[] = [];
  section(
    "Model actions · apps/api/src/lib/rate-limit/action-kinds.ts",
    actions.map(({ kind, parent, references }) =>
      [
        kind === parent ? kind : `${parent} → ${kind}`,
        references.join(", ") || "trace indirect owner",
      ].join(" | "),
    ),
  );
  lines.push(
    `${String(new Set(actions.map(({ parent }) => parent)).size)} parent actions. Static actionKind assignments are leads only. Computed dispatch may be absent. Verify each request and its downstream result separately.`,
  );

  const missingActions = actions.filter(({ references }) => !references.length);
  lines.push(
    `${String(missingActions.length)} actions without a static reference. ${String(unresolved.length)} actionKind sites require manual tracing.`,
  );
  if (!details) {
    for (const { kind } of missingActions) {
      lines.push(`- trace indirect owner for ${kind}`);
    }
  } else {
    for (const path of unresolved) {
      lines.push(`- unresolved actionKind at ${path}`);
    }
  }

  return lines;
};

// Bind only explicit top-level openLink commands. A screen reached through
// taps, or a storage test for the same feature, is not a direct device entry.
export const expoInventory = (
  screens: readonly string[],
  flows: readonly string[],
  source: (file: string) => string,
) => {
  const prefix = `${MOBILE_REDIRECT_SCHEMES.development}://`;
  const links = new Map<string, Set<string>>();
  const flow = v.tuple([v.unknown(), v.array(v.unknown())]);
  const command = v.object({ openLink: v.string() });
  for (const file of flows) {
    const [, steps] = v.parse(flow, Bun.YAML.parse(source(file)));
    for (const step of steps) {
      if (!v.is(command, step) || !step.openLink.startsWith(`${prefix}/`)) {
        continue;
      }
      const [path = ""] = step.openLink.slice(prefix.length).split(/[?#]/u, 1);
      const route = path
        .split("/")
        .map((part) =>
          part.startsWith("${") && part.endsWith("}") ? ":param" : part,
        )
        .join("/");
      const entries = links.get(route) ?? new Set<string>();
      entries.add(file);
      links.set(route, entries);
    }
  }
  return screens.map((screen) => {
    const route = screen
      .replace(/^apps\/mobile\/src\/app/u, "")
      .replace(/(?:\/index)?\.tsx$/u, "")
      .split("/")
      .filter((part) => !(part.startsWith("(") && part.endsWith(")")))
      .map((part) =>
        part.startsWith("[") && part.endsWith("]") ? ":param" : part,
      )
      .join("/");
    return { screen, flows: [...(links.get(route || "/") ?? [])] };
  });
};

export const workflowInventory = (details: boolean) => {
  const lines = [
    "# Workflow inventory",
    "Source references only. Missing bindings can have other tests. No test results are inferred.",
  ];
  const section = (name: string, rows: string[]) => {
    if (!rows.length) {
      panic(`No inventory rows found for ${name}`);
    }
    lines.push("", `## ${name} (${String(rows.length)})`);
    if (details) {
      pushEach(
        lines,
        rows.map((row) => `- ${row}`),
      );
    }
  };

  const browser = files("apps/web/e2e/**/*.spec.ts");
  const specs = browser.map((path) => {
    const source = read(path);
    const direct = new Set(
      [...source.matchAll(/\bCORE_WORKFLOW\.(\w+)/gu)].map((match) => match[1]),
    );
    // Table-driven tests index CORE_WORKFLOW with a row's first column.
    const indexed = new Set(
      source.includes("CORE_WORKFLOW[")
        ? [...source.matchAll(/\[\s*"(\w+)",/gu)].map((match) => match[1])
        : [],
    );
    return { path, direct, indexed };
  });
  const core = Object.entries(CORE_WORKFLOW).map(([name, tag]) => {
    const owners = specs.flatMap(({ path, direct, indexed }) => {
      if (direct.has(name)) {
        return [path];
      }
      return indexed.has(name) ? [`${path} (indexed candidate)`] : [];
    });
    return [
      tag,
      owners.join(", ") || "NO SPEC REFERENCE",
      REQUIRED_EVIDENCE[tag].join(" → "),
    ].join(" | ");
  });
  section("Browser outcomes · apps/web/e2e/core/areas", core);
  lines.push(
    `${String(
      specs.length,
    )} spec files scanned. Static tag references include indexed candidates and can miss indirect bindings.`,
  );
  if (!details) {
    pushEach(
      lines,
      core.filter((row) => row.includes("NO SPEC REFERENCE")),
    );
  }

  const web = files("apps/web/src/routes/**/*.{ts,tsx}").filter(
    (path) =>
      !path.includes("/-") &&
      !path.includes(".test.") &&
      !path.endsWith("/__root.tsx"),
  );
  section("Web route files including layouts · apps/web/src/routes", web);
  lines.push(
    "Route smoke uses apps/web/e2e/helpers/smoke-route-coverage.ts. No route-to-outcome binding is inferred.",
  );
  const smoke = read("apps/web/e2e/helpers/smoke-route-defs.ts");
  const excluded =
    smoke.split("export const INTENTIONALLY_NOT_SMOKED =").at(1) ??
    panic("Missing web route smoke exclusions");
  pushEach(lines, [
    "Explicit smoke exclusions",
    ...[...excluded.matchAll(/^[ \t]*"([^"]+)",/gmu)].map(
      (match) => `- ${match.at(1) ?? panic("Missing route")}`,
    ),
  ]);

  const expo = expoInventory(
    files("apps/mobile/src/app/**/*.tsx").filter(
      (file) => !/\/(?:_layout|\+[^/]+)\.tsx$/u.test(file),
    ),
    files("apps/mobile/.maestro/**/*.{yaml,yml}"),
    read,
  );
  section(
    "Expo screens · apps/mobile/src/app",
    expo.map(({ screen, flows }) =>
      [screen, flows.join(", ") || "no direct Maestro link"].join(" | "),
    ),
  );
  lines.push(
    `${String(expo.filter(({ flows }) => flows.length).length)} screens have a direct Maestro link. Architecture checks live in apps/mobile/src/architecture.test.ts.`,
  );
  const pages =
    read(settings)
      .split("export const SETTINGS_PAGES = [")
      .at(1)
      ?.split("]")
      .at(0) ?? panic("Missing desktop settings pages");
  section(
    `Desktop settings · ${settings}`,
    [...pages.matchAll(/"([^"]+)"/gu)].map(
      (match) => match.at(1) ?? panic("Missing inventory capture"),
    ),
  );
  section(`Desktop named windows · ${windows}`, [...NAMED_WINDOWS]);
  lines.push(
    `The Settings window is separate. ${String(
      files("apps/desktop/tests/browser/**/*.spec.ts").length,
    )} desktop browser specs. apps/desktop/tests/settings-navigation.dom.test.tsx covers navigation, not each operation.`,
  );

  const commands = v.parse(
    v.array(
      v.object({
        name: v.string(),
        access: v.picklist(["read", "write", "destructive"]),
        command: v.array(v.string()),
      }),
    ),
    JSON.parse(read(reference)),
  );
  section(
    `CLI and MCP projections · ${reference}`,
    commands.map(({ access, name, command }) =>
      [command.join(" "), access, name].join(" | "),
    ),
  );
  for (const access of ["read", "write", "destructive"]) {
    lines.push(
      `${access} commands ${String(
        commands.filter((row) => row.access === access).length,
      )}`,
    );
  }
  lines.push(
    "Includes curated tools and capability commands. No CLI invocation or MCP transport coverage inferred.",
  );

  for (const line of modelActionReport(details, section)) {
    lines.push(line);
  }

  const writes = writeCapabilities(read(coverage));
  const rows = writeInventory(writes, (file) =>
    existsSync(nodePath.resolve(root, file)) ? read(file) : undefined,
  );
  section(
    `API write capabilities · ${coverage}`,
    rows.map(({ id, paths, found, invalid }) =>
      [
        id,
        found.length
          ? found.join(", ")
          : `missing registration in ${paths.join(" or ")}`,
        ...invalid.map((file) => `unrecognized registration in ${file}`),
      ].join(" | "),
    ),
  );
  const missing = rows.filter(({ found }) => found.length === 0);
  const postgres = rows.filter(({ id, found }) =>
    found.includes(workflowTest(id, true)),
  );
  lines.push(
    `${String(postgres.length)} writes have a PostgreSQL registration. ${String(rows.length - missing.length - postgres.length)} have only a standard registration.`,
    `${String(missing.length)} writes lack a recognized workflow registration.`,
    "",
    "| Domain | Missing | Writes | Missing capability IDs |",
    "| --- | ---: | ---: | --- |",
  );
  const groups = Map.groupBy(
    rows,
    ({ id }) => id.split(".").at(0) ?? panic("Missing capability domain"),
  );
  for (const [domain, entries] of groups) {
    const gaps = entries.filter(({ found }) => !found.length);
    lines.push(
      `| ${[
        domain,
        gaps.length,
        entries.length,
        gaps.map(({ id }) => id).join(", ") || "—",
      ].join(" | ")} |`,
    );
  }
  return `${lines.join("\n")}\n`;
};

if (import.meta.main) {
  if (!Bun.argv.includes("--report")) {
    panic("Usage: bun scripts/workflow-inventory.ts --report [--details]");
  }
  process.stdout.write(workflowInventory(Bun.argv.includes("--details")));
}

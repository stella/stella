import { panic } from "better-result";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync, Visitor } from "oxc-parser";

import { isPathInside, repoRelativePath } from "@stll/portable-path";

const REPLAY_ENTRYPOINTS = [
  "apps/api/src/handlers/case-law/ingestion/pipeline.ts",
  "apps/api/src/handlers/case-law/ingestion/replay.ts",
  "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
  "apps/api/src/handlers/case-law/ingestion/eu-completion-store.ts",
  "apps/api/src/handlers/case-law/ingestion/cz-us-judges-backfill.ts",
  "apps/api/src/handlers/case-law/ingestion/listing-census.ts",
  "apps/api/src/handlers/case-law/ingestion/supplement-erasure.ts",
  "apps/api/src/lib/case-law/provision-state-backfill/backfill.ts",
  "apps/api/src/scripts/replay-case-law-source.ts",
];

/**
 * The repository roots every closure file lives under. The rule skips files
 * outside them without building the closure, so the closure refuses any file
 * that would escape them.
 */
export const REPLAY_CLOSURE_ROOTS = ["apps/api/", "packages/"];

type ValueImportClosureOptions = {
  root: string;
  /** Repository-relative modules the closure starts from. */
  entrypoints: readonly string[];
  /** Names the closure in its refusals ("Replay import ... cannot be resolved"). */
  label: string;
  dynamicTargets?: (file: string, expression: string) => string[] | undefined;
  roots?: readonly string[];
  /** Reuse direct edges across entrypoints within one immutable source tree. */
  edges?: Map<string, string[]>;
  /** Modules recorded when reached but not followed further. */
  leaves?: ReadonlySet<string>;
};

const staticSpecifiers = (parsed: ReturnType<typeof parseSync>) => {
  const modules: string[] = [];
  for (const statement of parsed.program.body) {
    if (
      statement.type === "ImportDeclaration" &&
      statement.importKind !== "type"
    ) {
      modules.push(statement.source.value);
    }
    if (
      (statement.type === "ExportNamedDeclaration" ||
        statement.type === "ExportAllDeclaration") &&
      statement.exportKind !== "type" &&
      statement.source
    ) {
      modules.push(statement.source.value);
    }
  }
  return modules;
};

/**
 * Every repository module the entrypoints reach through value imports,
 * static or dynamic; type-only imports are erased and do not count.
 */
export const valueImportClosure = ({
  root,
  entrypoints,
  label,
  leaves = new Set(),
  roots = REPLAY_CLOSURE_ROOTS,
  edges,
  dynamicTargets,
}: ValueImportClosureOptions) => {
  const resolvedPackages = new Map<string, string>();
  const resolvePackage = (specifier: string) => {
    const cached = resolvedPackages.get(specifier);
    if (cached) {
      return cached;
    }
    const resolved = realpathSync(
      fileURLToPath(import.meta.resolve(specifier)),
    );
    resolvedPackages.set(specifier, resolved);
    return resolved;
  };
  const sourceTargets = new Map<string, string>();
  const found = new Set<string>();
  const pending = [...entrypoints];
  while (pending.length > 0) {
    const relative = pending.pop();
    if (relative === undefined || found.has(relative)) {
      continue;
    }
    if (!roots.some((prefix) => relative.startsWith(prefix))) {
      panic(
        `${label} import ${relative} is outside the ${label.toLowerCase()} closure roots`,
      );
    }
    found.add(relative);
    if (leaves.has(relative)) {
      continue;
    }
    const cached = edges?.get(relative);
    if (cached) {
      for (const item of cached) {
        pending.push(item);
      }
      continue;
    }
    const start = pending.length;
    const absolute = path.join(root, relative);
    const source = readFileSync(absolute, "utf-8");
    const parsed = parseSync(relative, source, {
      sourceType: "module",
      range: true,
    });
    if (parsed.errors.length > 0) {
      panic(`Cannot parse ${label.toLowerCase()} import ${relative}`);
    }
    const modules = staticSpecifiers(parsed);
    // The parser sees imports even across comments. A require callee
    // can also be parenthesized or spelled with identifier escapes.
    const hasDynamic =
      parsed.module.dynamicImports.length || /\brequire\b|\\u/u.test(source);
    if (hasDynamic) {
      new Visitor({
        ImportExpression(node) {
          if (
            node.source.type === "Literal" &&
            typeof node.source.value === "string"
          ) {
            modules.push(node.source.value);
            return;
          }
          const targets = dynamicTargets?.(
            relative,
            source.slice(node.start, node.end),
          );
          if (!targets?.length) {
            panic(
              `${label} import in ${relative} must have a static module identity`,
            );
          }
          for (const item of targets) {
            pending.push(item);
          }
        },
        CallExpression(node) {
          if (
            node.callee.type !== "Identifier" ||
            node.callee.name !== "require"
          ) {
            return;
          }
          const argument = node.arguments.at(0);
          if (
            argument?.type !== "Literal" ||
            typeof argument.value !== "string"
          ) {
            panic(
              `${label} require in ${relative} must have a static module identity`,
            );
          }
          modules.push(argument.value);
        },
      }).visit(parsed.program);
    }
    for (const specifier of modules) {
      if (specifier.startsWith("@stll/")) {
        const resolved = resolvePackage(specifier);
        const workspace = repoRelativePath(root, resolved);
        // Published @stll packages can live in Bun's external cache or in
        // node_modules. Only workspace links resolve back to repository source.
        if (
          isPathInside(root, resolved) &&
          !workspace.split("/").includes("node_modules") &&
          !/\.(?:json|png|wasm)$/u.test(workspace)
        ) {
          pending.push(workspace);
        }
        continue;
      }
      const base = specifier.startsWith("@/api/")
        ? path.join(root, "apps/api/src", specifier.slice("@/api/".length))
        : specifier.startsWith(".")
          ? path.resolve(path.dirname(absolute), specifier)
          : null;
      if (base === null) {
        continue;
      }
      if (
        /\.(?:json|md|wasm|node|txt|css|ttf|docx|woff2|otf|typ|icc|png|svg|pem)$/u.test(
          base,
        )
      ) {
        if (!existsSync(base)) {
          panic(
            `${label} asset import ${specifier} from ${relative} cannot be resolved`,
          );
        }
        continue;
      }
      const known = sourceTargets.get(base);
      if (known) {
        pending.push(known);
        continue;
      }
      const sourceBase = base.replace(/\.(?:js|mjs|cjs)$/u, "");
      const candidates = [
        base,
        ...["ts", "tsx", "mts", "cts"].flatMap((extension) => [
          `${sourceBase}.${extension}`,
          path.join(base, `index.${extension}`),
        ]),
      ];
      const target = candidates.find(
        (candidate) =>
          /\.[cm]?[jt]sx?$/u.test(candidate) && existsSync(candidate),
      );
      if (target === undefined) {
        panic(
          `${label} import ${specifier} from ${relative} cannot be resolved`,
        );
      }
      const modulePath = repoRelativePath(root, target);
      sourceTargets.set(base, modulePath);
      pending.push(modulePath);
    }
    edges?.set(relative, pending.slice(start));
  }
  return found;
};

/** Follow value imports rather than assigning write ownership by directory. */
export const replayImportClosure = (root: string) =>
  valueImportClosure({
    root,
    entrypoints: REPLAY_ENTRYPOINTS,
    label: "Replay",
  });

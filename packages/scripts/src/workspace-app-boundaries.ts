import { panic } from "better-result";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { API } from "tsrs/async";

import { pushEach } from "@stll/collections";
import { repoRelativePath } from "@stll/portable-path";

import { gitRenameArguments, parseGitRenames } from "./git-renames";
import type { FileRename } from "./git-renames";
import { workingTreePaths } from "./git-tracked-paths";
import { type Node, parseSource, walk } from "./syntax-tree";

const APP_BOUNDARY_LEDGER_PATH = "scripts/app-boundary-exceptions.json";
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;
const SOURCE_FILE_EXTENSIONS = new Set([
  ".astro",
  ".cjs",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".mts",
  ".ts",
  ".tsx",
]);
const SKIPPED_SCAN_DIRS = new Set([
  ".cache",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "target",
]);
const LEDGER_EDGE_FIELDS = new Set(["kind", "source", "specifier", "target"]);
const NO_TYPESCRIPT_INPUTS_DIAGNOSTIC_CODE = 18_003;

type AppBoundaryEdgeKind =
  | "manifest-dependency"
  | "source-import"
  | "tsconfig-include"
  | "tsconfig-path";

export type AppBoundaryEdge = {
  kind: AppBoundaryEdgeKind;
  source: string;
  specifier: string;
  target: string;
};

export type AppBoundaryIssue = {
  message: string;
  path: string;
};

type Workspace = {
  directory: string;
  name: string;
  path: string;
};

type PathAlias = {
  pattern: string;
  targets: string[];
};

type AppBoundaryCollection = {
  edges: AppBoundaryEdge[];
  issues: AppBoundaryIssue[];
  /**
   * The repository-relative module, without extension, each source import
   * resolves to through a relative path or a TypeScript path alias, keyed by
   * the edge.
   */
  modules: ReadonlyMap<string, string>;
};

const MODULE_EXTENSION = /\.(?:[cm]?[jt]sx?|astro)$/u;

/** A module path as an import names it: no extension, no trailing `/index`. */
const modulePath = (file: string): string =>
  file.replace(MODULE_EXTENSION, "").replace(/\/index$/u, "");

/**
 * The specifier an import of a moved module names after the move, or null
 * when the specifier does not name the module's old path. The old specifier
 * and the old file share their trailing path segments; the prefix before them
 * (an alias or a relative path) stays, and the new file's path below the same
 * file prefix replaces the shared segments.
 */
export const movedSpecifier = (
  specifier: string,
  rename: FileRename,
): string | null => {
  const from = modulePath(rename.from).split("/");
  const named = specifier.split("/");
  let shared = 0;
  while (
    shared < from.length &&
    shared < named.length &&
    from.at(-1 - shared) === named.at(-1 - shared)
  ) {
    shared += 1;
  }
  if (shared === 0) {
    return null;
  }
  const filePrefix = from.slice(0, from.length - shared).join("/");
  const to = modulePath(rename.to);
  if (filePrefix === "" || !to.startsWith(`${filePrefix}/`)) {
    return null;
  }
  return [
    ...named.slice(0, named.length - shared),
    ...to.slice(filePrefix.length + 1).split("/"),
  ].join("/");
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const findFiles = (directoryPath: string): string[] => {
  if (!existsSync(directoryPath)) {
    return [];
  }

  const files: string[] = [];
  for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".") || SKIPPED_SCAN_DIRS.has(entry.name)) {
        continue;
      }
      pushEach(files, findFiles(path.join(directoryPath, entry.name)));
      continue;
    }

    const filePath = path.join(directoryPath, entry.name);
    if (entry.isFile()) {
      files.push(filePath);
    }
  }
  return files;
};

const listRepositoryFiles = (
  rootDir: string,
  probe: GitRun,
): string[] | null => {
  // A checkout probe failure is reported by the ledger check. Keep scanning
  // the filesystem for absolute violations even without readable Git history.
  if (probe.kind !== "ok" || probe.stdout !== "true") {
    return null;
  }
  return workingTreePaths(rootDir, { pathspecs: ["apps", "packages"] })
    .map((filePath) => path.resolve(rootDir, filePath))
    .filter((filePath) => existsSync(filePath));
};

const readJson = (filePath: string): unknown => {
  try {
    return JSON.parse(readFileSync(filePath, "utf-8"));
  } catch {
    return null;
  }
};

const readWorkspaces = (rootDir: string): Workspace[] =>
  ["apps", "packages"].flatMap((parentDirectory) => {
    const parentPath = path.resolve(rootDir, parentDirectory);
    if (!existsSync(parentPath)) {
      return [];
    }

    return readdirSync(parentPath, { withFileTypes: true }).flatMap((entry) => {
      if (!entry.isDirectory() || entry.name.startsWith(".")) {
        return [];
      }
      const workspacePath = path.join(parentPath, entry.name);
      const packageJson = readJson(path.join(workspacePath, "package.json"));
      const name = isRecord(packageJson) ? packageJson["name"] : undefined;
      return typeof name === "string"
        ? [
            {
              directory: `${parentDirectory}/${entry.name}`,
              name,
              path: workspacePath,
            },
          ]
        : [];
    });
  });

const appForPath = (
  absolutePath: string,
  apps: readonly Workspace[],
): Workspace | null =>
  apps.find(
    (app) =>
      absolutePath === app.path ||
      absolutePath.startsWith(`${app.path}${path.sep}`),
  ) ?? null;

const appForPackageSpecifier = (
  specifier: string,
  apps: readonly Workspace[],
): Workspace | null =>
  apps.find(
    ({ name }) => specifier === name || specifier.startsWith(`${name}/`),
  ) ?? null;

const wildcardMatch = (pattern: string, specifier: string): string | null => {
  const wildcardIndex = pattern.indexOf("*");
  if (wildcardIndex === -1) {
    return pattern === specifier ? "" : null;
  }

  const prefix = pattern.slice(0, wildcardIndex);
  const suffix = pattern.slice(wildcardIndex + 1);
  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) {
    return null;
  }
  return specifier.slice(prefix.length, specifier.length - suffix.length);
};

/** The app a path alias points into, and the absolute path it resolves to. */
const aliasTarget = (
  specifier: string,
  aliases: readonly PathAlias[],
  apps: readonly Workspace[],
): { app: Workspace; resolved: string } | null => {
  const mostSpecificAliases = aliases.toSorted(
    (a, b) =>
      b.pattern.replaceAll("*", "").length -
      a.pattern.replaceAll("*", "").length,
  );
  for (const { pattern, targets } of mostSpecificAliases) {
    const wildcard = wildcardMatch(pattern, specifier);
    if (wildcard === null) {
      continue;
    }
    for (const target of targets) {
      const resolvedTarget = target.includes("*")
        ? target.replaceAll("*", () => wildcard)
        : target;
      const app = appForPath(resolvedTarget, apps);
      if (app !== null) {
        return { app, resolved: resolvedTarget };
      }
    }
  }
  return null;
};

const readDependencyNames = (packageJson: unknown): string[] => {
  if (!isRecord(packageJson)) {
    return [];
  }
  const names = new Set<string>();
  for (const field of DEPENDENCY_FIELDS) {
    const dependencies = packageJson[field];
    if (!isRecord(dependencies)) {
      continue;
    }
    for (const name of Object.keys(dependencies)) {
      names.add(name);
    }
  }
  return [...names];
};

const UNREADABLE_CONFIG_FILE_DIAGNOSTIC_CODE = 5083;
// Exactly the three configs the API declaration generator writes.
const GENERATED_API_TYPECHECK_CONFIG =
  /\/apps\/api\/\.cache\/typecheck-declarations\/(?:roots|src|tests)\.json'/u;

const readTsconfig = async (
  tsconfigPath: string,
  api: API,
): Promise<{
  aliases: PathAlias[];
  diagnostics: string[];
  includes: string[];
}> => {
  const parsed = await api.parseConfigFile(tsconfigPath);
  const diagnostics = parsed.errors
    .filter(({ code }) => code !== NO_TYPESCRIPT_INPUTS_DIAGNOSTIC_CODE)
    .map(({ code, text }) => ({ code, message: text }))
    // Generated API typecheck configs carry only file lists, never path
    // aliases, and do not exist before generation (the install postinstall
    // runs this check first). The API typecheck validator owns their presence.
    .filter(
      ({ code, message }) =>
        !(
          code === UNREADABLE_CONFIG_FILE_DIAGNOSTIC_CODE &&
          GENERATED_API_TYPECHECK_CONFIG.test(message)
        ),
    )
    .map(({ message }) => message)
    .filter((message, index, messages) => messages.indexOf(message) === index);
  if (diagnostics.length > 0) {
    return {
      aliases: [],
      diagnostics:
        diagnostics.length > 0
          ? diagnostics
          : ["TypeScript could not parse this configuration"],
      includes: [],
    };
  }

  const paths = parsed.options.paths ?? {};
  const pathsBasePath =
    "pathsBasePath" in parsed.options &&
    typeof parsed.options.pathsBasePath === "string"
      ? parsed.options.pathsBasePath
      : null;
  const baseDirectory = pathsBasePath ?? path.dirname(tsconfigPath);
  const aliases = Object.entries(paths).flatMap(([pattern, targets]) => {
    const resolvedTargets = targets.map((target) =>
      path.resolve(baseDirectory, target),
    );
    return resolvedTargets.length === 0
      ? []
      : [{ pattern, targets: resolvedTargets }];
  });
  const raw: unknown = parsed.raw;
  const includes =
    isRecord(raw) && Array.isArray(raw["include"])
      ? raw["include"].filter(
          (include): include is string => typeof include === "string",
        )
      : [];
  return { aliases, diagnostics: [], includes };
};

const DECLARES_BRAND = /\bunique symbol\b/u;

/** The specifiers of a package's TypeScript entries, its root included. */
const sourceEntries = ({ name, path: packagePath }: Workspace): string[] => {
  const packageJson = readJson(path.join(packagePath, "package.json"));
  const exported = isRecord(packageJson) ? packageJson["exports"] : undefined;
  return isRecord(exported)
    ? Object.entries(exported).flatMap(([entry, target]) =>
        /\.[cm]?tsx?"/u.test(JSON.stringify(target))
          ? [`${name}${entry.slice(1)}`]
          : [],
      )
    : [];
};

const declaresBrand = ({ path: packagePath }: Workspace): boolean =>
  findFiles(path.join(packagePath, "src")).some(
    (file) =>
      /\.[cm]?tsx?$/u.test(file) &&
      DECLARES_BRAND.test(readFileSync(file, "utf-8")),
  );

/**
 * The entries of a branded package that a configuration leaves to
 * `node_modules` while it maps another entry to the package's source. Symlinks
 * are preserved, so the compiler reads the two as different files, and a
 * `unique symbol` declared in both is two brands that do not match.
 */
const halfMappedEntries = (
  aliases: readonly PathAlias[],
  packages: readonly Workspace[],
): string[] =>
  packages.flatMap((workspace) => {
    const entries = sourceEntries(workspace);
    const unmapped = entries.filter((entry) =>
      aliases.every(({ pattern }) => wildcardMatch(pattern, entry) === null),
    );
    return unmapped.length > 0 &&
      unmapped.length < entries.length &&
      declaresBrand(workspace)
      ? unmapped
      : [];
  });

const edgeKey = (edge: AppBoundaryEdge) =>
  `${edge.kind}\u0000${edge.source}\u0000${edge.specifier}\u0000${edge.target}`;

type TagAttribute = {
  /** Lowercased attribute name; empty for an Astro `{...spread}`. */
  readonly name: string;
  /** Literal value, or null for a bare attribute or an Astro expression. */
  readonly value: string | null;
  readonly expression: boolean;
};

type OpeningTag = {
  readonly attributes: readonly TagAttribute[];
  /** Offset just past the tag's `>`. */
  readonly end: number;
  readonly selfClosing: boolean;
};

const isSpace = (character: string | undefined) =>
  character !== undefined && /\s/u.test(character);

/** Offset just past the `}` closing the Astro expression opened at `start`. */
const expressionEnd = (text: string, start: number): number | null => {
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"' || character === "'" || character === "`") {
      for (index += 1; index < text.length; index += 1) {
        if (text[index] === "\\") {
          index += 1;
        } else if (text[index] === character) {
          break;
        }
      }
    } else if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        return index + 1;
      }
    }
  }
  return null;
};

/**
 * Reads the attributes of an opening tag from `start`, just after its name.
 * Quoted values and Astro `{…}` expressions are read whole, so a `>` or an
 * attribute-like text inside a value neither ends the tag nor names an
 * attribute.
 */
const readOpeningTag = (text: string, start: number): OpeningTag | null => {
  const attributes: TagAttribute[] = [];
  let index = start;
  while (index < text.length) {
    while (isSpace(text[index])) {
      index += 1;
    }
    if (text[index] === ">") {
      return { attributes, end: index + 1, selfClosing: false };
    }
    if (text.startsWith("/>", index)) {
      return { attributes, end: index + 2, selfClosing: true };
    }
    if (text[index] === "{") {
      const end = expressionEnd(text, index);
      if (end === null) {
        return null;
      }
      attributes.push({ expression: true, name: "", value: null });
      index = end;
      continue;
    }
    let nameEnd = index;
    while (nameEnd < text.length && !/[\s"'<>/=]/u.test(text[nameEnd] ?? "")) {
      nameEnd += 1;
    }
    if (nameEnd === index) {
      // A stray `/`, quote or `=` carries no attribute.
      index += 1;
      continue;
    }
    const name = text.slice(index, nameEnd).toLowerCase();
    index = nameEnd;
    while (isSpace(text[index])) {
      index += 1;
    }
    if (text[index] !== "=") {
      attributes.push({ expression: false, name, value: null });
      continue;
    }
    index += 1;
    while (isSpace(text[index])) {
      index += 1;
    }
    const quote = text[index];
    if (quote === '"' || quote === "'" || quote === "`") {
      const close = text.indexOf(quote, index + 1);
      if (close === -1) {
        return null;
      }
      attributes.push({
        expression: false,
        name,
        value: text.slice(index + 1, close),
      });
      index = close + 1;
    } else if (quote === "{") {
      const end = expressionEnd(text, index);
      if (end === null) {
        return null;
      }
      attributes.push({ expression: true, name, value: null });
      index = end;
    } else {
      let valueEnd = index;
      while (valueEnd < text.length && !/[\s>]/u.test(text[valueEnd] ?? "")) {
        valueEnd += 1;
      }
      attributes.push({
        expression: false,
        name,
        value: text.slice(index, valueEnd),
      });
      index = valueEnd;
    }
  }
  return null;
};

// The HTML JavaScript MIME type essences, `module`, an empty type and the
// TypeScript types Astro compiles.
const CODE_SCRIPT_TYPE =
  /^(?:|module|(?:text|application)\/(?:x-)?(?:java|ecma|type)script|text\/javascript1\.[0-5]|text\/(?:jscript|livescript))$/u;

/**
 * A script without a `type` attribute, or with a module or JavaScript type,
 * runs as code; any other literal type (JSON, JSON-LD, import maps,
 * templates) is data and is not parsed. A type computed by an expression
 * cannot be read statically, so that script is parsed as code.
 */
const isCodeScript = (attributes: readonly TagAttribute[]): boolean => {
  const type = attributes.find(({ name }) => name === "type");
  if (type === undefined || type.expression || type.value === null) {
    return true;
  }
  const essence = type.value.split(";").at(0)?.trim().toLowerCase() ?? "";
  return CODE_SCRIPT_TYPE.test(essence);
};

/**
 * The frontmatter and every code script body of an Astro component. Script
 * tags are read from the template after the frontmatter only.
 */
const astroSourceTexts = (sourcePath: string, text: string): string[] => {
  const frontmatter = /^﻿?---\r?\n([\s\S]*?)\r?\n---/u.exec(text);
  const sourceTexts = [frontmatter?.at(1) ?? ""];
  const scriptOpen = /<script(?=[\s/>])/giu;
  scriptOpen.lastIndex = frontmatter === null ? 0 : frontmatter[0].length;
  for (
    let open = scriptOpen.exec(text);
    open !== null;
    open = scriptOpen.exec(text)
  ) {
    const tag = readOpeningTag(text, scriptOpen.lastIndex);
    if (tag === null) {
      panic(
        `${sourcePath}: the <script> tag at offset ${open.index} never closes; fix the markup before rerunning`,
      );
    }
    let bodyEnd = tag.end;
    if (!tag.selfClosing) {
      const scriptClose = /<\/script\s*>/giu;
      scriptClose.lastIndex = tag.end;
      const close = scriptClose.exec(text);
      if (close === null) {
        panic(
          `${sourcePath}: the <script> element at offset ${open.index} has no </script>; fix the markup before rerunning`,
        );
      }
      bodyEnd = close.index;
      scriptOpen.lastIndex = scriptClose.lastIndex;
    } else {
      scriptOpen.lastIndex = tag.end;
    }
    if (isCodeScript(tag.attributes)) {
      sourceTexts.push(text.slice(tag.end, bodyEnd));
    }
  }
  return sourceTexts;
};

// A dynamic import or require of a string or a template without
// substitutions names a static specifier.
const staticSpecifier = (argument: Node | undefined): string | null => {
  if (argument?.type === "Literal" && typeof argument.value === "string") {
    return argument.value;
  }
  if (
    argument?.type === "TemplateLiteral" &&
    argument.expressions.length === 0
  ) {
    return argument.quasis.at(0)?.value.cooked ?? null;
  }
  return null;
};

const sourceImportSpecifiers = (sourcePath: string, text: string): string[] => {
  const sourceTexts = sourcePath.endsWith(".astro")
    ? astroSourceTexts(sourcePath, text)
    : [text];
  const importedFiles: string[] = [];
  for (const sourceText of sourceTexts) {
    const parsed = parseSource(
      sourcePath.endsWith(".astro") ? `${sourcePath}.ts` : sourcePath,
      sourceText,
    );
    pushEach(
      importedFiles,
      parsed.module.staticImports.map(
        ({ moduleRequest }) => moduleRequest.value,
      ),
    );
    for (const exported of parsed.module.staticExports) {
      for (const { moduleRequest } of exported.entries) {
        if (moduleRequest) {
          importedFiles.push(moduleRequest.value);
        }
      }
    }
    walk(parsed.program, (node) => {
      let specifier: string | null = null;
      if (node.type === "ImportExpression") {
        specifier = staticSpecifier(node.source);
      } else if (
        node.type === "CallExpression" &&
        node.callee.type === "Identifier" &&
        node.callee.name === "require"
      ) {
        specifier = staticSpecifier(node.arguments.at(0));
      }
      if (specifier !== null) {
        importedFiles.push(specifier);
      }
      if (
        node.type === "TSImportEqualsDeclaration" &&
        node.moduleReference.type === "TSExternalModuleReference"
      ) {
        importedFiles.push(node.moduleReference.expression.value);
      }
    });
  }
  return importedFiles;
};

/**
 * The app a source import reaches, and the absolute module path it names when
 * it goes through a relative path or an alias (a package specifier names an
 * entry point, not a module file).
 */
const importTarget = ({
  specifier,
  sourcePath,
  aliases,
  apps,
}: {
  specifier: string;
  sourcePath: string;
  aliases: readonly PathAlias[];
  apps: readonly Workspace[];
}): { app: Workspace; resolved: string | null } | null => {
  const packageApp = appForPackageSpecifier(specifier, apps);
  if (packageApp !== null) {
    return { app: packageApp, resolved: null };
  }
  if (specifier.startsWith(".")) {
    const relative = path.resolve(path.dirname(sourcePath), specifier);
    const relativeApp = appForPath(relative, apps);
    if (relativeApp !== null) {
      return { app: relativeApp, resolved: relative };
    }
  }
  const aliased = aliasTarget(specifier, aliases, apps);
  return aliased === null
    ? null
    : { app: aliased.app, resolved: aliased.resolved };
};

const collectAppBoundaryResult = async (
  rootDir: string,
  probe = probeCheckout(rootDir),
): Promise<AppBoundaryCollection> => {
  const api = new API({ cwd: rootDir });
  try {
    const workspaces = readWorkspaces(rootDir);
    const apps = workspaces.filter(({ directory }) =>
      directory.startsWith("apps/"),
    );
    const packages = workspaces.filter(({ directory }) =>
      directory.startsWith("packages/"),
    );
    const repositoryFiles = listRepositoryFiles(rootDir, probe);
    const edges: AppBoundaryEdge[] = [];
    const issues: AppBoundaryIssue[] = [];
    const modules = new Map<string, string>();

    for (const workspace of workspaces) {
      const workspaceFiles =
        repositoryFiles?.filter((filePath) =>
          filePath.startsWith(`${workspace.path}${path.sep}`),
        ) ?? findFiles(workspace.path);
      for (const dependencyName of readDependencyNames(
        readJson(path.join(workspace.path, "package.json")),
      )) {
        const target = appForPackageSpecifier(dependencyName, apps);
        if (target !== null && target.directory !== workspace.directory) {
          edges.push({
            kind: "manifest-dependency",
            source: `${workspace.directory}/package.json`,
            specifier: dependencyName,
            target: target.directory,
          });
        }
      }

      const aliases: PathAlias[] = [];
      for (const tsconfigPath of workspaceFiles.filter(
        (filePath) =>
          path.basename(filePath).startsWith("tsconfig") &&
          filePath.endsWith(".json"),
      )) {
        const config = await readTsconfig(tsconfigPath, api);
        const source = repoRelativePath(rootDir, tsconfigPath);
        for (const diagnostic of config.diagnostics) {
          issues.push({
            message: `invalid TypeScript configuration: ${diagnostic}`,
            path: source,
          });
        }
        pushEach(aliases, config.aliases);
        for (const entry of halfMappedEntries(config.aliases, packages)) {
          issues.push({
            message: `TypeScript paths map part of a package that declares a brand; map ${entry} to its source too`,
            path: source,
          });
        }

        for (const { pattern, targets } of config.aliases) {
          for (const targetPath of targets) {
            const target = appForPath(targetPath.replaceAll("*", ""), apps);
            if (target === null || target.directory === workspace.directory) {
              continue;
            }
            edges.push({
              kind: "tsconfig-path",
              source,
              specifier: `${pattern} -> ${repoRelativePath(path.dirname(tsconfigPath), targetPath)}`,
              target: target.directory,
            });
          }
        }

        for (const include of config.includes) {
          const target = appForPath(
            path.resolve(
              path.dirname(tsconfigPath),
              include.replaceAll("*", ""),
            ),
            apps,
          );
          if (target !== null && target.directory !== workspace.directory) {
            edges.push({
              kind: "tsconfig-include",
              source,
              specifier: include,
              target: target.directory,
            });
          }
        }
      }

      for (const sourcePath of workspaceFiles.filter((filePath) =>
        SOURCE_FILE_EXTENSIONS.has(path.extname(filePath)),
      )) {
        const source = repoRelativePath(rootDir, sourcePath);
        const text = readFileSync(sourcePath, "utf-8");
        const importedFiles = sourceImportSpecifiers(sourcePath, text);
        for (const specifier of importedFiles) {
          const imported = importTarget({
            specifier,
            sourcePath,
            aliases,
            apps,
          });
          if (
            imported !== null &&
            imported.app.directory !== workspace.directory
          ) {
            const edge: AppBoundaryEdge = {
              kind: "source-import",
              source,
              specifier,
              target: imported.app.directory,
            };
            edges.push(edge);
            if (imported.resolved !== null) {
              modules.set(
                edgeKey(edge),
                modulePath(repoRelativePath(rootDir, imported.resolved)),
              );
            }
          }
        }
      }
    }

    return {
      edges: [
        ...new Map(edges.map((edge) => [edgeKey(edge), edge])).values(),
      ].toSorted((a, b) => edgeKey(a).localeCompare(edgeKey(b))),
      issues,
      modules,
    };
  } finally {
    await api.close();
  }
};

export const collectAppBoundaryEdges = async (
  rootDir: string,
): Promise<AppBoundaryEdge[]> =>
  (await collectAppBoundaryResult(rootDir)).edges;

const parseEdgeKind = (value: unknown): AppBoundaryEdgeKind | null => {
  switch (value) {
    case "manifest-dependency":
    case "source-import":
    case "tsconfig-include":
    case "tsconfig-path":
      return value;
    default:
      return null;
  }
};

type ExceptionsReadResult = {
  exceptions: AppBoundaryEdge[];
  issues: AppBoundaryIssue[];
};

const parseExceptions = (
  value: unknown,
  issuePath: string,
): ExceptionsReadResult => {
  if (!Array.isArray(value)) {
    return {
      exceptions: [],
      issues: [
        {
          message: "app-boundary ledger must be a JSON array",
          path: issuePath,
        },
      ],
    };
  }

  const exceptions: AppBoundaryEdge[] = [];
  const issues: AppBoundaryIssue[] = [];
  const seenKeys = new Set<string>();
  for (const [index, entry] of value.entries()) {
    const kind = isRecord(entry) ? parseEdgeKind(entry["kind"]) : null;
    if (
      kind === null ||
      !isRecord(entry) ||
      Object.keys(entry).length !== LEDGER_EDGE_FIELDS.size ||
      Object.keys(entry).some((field) => !LEDGER_EDGE_FIELDS.has(field)) ||
      typeof entry["source"] !== "string" ||
      typeof entry["specifier"] !== "string" ||
      typeof entry["target"] !== "string"
    ) {
      issues.push({
        message:
          "app-boundary exception must define a valid kind, source, specifier, and target",
        path: `${issuePath}:${index + 1}`,
      });
      continue;
    }
    const exception = {
      kind,
      source: entry["source"],
      specifier: entry["specifier"],
      target: entry["target"],
    };
    const key = edgeKey(exception);
    if (seenKeys.has(key)) {
      issues.push({
        message: "app-boundary exception must not be duplicated",
        path: `${issuePath}:${index + 1}`,
      });
      continue;
    }
    seenKeys.add(key);
    exceptions.push(exception);
  }
  return { exceptions, issues };
};

const readExceptions = (rootDir: string): ExceptionsReadResult => {
  const ledgerPath = path.resolve(rootDir, APP_BOUNDARY_LEDGER_PATH);
  if (!existsSync(ledgerPath)) {
    return { exceptions: [], issues: [] };
  }

  let value: unknown;
  try {
    value = JSON.parse(readFileSync(ledgerPath, "utf-8"));
  } catch {
    return {
      exceptions: [],
      issues: [
        {
          message: "app-boundary ledger must contain valid JSON",
          path: APP_BOUNDARY_LEDGER_PATH,
        },
      ],
    };
  }
  return parseExceptions(value, APP_BOUNDARY_LEDGER_PATH);
};

/** One Git invocation: its output, its failure, or no Git binary at all. */
type GitRun =
  | { readonly kind: "ok"; readonly stdout: string }
  | {
      readonly kind: "failed";
      readonly exitCode: number | null;
      readonly stderr: string;
    }
  | { readonly kind: "missing-binary" };

export type GitRunner = (
  rootDir: string,
  arguments_: readonly string[],
) => GitRun;

export type AppBoundaryOptions = {
  /** Variables that mark a CI or pull-request run; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly git?: GitRunner;
};

const runGit: GitRunner = (rootDir, arguments_) => {
  const result = spawnSync("git", arguments_, {
    maxBuffer: 2 ** 30,
    cwd: rootDir,
    encoding: "utf-8",
    // Untranslated diagnostics, so a failure can be told apart by its stderr.
    env: { ...process.env, LC_ALL: "C" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error !== undefined) {
    return "code" in result.error && result.error.code === "ENOENT"
      ? { kind: "missing-binary" }
      : { kind: "failed", exitCode: null, stderr: result.error.message };
  }
  return result.status === 0
    ? { kind: "ok", stdout: result.stdout.trim() }
    : { kind: "failed", exitCode: result.status, stderr: result.stderr };
};

const probeCheckout = (rootDir: string, git = runGit) =>
  git(rootDir, ["rev-parse", "--is-inside-work-tree"]);

const CI_MARKERS = ["CI", "GITHUB_ACTIONS", "GITHUB_BASE_REF"] as const;

const isCiContext = (env: Readonly<Record<string, string | undefined>>) =>
  CI_MARKERS.some((name) => {
    const value = env[name];
    return value !== undefined && value !== "" && value !== "false";
  });

type BaselineReadResult = ExceptionsReadResult & {
  /** Tracked files Git reports moved between the merge base and the tree. */
  renames: readonly FileRename[];
};

const baselineIssue = (message: string): BaselineReadResult => ({
  exceptions: [],
  issues: [{ message, path: APP_BOUNDARY_LEDGER_PATH }],
  renames: [],
});

/** `rev-parse --verify --quiet` exits 1 without output for a ref that does not exist. */
const isAbsentRef = (run: GitRun): boolean =>
  run.kind === "failed" && run.exitCode === 1 && run.stderr.trim() === "";

/**
 * The ledger at the merge base with the main branch, or null when there is no
 * baseline to compare against. A CI or pull-request run always has a
 * checkout, so there every Git failure is an issue. A local run without Git
 * history (a source archive, or a machine without Git) has no baseline; the
 * ledger's absolute rules still apply through the filesystem scan.
 */
const readBaselineExceptions = (
  rootDir: string,
  { env = process.env, git = runGit }: AppBoundaryOptions,
  probe: GitRun,
): BaselineReadResult | null => {
  const ci = isCiContext(env);
  const withoutHistory =
    probe.kind === "missing-binary" ||
    (probe.kind === "failed" &&
      probe.stderr.includes("not a git repository")) ||
    (probe.kind === "ok" && probe.stdout !== "true");
  if (withoutHistory) {
    return ci
      ? baselineIssue(
          "app-boundary ledger baseline requires a Git checkout in CI",
        )
      : null;
  }
  if (probe.kind !== "ok") {
    return baselineIssue(
      "app-boundary ledger baseline could not be read from Git",
    );
  }

  // Actions defines GITHUB_BASE_REF as an empty string outside pull
  // requests; only a non-empty value names a pull request's base.
  const configuredBase = env["GITHUB_BASE_REF"] || undefined;
  const baseCandidates = [
    configuredBase === undefined ? null : `origin/${configuredBase}`,
    "origin/main",
    "main",
  ].filter((candidate): candidate is string => candidate !== null);
  let baseRevision: string | undefined;
  for (const candidate of baseCandidates) {
    const resolved = git(rootDir, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${candidate}^{commit}`,
    ]);
    if (resolved.kind === "ok") {
      baseRevision = resolved.stdout;
      break;
    }
    if (!isAbsentRef(resolved)) {
      return baselineIssue(
        "app-boundary ledger baseline branch could not be resolved",
      );
    }
  }
  if (baseRevision === undefined) {
    // Outside CI, a checkout without a main ref (single-commit deploy clones,
    // tag checkouts) has no baseline to ratchet against.
    return ci
      ? baselineIssue("app-boundary ledger baseline branch is unavailable")
      : null;
  }

  const mergeBase = git(rootDir, ["merge-base", "HEAD", baseRevision]);
  if (mergeBase.kind !== "ok") {
    return baselineIssue("app-boundary ledger merge base is unavailable");
  }

  // A tree that reads successfully and lists no ledger is the first rollout:
  // it establishes the reviewed debt baseline for every later branch.
  const listed = git(rootDir, [
    "ls-tree",
    "--full-tree",
    mergeBase.stdout,
    "--",
    APP_BOUNDARY_LEDGER_PATH,
  ]);
  if (listed.kind !== "ok") {
    return baselineIssue("base app-boundary ledger could not be read");
  }
  if (listed.stdout === "") {
    return null;
  }

  const baselineText = git(rootDir, [
    "show",
    `${mergeBase.stdout}:${APP_BOUNDARY_LEDGER_PATH}`,
  ]);
  if (baselineText.kind !== "ok") {
    return baselineIssue("base app-boundary ledger could not be read");
  }

  let baselineValue: unknown;
  try {
    baselineValue = JSON.parse(baselineText.stdout);
  } catch {
    return baselineIssue("base app-boundary ledger must contain valid JSON");
  }
  // A module moved since the base keeps its exception under the specifier
  // that names its new path; Git's own rename detection says which moved.
  const diff = git(rootDir, gitRenameArguments(mergeBase.stdout));
  if (diff.kind !== "ok") {
    return baselineIssue("moved files since the merge base could not be read");
  }
  return {
    ...parseExceptions(baselineValue, APP_BOUNDARY_LEDGER_PATH),
    renames: parseGitRenames(diff.stdout),
  };
};

const violationMessage = (edge: AppBoundaryEdge): string => {
  switch (edge.kind) {
    case "manifest-dependency":
      return `app workspace dependency ${edge.specifier} targets ${edge.target}; shared code belongs in packages/*`;
    case "source-import":
      return `source import ${edge.specifier} targets ${edge.target}; import shared code from packages/*`;
    case "tsconfig-include":
      return `TypeScript include ${edge.specifier} targets ${edge.target}`;
    case "tsconfig-path":
      return `TypeScript path mapping ${edge.specifier} targets ${edge.target}`;
    default:
      edge.kind satisfies never;
      return panic(`Unhandled kind: ${String(edge.kind)}`);
  }
};

/**
 * The baseline exception a new one carries over when the module it imports
 * moved: same kind (a source import), source and target, the old specifier
 * named the file Git reports renamed, and the new specifier resolves to the
 * renamed file. Null when no move explains the new exception.
 */
const movedFrom = (
  edge: AppBoundaryEdge,
  baseline: BaselineReadResult,
  modules: ReadonlyMap<string, string>,
): AppBoundaryEdge | null => {
  const resolved = modules.get(edgeKey(edge));
  if (edge.kind !== "source-import" || resolved === undefined) {
    return null;
  }
  for (const rename of baseline.renames) {
    if (modulePath(rename.to) !== resolved) {
      continue;
    }
    const carried = baseline.exceptions.find(
      (old) =>
        old.kind === edge.kind &&
        old.source === edge.source &&
        old.target === edge.target &&
        movedSpecifier(old.specifier, rename) === edge.specifier,
    );
    if (carried !== undefined) {
      return carried;
    }
  }
  return null;
};

/**
 * This ledger may only shrink; a moved module's exception moves with it. The legal atlas/API exceptions disappear when ingestion owns a package-level data-access
 * boundary. The playground/web locale exception disappears when locale assets
 * have a shared package or generated owner.
 */
export const validateWorkspaceAppBoundaries = async (
  rootDir: string,
  options: AppBoundaryOptions = {},
): Promise<AppBoundaryIssue[]> => {
  const probe = probeCheckout(rootDir, options.git);
  const {
    edges: observed,
    issues: collectionIssues,
    modules,
  } = await collectAppBoundaryResult(rootDir, probe);
  const { exceptions, issues: exceptionIssues } = readExceptions(rootDir);
  const baseline = readBaselineExceptions(rootDir, options, probe);
  const issues = [
    ...collectionIssues,
    ...exceptionIssues,
    ...(baseline?.issues ?? []),
  ];
  const observedKeys = new Set(observed.map(edgeKey));
  const exceptionKeys = new Set(exceptions.map(edgeKey));
  const baselineKeys = new Set(baseline?.exceptions.map(edgeKey));

  if (baseline?.issues.length === 0) {
    for (const edge of exceptions) {
      if (baselineKeys.has(edgeKey(edge))) {
        continue;
      }
      const moved = movedFrom(edge, baseline, modules);
      const where = `${APP_BOUNDARY_LEDGER_PATH}:${edge.source} -> ${edge.specifier}`;
      if (moved === null) {
        issues.push({
          message:
            "new app-boundary exceptions are forbidden; the ledger may only shrink",
          path: where,
        });
      } else if (
        exceptionKeys.has(edgeKey(moved)) ||
        observedKeys.has(edgeKey(moved))
      ) {
        issues.push({
          message: `a moved module's exception replaces its old one; ${moved.specifier} is still listed or imported`,
          path: where,
        });
      }
    }
  }

  for (const edge of observed) {
    if (!exceptionKeys.has(edgeKey(edge))) {
      issues.push({ message: violationMessage(edge), path: edge.source });
    }
  }
  for (const edge of exceptions) {
    if (!observedKeys.has(edgeKey(edge))) {
      issues.push({
        message:
          "stale app-boundary exception; remove it now that the dependency no longer exists",
        path: `${APP_BOUNDARY_LEDGER_PATH}:${edge.source} -> ${edge.specifier}`,
      });
    }
  }
  return issues;
};

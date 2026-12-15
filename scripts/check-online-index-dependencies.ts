import { panic } from "better-result";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as ts from "tsrs/ast";
import type { Symbol as CompilerSymbol } from "tsrs/async";

import type { OnlineStepIntroduction } from "../apps/api/src/db/online-migration-connection";
import { ONLINE_LIFECYCLE } from "../apps/api/src/db/online-migration-entry";
import { ONLINE_MIGRATION_ENTRIES } from "../apps/api/src/db/online-migration-registry";
import {
  ONLINE_UNIQUE_INDEX_NAMES,
  ONLINE_UNIQUE_INDEX_VALIDATION_DEFINITIONS,
  onlineIndexColumnTarget,
} from "../apps/api/src/db/online-unique-indexes";
import { parseSource } from "../packages/scripts/src/syntax-tree";
import {
  bindSource,
  openIsolatedSources,
  type SourceBindings,
} from "../packages/scripts/src/typescript-program";
import { guardEnforcesLine } from "./guard-rollouts";

const ROOT = path.resolve(import.meta.dir, "..");

/** The rollout the pending-index rule enforces changed lines under first. */
const PENDING_DEPENDENCY_GUARD = "online-index-pending-dependency";
export const PENDING_INDEX_DEPENDENCY_REASON =
  "depends on a pending online index; finalize its entry first";
const OWNER = "apps/api/src/db/online-unique-indexes.ts";

type UniqueIndex = {
  name: string;
  definitionBody: string;
  introducedBy: OnlineStepIntroduction;
  tableName: string;
};
type OnlineIndexDependency = {
  file: string;
  line: number;
  name: string;
  reason: string;
};
type CheckSourceOptions = {
  file: string;
  source: string;
  indexes: readonly UniqueIndex[];
  newestMigration: string;
  /**
   * Indexes whose online entry is still pending: built by the post-rollout
   * drain, so a release may run before they exist.
   */
  pendingIndexes?: ReadonlySet<string>;
  /**
   * The file runs only inside pending online steps of a phase after the
   * indexes phase (`pendingStepModules`), which builds every pending and
   * newest index first, so it may depend on them.
   */
  pendingStepModule?: boolean;
};
const snakeCase = (name: string) =>
  name.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);
const canonical = (columns: readonly string[]) =>
  columns
    .map((column) => column.replaceAll('"', "").trim())
    .toSorted()
    .join(",");

/** The value imports that can bring an index builder into scope. */
const builderImports = (ast: ts.SourceFile) =>
  ast.statements.flatMap((statement) => {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.importClause === undefined ||
      statement.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword
    ) {
      return [];
    }
    const specifier = statement.moduleSpecifier.text;
    const pgCore = specifier === "drizzle-orm/pg-core";
    const resolved = specifier.startsWith(".")
      ? path.resolve(path.dirname(ast.fileName), specifier)
      : specifier;
    const common =
      specifier === "@/api/db/schema/common" ||
      resolved.replace(/\.ts$/u, "") ===
        path.resolve(ROOT, "apps/api/src/db/schema/common");
    if (!pgCore && !common) {
      return [];
    }
    const bindings = statement.importClause.namedBindings;
    return bindings === undefined ? [] : [{ pgCore, common, bindings }];
  });

const indexDeclarationResolver = (
  ast: ts.SourceFile,
  symbolAt: (node: ts.Node) => CompilerSymbol | undefined,
) => {
  const namespaces = new Set<CompilerSymbol>();
  const builders = new Set<CompilerSymbol>();
  const isBuilder = (name: string) =>
    name === "uniqueIndex" || name === "unique";
  for (const { pgCore, common, bindings } of builderImports(ast)) {
    if (ts.isNamespaceImport(bindings)) {
      const symbol = symbolAt(bindings.name);
      if (pgCore && symbol !== undefined) {
        namespaces.add(symbol);
      }
      continue;
    }
    for (const binding of bindings.elements) {
      const name = binding.propertyName?.text ?? binding.name.text;
      const symbol = symbolAt(binding.name);
      if (binding.isTypeOnly || symbol === undefined) {
        continue;
      }
      if (pgCore && isBuilder(name)) {
        builders.add(symbol);
      }
      if (common && name === "p") {
        namespaces.add(symbol);
      }
    }
  }
  const isIndexDeclaration = (node: ts.Node) => {
    if (namespaces.size === 0 && builders.size === 0) {
      return false;
    }
    const parent = node.parent;
    if (!ts.isCallExpression(parent) || parent.arguments.at(0) !== node) {
      return false;
    }
    const callee = parent.expression;
    if (ts.isIdentifier(callee)) {
      const symbol = symbolAt(callee);
      return symbol !== undefined && builders.has(symbol);
    }
    if (
      !ts.isPropertyAccessExpression(callee) ||
      !isBuilder(callee.name.text) ||
      !ts.isIdentifier(callee.expression)
    ) {
      return false;
    }
    const symbol = symbolAt(callee.expression);
    return symbol !== undefined && namespaces.has(symbol);
  };
  return { isIndexDeclaration, symbolAt };
};

type DeclaredIndexBindingsOptions = {
  ast: ts.SourceFile;
  byName: ReadonlyMap<string, UniqueIndex>;
} & ReturnType<typeof indexDeclarationResolver>;

const declaredIndexBindings = ({
  ast,
  byName,
  symbolAt,
  isIndexDeclaration,
}: DeclaredIndexBindingsOptions) => {
  const declarationBindings = new Map<
    CompilerSymbol,
    { declaration: ts.VariableDeclaration; index: UniqueIndex }
  >();
  // A schema can name its builder through an exported module-level constant.
  // The initializer declares the name; later runtime references still consume it.
  for (const statement of ast.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      statement.declarationList.getFirstToken(ast)?.kind !==
        ts.SyntaxKind.ConstKeyword
    ) {
      continue;
    }
    for (const declaration of statement.declarationList.declarations) {
      if (
        !ts.isIdentifier(declaration.name) ||
        declaration.initializer === undefined ||
        !ts.isStringLiteralLikeNode(declaration.initializer)
      ) {
        continue;
      }
      const index = byName.get(declaration.initializer.text);
      if (index === undefined) {
        continue;
      }
      const symbol = symbolAt(declaration.name);
      if (symbol !== undefined) {
        declarationBindings.set(symbol, { declaration, index });
      }
    }
  }
  const builderBindings = new Set<CompilerSymbol>();
  const findBuilderBindings = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && isIndexDeclaration(node)) {
      const symbol = symbolAt(node);
      if (symbol !== undefined && declarationBindings.has(symbol)) {
        builderBindings.add(symbol);
      }
    }
    node.forEachChild(findBuilderBindings);
  };
  findBuilderBindings(ast);
  return { declarationBindings, builderBindings };
};

const skipsCheck = (file: string) =>
  file === OWNER ||
  file.endsWith("/online-migrations.ts") ||
  file.endsWith("/migration-history.ts") ||
  /\.(?:test|spec|d)\.ts$/u.test(file);

type CheckParsedSourceOptions = Omit<CheckSourceOptions, "source"> & {
  ast: ts.SourceFile;
  bindings: SourceBindings | undefined;
};

const checkParsedSource = ({
  file,
  ast,
  bindings,
  indexes,
  newestMigration,
  pendingIndexes = new Set<string>(),
  pendingStepModule = false,
}: CheckParsedSourceOptions): OnlineIndexDependency[] => {
  const { isIndexDeclaration, symbolAt } = indexDeclarationResolver(
    ast,
    bindings?.symbolAt ?? (() => undefined),
  );
  const findings: OnlineIndexDependency[] = [];
  const aliases = new Map<string, string>();
  const byName = new Map(indexes.map((index) => [index.name, index]));
  const { declarationBindings, builderBindings } = declaredIndexBindings({
    ast,
    byName,
    symbolAt,
    isIndexDeclaration,
  });
  const exportedNames = new Map(
    Object.entries(ONLINE_UNIQUE_INDEX_NAMES).map(([key, value]) => [
      key,
      value,
    ]),
  );
  const add = (node: ts.Node, index: UniqueIndex, reason: string) => {
    const line = ast.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    if (
      !findings.some(
        (finding) =>
          finding.line === line &&
          finding.name === index.name &&
          finding.reason === reason,
      )
    ) {
      findings.push({ file, line, name: index.name, reason });
    }
  };
  const matchColumns = (
    node: ts.Node,
    columns: string[],
    table: string | undefined,
  ) => {
    for (const index of indexes) {
      const target = onlineIndexColumnTarget(index.definitionBody);
      if (
        (table === undefined || index.tableName === table) &&
        canonical(target.split(",")) === canonical(columns)
      ) {
        add(
          node,
          index,
          "raw conflict target; use onlineUniqueIndexTarget with the exported index name",
        );
      }
    }
  };
  const checkSqlNode = (node: ts.Node): void => {
    if (
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateExpression(node) ||
      ts.isStringLiteral(node)
    ) {
      const text = ts.isStringLiteralLikeNode(node)
        ? node.text
        : node.getText(ast);
      for (const match of text.matchAll(/ON\s+CONFLICT\s*(?=\()/giu)) {
        const before = text.slice(0, match.index);
        const table = [
          ...before.matchAll(
            /INSERT\s+INTO\s+(?:public\.)?["`]?([a-z_][a-z_0-9]*)/giu,
          ),
        ]
          .at(-1)
          ?.at(1);
        const target = onlineIndexColumnTarget(
          ` USING btree ${text.slice(match.index + match[0].length)}`,
        );
        matchColumns(node, target.split(","), table);
      }
    }
  };
  const isBuilderNameInitializer = (node: ts.Node) => {
    if (
      !ts.isVariableDeclaration(node.parent) ||
      node.parent.initializer !== node ||
      !ts.isIdentifier(node.parent.name)
    ) {
      return false;
    }
    const symbol = symbolAt(node.parent.name);
    return symbol !== undefined && builderBindings.has(symbol);
  };
  const checkIdentifier = (node: ts.Identifier): void => {
    if (ts.isImportSpecifier(node.parent)) {
      return;
    }
    const symbol = declarationBindings.size === 0 ? undefined : symbolAt(node);
    const binding =
      symbol === undefined ? undefined : declarationBindings.get(symbol);
    if (
      binding !== undefined &&
      symbol !== undefined &&
      builderBindings.has(symbol) &&
      binding.declaration.name !== node &&
      !isIndexDeclaration(node)
    ) {
      add(
        node,
        binding.index,
        "raw index name; use the exported index constant",
      );
    }
    const name = exportedNames.get(aliases.get(node.text) ?? node.text);
    const index = name === undefined ? undefined : byName.get(name);
    if (pendingStepModule) {
      return;
    }
    if (index?.introducedBy === newestMigration) {
      add(node, index, `depends on newest migration ${newestMigration}`);
    }
    if (index !== undefined && pendingIndexes.has(index.name)) {
      add(node, index, PENDING_INDEX_DEPENDENCY_REASON);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node)) {
      aliases.set(node.name.text, node.propertyName?.text ?? node.name.text);
    }
    if (ts.isStringLiteralLikeNode(node)) {
      const index = byName.get(node.text);
      const initializer = isBuilderNameInitializer(node);
      if (index !== undefined && !isIndexDeclaration(node) && !initializer) {
        add(node, index, "raw index name; use the exported index constant");
      }
    }
    checkSqlNode(node);
    if (ts.isIdentifier(node)) {
      checkIdentifier(node);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      /^onConflictDo(?:Update|Nothing)$/u.test(node.expression.name.text)
    ) {
      const options = node.arguments.at(0);
      if (options !== undefined && ts.isObjectLiteralExpression(options)) {
        for (const property of options.properties) {
          if (
            !ts.isPropertyAssignment(property) ||
            property.name.getText(ast) !== "target"
          ) {
            continue;
          }
          const target = property.initializer;
          const columns = ts.isArrayLiteralExpression(target)
            ? [...target.elements]
            : [target];
          if (columns.every(ts.isPropertyAccessExpression)) {
            const owner = columns.at(0)?.expression;
            const table =
              owner !== undefined && ts.isIdentifier(owner)
                ? snakeCase(aliases.get(owner.text) ?? owner.text)
                : undefined;
            matchColumns(
              property,
              columns.map((column) => snakeCase(column.name.text)),
              table,
            );
          }
        }
      }
    }
    node.forEachChild(visit);
  };
  visit(ast);
  return findings;
};

/** Each source's findings; one program parses and binds the whole batch. */
export const checkOnlineIndexDependencySources = async (
  checks: readonly CheckSourceOptions[],
): Promise<OnlineIndexDependency[][]> => {
  const absolute = (file: string) => path.resolve(ROOT, file);
  const sources = new Map<string, string>();
  for (const { file, source } of checks) {
    if (skipsCheck(file)) {
      continue;
    }
    if ((sources.get(absolute(file)) ?? source) !== source) {
      panic(`Two different sources for ${file}`);
    }
    sources.set(absolute(file), source);
  }
  if (sources.size === 0) {
    return checks.map(() => []);
  }
  const program = await openIsolatedSources({ sources });
  try {
    const findings: OnlineIndexDependency[][] = [];
    for (const check of checks) {
      if (skipsCheck(check.file)) {
        findings.push([]);
        continue;
      }
      const { source: ast, checker } = await program.open(absolute(check.file));
      // Without a builder import nothing declares an index, so no binding
      // can change a finding.
      const bindings =
        builderImports(ast).length > 0
          ? await bindSource(checker, ast)
          : undefined;
      findings.push(checkParsedSource({ ...check, ast, bindings }));
    }
    return findings;
  } finally {
    await program.close();
  }
};

export const checkOnlineIndexDependencySource = async (
  check: CheckSourceOptions,
): Promise<OnlineIndexDependency[]> =>
  (await checkOnlineIndexDependencySources([check])).at(0) ?? [];

const isTestFile = (file: string) => /\.(?:test|spec)\.tsx?$/u.test(file);

/**
 * The modules only pending online steps of a phase after the indexes phase
 * run: those steps' entry modules, and every module whose importers outside
 * tests are all such modules. The phase and its drain build every index
 * before any later phase, so these may depend on a pending index.
 *
 * The import graph covers one tree, so it fails closed for importers it
 * cannot see: a module qualifies only when every repository file outside
 * tests that names it (another package, a script, a computed path's literal
 * part) is already a pending step module.
 */
export const pendingStepModules = ({
  imports,
  pendingStepEntries,
  namedBy,
}: {
  /** Each module's imports, resolved to repository paths. */
  imports: ReadonlyMap<string, readonly string[]>;
  pendingStepEntries: ReadonlySet<string>;
  /** Every repository file, tests included, whose text names `module`. */
  namedBy: (module: string) => readonly string[];
}): ReadonlySet<string> => {
  const importers = new Map<string, string[]>();
  for (const [file, targets] of imports) {
    if (isTestFile(file)) {
      continue;
    }
    for (const target of targets) {
      importers.set(target, [...(importers.get(target) ?? []), file]);
    }
  }
  const modules = new Set(pendingStepEntries);
  const grow = (): void => {
    const added = [...importers].filter(
      ([file, from]) =>
        !modules.has(file) &&
        from.every((importer) => modules.has(importer)) &&
        namedBy(file).every(
          (other) => other === file || isTestFile(other) || modules.has(other),
        ),
    );
    for (const [file] of added) {
      modules.add(file);
    }
    if (added.length > 0) {
      grow();
    }
  };
  grow();
  return modules;
};

/** The name an import of `module` spells: its file stem, or its folder's. */
export const moduleImportName = (module: string): string => {
  const stem = path.posix.basename(module).replace(/\.tsx?$/u, "");
  return stem === "index"
    ? path.posix.basename(path.posix.dirname(module))
    : stem;
};

/**
 * For each name, the script and source files anywhere in the repository,
 * tracked or not, whose text contains it: one search for every name.
 */
const repositoryFilesNaming = (
  names: readonly string[],
): ReadonlyMap<string, readonly string[]> => {
  const naming = new Map<string, string[]>();
  if (names.length === 0) {
    return naming;
  }
  const listed = Bun.spawnSync(
    [
      "git",
      // The parser expects `path\0match`; user config must not add fields.
      "-c",
      "grep.lineNumber=false",
      "-c",
      "grep.column=false",
      "grep",
      "--no-color",
      "--no-recurse-submodules",
      "-z",
      "--only-matching",
      "--untracked",
      "--fixed-strings",
      ...names.flatMap((name) => ["-e", name]),
      "--",
      "*.ts",
      "*.tsx",
      "*.mts",
      "*.cts",
      "*.js",
      "*.jsx",
      "*.mjs",
      "*.cjs",
    ],
    { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
  );
  // git grep exits 1 when nothing matches; anything else is unreadable.
  if (listed.exitCode !== 0 && listed.exitCode !== 1) {
    return panic(`git grep failed: ${listed.stderr.toString()}`);
  }
  // Each match is `path NUL match` on its own line.
  for (const line of listed.stdout.toString().split("\n")) {
    const separator = line.indexOf("\0");
    if (separator === -1) {
      continue;
    }
    const file = line.slice(0, separator);
    const name = line.slice(separator + 1);
    const files = naming.get(name) ?? [];
    if (!files.includes(file)) {
      naming.set(name, [...files, file]);
    }
  }
  return naming;
};

/**
 * A literal module specifier without escapes or substitutions: a quoted
 * string or a no-substitution template. Any other `import()` argument names
 * no module statically.
 */
const LITERAL_SPECIFIER =
  /^(?:"(?<double>[^"\\\n]*)"|'(?<single>[^'\\\n]*)'|`(?<template>(?:[^`\\$]|\$(?!\{))*)`)$/u;

/**
 * A module's import, re-export and literal `import()` specifiers in source
 * order. oxc records one export entry per re-exported binding, so
 * `export { a, b } from` repeats its specifier; one is kept per source
 * position.
 */
const moduleSpecifiers = (file: string, source: string): string[] => {
  const { module } = parseSource(file, source);
  const specifiers = new Map<number, string>();
  for (const { moduleRequest } of module.staticImports) {
    specifiers.set(moduleRequest.start, moduleRequest.value);
  }
  for (const { entries } of module.staticExports) {
    for (const { moduleRequest } of entries) {
      if (moduleRequest !== null) {
        specifiers.set(moduleRequest.start, moduleRequest.value);
      }
    }
  }
  for (const { moduleRequest } of module.dynamicImports) {
    const groups = LITERAL_SPECIFIER.exec(
      source.slice(moduleRequest.start, moduleRequest.end),
    )?.groups;
    const text =
      groups?.["double"] ?? groups?.["single"] ?? groups?.["template"];
    if (text !== undefined) {
      specifiers.set(moduleRequest.start, text);
    }
  }
  return [...specifiers]
    .toSorted(([left], [right]) => left - right)
    .map(([, specifier]) => specifier);
};

/** A module's relative and `@/api/` imports, resolved among `files`. */
export const resolveModuleImports = (
  file: string,
  source: string,
  files: ReadonlySet<string>,
): string[] =>
  moduleSpecifiers(file, source).flatMap((fileName) => {
    const alias = "@/api/";
    if (!fileName.startsWith(".") && !fileName.startsWith(alias)) {
      return [];
    }
    const base = fileName.startsWith(alias)
      ? `apps/api/src/${fileName.slice(alias.length)}`
      : path.posix.join(path.posix.dirname(file), fileName);
    return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]
      .filter((candidate) => files.has(candidate))
      .slice(0, 1);
  });

const sourceFiles = (directory: string): string[] =>
  readdirSync(path.resolve(ROOT, directory), { withFileTypes: true }).flatMap(
    (entry) => {
      const file = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        return sourceFiles(file);
      }
      return /\.tsx?$/u.test(file) ? [file] : [];
    },
  );

/** The API sources, their imports and the pending step modules among them. */
export const readPendingStepGraph = () => {
  const sources = new Map(
    sourceFiles("apps/api/src").map((file) => [
      file,
      readFileSync(path.resolve(ROOT, file), "utf-8"),
    ]),
  );
  const files = new Set(sources.keys());
  const imports = new Map(
    [...sources].map(([file, source]) => [
      file,
      resolveModuleImports(file, source, files),
    ]),
  );
  const pendingStepEntries = new Set(
    ONLINE_MIGRATION_ENTRIES.filter(
      (entry) =>
        entry.lifecycle === ONLINE_LIFECYCLE.pending &&
        entry.type !== "indexes",
    ).map(({ id }) => `apps/api/src/db/online-migration-entries/${id}.ts`),
  );
  // What the graph alone admits bounds the modules, so their names are all
  // the search needs.
  const bound = pendingStepModules({
    imports,
    pendingStepEntries,
    namedBy: () => [],
  });
  const naming = repositoryFilesNaming(
    [...bound]
      .filter((module) => !pendingStepEntries.has(module))
      .map(moduleImportName),
  );
  const stepModules = pendingStepModules({
    imports,
    pendingStepEntries,
    namedBy: (module) => naming.get(moduleImportName(module)) ?? [],
  });
  return { sources, imports, stepModules };
};

if (import.meta.main) {
  const newestMigration = readdirSync(path.resolve(ROOT, "apps/api/drizzle"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted()
    .at(-1);
  if (newestMigration === undefined) {
    panic("No migration folders found");
  }
  const registered = new Set(
    ONLINE_UNIQUE_INDEX_VALIDATION_DEFINITIONS.map(({ name }) => name),
  );
  const exported = new Set(Object.values(ONLINE_UNIQUE_INDEX_NAMES));
  if (
    registered.size !== exported.size ||
    [...registered].some(
      (name) => ![...exported].some((exportedName) => exportedName === name),
    )
  ) {
    panic("Online unique index exports do not match the registry");
  }
  const pendingIndexes = new Set(
    ONLINE_MIGRATION_ENTRIES.flatMap((entry) =>
      entry.type === "indexes" && entry.lifecycle === ONLINE_LIFECYCLE.pending
        ? entry.values.map(({ name }) => name)
        : [],
    ),
  );
  const { sources, stepModules } = readPendingStepGraph();
  const findings = (
    await checkOnlineIndexDependencySources(
      [...sources].map(([file, source]) => ({
        file,
        source,
        indexes: ONLINE_UNIQUE_INDEX_VALIDATION_DEFINITIONS,
        newestMigration,
        pendingIndexes,
        pendingStepModule: stepModules.has(file),
      })),
    )
  )
    .flat()
    // The pending-index rule enforces changed lines only during its rollout.
    .filter(
      ({ file, line, reason }) =>
        reason !== PENDING_INDEX_DEPENDENCY_REASON ||
        guardEnforcesLine({ guard: PENDING_DEPENDENCY_GUARD, file, line }),
    );
  for (const finding of findings) {
    console.error(
      `${finding.file}:${finding.line}: ${finding.name}: ${finding.reason}`,
    );
  }
  process.exitCode = findings.length > 0 ? 1 : 0;
}

#!/usr/bin/env bun

import { panic, Result, TaggedError } from "better-result";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as ts from "tsrs/ast";
import * as factory from "tsrs/ast/factory";
import {
  API,
  type Checker,
  type Diagnostic,
  EmitFlags,
  formatDiagnostics as formatTsDiagnostics,
  formatDiagnosticsWithColorAndContext,
  JsxEmit,
  ModuleKind,
  ModuleResolutionKind,
  type Program,
  type RawCompilerOptions,
  ScriptTarget,
  SignatureKind,
  type Symbol as CompilerSymbol,
  SymbolFlags,
  type Type,
  TypeFlags,
} from "tsrs/async";

import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";
import { repoRelativePath } from "@stll/portable-path";

import { parseChangesetEntry, parseChangesetReleases } from "./changeset-entry";
import { assertOfflineCheckPreload } from "./offline-check-startup";
import { createCallArityComparison } from "./package-api-arity";
import {
  genericTypeProbe,
  hasTypeScriptFlag,
  isGenericTypeDeclaration,
  isGenericTypeProbeName,
  normalizeCompatibilityDeclarations,
  omittedTypeArgumentCounts,
  withGenericTypeProbes,
} from "./package-api-compatibility";
import { hasRuntimeExport } from "./package-api-export-space";
import {
  createSignatureInputComparison,
  type OpenedDeclarationProgram,
} from "./package-api-signature-comparison";
import { ALL_PACKAGE_ORDER } from "./publish-packages";

// This module is the check under the offline network preload: it spawns
// nothing and never formats. Writing reports lives in package-api-report-write.ts.
// Package listings discover manifests. Only changed changesets supply Markdown.
export const CI_MARKDOWN_READER_INPUTS_READDIR_PACKAGE_API_REPORT = [];
export const CI_MARKDOWN_READER_INPUTS_PACKAGE_API_REPORT = [".changeset/*.md"];

export const REPORT_FILE = "api-report.json";
const REGENERATE = "bun run update:package-api";
export const ROOT = path.resolve(import.meta.dirname, "..");

export class PackageApiError extends TaggedError("PackageApiError")<{
  message: string;
}> {}

const fail = (message: string): never => {
  throw new PackageApiError({ message });
};

type ExportedName = {
  name: string;
  kind: string;
  space: "type" | "value" | "type+value";
};
type ApiEntrypoint =
  | { type: "module"; file: string; exports: ExportedName[] }
  | { type: "asset"; target: string; files: string[] };
export type ApiReport = {
  package: string;
  entrypoints: Record<string, ApiEntrypoint>;
  declarations: Record<string, string>;
};

const declarationPath = (file: string): string => {
  if (/\.d\.[cm]?ts$/u.test(file)) {
    return file;
  }
  return file
    .replace(/\.mts$/u, ".d.mts")
    .replace(/\.cts$/u, ".d.cts")
    .replace(/\.tsx?$/u, ".d.ts");
};

const compilerOptions: RawCompilerOptions = {
  target: ScriptTarget.ESNext,
  module: ModuleKind.ESNext,
  moduleResolution: ModuleResolutionKind.Bundler,
  jsx: JsxEmit.ReactJSX,
  strict: true,
  skipLibCheck: true,
  resolveJsonModule: true,
  preserveSymlinks: true,
  declaration: true,
  emitDeclarationOnly: true,
  removeComments: true,
  noEmitOnError: false,
  types: ["bun-types"],
};

const INSTALLED_PATH = `${path.sep}node_modules${path.sep}`;

const hasSymbolFlag = (symbol: CompilerSymbol, flag: SymbolFlags): boolean =>
  hasTypeScriptFlag(symbol.flags, flag);

const symbolKind = (symbol: CompilerSymbol): string => {
  const kinds = [
    [SymbolFlags.Function, "function"],
    [SymbolFlags.Class, "class"],
    [SymbolFlags.Interface, "interface"],
    [SymbolFlags.TypeAlias, "type"],
    [SymbolFlags.Enum, "enum"],
    [SymbolFlags.Module, "namespace"],
    [SymbolFlags.Variable, "variable"],
  ] as const;
  const matched = kinds
    .filter(([flag]) => hasSymbolFlag(symbol, flag))
    .map(([, kind]) => kind);
  if (matched.length === 0) {
    return fail(`Cannot classify exported symbol ${symbol.name}`);
  }
  return matched.join("+");
};

const formatDiagnostics = (diagnostics: readonly Diagnostic[]): string =>
  formatTsDiagnostics(diagnostics, {
    getCanonicalFileName: (file) => file,
    getCurrentDirectory: () => ROOT,
    getNewLine: () => "\n",
  });

/**
 * The global declaration scripts the package's tsconfig includes (a `.d.ts`
 * with no import or export, such as one that references a styling library's
 * JSX props). They are the environment its declarations type-check in, so
 * every declaration program loads them from the package.
 */
const ambientDeclarationFiles = async (
  api: API,
  packageDir: string,
): Promise<string[]> => {
  const configFile = path.join(packageDir, "tsconfig.json");
  if (!existsSync(configFile)) {
    return [];
  }
  const parsed = await api.parseConfigFile(configFile);
  if (parsed.errors.length > 0) {
    fail(formatDiagnostics(parsed.errors));
  }
  const ambient: string[] = [];
  for (const file of parsed.fileNames) {
    if (!/\.d\.[cm]?ts$/u.test(file) || file.includes(INSTALLED_PATH)) {
      continue;
    }
    const retained = await api.createSourceFile(
      file,
      readFileSync(file, "utf-8"),
    );
    try {
      if (!ts.isExternalModule(retained.sourceFile)) {
        ambient.push(file);
      }
    } finally {
      await retained.dispose();
    }
  }
  return ambient.toSorted(compareCodeUnit);
};

const declarationProgram = async (
  api: API,
  files: Map<string, string>,
  rootNames: string[],
  packageDir: string,
): Promise<OpenedDeclarationProgram> => {
  const snapshot = await api.createSnapshot({
    fileSystem: { kind: "layer", files: Object.fromEntries(files) },
    createPrograms: [
      {
        rootFiles: [
          ...rootNames,
          ...(await ambientDeclarationFiles(api, packageDir)),
        ],
        compilerOptions: { ...compilerOptions, skipLibCheck: false },
      },
    ],
  });
  const program = snapshot.operation.createdPrograms[0];
  const { checker } = program.getProject();
  return {
    program,
    checker,
    dispose: async () => {
      await snapshot.dispose();
    },
  };
};

/**
 * Any semantic error in a compared declaration fails: TypeScript gives an
 * unresolvable reference its error type, which is assignable both ways and has
 * no members, so a break behind it would compare as compatible.
 */
const assertResolvableDeclarations = async (
  program: Program,
  fileName: string,
): Promise<void> => {
  const diagnostics = await program.getSemanticDiagnostics(fileName);
  if (diagnostics.length > 0) {
    fail(formatDiagnostics(diagnostics));
  }
};

// A declaration file without explicit exports exports every declaration,
// including the generic type probes the comparison adds.
const publicExports = (symbols: readonly CompilerSymbol[]): CompilerSymbol[] =>
  symbols.filter(({ name }) => !isGenericTypeProbeName(name));

const exportedSymbols = async (
  program: Program,
  checker: Checker,
  file: string,
): Promise<CompilerSymbol[]> => {
  const source = await program.getSourceFile(file);
  if (source === undefined) {
    return fail(`Public entrypoint not found: ${file}`);
  }
  const module = await checker.getSymbolAtLocation(source);
  if (module === undefined) {
    return fail(`Public entrypoint is not a module: ${file}`);
  }
  return publicExports(await checker.getExportsOfModule(module)).toSorted(
    (a, b) => compareCodeUnit(a.name, b.name),
  );
};

const unalias = async (
  checker: Checker,
  symbol: CompilerSymbol,
): Promise<CompilerSymbol> =>
  hasSymbolFlag(symbol, SymbolFlags.Alias)
    ? checker.getAliasedSymbol(symbol)
    : symbol;

// Conditional branches are independent contracts: changing an import or types
// branch must not hide behind an unchanged default branch.
const exportTargets = (
  value: unknown,
  key: string,
): { key: string; target: string }[] => {
  if (typeof value === "string") {
    return [{ key, target: value }];
  }
  if (value === null) {
    return [];
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return fail(`Unsupported export map at ${key}`);
  }
  return Object.entries(value).flatMap(([condition, target]) =>
    exportTargets(target, `${key} [${condition}]`),
  );
};

/**
 * The export map key Node resolves a subpath through: an exact key first,
 * then the pattern with the longest prefix before its `*`, then the longer
 * key. A wildcard match only belongs to its pattern when that pattern wins,
 * so a `null` key or a more specific pattern takes the subpath away from it.
 */
export const resolvingExportKey = (
  keys: readonly string[],
  subpath: string,
): string | undefined => {
  if (keys.includes(subpath)) {
    return subpath;
  }
  let best: string | undefined;
  for (const key of keys) {
    const star = key.indexOf("*");
    if (star === -1 || key.includes("*", star + 1)) {
      continue;
    }
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (
      subpath.length < key.length ||
      !subpath.startsWith(prefix) ||
      !subpath.endsWith(suffix)
    ) {
      continue;
    }
    const bestStar = best?.indexOf("*") ?? -1;
    if (
      best === undefined ||
      star > bestStar ||
      (star === bestStar && key.length > best.length)
    ) {
      best = key;
    }
  }
  return best;
};

/**
 * Prints a declaration file with every union's members sorted by their
 * printed text, and every type literal's property signatures sorted by name.
 * TypeScript prints an inferred union, and the properties of a mapped type it
 * expands, in type-creation order: whatever the checker met first anywhere in
 * the program. A new type in one module would then reorder another module's
 * entry. Neither order has meaning, so sorting makes each entry a function of
 * its own declared API. Intersections, overloads and other type literal
 * members keep their order: TypeScript preserves their source order, and it
 * decides which signature a call resolves to.
 */
export const printCanonicalDeclaration = async (
  fileName: string,
  contents: string,
  client?: API,
): Promise<string> => {
  const run = async (api: API): Promise<string> => {
    const retained = await api.createSourceFile(fileName, contents);
    try {
      const source = retained.sourceFile;
      const rewrite = async (current: ts.Node): Promise<ts.Node> => {
        const replacements = new Map<ts.Node, ts.Node>();
        const children: ts.Node[] = [];
        current.forEachChild((child) => {
          children.push(child);
        });
        for (const child of children) {
          const next = await rewrite(child);
          if (next !== child) {
            replacements.set(child, next);
          }
        }
        const visited =
          replacements.size === 0
            ? current
            : ts.visitEachChild(
                current,
                (child) => replacements.get(child) ?? child,
              );
        if (ts.isUnionTypeNode(visited)) {
          const keyed = await Promise.all(
            visited.types.map(async (type) => ({
              node: type,
              text: await api.printer.printNode(type),
            })),
          );
          return factory.updateUnionTypeNode(
            visited,
            keyed
              .toSorted((a, b) => compareCodeUnit(a.text, b.text))
              .map(({ node: item }) => item),
          );
        }
        if (!ts.isTypeLiteralNode(visited)) {
          return visited;
        }
        // Properties fill the positions properties held; call, construct,
        // index and method signatures stay where they were.
        const properties = (
          await Promise.all(
            visited.members
              .filter(ts.isPropertySignatureDeclaration)
              .map(async (property) => ({
                node: property,
                text: await api.printer.printNode(property.name),
              })),
          )
        )
          .toSorted((a, b) => compareCodeUnit(a.text, b.text))
          .map(({ node: property }) => property)
          .values();
        return factory.updateTypeLiteralNode(
          visited,
          visited.members.map((member) =>
            ts.isPropertySignatureDeclaration(member)
              ? (properties.next().value ??
                panic("Type literal properties changed while sorting"))
              : member,
          ),
        );
      };
      const result = await rewrite(source);
      if (!ts.isSourceFile(result)) {
        panic("Declaration canonicalisation lost its source");
      }
      const emitContext = api.printer.createEmitContext();
      emitContext.setEmitFlags(result, EmitFlags.NoNestedComments);
      emitContext.suppressLeadingAndTrailingComments(result);
      return await api.printer.printFile(result, { emitContext });
    } finally {
      await retained.dispose();
    }
  };
  if (client !== undefined) {
    return run(client);
  }
  const owned = new API();
  try {
    return await run(owned);
  } finally {
    await owned.close();
  }
};

const emitPackageDeclarations = async (
  api: API,
  program: Program,
  packageDir: string,
): Promise<Map<string, string>> => {
  const declarations = new Map<string, string>();
  for (const fileName of (await program.getSourceFileNames()).toSorted(
    compareCodeUnit,
  )) {
    const relative = repoRelativePath(packageDir, fileName);
    if (relative.startsWith("..") || relative.includes("node_modules")) {
      continue;
    }
    const source = await program.getSourceFile(fileName);
    if (source === undefined) {
      continue;
    }
    if (source.isDeclarationFile) {
      declarations.set(
        `./${relative}`,
        await printCanonicalDeclaration(source.fileName, source.text, api),
      );
      continue;
    }
    if (relative.endsWith(".json")) {
      declarations.set(
        `./${relative}`,
        `${JSON.stringify(JSON.parse(source.text))}\n`,
      );
      continue;
    }
    const result = await program.getDeclarationEmit([fileName]);
    if (result.emitSkipped || result.diagnostics.length > 0) {
      return fail(
        formatDiagnosticsWithColorAndContext(result.diagnostics, {
          getCanonicalFileName: (file) => file,
          getCurrentDirectory: () => packageDir,
          getNewLine: () => "\n",
        }),
      );
    }
    for (const [emittedFile, output] of result.outputFiles) {
      if (!/\.d\.[cm]?ts$/u.test(emittedFile)) {
        continue;
      }
      declarations.set(
        `./${declarationPath(relative)}`,
        await printCanonicalDeclaration(emittedFile, output.text, api),
      );
    }
  }
  return declarations;
};

export const generateApiReport = async (
  packageDir: string,
  client?: API,
): Promise<ApiReport> => {
  const manifest: unknown = JSON.parse(
    readFileSync(path.join(packageDir, "package.json"), "utf-8"),
  );
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("name" in manifest) ||
    typeof manifest.name !== "string" ||
    !("exports" in manifest)
  ) {
    return fail(`${packageDir}: expected a named package with exports`);
  }
  const exports = manifest.exports;
  const subpathMap =
    typeof exports === "object" &&
    exports !== null &&
    Object.keys(exports).some((key) => key.startsWith("."));
  const exportKeys = subpathMap ? Object.keys(exports) : ["."];
  const targets = subpathMap
    ? Object.entries(exports).flatMap(([key, value]) =>
        exportTargets(value, key),
      )
    : exportTargets(exports, ".");
  // A pattern's matches, as subpath and file, that Node resolves through it.
  const patternMatches = (key: string, target: string) => {
    const pattern = key.split(" [").at(0) ?? key;
    const condition = key.slice(pattern.length);
    const [prefix = "", suffix = ""] = target.split("*");
    return [...new Bun.Glob(target).scanSync({ cwd: packageDir })]
      .toSorted(compareCodeUnit)
      .flatMap((file) => {
        const relative = file.startsWith("./") ? file : `./${file}`;
        const match = relative.slice(
          prefix.length,
          relative.length - suffix.length,
        );
        const subpath = pattern.replaceAll("*", () => match);
        return resolvingExportKey(exportKeys, subpath) === pattern
          ? [{ key: `${subpath}${condition}`, target: relative, file }]
          : [];
      });
  };
  const expanded = targets.flatMap(({ key, target }) => {
    if (!target.startsWith("./") || target.includes("..")) {
      return fail(`Unsupported export target ${key}: ${target}`);
    }
    if (!target.includes("*")) {
      return [{ key, target }];
    }
    const matches = patternMatches(key, target);
    if (matches.length === 0) {
      return fail(
        `Export pattern ${key} matches no files: ${target}. Generate the package's derived files first (scripts/generated-files.ts names the generator), or name only the packages whose reports you write: bun scripts/package-api-report-write.ts packages/<name>`,
      );
    }
    if (!/\.(?:tsx?|mts|cts|[cm]?js|jsx)$/u.test(target)) {
      return [{ key, target }];
    }
    return matches.map((match) => ({ key: match.key, target: match.target }));
  });
  const moduleTargets = expanded.filter(({ target }) =>
    /\.(?:tsx?|mts|cts)$/u.test(target),
  );
  const owned = client === undefined ? new API({ cwd: packageDir }) : undefined;
  const api = client ?? owned;
  if (api === undefined) {
    return panic("Missing API client");
  }
  try {
    const programSnapshot = await api.createSnapshot({
      createPrograms: [
        {
          rootFiles: moduleTargets.map(({ target }) =>
            path.resolve(packageDir, target),
          ),
          compilerOptions,
        },
      ],
    });
    try {
      const program = programSnapshot.operation.createdPrograms[0];
      const { checker } = program.getProject();
      const entrypoints = new Map<string, ApiEntrypoint>();
      for (const { key, target } of expanded.toSorted((a, b) =>
        compareCodeUnit(a.key, b.key),
      )) {
        if (target.includes("*")) {
          entrypoints.set(key, {
            type: "asset",
            target,
            files: patternMatches(key, target).map(({ file }) => file),
          });
          continue;
        }
        if (!existsSync(path.resolve(packageDir, target))) {
          return fail(`Public export ${key} does not exist: ${target}`);
        }
        if (/\.(?:[cm]?js|jsx)$/u.test(target)) {
          return fail(
            `Code export ${key} must target TypeScript declarations: ${target}`,
          );
        }
        if (!/\.(?:tsx?|mts|cts)$/u.test(target)) {
          entrypoints.set(key, { type: "asset", target, files: [target] });
          continue;
        }
        const exportedList: ExportedName[] = [];
        for (const symbol of await exportedSymbols(
          program,
          checker,
          path.resolve(packageDir, target),
        )) {
          const resolved = await unalias(checker, symbol);
          const value =
            hasSymbolFlag(resolved, SymbolFlags.Value) &&
            (await hasRuntimeExport({
              program,
              checker,
              file: path.resolve(packageDir, target),
              name: symbol.name,
            }));
          let space: ExportedName["space"] = "type";
          if (value) {
            space = hasSymbolFlag(resolved, SymbolFlags.Type)
              ? "type+value"
              : "value";
          }
          exportedList.push({
            name: symbol.name,
            kind: symbolKind(resolved),
            space,
          });
        }
        entrypoints.set(key, {
          type: "module",
          file: declarationPath(target),
          exports: exportedList,
        });
      }
      const declarations = await emitPackageDeclarations(
        api,
        program,
        packageDir,
      );
      const snapshotRoot = path.join(packageDir, "__api_snapshot__");
      const files = new Map(
        [...declarations].map(([file, contents]) => [
          path.resolve(snapshotRoot, file),
          contents,
        ]),
      );
      const roots = [...entrypoints.values()].flatMap((entry) =>
        entry.type === "module" ? [path.resolve(snapshotRoot, entry.file)] : [],
      );
      const surface = await declarationProgram(api, files, roots, packageDir);
      try {
        const reachable = new Set<string>(
          await surface.program.getSourceFileNames(),
        );
        const publicDeclarations = [...declarations].filter(([file]) =>
          reachable.has(path.resolve(snapshotRoot, file)),
        );
        for (const [file] of publicDeclarations) {
          const declarationPathResolved = path.resolve(snapshotRoot, file);
          if (reachable.has(declarationPathResolved)) {
            await assertResolvableDeclarations(
              surface.program,
              declarationPathResolved,
            );
          }
        }
        return {
          package: manifest.name,
          entrypoints: Object.fromEntries(entrypoints),
          declarations: Object.fromEntries(publicDeclarations),
        };
      } finally {
        await surface.dispose();
      }
    } finally {
      await programSnapshot.dispose();
    }
  } finally {
    await owned?.close();
  }
};

const hasModifierFlag = (
  declaration: ts.Declaration,
  flag: ts.ModifierFlags,
): boolean => hasTypeScriptFlag(ts.getCombinedModifierFlags(declaration), flag);

const resolvedDeclarations = async (
  symbol: CompilerSymbol,
): Promise<ts.Declaration[]> =>
  (
    await Promise.all(
      symbol.declarations.map(async (handle) => handle.resolve()),
    )
  ).filter(
    (declaration): declaration is ts.Declaration => declaration !== undefined,
  );

const isNonPublicMember = async (member: CompilerSymbol): Promise<boolean> =>
  member.name.startsWith("#") ||
  member.name.startsWith("__#") ||
  (await resolvedDeclarations(member)).some(
    (declaration) =>
      hasModifierFlag(declaration, ts.ModifierFlags.Private) ||
      hasModifierFlag(declaration, ts.ModifierFlags.Protected),
  );

const isReadonlyMember = async (member: CompilerSymbol): Promise<boolean> => {
  const declarations = await resolvedDeclarations(member);
  return (
    declarations.some((declaration) =>
      hasModifierFlag(declaration, ts.ModifierFlags.Readonly),
    ) ||
    (declarations.some(ts.isGetAccessorDeclaration) &&
      !declarations.some(ts.isSetAccessorDeclaration))
  );
};

type NarrowingComparison = {
  checker: Checker;
  callArity: ReturnType<typeof createCallArityComparison>;
  /** Old and new type pairs already compared, so recursive types end. */
  compared: Map<Type, Set<Type>>;
  /** How many types deep below the exported symbol this comparison is. */
  depth: number;
};

// Nested shapes the package declares are walked this deep; a deeper chain is
// a recursive type, already compared at its first occurrence.
const MAX_NESTED_DEPTH = 8;

const signatureKinds = [
  [SignatureKind.Call, ""],
  [SignatureKind.Construct, "new "],
] as const;

/**
 * Assignability lets an optional member disappear and a mutable one become
 * readonly, yet consumers that read or assign that member break. Every public
 * member the old type exposes must stay, and stay writable if it was, at
 * every depth: in member types, and in the parameters and results of call
 * and construct signatures that keep their overload count.
 */
const narrowedTypeMembers = async (
  comparison: NarrowingComparison,
  oldType: Type,
  nextType: Type,
  label: string,
): Promise<string[]> => {
  // One type object on both sides is one declaration (a library or
  // dependency type): nothing in it changed.
  if (oldType === nextType) {
    return [];
  }
  const seen = comparison.compared.get(oldType) ?? new Set<Type>();
  if (seen.has(nextType)) {
    return [];
  }
  seen.add(nextType);
  comparison.compared.set(oldType, seen);
  const { checker } = comparison;
  // Keyed on the escaped name: symbol-keyed members such as
  // `[Symbol.iterator]` have no string name a lookup by name would accept.
  const nextMembers = new Map(
    (await checker.getPropertiesOfType(nextType)).map((member) => [
      member.escapedName,
      member,
    ]),
  );
  const breaks: string[] = [];
  for (const member of await checker.getPropertiesOfType(oldType)) {
    if (await isNonPublicMember(member)) {
      continue;
    }
    const nextMember = nextMembers.get(member.escapedName);
    if (nextMember === undefined) {
      breaks.push(`${label}: removed member ${member.name}`);
      continue;
    }
    if (
      (await isReadonlyMember(nextMember)) &&
      !(await isReadonlyMember(member))
    ) {
      breaks.push(`${label}: member ${member.name} became readonly`);
      continue;
    }
    pushEach(
      breaks,
      await nestedNarrowing(
        comparison,
        await checker.getNonNullableType(await checker.getTypeOfSymbol(member)),
        await checker.getNonNullableType(
          await checker.getTypeOfSymbol(nextMember),
        ),
        `${label}.${member.name}`,
      ),
    );
  }
  pushEach(breaks, await comparison.callArity(oldType, nextType, label));
  for (const [kind, prefix] of signatureKinds) {
    const oldSignatures = await checker.getSignaturesOfType(oldType, kind);
    const nextSignatures = await checker.getSignaturesOfType(nextType, kind);
    if (oldSignatures.length !== nextSignatures.length) {
      continue;
    }
    for (const [index, oldSignature] of oldSignatures.entries()) {
      const nextSignature =
        nextSignatures[index] ?? panic("Signature counts differ");
      const signatureLabel = `${prefix}${label}${oldSignatures.length > 1 ? `#${index + 1}` : ""}`;
      pushEach(
        breaks,
        await nestedNarrowing(
          comparison,
          await checker.getNonNullableType(
            await checker.getReturnTypeOfSignature(oldSignature),
          ),
          await checker.getNonNullableType(
            await checker.getReturnTypeOfSignature(nextSignature),
          ),
          `${signatureLabel}()`,
        ),
      );
      const nextParameters = await nextSignature.getParameters();
      for (const [position, parameter] of (
        await oldSignature.getParameters()
      ).entries()) {
        const nextParameter = nextParameters[position];
        if (nextParameter === undefined) {
          continue;
        }
        pushEach(
          breaks,
          await nestedNarrowing(
            comparison,
            await checker.getNonNullableType(
              await checker.getTypeOfSymbol(parameter),
            ),
            await checker.getNonNullableType(
              await checker.getTypeOfSymbol(nextParameter),
            ),
            `${signatureLabel}(${parameter.name})`,
          ),
        );
      }
    }
  }
  return breaks;
};

/** A declaration in the compared trees, not one from a dependency or lib. */
const isComparedDeclaration = (declaration: ts.Declaration): boolean =>
  /[\\/]__api_(?:before|after)__[\\/]/u.test(
    declaration.getSourceFile().fileName,
  );

/** A type the compared declarations declare, not one from a dependency or lib. */
const isPackageDeclaredType = async (type: Type): Promise<boolean> => {
  const symbol = (await type.getAliasSymbol()) ?? (await type.getSymbol());
  return (
    symbol !== undefined &&
    (await resolvedDeclarations(symbol)).some(isComparedDeclaration)
  );
};

/**
 * Below the exported symbol only object types the package itself declares
 * are walked. A primitive or a union has the apparent members of its
 * constituents, which widening a type legitimately changes, and assignability
 * already guards them; a dependency's type is the same on both sides.
 */
const nestedNarrowing = async (
  comparison: NarrowingComparison,
  oldType: Type,
  nextType: Type,
  label: string,
): Promise<string[]> =>
  comparison.depth < MAX_NESTED_DEPTH &&
  hasTypeScriptFlag(oldType.flags, TypeFlags.Object) &&
  hasTypeScriptFlag(nextType.flags, TypeFlags.Object) &&
  (await isPackageDeclaredType(oldType)) &&
  (await isPackageDeclaredType(nextType))
    ? narrowedTypeMembers(
        { ...comparison, depth: comparison.depth + 1 },
        oldType,
        nextType,
        label,
      )
    : [];

type NarrowedMembersOptions = {
  checker: Checker;
  oldType: Type;
  nextType: Type;
  label: string;
  callArity: ReturnType<typeof createCallArityComparison>;
};

const narrowedMembers = async ({
  checker,
  oldType,
  nextType,
  label,
  callArity,
}: NarrowedMembersOptions): Promise<string[]> =>
  narrowedTypeMembers(
    { checker, callArity, compared: new Map(), depth: 0 },
    oldType,
    nextType,
    label,
  );

type SignatureComparisonOptions = {
  api: API;
  checker: Checker;
  files: Map<string, string>;
  openProgram: (
    files: Map<string, string>,
  ) => Promise<OpenedDeclarationProgram>;
  old: CompilerSymbol;
  next: CompilerSymbol;
  label: string;
};

const mutuallyAssignable = async (
  checker: Checker,
  oldType: Type,
  nextType: Type,
): Promise<boolean> =>
  (await checker.isTypeAssignableTo(oldType, nextType)) &&
  (await checker.isTypeAssignableTo(nextType, oldType));

/**
 * A generic type the package declares is compared through the probe declared
 * beside it (see `withGenericTypeProbes`): the before and after declarations
 * then share their type parameters, position by position. A re-exported
 * dependency type has no probe; it is one declaration on both sides.
 */
type GenericComparisonOptions = {
  checker: Checker;
  symbol: CompilerSymbol;
  label: string;
  space?: "type" | "value";
};

type GenericComparison = {
  count: number;
  probe: Type | undefined;
  defaults: ReadonlyMap<number, Type>;
};

const genericTypeComparison = async ({
  checker,
  symbol,
  label,
  space = "type",
}: GenericComparisonOptions): Promise<GenericComparison | undefined> => {
  const declarations = (await resolvedDeclarations(symbol)).filter(
    isGenericTypeDeclaration,
  );
  const declaration =
    space === "value"
      ? declarations.find(ts.isClassDeclaration)
      : declarations.at(0);
  if (declaration === undefined) {
    return undefined;
  }
  const count = declaration.typeParameters.length;
  const defaults = new Map<number, Type>();
  if (!isComparedDeclaration(declaration)) {
    return { count, probe: undefined, defaults };
  }
  const probe = genericTypeProbe(declaration, { space });
  if (probe === undefined) {
    return fail(`${label}: generic type has no comparison probe`);
  }
  if (space === "type") {
    // The compiler's symbol collects declarations across merged blocks/files;
    // the instantiated probe resolves their effective defaults itself.
    for (const merged of declarations) {
      for (const provided of omittedTypeArgumentCounts(merged)) {
        const omitted = genericTypeProbe(merged, { provided });
        if (omitted === undefined) {
          return fail(`${label}: generic default has no comparison probe`);
        }
        defaults.set(provided, await checker.getTypeFromTypeNode(omitted));
      }
    }
  }
  return { count, probe: await checker.getTypeFromTypeNode(probe), defaults };
};

type TypeSignatureComparisonOptions = Pick<
  SignatureComparisonOptions,
  "checker" | "old" | "next" | "label"
> & {
  callArity: ReturnType<typeof createCallArityComparison>;
};

const incompatibleTypeSignatures = async ({
  checker,
  old,
  next,
  label,
  callArity,
}: TypeSignatureComparisonOptions): Promise<string[]> => {
  const oldType = await checker.getDeclaredTypeOfSymbol(old);
  const nextType = await checker.getDeclaredTypeOfSymbol(next);
  const oldGeneric = await genericTypeComparison({
    checker,
    symbol: old,
    label,
  });
  const nextGeneric = await genericTypeComparison({
    checker,
    symbol: next,
    label,
  });
  if ((oldGeneric?.count ?? 0) !== (nextGeneric?.count ?? 0)) {
    return [`${label}: changed type parameter count`];
  }
  if (
    oldGeneric?.probe !== undefined && nextGeneric?.probe !== undefined
      ? !(await mutuallyAssignable(
          checker,
          oldGeneric.probe,
          nextGeneric.probe,
        ))
      : !(await mutuallyAssignable(checker, oldType, nextType))
  ) {
    return [`${label}: incompatible type signature`];
  }
  const breaks = await narrowedMembers({
    checker,
    oldType,
    nextType,
    label,
    callArity,
  });
  if (oldGeneric !== undefined && nextGeneric !== undefined) {
    for (const [provided, oldDefault] of oldGeneric.defaults) {
      const nextDefault = nextGeneric.defaults.get(provided);
      if (nextDefault === undefined) {
        breaks.push(
          `${label}: removed default after ${provided} type arguments`,
        );
      } else if (
        !(await mutuallyAssignable(checker, oldDefault, nextDefault))
      ) {
        breaks.push(
          `${label}: incompatible default after ${provided} type arguments`,
        );
      } else {
        pushEach(
          breaks,
          await narrowedMembers({
            checker,
            oldType: oldDefault,
            nextType: nextDefault,
            label: `${label}<${provided} arguments>`,
            callArity,
          }),
        );
      }
    }
  }
  return breaks;
};

const incompatibleSymbolSignatures = async ({
  api,
  checker,
  files,
  openProgram,
  old,
  next,
  label,
}: SignatureComparisonOptions): Promise<string[]> => {
  const breaks: string[] = [];
  const location = await (
    next.valueDeclaration ?? next.declarations.at(0)
  )?.resolve();
  const oldLocation = await (
    old.valueDeclaration ?? old.declarations.at(0)
  )?.resolve();
  if (location === undefined || oldLocation === undefined) {
    return fail(`${label}: cannot resolve exported declaration`);
  }
  const accepts = createSignatureInputComparison({
    api,
    checker,
    files,
    openProgram,
    oldLocation,
    nextLocation: location,
  });
  const callArity = createCallArityComparison({ checker, accepts });
  if (hasSymbolFlag(old, SymbolFlags.Value)) {
    const oldType = await checker.getTypeOfSymbolAtLocation(old, oldLocation);
    const nextType = await checker.getTypeOfSymbolAtLocation(next, location);
    const oldGeneric = await genericTypeComparison({
      checker,
      symbol: old,
      label,
      space: "value",
    });
    const nextGeneric = await genericTypeComparison({
      checker,
      symbol: next,
      label,
      space: "value",
    });
    const aligned =
      oldGeneric?.probe !== undefined && nextGeneric?.probe !== undefined;
    const compatible =
      oldGeneric?.probe !== undefined && nextGeneric?.probe !== undefined
        ? await checker.isTypeAssignableTo(nextGeneric.probe, oldGeneric.probe)
        : await checker.isTypeAssignableTo(nextType, oldType);
    if (!compatible) {
      breaks.push(`${label}: incompatible value signature`);
    } else {
      if (aligned) {
        // The value probe aligns the class's type parameters while preserving
        // its constructors, static members and prototype. Construct signatures
        // are bivariant, so also compare their input contracts as callables.
        const nextConstructors = await checker.getSignaturesOfType(
          nextType,
          SignatureKind.Construct,
        );
        for (const constructor of await checker.getSignaturesOfType(
          oldType,
          SignatureKind.Construct,
        )) {
          let matched = false;
          for (const candidate of nextConstructors) {
            if (await accepts(constructor, candidate)) {
              matched = true;
              break;
            }
          }
          if (!matched) {
            breaks.push(`${label}: incompatible constructor input signature`);
          }
        }
      }
      // A namespace's members are its exports, compared one by one below.
      if (
        !hasSymbolFlag(old, SymbolFlags.Module) ||
        hasSymbolFlag(old, SymbolFlags.Class)
      ) {
        pushEach(
          breaks,
          await narrowedMembers({
            checker,
            oldType,
            nextType,
            label,
            callArity,
          }),
        );
      }
    }
  }
  if (hasSymbolFlag(old, SymbolFlags.Type)) {
    pushEach(
      breaks,
      await incompatibleTypeSignatures({
        checker,
        old,
        next,
        label,
        callArity,
      }),
    );
  }
  return breaks;
};

type ApiBreak = {
  type: "removal" | "signature";
  entrypoint: string;
  message: string;
};

const namespaceExports = async (
  checker: Checker,
  symbol: CompilerSymbol,
): Promise<CompilerSymbol[]> => {
  const exports = publicExports(await checker.getExportsOfModule(symbol));
  if (!hasSymbolFlag(symbol, SymbolFlags.Class)) {
    return exports;
  }
  // A merged class's static members and synthetic prototype belong to its
  // value contract. Only namespace-owned exports need the namespace walk.
  const kept: CompilerSymbol[] = [];
  for (const member of exports) {
    if (hasSymbolFlag(member, SymbolFlags.Prototype)) {
      continue;
    }
    const declarations = await resolvedDeclarations(member);
    if (
      declarations.every(
        (declaration) =>
          ts.isClassDeclaration(declaration.parent) ||
          ts.isClassExpression(declaration.parent),
      )
    ) {
      continue;
    }
    kept.push(member);
  }
  return kept;
};

type ModuleEntrypointComparisonOptions = {
  api: API;
  program: Program;
  checker: Checker;
  files: Map<string, string>;
  packageDir: string;
  entry: string;
  previous: Extract<ApiEntrypoint, { type: "module" }>;
  current: Extract<ApiEntrypoint, { type: "module" }>;
  previousFile: string;
  currentFile: string;
};

const compareModuleEntrypoint = async ({
  api,
  program,
  checker,
  files,
  packageDir,
  entry,
  previous,
  current,
  previousFile,
  currentFile,
}: ModuleEntrypointComparisonOptions): Promise<ApiBreak[]> => {
  const breaks: ApiBreak[] = [];
  const pending = [
    {
      oldSymbols: await exportedSymbols(program, checker, previousFile),
      newSymbols: await exportedSymbols(program, checker, currentFile),
      prefix: `${entry}#`,
    },
  ];
  // Keyed on the old and new symbol pair: two aliases of one old namespace
  // can resolve to different new namespaces, and each pair needs comparing.
  const compared = new Map<CompilerSymbol, Set<CompilerSymbol>>();
  for (const pair of pending) {
    const newSymbols = new Map(
      pair.newSymbols.map((symbol) => [symbol.name, symbol]),
    );
    for (const oldSymbol of pair.oldSymbols) {
      const newSymbol = newSymbols.get(oldSymbol.name);
      const label = `${pair.prefix}${oldSymbol.name}`;
      if (newSymbol === undefined) {
        breaks.push({
          type: "removal",
          entrypoint: entry,
          message: `${label}: removed export`,
        });
        continue;
      }
      const oldExport = previous.exports.find(
        ({ name }) => name === oldSymbol.name,
      );
      const newExport = current.exports.find(
        ({ name }) => name === newSymbol.name,
      );
      if (oldExport?.space !== "type" && newExport?.space === "type") {
        breaks.push({
          type: "removal",
          entrypoint: entry,
          message: `${label}: removed runtime export`,
        });
      }
      const old = await unalias(checker, oldSymbol);
      const next = await unalias(checker, newSymbol);
      if (symbolKind(old) !== symbolKind(next)) {
        breaks.push({
          type: "signature",
          entrypoint: entry,
          message: `${label}: changed export kind`,
        });
        continue;
      }
      const comparedTargets = compared.get(old) ?? new Set<CompilerSymbol>();
      if (
        hasSymbolFlag(old, SymbolFlags.Module) &&
        !comparedTargets.has(next)
      ) {
        comparedTargets.add(next);
        compared.set(old, comparedTargets);
        pending.push({
          oldSymbols: await namespaceExports(checker, old),
          newSymbols: await namespaceExports(checker, next),
          prefix: `${label}.`,
        });
      }
      pushEach(
        breaks,
        (
          await incompatibleSymbolSignatures({
            api,
            checker,
            files,
            openProgram: async (declarations) =>
              declarationProgram(
                api,
                declarations,
                [...declarations.keys()],
                packageDir,
              ),
            old,
            next,
            label,
          })
        ).map(
          (message) =>
            ({ type: "signature", entrypoint: entry, message }) as const,
        ),
      );
    }
  }
  return breaks;
};

// Both declaration trees live in one checker so assignability uses TypeScript's
// variance rules, overloads and structural types rather than signature strings.
export const breakingApiChanges = async ({
  before,
  after,
  packageDir,
  client,
}: {
  before: ApiReport;
  after: ApiReport;
  packageDir: string;
  client?: API;
}): Promise<ApiBreak[]> => {
  if (JSON.stringify(before) === JSON.stringify(after)) {
    return [];
  }
  const owned = client === undefined ? new API({ cwd: packageDir }) : undefined;
  const api = client ?? owned;
  if (api === undefined) {
    return panic("Missing API client");
  }
  try {
    const files = new Map<string, string>();
    const virtualFile = (side: string, file: string): string =>
      path.resolve(packageDir, `__api_${side}__`, file);
    for (const [side, report] of [
      ["before", before],
      ["after", after],
    ] as const) {
      for (const [file, contents] of Object.entries(report.declarations)) {
        files.set(
          virtualFile(side, file),
          file.endsWith(".json")
            ? contents
            : await withGenericTypeProbes(
                await normalizeCompatibilityDeclarations(contents, file, api),
                file,
                api,
              ),
        );
      }
    }
    const opened = await declarationProgram(
      api,
      files,
      [...files.keys()],
      packageDir,
    );
    try {
      const { program, checker } = opened;
      const baseRoot = `${virtualFile("before", "")}${path.sep}`;
      const baseDiagnostics: Diagnostic[] = [];
      for (const fileName of await program.getSourceFileNames()) {
        if (!files.has(fileName)) {
          continue;
        }
        if (fileName.startsWith(baseRoot)) {
          pushEach(
            baseDiagnostics,
            await program.getSemanticDiagnostics(fileName),
          );
        } else {
          await assertResolvableDeclarations(program, fileName);
        }
      }
      if (baseDiagnostics.length > 0) {
        // The base API no longer type-checks against the installed dependencies
        // (a dependency dropped a type it names), so no member can be compared
        // reliably. The change is reported as a break that a breaking-release
        // changeset authorizes instead of failing before authorization is read.
        return [
          {
            type: "signature",
            entrypoint: ".",
            message: `base API no longer type-checks against the installed dependencies, so it cannot be compared:\n${formatDiagnostics(baseDiagnostics).trimEnd()}`,
          },
        ];
      }
      const breaks: ApiBreak[] = [];
      for (const [entry, previous] of Object.entries(before.entrypoints)) {
        const current = after.entrypoints[entry];
        if (current === undefined || current.type !== previous.type) {
          const names =
            previous.type === "module"
              ? previous.exports.map(({ name }) => name).join(", ")
              : "asset";
          breaks.push({
            type: "removal",
            entrypoint: entry,
            message: `${entry}: removed entrypoint (${names})`,
          });
          continue;
        }
        if (previous.type === "asset" && current.type === "asset") {
          for (const file of previous.files) {
            if (!current.files.includes(file)) {
              breaks.push({
                type: "removal",
                entrypoint: entry,
                message: `${entry}: removed asset ${file}`,
              });
            }
          }
          continue;
        }
        if (previous.type !== "module" || current.type !== "module") {
          continue;
        }
        pushEach(
          breaks,
          await compareModuleEntrypoint({
            api,
            program,
            checker,
            files,
            packageDir,
            entry,
            previous,
            current,
            previousFile: virtualFile("before", previous.file),
            currentFile: virtualFile("after", current.file),
          }),
        );
      }
      return breaks;
    } finally {
      await opened.dispose();
    }
  } finally {
    await owned?.close();
  }
};

/**
 * What the check reads from its Git base, as scripts/package-api-base.sh
 * materialises it: the merge base's package manifests, API reports and changesets under `tree/`,
 * and the changesets added or modified since, one per line, in
 * `changed-changesets`. The check itself reads files only.
 */
type CheckPackageApiOptions = {
  root: string;
  baseDir: string;
  packageDirs: readonly string[];
};

/**
 * The committed report's value; a missing or unreadable file has none. A
 * report is compared as a value, so key order and layout never count.
 */
const committedReportValue = (file: string): unknown => {
  if (!existsSync(file)) {
    return undefined;
  }
  const parsed = Result.try((): unknown =>
    JSON.parse(readFileSync(file, "utf-8")),
  );
  return Result.isOk(parsed) ? parsed.value : undefined;
};

export const reportIsCurrent = (
  packageDir: string,
  report: ApiReport,
): boolean =>
  isDeepStrictEqual(
    committedReportValue(path.join(packageDir, REPORT_FILE)),
    report,
  );

const namesEntrypoint = (
  summary: string,
  name: string,
  entrypoint: string,
): boolean => {
  const entryPath =
    entrypoint.split(" [").at(0) ?? fail("Missing entrypoint path");
  const qualified = entryPath === "." ? name : `${name}${entryPath.slice(1)}`;
  const names = new Set(summary.match(/[\p{L}\p{N}@_./*-]+/gu));
  return names.has(qualified) || (entryPath !== "." && names.has(entryPath));
};

export const checkPackageApi = async ({
  root,
  baseDir,
  packageDirs,
}: CheckPackageApiOptions): Promise<string[]> => {
  const errors: string[] = [];
  const baseTree = path.join(baseDir, "tree");
  const baseText = (file: string): string | undefined =>
    existsSync(path.join(baseTree, file))
      ? readFileSync(path.join(baseTree, file), "utf-8")
      : undefined;
  const changedChangesets = readFileSync(
    path.join(baseDir, "changed-changesets"),
    "utf-8",
  )
    .trim()
    .split("\n");
  const changesets = changedChangesets
    .filter(
      (file) =>
        /^\.changeset\/[^/]+\.md$/u.test(file) && !file.endsWith("README.md"),
    )
    .map((file) => {
      const current = readFileSync(path.join(root, file), "utf-8");
      const previous = baseText(file);
      return {
        releases: parseChangesetReleases(current),
        summary: parseChangesetEntry(current).summary,
        previousReleases:
          previous === undefined ? [] : parseChangesetReleases(previous),
        previousSummary:
          previous === undefined ? "" : parseChangesetEntry(previous).summary,
      };
    });
  const authorized = (
    name: string,
    relative: string,
    change: ApiBreak,
  ): boolean =>
    changesets.some(
      ({ releases, summary, previousReleases, previousSummary }) =>
        releases.some((release) => {
          if (release.name !== name || release.type === "patch") {
            return false;
          }
          if (release.type === "minor") {
            const manifest: unknown = JSON.parse(
              baseText(`${relative}/package.json`) ??
                readFileSync(
                  path.join(root, relative, "package.json"),
                  "utf-8",
                ),
            );
            if (
              typeof manifest !== "object" ||
              manifest === null ||
              !("version" in manifest) ||
              typeof manifest.version !== "string"
            ) {
              return fail(
                `${name}: expected a package version for release authorization`,
              );
            }
            if (!manifest.version.startsWith("0.")) {
              return false;
            }
          }
          const existingRelease = previousReleases.some(
            (previous) =>
              previous.name === name && previous.type === release.type,
          );
          switch (change.type) {
            case "signature":
              return !existingRelease;
            case "removal":
              return (
                namesEntrypoint(summary, name, change.entrypoint) &&
                (!existingRelease ||
                  !namesEntrypoint(previousSummary, name, change.entrypoint))
              );
            default:
              change.type satisfies never;
              return panic("Unsupported API change type");
          }
        }),
    );
  const api = new API();
  try {
    for (const relative of packageDirs) {
      const packageDir = path.join(root, relative);
      const file = `${relative}/${REPORT_FILE}`;
      const report = await generateApiReport(packageDir, api);
      if (!reportIsCurrent(packageDir, report)) {
        errors.push(
          `${report.package}: stale ${file}; regenerate and commit with ${REGENERATE}`,
        );
      }
      const baseReport = baseText(file);
      if (baseReport === undefined) {
        continue;
      }
      const before: ApiReport = JSON.parse(baseReport);
      const breaks = (
        await breakingApiChanges({
          before,
          after: report,
          packageDir,
          client: api,
        })
      ).filter((change) => !authorized(report.package, relative, change));
      if (breaks.length > 0) {
        errors.push(
          `${report.package}: published packages have consumers outside this repository. A breaking-release changeset (minor for 0.x, major otherwise), naming removed entrypoints, and committed regenerated report are required:\n  ${breaks.map(({ message }) => message).join("\n  ")}`,
        );
      }
    }
  } finally {
    await api.close();
  }
  const basePackages = path.join(baseTree, "packages");
  const basePackageNames = existsSync(basePackages)
    ? readdirSync(basePackages).toSorted(compareCodeUnit)
    : [];
  for (const name of basePackageNames) {
    const relative = `packages/${name}`;
    const baseReport = baseText(`${relative}/${REPORT_FILE}`);
    if (baseReport === undefined || packageDirs.includes(relative)) {
      continue;
    }
    const before: ApiReport = JSON.parse(baseReport);
    if (
      !Object.keys(before.entrypoints).every((entrypoint) =>
        authorized(before.package, relative, {
          type: "removal",
          entrypoint,
          message: `${entrypoint}: removed entrypoint`,
        }),
      )
    ) {
      errors.push(
        `${before.package}: removed published package entrypoints; published packages have consumers outside this repository. A breaking-release changeset naming every removed entrypoint is required.`,
      );
    }
  }
  return errors;
};

export const publishedPackageDirs = (): string[] => {
  const config: { ignore: string[] } = JSON.parse(
    readFileSync(path.join(ROOT, ".changeset/config.json"), "utf-8"),
  );
  const manifests = readdirSync(path.join(ROOT, "packages"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .flatMap(({ name }) => {
      const file = path.join(ROOT, "packages", name, "package.json");
      if (!existsSync(file)) {
        return [];
      }
      const manifest: {
        name: string;
        private?: boolean;
        publishConfig?: unknown;
      } = JSON.parse(readFileSync(file, "utf-8"));
      return manifest.private !== true &&
        manifest.publishConfig !== undefined &&
        !config.ignore.includes(manifest.name)
        ? [name]
        : [];
    })
    .toSorted(compareCodeUnit);
  if (
    JSON.stringify(manifests) !==
    JSON.stringify([...ALL_PACKAGE_ORDER].toSorted(compareCodeUnit))
  ) {
    fail(
      "npm release configuration and non-private publishConfig packages disagree; reconcile scripts/publish-packages.ts and .changeset/config.json",
    );
  }
  return manifests
    .toSorted((a, b) => Number(b === "ui") - Number(a === "ui"))
    .map((name) => `packages/${name}`);
};

const USAGE =
  "Usage: bun scripts/package-api-report.ts --check --base-dir <directory from scripts/package-api-base.sh>";

if (import.meta.main) {
  assertOfflineCheckPreload();

  const [mode, option, baseDir, ...extra] = process.argv.slice(2);
  // Fast preflight checks freshness only. CI still compares every package to its base.
  if (mode === "--check" && option === "--ui" && baseDir === undefined) {
    const dir = path.join(ROOT, "packages/ui");
    if (!reportIsCurrent(dir, await generateApiReport(dir))) {
      console.error(
        "packages/ui/api-report.json is out of date. Run bun run update:package-api packages/ui and review it.",
      );
      process.exit(1);
    }
    process.exit(0);
  }
  if (
    mode !== "--check" ||
    option !== "--base-dir" ||
    baseDir === undefined ||
    extra.length > 0
  ) {
    throw new PackageApiError({ message: USAGE });
  }
  const errors = await checkPackageApi({
    root: ROOT,
    baseDir,
    packageDirs: publishedPackageDirs(),
  });
  for (const error of errors) {
    console.error(error);
  }
  if (errors.length === 0) {
    console.log("Published package API reports: up to date and compatible.");
  }
  process.exit(errors.length === 0 ? 0 : 1);
}

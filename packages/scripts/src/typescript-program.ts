import { panic, Result } from "better-result";
import path from "node:path";
import * as ts from "tsrs/ast";
import {
  API,
  type Checker,
  type NodeHandle,
  type Symbol as CompilerSymbol,
} from "tsrs/async";
import { serverFS } from "tsrs/fs";

import { portablePath } from "@stll/portable-path";

type CreateProgramOptions = {
  readonly configPath?: string;
  readonly rootNames?: readonly string[];
  readonly virtualFiles?: ReadonlyMap<string, string>;
  /** JSON tsconfig options, including string-valued target and module kinds. */
  readonly compilerOptions?: Readonly<Record<string, unknown>>;
};

/** The compiler names every file with forward slashes, on Windows too. */
export const createProgram = async (options: CreateProgramOptions) => {
  const { compilerOptions } = options;
  const configPath =
    options.configPath === undefined
      ? undefined
      : portablePath(options.configPath);
  const rootNames = options.rootNames?.map((file) => portablePath(file));
  const virtualFiles =
    options.virtualFiles === undefined
      ? undefined
      : new Map(
          [...options.virtualFiles].map(
            ([file, text]) => [portablePath(file), text] as const,
          ),
        );
  const directory =
    configPath === undefined ? process.cwd() : path.dirname(configPath);
  const virtualPath = portablePath(
    path.join(directory, "tsconfig.__script-program__.json"),
  );
  let configText = "{}";
  const api = new API({
    cwd: directory,
    fs: {
      readFile: (fileName) =>
        fileName === virtualPath
          ? configText
          : (virtualFiles?.get(fileName) ?? serverFS.useOS),
      fileExists: (fileName) =>
        fileName === virtualPath || virtualFiles?.has(fileName) === true
          ? true
          : serverFS.useOS,
      directoryExists: serverFS.useOS,
      getAccessibleEntries: serverFS.useOS,
      realpath: (fileName) =>
        fileName === virtualPath || virtualFiles?.has(fileName) === true
          ? serverFS.identity
          : serverFS.useOS,
      stat: serverFS.useOS,
      writeFile: serverFS.error,
      removeFile: serverFS.error,
    },
  });
  const opened = await Result.tryPromise(async () => {
    const parsed =
      configPath === undefined
        ? undefined
        : await api.parseConfigFile(configPath);
    if (parsed !== undefined && parsed.errors.length > 0) {
      panic(parsed.errors.map(({ text }) => text).join("\n"));
    }
    if (configPath === undefined && rootNames === undefined) {
      panic("A script program requires a config path or root names");
    }
    const files =
      rootNames === undefined
        ? parsed?.fileNames
        : [
            ...rootNames,
            ...(parsed?.fileNames.filter((file) => file.endsWith(".d.ts")) ??
              []),
          ];
    configText = JSON.stringify({
      ...(configPath === undefined ? {} : { extends: configPath }),
      ...(compilerOptions === undefined ? {} : { compilerOptions }),
      files,
      include: [],
      ...(parsed?.projectReferences !== undefined
        ? {
            references: parsed.projectReferences.map(
              ({ path: referencePath }) => ({ path: referencePath }),
            ),
          }
        : {}),
    });
    const snapshot = await api.createSnapshot({ openProjects: [virtualPath] });
    const project =
      snapshot.getConfiguredProject(virtualPath) ??
      panic("The script program config did not open");
    const errors = await project.program.getConfigFileParsingDiagnostics();
    if (errors.length > 0) {
      panic(errors.map(({ text }) => text).join("\n"));
    }
    return project;
  });
  if (opened.isErr()) {
    await api.close();
    return panic("Could not open the script program", opened.error);
  }
  return {
    program: opened.value.program,
    checker: opened.value.checker,
    close: async () => {
      await api.close();
    },
  };
};

/**
 * Binds each source alone, the way a one-file program with no lib and no
 * imports binds it: local declarations only, each file in its own module
 * scope. One program serves the whole batch.
 */
const ISOLATED_COMPILER_OPTIONS = {
  noLib: true,
  noResolve: true,
  noEmit: true,
  types: [],
  moduleDetection: "force",
};

// A global augmentation (`declare global { … }`, `export as namespace X`)
// would reach every other file of a shared program, so its file gets one of
// its own. The test is textual and may isolate a file needlessly, never
// share one wrongly.
const GLOBAL_SCOPE_DECLARATION = /\bglobal\s*\{|\bas\s+namespace\b/u;

// Module detection never forces a declaration file into a module: one
// without imports or exports declares globals, so it gets a program too.
// TypeScript reads `.d.ts`, `.d.mts`, `.d.cts` and `name.d.ext.ts` so.
const isDeclarationFile = (file: string) =>
  /\.d\.[cm]?ts$/u.test(file) ||
  (file.endsWith(".ts") && path.basename(file).includes(".d."));

type OpenIsolatedSourcesOptions = {
  /** Source text by absolute path; nothing is read from disk. */
  readonly sources: ReadonlyMap<string, string>;
  readonly allowJs?: boolean;
};

export const openIsolatedSources = async ({
  sources,
  allowJs = false,
}: OpenIsolatedSourcesOptions) => {
  const shared: string[] = [];
  const groups: string[][] = [shared];
  for (const [file, text] of sources) {
    if (isDeclarationFile(file) || GLOBAL_SCOPE_DECLARATION.test(text)) {
      groups.push([file]);
    } else {
      shared.push(file);
    }
  }
  const programs: Awaited<ReturnType<typeof createProgram>>[] = [];
  const owners = new Map<string, (typeof programs)[number]>();
  const close = async () => {
    await Promise.all(programs.map(async (program) => await program.close()));
  };
  const opened = await Result.tryPromise(async () => {
    for (const group of groups.filter((files) => files.length > 0)) {
      const program = await createProgram({
        rootNames: group,
        virtualFiles: sources,
        compilerOptions: { ...ISOLATED_COMPILER_OPTIONS, allowJs },
      });
      programs.push(program);
      for (const file of group) {
        owners.set(file, program);
      }
    }
  });
  if (opened.isErr()) {
    await close();
    return panic("Could not open the isolated sources", opened.error);
  }
  return {
    /** The parsed source and the checker of the program that binds it. */
    open: async (file: string) => {
      const owner =
        owners.get(file) ?? panic(`Not an isolated source: ${file}`);
      const source =
        (await owner.program.getSourceFile(portablePath(file))) ??
        panic(`The isolated program did not parse ${file}`);
      return { source, checker: owner.checker };
    },
    close,
  };
};

// The node kinds the checker can name a symbol at: names, property
// accesses, literals that name a module or member, and the keywords and
// meta properties it resolves. It answers no symbol for any other kind.
const SYMBOL_LOCATION_KINDS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.Identifier,
  ts.SyntaxKind.PrivateIdentifier,
  ts.SyntaxKind.PropertyAccessExpression,
  ts.SyntaxKind.QualifiedName,
  ts.SyntaxKind.ComputedPropertyName,
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.NumericLiteral,
  ts.SyntaxKind.ThisKeyword,
  ts.SyntaxKind.ThisType,
  ts.SyntaxKind.SuperKeyword,
  ts.SyntaxKind.ConstructorKeyword,
  ts.SyntaxKind.DefaultKeyword,
  ts.SyntaxKind.FunctionKeyword,
  ts.SyntaxKind.EqualsGreaterThanToken,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.ClassKeyword,
  ts.SyntaxKind.ImportType,
  ts.SyntaxKind.ExportKeyword,
  ts.SyntaxKind.ImportKeyword,
  ts.SyntaxKind.NewKeyword,
  ts.SyntaxKind.MetaProperty,
  ts.SyntaxKind.JsxNamespacedName,
]);

/** What the checker binds in one source, read without further requests. */
export type SourceBindings = {
  readonly symbolAt: (node: ts.Node) => CompilerSymbol | undefined;
  readonly shorthandValueSymbol: (
    node: ts.ShorthandPropertyAssignment,
  ) => CompilerSymbol | undefined;
  readonly declarationsOf: (
    symbol: CompilerSymbol,
  ) => readonly ts.Declaration[];
  readonly valueDeclarationOf: (
    symbol: CompilerSymbol,
  ) => ts.Declaration | undefined;
};

/**
 * Asks the checker once for every symbol location in `source`, every
 * shorthand property's value symbol and their declarations, so a reader
 * can follow bindings synchronously. Symbols compare by identity: they come
 * from one program.
 */
export const bindSource = async (
  checker: Checker,
  source: ts.SourceFile,
): Promise<SourceBindings> => {
  const locations: ts.Node[] = [];
  const shorthands: ts.ShorthandPropertyAssignment[] = [];
  const collect = (node: ts.Node): void => {
    if (SYMBOL_LOCATION_KINDS.has(node.kind)) {
      locations.push(node);
    }
    if (ts.isShorthandPropertyAssignment(node)) {
      shorthands.push(node);
    }
    node.forEachChild(collect);
  };
  source.forEachChild(collect);
  const located = await checker.getSymbolAtLocation(locations);
  const symbols = new Map(
    locations.map((node, index) => [node, located[index]]),
  );
  const shorthandSymbols = new Map(
    await Promise.all(
      shorthands.map(
        async (node) =>
          [
            node,
            await checker.getShorthandAssignmentValueSymbol(node),
          ] as const,
      ),
    ),
  );
  const resolve = async <Resolved extends ts.Node>(
    handle: NodeHandle<Resolved>,
  ): Promise<Resolved> =>
    (await handle.resolve()) ?? panic("Missing symbol declaration");
  const declarations = new Map<
    CompilerSymbol,
    { all: readonly ts.Declaration[]; value: ts.Declaration | undefined }
  >();
  for (const symbol of new Set([
    ...symbols.values(),
    ...shorthandSymbols.values(),
  ])) {
    if (symbol !== undefined) {
      declarations.set(symbol, {
        all: await Promise.all(symbol.declarations.map(resolve)),
        value:
          symbol.valueDeclaration === undefined
            ? undefined
            : await resolve(symbol.valueDeclaration),
      });
    }
  }
  const declared = (symbol: CompilerSymbol) =>
    declarations.get(symbol) ?? panic(`Unbound symbol: ${symbol.name}`);
  return {
    symbolAt: (node) => {
      if (!SYMBOL_LOCATION_KINDS.has(node.kind)) {
        return undefined;
      }
      return symbols.has(node)
        ? symbols.get(node)
        : panic("The node is not part of the bound source");
    },
    shorthandValueSymbol: (node) =>
      shorthandSymbols.has(node)
        ? shorthandSymbols.get(node)
        : panic("The shorthand property is not part of the bound source"),
    declarationsOf: (symbol) => declared(symbol).all,
    valueDeclarationOf: (symbol) => declared(symbol).value,
  };
};

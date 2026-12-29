/**
 * The standalone scripts whose own work can read the publisher request gate,
 * and whether each registers one before that work.
 *
 * Reach is followed name by name, not module by module: from the statements a
 * script runs, through the declarations they name, across imports, until one
 * names the gate. A module that merely shares a file with a publisher client
 * therefore does not count. A name stands for its whole declaration, so the
 * walk reports too much rather than too little. An import it cannot follow, and
 * a module that is neither plainly a script nor plainly a library, are reported
 * apart; what it cannot see is a function handed over at run time by a module
 * the script never names.
 */
import { panic, Result } from "better-result";
import { readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";

import { pushEach } from "@stll/collections";
import { isPathInside, repoRelativePath } from "@stll/portable-path";

import { workingTreePaths } from "../packages/scripts/src/git-tracked-paths.ts";
import {
  type Node,
  parseSource,
  type Statement,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";

export const PUBLISHER_GATE_HOOK =
  "packages/case-law-ingestion-core/src/publisher-request-gate-hook.ts";
/**
 * The module that owns the shared publisher gate. Loading it registers
 * nothing: each process calls the registration once, and the gate hook refuses
 * every publisher request until then.
 */
export const PUBLISHER_GATE_INSTALLER =
  "apps/api/src/lib/rate-limit/publisher-request-gate.ts";

/** Bundles that register from the module that starts their paced command. */
export const PUBLISHER_GATE_REGISTRARS: ReadonlyMap<string, string> = new Map([
  [
    "apps/legal-atlas-runner/src/index.ts",
    "apps/legal-atlas-runner/src/runners/case-law-ingest.ts",
  ],
]);

const GATE_READER = "getPublisherRequestGate";
const GATE_WRITER = "registerPublisherRequestGate";
/** Every export that puts a gate in force; the second only for test files. */
const GATE_INSTALLERS: ReadonlySet<string> = new Set([
  GATE_WRITER,
  "setTestFilePublisherGate",
]);

/** The shared gate, or a fake for a script whose requests are recorded. */
const REGISTRATIONS: ReadonlySet<string> = new Set([
  GATE_WRITER,
  "registerSharedPublisherGate",
]);

/** Declaration files load nothing, so they are no source. */
const SOURCE_FILE = /(?<!\.d)\.[cm]?tsx?$/u;
const NOT_A_SCRIPT = /\.(?:test|spec|tear|type-test)\.[cm]?tsx?$/u;
const EVERY_EXPORT = "*";
/**
 * Text that may be an `import()` of something other than a plain string, which
 * an import scan leaves out. Comments and strings match it too.
 */
const MAYBE_COMPUTED_IMPORT =
  /\bimport\s*(?:\/[*/]|\.(?!\s*meta\b)|\((?!\s*(?:"[^"\\\n]*"|'[^'\\\n]*')\s*[,)]))/u;
const PLAIN_STRING = /^(["'])[^\\]*\1$/u;

const FUNCTION_NODES: ReadonlySet<string> = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
]);
/** Code under one of these may be skipped, whatever the script was asked. */
const CONDITIONAL_NODES: ReadonlySet<string> = new Set([
  "CatchClause",
  "ConditionalExpression",
  "DoWhileStatement",
  "ForInStatement",
  "ForOfStatement",
  "ForStatement",
  "IfStatement",
  "LogicalExpression",
  "SwitchCase",
  "WhileStatement",
]);

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

type Source = { specifier: string; name: string };

type Module = {
  /** Local name to the export it is imported from. */
  imports: Map<string, Source>;
  /** Exported name to a local name, or to the export it passes on. */
  exports: Map<string, string | Source>;
  /** Modules whose every export this one passes on. */
  stars: string[];
  /** Top-level name to the nodes that make up what it stands for. */
  bindings: Map<string, Node[]>;
  /** Statements that run when the module loads and declare nothing. */
  effects: Statement[];
  /** Whether the module asks if it is the one the process was started with. */
  asksMain: boolean;
};

const patternNames = (pattern: Node): string[] => {
  const names: string[] = [];
  walk(pattern, (node, ancestors) => {
    if (node.type !== "Identifier") {
      return;
    }
    const parent = ancestors.at(-1);
    const isKey =
      parent?.type === "Property" && parent.key === node && !parent.shorthand;
    if (!isKey) {
      names.push(node.name);
    }
  });
  return names;
};

const exportedName = (node: Node): string => {
  if (node.type === "Identifier") {
    return node.name;
  }
  return node.type === "Literal" && typeof node.value === "string"
    ? node.value
    : panic(`Unknown export name node ${node.type}`);
};

const isMainTest = (node: Node): boolean =>
  node.type === "MemberExpression" &&
  node.object.type === "MetaProperty" &&
  node.property.type === "Identifier" &&
  node.property.name === "main";

const awaitsWhileLoading = (declaration: Node): boolean => {
  let awaits = false;
  walk(declaration, (node) => {
    if (FUNCTION_NODES.has(node.type)) {
      return "skip-children";
    }
    awaits ||= node.type === "AwaitExpression";
    return undefined;
  });
  return awaits;
};

const readSource = (root: string, file: string) => ({
  loader: file.endsWith("x") ? transpilers.tsx : transpilers.ts,
  text: readFileSync(path.join(root, file), "utf-8").replace(/^#![^\n]*/u, ""),
});

/** Whether an import scan names every module the source can load. */
const namesEveryImport = ({
  loader,
  text,
}: ReturnType<typeof readSource>): boolean => {
  const code = loader.transformSync(text);
  return parseSource("module.js", code).module.dynamicImports.every(
    ({ moduleRequest: { start, end } }) =>
      PLAIN_STRING.test(code.slice(start, end)),
  );
};

/** What a parse of a file gives; one that fails stops the walk by its name. */
const parsed = <T>(file: string, parse: () => Awaited<T>): T => {
  const result = Result.try(parse);
  return Result.isError(result)
    ? panic(`Cannot parse ${file}`, result.error)
    : result.value;
};

const readModule = ({
  loader,
  text,
}: ReturnType<typeof readSource>): Module => {
  // Types and the imports only they use are gone from the transpiled code.
  const code = loader.transformSync(text);
  const { program } = parseSource("module.js", code);
  const module: Module = {
    imports: new Map(),
    exports: new Map(),
    stars: [],
    bindings: new Map(),
    effects: [],
    asksMain: false,
  };
  if (code.includes(".main")) {
    walk(program, (node) => {
      module.asksMain ||= isMainTest(node);
    });
  }
  const bind = (name: string, node: Node) => {
    const nodes = module.bindings.get(name);
    if (nodes === undefined) {
      module.bindings.set(name, [node]);
    } else {
      nodes.push(node);
    }
  };
  /** The names a declaration binds. */
  const declare = (node: Node): string[] => {
    if (node.type === "VariableDeclaration") {
      return node.declarations.flatMap((declarator) => {
        const names = patternNames(declarator.id);
        for (const name of names) {
          bind(name, declarator);
        }
        return names;
      });
    }
    if (
      (node.type === "FunctionDeclaration" ||
        node.type === "ClassDeclaration") &&
      node.id !== null
    ) {
      bind(node.id.name, node);
      return [node.id.name];
    }
    return [];
  };
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers) {
        let name = EVERY_EXPORT;
        if (specifier.type === "ImportDefaultSpecifier") {
          name = "default";
        } else if (specifier.type === "ImportSpecifier") {
          name = exportedName(specifier.imported);
        }
        module.imports.set(specifier.local.name, {
          specifier: statement.source.value,
          name,
        });
      }
    } else if (statement.type === "ExportAllDeclaration") {
      const { exported, source } = statement;
      if (exported === null) {
        module.stars.push(source.value);
      } else {
        module.exports.set(exportedName(exported), {
          specifier: source.value,
          name: EVERY_EXPORT,
        });
      }
    } else if (statement.type === "ExportNamedDeclaration") {
      const { declaration, source, specifiers } = statement;
      for (const { exported, local } of specifiers) {
        const name = exportedName(local);
        module.exports.set(
          exportedName(exported),
          source === null ? name : { specifier: source.value, name },
        );
      }
      if (declaration !== null) {
        for (const name of declare(declaration)) {
          module.exports.set(name, name);
        }
        if (awaitsWhileLoading(declaration)) {
          module.effects.push(statement);
        }
      }
    } else if (statement.type === "ExportDefaultDeclaration") {
      bind("default", statement.declaration);
      module.exports.set("default", "default");
    } else if (
      statement.type === "FunctionDeclaration" ||
      statement.type === "ClassDeclaration"
    ) {
      declare(statement);
    } else if (statement.type === "VariableDeclaration") {
      declare(statement);
      if (awaitsWhileLoading(statement)) {
        module.effects.push(statement);
      }
    } else {
      module.effects.push(statement);
    }
  }
  return module;
};

/**
 * The exports an `await import()` takes: the names it is destructured into,
 * else every one.
 */
const dynamicallyImported = (ancestors: readonly Node[]): string[] => {
  const declarator = ancestors.at(-2);
  if (
    ancestors.at(-1)?.type !== "AwaitExpression" ||
    declarator?.type !== "VariableDeclarator" ||
    declarator.id.type !== "ObjectPattern"
  ) {
    return [EVERY_EXPORT];
  }
  return declarator.id.properties.map((property) =>
    property.type === "Property" && !property.computed
      ? exportedName(property.key)
      : EVERY_EXPORT,
  );
};

/** The specifier an `import()` names; none for one it computes. */
const literalSpecifier = (source: Node): string | undefined => {
  if (source.type === "Literal" && typeof source.value === "string") {
    return source.value;
  }
  return source.type === "TemplateLiteral" && source.expressions.length === 0
    ? (source.quasis.at(0)?.value.cooked ?? undefined)
    : undefined;
};

type NamesRead = {
  names: ReadonlySet<string>;
  imported: readonly Source[];
  computesImport: boolean;
};

const readNames = (root: Node): NamesRead => {
  const names = new Set<string>();
  const imported: Source[] = [];
  let computesImport = false;
  walk(root, (node, ancestors) => {
    if (node.type === "ImportExpression") {
      const specifier = literalSpecifier(node.source);
      if (specifier === undefined) {
        computesImport = true;
      } else {
        for (const name of dynamicallyImported(ancestors)) {
          imported.push({ specifier, name });
        }
      }
      return;
    }
    if (node.type !== "Identifier") {
      return;
    }
    const parent = ancestors.at(-1);
    const isMember =
      parent?.type === "MemberExpression" &&
      parent.property === node &&
      !parent.computed;
    const isKey =
      parent?.type === "Property" &&
      parent.key === node &&
      !parent.computed &&
      !parent.shorthand;
    if (!isMember && !isKey) {
      names.add(node.name);
    }
  });
  return { names, imported, computesImport };
};

const namesRead = new WeakMap<Node, NamesRead>();
/** The names a node reads, and what it imports while it runs. */
const namesIn = (root: Node): NamesRead => {
  let read = namesRead.get(root);
  if (read === undefined) {
    read = readNames(root);
    namesRead.set(root, read);
  }
  return read;
};

/** Whether code runs in every run of the process its module starts. */
const isUnconditional = (ancestors: readonly Node[], code: Node): boolean => {
  let child = code;
  for (const node of ancestors.toReversed()) {
    const runs =
      !CONDITIONAL_NODES.has(node.type) ||
      (node.type === "IfStatement" &&
        (node.test === child ||
          (isMainTest(node.test) && node.consequent === child))) ||
      (node.type === "LogicalExpression" && node.left === child);
    if (!runs) {
      return false;
    }
    child = node;
  }
  return true;
};

/** Whether a module only runs code when it is the one that was started. */
const isUnderMainTest = (ancestors: readonly Node[], code: Node): boolean =>
  ancestors.some(
    (node, depth) =>
      FUNCTION_NODES.has(node.type) ||
      (node.type === "IfStatement" &&
        isMainTest(node.test) &&
        node.consequent === (ancestors[depth + 1] ?? code)),
  );

/** The statements ahead of some code, in each block around it. */
const statementsBefore = (ancestors: readonly Node[], code: Node): Node[] =>
  ancestors.flatMap((node, depth): Node[] => {
    if (node.type !== "BlockStatement") {
      return [];
    }
    const inside = ancestors[depth + 1] ?? code;
    const at = node.body.findIndex(({ start }) => start === inside.start);
    return node.body.slice(0, at);
  });

export type PublisherGateScript = {
  file: string;
  /** The names from the script to the gate reader, one per step. */
  through: string[];
  registration:
    | { type: "first" }
    | { type: "none" }
    /** Registered, but not on every run, or not before work that needs it. */
    | { type: "misplaced"; reason: string };
};

/** Why the walk cannot say what a module does. */
type UnfollowedReason =
  | "computes an import"
  /** Its statements reach the gate, and other modules can import it. */
  | "works while it loads beside its exports";

type FindPublisherGateScriptsOptions = {
  /** Modules whose publisher requests belong to another process. */
  passOver?: ReadonlySet<string>;
  root: string;
  /** Repo-relative sources to look for scripts and importers in. */
  files?: readonly string[];
};

/** Sources that can load the API or the case-law code, tests included. */
const repositorySources = (root: string): string[] =>
  workingTreePaths(root, {
    pathspecs: ["apps/api", "apps/legal-atlas-runner", "packages", "scripts"],
  }).filter((file) => SOURCE_FILE.test(file));

/** Reads modules and the imports between them, each once. */
const createModuleReader = (root: string) => {
  const modules = new Map<string, Module>();
  const moduleOf = (file: string): Module => {
    let module = modules.get(file);
    if (module === undefined) {
      const source = readSource(root, file);
      module = parsed(file, () => readModule(source));
      modules.set(file, module);
    }
    return module;
  };
  /** What an import scan says a module loads, for its names or its effects. */
  const scan = (file: string) => {
    const { loader, text } = readSource(root, file);
    return {
      specifiers: parsed(file, () => loader.scanImports(text)).map(
        ({ path: specifier }) => specifier,
      ),
      mayComputeImport: MAYBE_COMPUTED_IMPORT.test(text),
    };
  };
  const computesImport = (file: string): boolean => {
    const source = readSource(root, file);
    return parsed(file, () => !namesEveryImport(source));
  };
  type Target =
    { type: "source"; file: string } | { type: "dependency" | "missing" };
  const DEPENDENCY: Target = { type: "dependency" };
  /** What a resolved path is; many specifiers lead to one. */
  const sourceAt = new Map<string, Target>();
  const targetAt = (resolved: string): Target =>
    sourceAt.getOrInsertComputed(resolved, () => {
      const real = realpathSync(resolved);
      return isPathInside(root, real) &&
        !real.includes("/node_modules/") &&
        SOURCE_FILE.test(real)
        ? { type: "source", file: repoRelativePath(root, real) }
        : DEPENDENCY;
    });
  /** Per folder, what each specifier written in it names. */
  const targets = new Map<string, Map<string, Target>>();
  const targetOf = (importer: string, specifier: string): Target => {
    const folder = path.dirname(importer);
    return targets
      .getOrInsertComputed(folder, () => new Map())
      .getOrInsertComputed(specifier, () => {
        if (
          isBuiltin(specifier) ||
          specifier === "bun" ||
          specifier.startsWith("bun:")
        ) {
          return DEPENDENCY;
        }
        try {
          return targetAt(Bun.resolveSync(specifier, path.join(root, folder)));
        } catch {
          return { type: "missing" };
        }
      });
  };
  /** Modules with an import that resolves to no file. */
  const unresolved = new Set<string>();
  /** The repository source a specifier names; none for a dependency. */
  const resolve = (importer: string, specifier: string) => {
    const target = targetOf(importer, specifier);
    if (target.type === "missing") {
      unresolved.add(importer);
    }
    return target.type === "source" ? target.file : undefined;
  };
  return { computesImport, moduleOf, resolve, scan, targetOf, unresolved };
};

type ReadImportGraphOptions = {
  targets?: readonly string[];
  files: readonly string[];
  passOver: ReadonlySet<string>;
  reader: ReturnType<typeof createModuleReader>;
};

/**
 * Who loads a module, and who takes the hook's registration. The edges come
 * from an import scan of the listed files and all they load; only a module
 * that can matter to an answer is parsed.
 */
const readImportGraph = ({
  targets: ownerFiles = [PUBLISHER_GATE_HOOK],
  files,
  passOver,
  reader: { computesImport, moduleOf, scan, targetOf },
}: ReadImportGraphOptions) => {
  const listed = new Set(files);
  const importers = new Map<string, string[]>();
  /** Modules with an import that resolves to no file. */
  const incomplete = new Set<string>();
  const mayComputeImport: string[] = [];
  const loaded = new Set<string>();
  /** Adds what some files load, themselves or through another. */
  const load = (roots: readonly string[]) => {
    const queue = new Set(roots);
    // The walk adds to the set it iterates.
    for (const file of queue) {
      if (loaded.has(file)) {
        continue;
      }
      loaded.add(file);
      const scanned = scan(file);
      for (const specifier of scanned.specifiers) {
        const imported = targetOf(file, specifier);
        if (imported.type === "source") {
          importers.getOrInsertComputed(imported.file, () => []).push(file);
          queue.add(imported.file);
        } else if (imported.type === "missing") {
          incomplete.add(file);
        }
      }
      if (scanned.mayComputeImport) {
        mayComputeImport.push(file);
      }
    }
  };
  // The walk starts from no test; tests wait for a question about importers.
  load(files.filter((file) => !NOT_A_SCRIPT.test(file)));
  /** Modules whose scan leaves out where they lead. */
  const openEnded = [...incomplete, ...mayComputeImport.filter(computesImport)];
  /** Some modules and all that load them, themselves or through another. */
  const withImporters = (
    targets: readonly string[],
    stopAt: ReadonlySet<string> = new Set(),
  ): Set<string> => {
    const found = new Set(targets);
    // The walk adds to the set it iterates.
    for (const file of found) {
      if (!stopAt.has(file)) {
        for (const importer of importers.get(file) ?? []) {
          found.add(importer);
        }
      }
    }
    return found;
  };
  /** The files that load a module, themselves or through another; tests too. */
  const importersOf = (target: string): string[] => {
    load(files);
    return [...withImporters([target])].filter(
      (file) => file !== target && listed.has(file),
    );
  };
  /** The sources that take the hook's registration, under any name. */
  const registrars = (): string[] =>
    [...new Set(importers.get(PUBLISHER_GATE_HOOK))].filter((file) => {
      if (!listed.has(file) || NOT_A_SCRIPT.test(file)) {
        return false;
      }
      const { exports, imports, stars } = moduleOf(file);
      return [
        ...imports.values(),
        ...exports.values(),
        ...stars.map((specifier) => ({ specifier, name: EVERY_EXPORT })),
      ].some((source) => {
        if (
          typeof source === "string" ||
          (!GATE_INSTALLERS.has(source.name) && source.name !== EVERY_EXPORT)
        ) {
          return false;
        }
        const target = targetOf(file, source.specifier);
        return target.type === "source" && target.file === PUBLISHER_GATE_HOOK;
      });
    });
  /**
   * Every module from which the walk can arrive at the gate, or at an import
   * it has to report: from any other it finds nothing.
   */
  const worthWalking = withImporters([...ownerFiles, ...openEnded], passOver);
  return { importersOf, registrars, worthWalking };
};

type Step = { file: string; name: string; from: Step | undefined };

type CreateGateWalkOptions = {
  matches?: (file: string, name: string) => boolean;
  passOver: ReadonlySet<string>;
  reader: ReturnType<typeof createModuleReader>;
  /** Told each module that computes an import the walk meets. */
  unfollowed: Map<string, UnfollowedReason>;
  worthWalking: ReadonlySet<string>;
};

/** Finds the first path from some nodes of a module to the gate reader. */
const createGateWalk = ({
  matches = (file, name) =>
    file === PUBLISHER_GATE_HOOK && name === `export ${GATE_READER}`,
  passOver,
  reader: { moduleOf, resolve },
  unfollowed,
  worthWalking,
}: CreateGateWalkOptions) => {
  /** Names an earlier walk followed to their end without meeting the gate. */
  const exhausted = new Set<string>();
  return (start: string, nodes: readonly Node[]): string[] | undefined => {
    const seen = new Set<string>();
    const queue: Step[] = [];
    const push = (file: string, name: string, from: Step | undefined) => {
      const key = `${file}\0${name}`;
      if (!seen.has(key) && !exhausted.has(key)) {
        seen.add(key);
        queue.push({ file, name, from });
      }
    };
    const pushExport = (
      importer: string,
      { specifier, name }: Source,
      from: Step | undefined,
    ) => {
      const target = resolve(importer, specifier);
      if (
        target !== undefined &&
        worthWalking.has(target) &&
        !passOver.has(target)
      ) {
        push(target, `export ${name}`, from);
      }
    };
    const read = (file: string, node: Node, from: Step | undefined) => {
      const { names, imported, computesImport } = namesIn(node);
      if (computesImport) {
        unfollowed.set(file, "computes an import");
      }
      const { bindings, imports } = moduleOf(file);
      for (const name of names) {
        const source = imports.get(name);
        if (source !== undefined) {
          pushExport(file, source, from);
        } else if (bindings.has(name)) {
          push(file, name, from);
        }
      }
      for (const source of imported) {
        pushExport(file, source, from);
      }
    };
    for (const node of nodes) {
      read(start, node, undefined);
    }
    // The walk appends to the queue it iterates.
    for (const step of queue) {
      const { file, name } = step;
      if (matches(file, name)) {
        const steps: string[] = [];
        for (let at: Step | undefined = step; at !== undefined; at = at.from) {
          steps.unshift(`${at.file}: ${at.name}`);
        }
        return steps;
      }
      const module = moduleOf(file);
      if (!name.startsWith("export ")) {
        for (const node of module.bindings.get(name) ?? []) {
          read(file, node, step);
        }
        // What the module does to the binding is part of what it stands for.
        for (const effect of module.effects) {
          if (namesIn(effect).names.has(name)) {
            read(file, effect, step);
          }
        }
        continue;
      }
      const exported = name.slice("export ".length);
      if (exported === EVERY_EXPORT) {
        for (const each of module.exports.keys()) {
          push(file, `export ${each}`, step);
        }
      }
      const target = module.exports.get(exported);
      if (typeof target === "string") {
        const source = module.imports.get(target);
        if (source === undefined) {
          push(file, target, step);
        } else {
          pushExport(file, source, step);
        }
      } else if (target !== undefined) {
        pushExport(file, target, step);
      } else {
        for (const specifier of module.stars) {
          pushExport(file, { specifier, name: exported }, step);
        }
      }
    }
    for (const key of seen) {
      exhausted.add(key);
    }
    return undefined;
  };
};

/** Follow only names a command uses. Shared modules also export unrelated writers. */
export const commandsReachingOwners = (
  root: string,
  files: string[],
  owners: readonly { file: string; owner: string }[],
) => {
  const reader = createModuleReader(realpathSync(root));
  const passOver = new Set<string>();
  const targets = owners.map(({ file }) => file);
  const names = new Set(
    owners.map(
      ({ file, owner }) =>
        `${file}#${owner.split(".").at(0) ?? panic("Missing owner")}`,
    ),
  );
  const { worthWalking } = readImportGraph({
    files,
    reader,
    passOver,
    targets,
  });
  const pathToOwner = createGateWalk({
    reader,
    passOver,
    worthWalking,
    unfollowed: new Map(),
    matches: (file, name) =>
      names.has(`${file}#${name.replace(/^export /u, "")}`),
  });
  return files.filter(
    (file) =>
      worthWalking.has(file) &&
      pathToOwner(file, reader.moduleOf(file).effects) !== undefined,
  );
};

export const findPublisherGateScripts = ({
  root: directory,
  files,
  passOver = new Set(),
}: FindPublisherGateScriptsOptions) => {
  const root = realpathSync(directory);
  const reader = createModuleReader(root);
  const { moduleOf, unresolved } = reader;
  const listed = files ?? repositorySources(root);
  const { importersOf, registrars, worthWalking } = readImportGraph({
    files: listed,
    passOver,
    reader,
  });
  const sources = listed.filter(
    (file) => !NOT_A_SCRIPT.test(file) && worthWalking.has(file),
  );
  const unfollowed = new Map<string, UnfollowedReason>();

  const pathToGate = createGateWalk({
    passOver,
    reader,
    unfollowed,
    worthWalking,
  });

  type Registration = PublisherGateScript["registration"];
  const misplaced = (reason: string): Registration => ({
    type: "misplaced",
    reason,
  });
  /**
   * Where a module calls one of `callees`. A call inside a function the module
   * names counts where that function is called; for a library, whose callers
   * are elsewhere, the function itself is the place.
   */
  const placeOf = (
    file: string,
    callees: ReadonlySet<string>,
    kind: "library" | "script",
    followed: ReadonlySet<string> = new Set(),
  ): Registration => {
    const { asksMain, bindings, effects, exports } = moduleOf(file);
    const places: Registration[] = [];
    const place = (body: Node, call: Node, ancestors: readonly Node[]) => {
      if (!isUnconditional(ancestors, call)) {
        return misplaced("registers only in a branch");
      }
      if ((asksMain || exports.size > 0) && !isUnderMainTest(ancestors, call)) {
        return misplaced("registers in every process that imports it");
      }
      const position = effects.findIndex(({ start }) => start === body.start);
      // A binding's initializer runs in its turn, unless it is a function.
      const runsWhileLoading =
        position !== -1 ||
        !ancestors.some(({ type }) => FUNCTION_NODES.has(type));
      const earlier: Node[] = runsWhileLoading
        ? effects.filter(({ end }) => end <= body.start)
        : [];
      pushEach(earlier, statementsBefore(ancestors, call));
      const work = pathToGate(file, earlier);
      if (work !== undefined) {
        return misplaced(`registers after ${work.at(0) ?? "other work"}`);
      }
      const owner = [...bindings].find(([, nodes]) =>
        nodes.includes(body),
      )?.[0];
      if (owner === undefined || runsWhileLoading || kind === "library") {
        return { type: "first" } as const;
      }
      return followed.has(owner)
        ? misplaced("registers only when it calls itself")
        : placeOf(file, new Set([owner]), kind, new Set([...followed, owner]));
    };
    for (const body of new Set<Node>([
      ...effects,
      ...[...bindings.values()].flat(),
    ])) {
      walk(body, (node, ancestors) => {
        if (
          node.type === "CallExpression" &&
          node.callee.type === "Identifier" &&
          callees.has(node.callee.name)
        ) {
          places.push(place(body, node, ancestors));
        }
      });
    }
    return (
      places.find(({ type }) => type === "first") ??
      places.at(0) ?? { type: "none" }
    );
  };

  const scripts = sources.flatMap((file): PublisherGateScript[] => {
    const { asksMain, effects, exports } = moduleOf(file);
    const through = effects.length > 0 ? pathToGate(file, effects) : undefined;
    if (through === undefined) {
      return [];
    }
    if (!asksMain && exports.size > 0) {
      unfollowed.set(file, "works while it loads beside its exports");
      return [];
    }
    return [
      {
        file,
        through,
        registration: placeOf(file, REGISTRATIONS, "script"),
      },
    ];
  });
  return {
    scripts,
    unfollowed,
    importersOf,
    registrars,
    unresolved,
    /** Where a module a script starts registers the gate for it. */
    registrationIn: (file: string) => placeOf(file, REGISTRATIONS, "library"),
  };
};

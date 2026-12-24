import { readFileSync } from "node:fs";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";
import {
  type ImportDeclaration,
  isTypeSyntax,
  type ModuleExportName,
  type Node,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

/**
 * The owners whose call is a write whatever a route declares: metering,
 * admission, model dispatch and account deletion. A route that reaches one
 * is not a read.
 */
const ROUTE_WRITE_OWNERS = {
  metering: [
    "lib/api-handlers.ts#authorizeHandlerUsage",
    "lib/api-handlers.ts#authorizeHandlerUsageLane",
    "lib/usage/usage-ledger.ts#recordUsageEvent",
  ],
  admission: [
    "lib/api-handlers.ts#admitFiniteAction",
    "lib/rate-limit/model-dispatch-admission.ts#admitModelDispatch",
  ],
  model: [
    "lib/tanstack-ai-generate.ts#generateTanStackTextForTask",
    "lib/tanstack-ai-generate.ts#streamTanStackTextForTask",
    "lib/tanstack-ai-generate.ts#generateTanStackObjectForTask",
    "lib/tanstack-ai-generate.ts#streamTanStackObjectForTask",
    "lib/tanstack-ai-generate.ts#streamTanStackChatRun",
    "lib/tanstack-ai-generate.ts#generateTanStackChatObject",
  ],
  delete: ["lib/delete-account.ts#verifyAndDeleteUser"],
} as const;

const OWNER_KINDS = ["metering", "admission", "model", "delete"] as const;

/**
 * Files whose declarations call the owners for every route that opts in by
 * config (the handler factories and the HTTP layer). The walk stops there:
 * the config census judges those routes, and walking through would make
 * every route reach every owner.
 */
const SHARED_FACTORY_FILES = [
  "lib/api-handlers.ts",
  "lib/endpoints.ts",
] as const;
const SHARED_FACTORY_DIRS = ["http/"] as const;

/**
 * Declarations that build tools without calling them. A tool runs in the
 * chat run or the MCP dispatch, which meter by config; a route that only
 * lists the tools or their names reaches no owner through them.
 */
const TOOL_SET_BOUNDARIES = [
  "mcp/static-tool-definitions.ts#DEFAULT_MCP_TOOL_DEFINITIONS",
  "handlers/chat/tools/chat-tools.ts#buildChatTools",
] as const;

const SOURCE_ROOT = path.resolve(import.meta.dir, "../..");

/** A top-level declaration, `file#name`, the file relative to `src/`. */
type DeclarationKey = string;

type Binding = { file: string; name: string };

type ParsedFile = {
  /** Exported name to the binding it re-exports from another file. */
  reexports: Map<string, Binding>;
  /** Files whose every export this file re-exports. */
  starExports: string[];
  /** Top-level declarations and the bindings each one names. */
  declarations: Map<string, Binding[]>;
};

const specifierBase = (from: string, specifier: string) => {
  if (specifier.startsWith("@/api/")) {
    return path.join(SOURCE_ROOT, specifier.slice("@/api/".length));
  }
  if (specifier.startsWith(".")) {
    return path.resolve(path.dirname(path.join(SOURCE_ROOT, from)), specifier);
  }
  // A package: outside the API's source, so outside the walk.
  return undefined;
};

const resolveSpecifier = (from: string, specifier: string) => {
  const base = specifierBase(from, specifier);
  if (base === undefined) {
    return undefined;
  }
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
  ]) {
    if (/\.tsx?$/u.test(candidate) && Bun.file(candidate).size > 0) {
      return repoRelativePath(SOURCE_ROOT, candidate);
    }
  }
  return undefined;
};

const isTypeOnlyImport = (declaration: ImportDeclaration) =>
  declaration.importKind === "type";

const exportName = (name: ModuleExportName) =>
  name.type === "Literal" ? name.value : name.name;

/** An identifier a declaration names, and the access it sits in. */
type NamedIdentifier = {
  name: string;
  /** The name after a non-computed `.`: a property, not a binding. */
  member: boolean;
  /** For a member, the identifier before the `.`, if it is one. */
  object: string | undefined;
};

const parseFile = (file: string): ParsedFile => {
  const text = readFileSync(path.join(SOURCE_ROOT, file), "utf-8");
  const { program } = parseSource(file, text);
  const parsed: ParsedFile = {
    reexports: new Map(),
    starExports: [],
    declarations: new Map(),
  };
  const imports = new Map<string, Binding>();
  const declarations = new Map<string, Node[]>();
  const declare = (name: string, node: Node) => {
    declarations.set(name, [...(declarations.get(name) ?? []), node]);
  };
  const declareFunctionOrClass = (statement: Node, isDefault: boolean) => {
    if (
      (statement.type === "FunctionDeclaration" && statement.body !== null) ||
      statement.type === "ClassDeclaration"
    ) {
      if (statement.id !== null) {
        declare(statement.id.name, statement);
      }
      if (isDefault) {
        declare("default", statement);
      }
    }
  };
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      if (isTypeOnlyImport(statement)) {
        continue;
      }
      const target = resolveSpecifier(file, statement.source.value);
      if (target === undefined) {
        continue;
      }
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportDefaultSpecifier") {
          imports.set(specifier.local.name, { file: target, name: "default" });
        } else if (specifier.type === "ImportNamespaceSpecifier") {
          imports.set(specifier.local.name, { file: target, name: "*" });
        } else if (specifier.importKind !== "type") {
          imports.set(specifier.local.name, {
            file: target,
            name: exportName(specifier.imported),
          });
        }
      }
      continue;
    }
    if (statement.type === "ExportAllDeclaration") {
      // `export * as name` is a namespace export, not a star re-export.
      if (statement.exportKind === "type" || statement.exported !== null) {
        continue;
      }
      const target = resolveSpecifier(file, statement.source.value);
      if (target !== undefined) {
        parsed.starExports.push(target);
      }
      continue;
    }
    if (statement.type === "ExportNamedDeclaration") {
      // oxc marks `export declare const` as a type export too; only
      // `export type { … }` is one.
      const { declaration } = statement;
      if (declaration !== null) {
        if (declaration.type === "VariableDeclaration") {
          for (const declarator of declaration.declarations) {
            if (declarator.id.type === "Identifier") {
              declare(declarator.id.name, declarator);
            }
          }
        }
        declareFunctionOrClass(declaration, false);
        continue;
      }
      if (statement.exportKind === "type") {
        continue;
      }
      const target =
        statement.source === null
          ? undefined
          : resolveSpecifier(file, statement.source.value);
      for (const specifier of statement.specifiers) {
        if (specifier.exportKind === "type") {
          continue;
        }
        const exported = exportName(specifier.exported);
        if (target === undefined) {
          declare(exported, specifier);
        } else {
          parsed.reexports.set(exported, {
            file: target,
            name: exportName(specifier.local),
          });
        }
      }
      continue;
    }
    if (statement.type === "ExportDefaultDeclaration") {
      const { declaration } = statement;
      if (
        declaration.type === "FunctionDeclaration" ||
        declaration.type === "ClassDeclaration"
      ) {
        declareFunctionOrClass(declaration, true);
      } else if (
        declaration.type !== "TSInterfaceDeclaration" &&
        declaration.type !== "TSDeclareFunction"
      ) {
        declare("default", declaration);
      }
      continue;
    }
    if (statement.type === "TSExportAssignment") {
      declare("default", statement.expression);
      continue;
    }
    if (statement.type === "VariableDeclaration") {
      for (const declarator of statement.declarations) {
        if (declarator.id.type === "Identifier") {
          declare(declarator.id.name, declarator);
        }
      }
      continue;
    }
    declareFunctionOrClass(statement, false);
  }
  // Keep bindings only, so no file's syntax tree outlives its parse while
  // the cross-file walk runs.
  for (const [name, nodes] of declarations) {
    const bindings = nodes
      .flatMap(namedIdentifiers)
      .flatMap(({ name: identifier, member, object }) => {
        const namespace =
          object === undefined ? undefined : imports.get(object);
        const binding = namedBinding({
          file,
          name,
          identifier,
          member,
          namespace,
          imports,
          declarations,
        });
        return binding === undefined ? [] : [binding];
      });
    parsed.declarations.set(name, bindings);
  }
  return parsed;
};

/**
 * Every identifier a declaration names outside its types, once per source
 * position: a shorthand property or an `export { name }` holds one name in
 * two nodes. `import` and `new` in `import.meta` and `new.target` are
 * keywords, not names.
 */
const namedIdentifiers = (root: Node): NamedIdentifier[] => {
  const found: NamedIdentifier[] = [];
  let previousStart = -1;
  walk(root, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (isTypeSyntax(node, parent)) {
      return "skip-children";
    }
    if (
      (node.type !== "Identifier" && node.type !== "JSXIdentifier") ||
      (parent?.type === "MetaProperty" && parent.meta === node) ||
      node.start === previousStart
    ) {
      return undefined;
    }
    previousStart = node.start;
    let object: Node | undefined;
    if (
      (parent?.type === "MemberExpression" &&
        !parent.computed &&
        parent.property === node) ||
      (parent?.type === "JSXMemberExpression" && parent.property === node)
    ) {
      object = parent.object;
    }
    found.push({
      name: node.name,
      member: object !== undefined,
      object:
        object?.type === "Identifier" || object?.type === "JSXIdentifier"
          ? object.name
          : undefined,
    });
    return undefined;
  });
  return found;
};

/**
 * The declaration an identifier names: a member of a namespace import, an
 * import, or another top-level declaration of the same file. A property
 * name names nothing.
 */
const namedBinding = ({
  file,
  name,
  identifier,
  member,
  namespace,
  imports,
  declarations,
}: {
  file: string;
  name: string;
  identifier: string;
  member: boolean;
  namespace: Binding | undefined;
  imports: Map<string, Binding>;
  declarations: Map<string, Node[]>;
}): Binding | undefined => {
  if (namespace?.name === "*") {
    return { file: namespace.file, name: identifier };
  }
  if (member) {
    return undefined;
  }
  const imported = imports.get(identifier);
  if (imported !== undefined) {
    return imported;
  }
  return declarations.has(identifier) && identifier !== name
    ? { file, name: identifier }
    : undefined;
};

const keyOf = ({ file, name }: Binding): DeclarationKey => `${file}#${name}`;

const stopsWalk = (key: DeclarationKey) => {
  if (TOOL_SET_BOUNDARIES.some((boundary) => boundary === key)) {
    return true;
  }
  const file = key.slice(0, key.indexOf("#"));
  return (
    SHARED_FACTORY_FILES.some((shared) => shared === file) ||
    SHARED_FACTORY_DIRS.some((dir) => file.startsWith(dir))
  );
};

export type OwnerReach = {
  /** The owner kind this declaration reaches, and the path to it. */
  kind: keyof typeof ROUTE_WRITE_OWNERS;
  path: DeclarationKey[];
};

/**
 * Walks the API's source from each write owner back through every
 * top-level declaration that names it, so each declaration knows whether
 * it reaches an owner and by which path. Names are matched by their
 * imports, not their types; a name that is shadowed counts as reaching, so
 * the walk can only over-report a write.
 */
export const reachOwners = (): Map<DeclarationKey, OwnerReach> => {
  const files = [
    ...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: SOURCE_ROOT }),
  ].filter(
    (file) =>
      !file.endsWith(".d.ts") &&
      !/\.test\.tsx?$/u.test(file) &&
      !file.startsWith("tests/"),
  );
  const parsed = new Map(files.map((file) => [file, parseFile(file)]));
  // Follows re-exports to the declaration a binding names.
  const resolve = (binding: Binding, seen = new Set<string>()): Binding => {
    const key = keyOf(binding);
    const file = parsed.get(binding.file);
    if (file === undefined || seen.has(key)) {
      return binding;
    }
    seen.add(key);
    if (file.declarations.has(binding.name)) {
      return binding;
    }
    const reexport = file.reexports.get(binding.name);
    if (reexport !== undefined) {
      return resolve(reexport, seen);
    }
    for (const star of file.starExports) {
      const target = resolve({ file: star, name: binding.name }, seen);
      if (parsed.get(target.file)?.declarations.has(target.name) === true) {
        return target;
      }
    }
    return binding;
  };
  const callers = new Map<DeclarationKey, Set<DeclarationKey>>();
  for (const [file, { declarations }] of parsed) {
    for (const [name, bindings] of declarations) {
      const caller = keyOf({ file, name });
      for (const binding of bindings) {
        const callee = keyOf(resolve(binding));
        const known = callers.get(callee) ?? new Set();
        known.add(caller);
        callers.set(callee, known);
      }
    }
  }
  const reach = new Map<DeclarationKey, OwnerReach>();
  const queue: DeclarationKey[] = [];
  for (const kind of OWNER_KINDS) {
    for (const owner of ROUTE_WRITE_OWNERS[kind]) {
      reach.set(owner, { kind, path: [owner] });
      queue.push(owner);
    }
  }
  // The queue grows while it is walked; `for...of` reads its new entries.
  for (const callee of queue) {
    const reached = reach.get(callee);
    if (reached === undefined) {
      continue;
    }
    for (const caller of callers.get(callee) ?? []) {
      if (reach.has(caller) || stopsWalk(caller)) {
        continue;
      }
      reach.set(caller, {
        kind: reached.kind,
        path: [caller, ...reached.path],
      });
      queue.push(caller);
    }
  }
  return reach;
};

/** The source root the declaration keys are relative to, for imports. */
export const ROUTE_EFFECT_SOURCE_ROOT = SOURCE_ROOT;

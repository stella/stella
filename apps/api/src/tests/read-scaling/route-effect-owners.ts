import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript6";

import { repoRelativePath } from "@stll/portable-path";

/**
 * The owners whose call is a write whatever a route declares: metering,
 * admission, model dispatch and account deletion. A route that reaches one
 * is not a read.
 */
const ROUTE_WRITE_OWNERS = {
  metering: [
    "lib/api-handlers.ts#authorizeHandlerUsage",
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

const isTypeOnlyImport = (declaration: ts.ImportDeclaration) =>
  declaration.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword;

const parseFile = (file: string): ParsedFile => {
  const text = readFileSync(path.join(SOURCE_ROOT, file), "utf-8");
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const parsed: ParsedFile = {
    reexports: new Map(),
    starExports: [],
    declarations: new Map(),
  };
  const imports = new Map<string, Binding>();
  const declarations = new Map<string, ts.Node[]>();
  const declare = (name: string, node: ts.Node) => {
    declarations.set(name, [...(declarations.get(name) ?? []), node]);
  };
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (isTypeOnlyImport(statement)) {
        continue;
      }
      const target = ts.isStringLiteral(statement.moduleSpecifier)
        ? resolveSpecifier(file, statement.moduleSpecifier.text)
        : undefined;
      const clause = statement.importClause;
      if (target === undefined || clause === undefined) {
        continue;
      }
      if (clause.name !== undefined) {
        imports.set(clause.name.text, { file: target, name: "default" });
      }
      const bindings = clause.namedBindings;
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
        imports.set(bindings.name.text, { file: target, name: "*" });
      }
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (!element.isTypeOnly) {
            imports.set(element.name.text, {
              file: target,
              name: (element.propertyName ?? element.name).text,
            });
          }
        }
      }
      continue;
    }
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) {
        continue;
      }
      const target =
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteral(statement.moduleSpecifier)
          ? resolveSpecifier(file, statement.moduleSpecifier.text)
          : undefined;
      const clause = statement.exportClause;
      if (clause === undefined) {
        if (target !== undefined) {
          parsed.starExports.push(target);
        }
        continue;
      }
      if (!ts.isNamedExports(clause)) {
        continue;
      }
      for (const element of clause.elements) {
        if (element.isTypeOnly) {
          continue;
        }
        const local = (element.propertyName ?? element.name).text;
        if (target === undefined) {
          declare(element.name.text, element);
        } else {
          parsed.reexports.set(element.name.text, {
            file: target,
            name: local,
          });
        }
      }
      continue;
    }
    if (ts.isExportAssignment(statement)) {
      declare("default", statement.expression);
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) {
          declare(declaration.name.text, declaration);
        }
      }
      continue;
    }
    if (
      (ts.isFunctionDeclaration(statement) && statement.body !== undefined) ||
      ts.isClassDeclaration(statement)
    ) {
      const isDefault =
        ts
          .getModifiers(statement)
          ?.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword) === true;
      if (statement.name !== undefined) {
        declare(statement.name.text, statement);
      }
      if (isDefault) {
        declare("default", statement);
      }
    }
  }
  // Keep bindings only. Parent links would otherwise retain every source
  // file's entire syntax tree until the cross-file walk completes.
  for (const [name, nodes] of declarations) {
    const bindings = nodes.flatMap(namedIdentifiers).flatMap((identifier) => {
      const parent = identifier.parent;
      const member =
        ts.isPropertyAccessExpression(parent) && parent.name === identifier;
      const namespace =
        member && ts.isIdentifier(parent.expression)
          ? imports.get(parent.expression.text)
          : undefined;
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

/** Every identifier a declaration names outside its types. */
const namedIdentifiers = (node: ts.Node): ts.Identifier[] => {
  const found: ts.Identifier[] = [];
  const visit = (child: ts.Node) => {
    if (ts.isTypeNode(child) || ts.isTypeAliasDeclaration(child)) {
      return;
    }
    if (ts.isIdentifier(child)) {
      found.push(child);
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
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
  identifier: ts.Identifier;
  member: boolean;
  namespace: Binding | undefined;
  imports: Map<string, Binding>;
  declarations: Map<string, ts.Node[]>;
}): Binding | undefined => {
  if (namespace?.name === "*") {
    return { file: namespace.file, name: identifier.text };
  }
  if (member) {
    return undefined;
  }
  const imported = imports.get(identifier.text);
  if (imported !== undefined) {
    return imported;
  }
  return declarations.has(identifier.text) && identifier.text !== name
    ? { file, name: identifier.text }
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

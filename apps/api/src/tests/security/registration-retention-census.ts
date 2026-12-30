import { panic } from "better-result";
import path from "node:path";

import {
  type CallExpression,
  type Class,
  type ExportAllDeclaration,
  type ExportNamedDeclaration,
  type ImportDeclaration,
  type MemberExpression,
  type ModuleExportName,
  type Node,
  type ObjectProperty,
  parseSource,
  type Program,
  type TemplateLiteral,
  walk,
} from "@stll/scripts/src/syntax-tree";

import { factoriesWhere } from "@/api/lib/safe-handler-factories";

type CensusOptions = {
  /** Asked for a file's text only when the census reaches the file. */
  sources: Pick<ReadonlyMap<string, string>, "get" | "has">;
  roots: readonly string[];
  routeFiles: readonly string[];
  declarations: ReadonlySet<string>;
};

// Handlers whose caller the framework did not authenticate.
const factories = new Set<string>(
  factoriesWhere(({ context }) => context !== "authenticated"),
);
/** An escape that can spell a letter of a factory's name. */
const ASCII_ESCAPE = /\\u(?:00[2-7][\da-f]|\{0*[2-7][\da-f]\})/iu;
const routeMethods = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "all",
  "options",
]);

type SourceFile = {
  fileName: string;
  program: Program;
  imports: readonly ImportDeclaration[];
  /** What the top level can bind a name to, in source order. */
  bindingsOf: (name: string) => readonly Binding[];
  sourceText: string;
};

type ExportDeclaration = ExportNamedDeclaration | ExportAllDeclaration;

type Binding =
  | { type: "value"; node: Node; statement: Node }
  | { type: "default-alias"; name: string }
  | { type: "module"; statement: ImportDeclaration | ExportDeclaration };

const stringValue = (node: Node | null | undefined) =>
  node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : undefined;

const exportName = (name: ModuleExportName) =>
  name.type === "Literal" ? name.value : name.name;

/** A `receiver.name` access (not `receiver[name]`). */
const isNamedAccess = (
  node: Node | null | undefined,
): node is MemberExpression =>
  node?.type === "MemberExpression" && !node.computed;

/** The accessed name, with `#` for private names as the source spells it. */
const accessName = (node: MemberExpression) => {
  if (node.property.type === "PrivateIdentifier") {
    return `#${node.property.name}`;
  }
  return node.property.type === "Identifier" ? node.property.name : "";
};

/** An object literal entry written `name: value`. */
const isValueProperty = (node: Node): node is ObjectProperty =>
  node.type === "Property" &&
  node.kind === "init" &&
  !node.method &&
  !node.shorthand;

const isClassDeclaration = (node: Node | undefined): node is Class =>
  node?.type === "ClassDeclaration";

// Types never write rows; heritage clauses are read through `resolveReference`.
const TYPE_NODES = new Set([
  "TSTypeAnnotation",
  "TSTypeParameterInstantiation",
  "TSClassImplements",
  "TSInterfaceHeritage",
  "TSTypeReference",
  "TSTypeLiteral",
  "TSTypeQuery",
  "TSTypeOperator",
  "TSTypePredicate",
  "TSNamedTupleMember",
]);
const isTypeNode = (node: Node) =>
  node.type.startsWith("TS") &&
  (node.type.endsWith("Type") ||
    node.type.endsWith("Keyword") ||
    TYPE_NODES.has(node.type));

/** The names a declaration binds, each with the node that gives its value. */
const declaredValues = (declaration: Node): [name: string, node: Node][] => {
  if (
    declaration.type === "FunctionDeclaration" ||
    declaration.type === "TSDeclareFunction" ||
    declaration.type === "ClassDeclaration"
  ) {
    return declaration.id ? [[declaration.id.name, declaration]] : [];
  }
  if (declaration.type !== "VariableDeclaration") {
    return [];
  }
  const values: [string, Node][] = [];
  for (const { id, init } of declaration.declarations) {
    if (!init) {
      continue;
    }
    let targets: readonly (Node | null)[] = [id];
    if (id.type === "ObjectPattern") {
      targets = id.properties.map((property) =>
        property.type === "RestElement" ? property : property.value,
      );
    } else if (id.type === "ArrayPattern") {
      targets = id.elements;
    }
    for (const element of targets) {
      let target = element;
      if (target?.type === "AssignmentPattern") {
        target = target.left;
      } else if (target?.type === "RestElement") {
        target = target.argument;
      }
      if (target?.type === "Identifier") {
        values.push([target.name, init]);
      }
    }
  }
  return values;
};

/**
 * Indexes a file's top level by name: the census looks up every identifier it
 * visits, and most files have far more statements than one name concerns.
 */
const indexBindings = (program: Program): SourceFile["bindingsOf"] => {
  const byName = new Map<string, Binding[]>();
  // `export * from` can bind any name, so it stands in every list.
  const anyName: Binding[] = [];
  const add = (name: string, binding: Binding) => {
    const known = byName.get(name);
    if (known) {
      known.push(binding);
    } else {
      byName.set(name, [...anyName, binding]);
    }
  };
  const addDeclared = (declaration: Node, statement: Node) => {
    for (const [name, node] of declaredValues(declaration)) {
      add(name, { type: "value", node, statement });
    }
  };
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      for (const { local } of statement.specifiers) {
        add(local.name, { type: "module", statement });
      }
    } else if (statement.type === "ExportAllDeclaration") {
      const binding = { type: "module", statement } as const;
      for (const known of byName.values()) {
        known.push(binding);
      }
      anyName.push(binding);
    } else if (statement.type === "ExportNamedDeclaration") {
      if (statement.declaration) {
        addDeclared(statement.declaration, statement);
        continue;
      }
      for (const { exported } of statement.specifiers) {
        add(exportName(exported), { type: "module", statement });
      }
    } else if (
      statement.type === "ExportDefaultDeclaration" ||
      statement.type === "TSExportAssignment"
    ) {
      const node =
        statement.type === "ExportDefaultDeclaration"
          ? statement.declaration
          : statement.expression;
      if (node.type === "TSInterfaceDeclaration") {
        continue;
      }
      if (node.type === "Identifier") {
        add("default", { type: "default-alias", name: node.name });
        continue;
      }
      addDeclared(node, statement);
      add("default", { type: "value", node, statement });
    } else {
      addDeclared(statement, statement);
    }
  }
  return (name) => byName.get(name) ?? anyName;
};

export const collectRetentionWrites = ({
  sources,
  roots,
  routeFiles,
  declarations,
}: CensusOptions) => {
  const files = new Map<string, SourceFile>();
  // Weak, so that a file dropped from `files` frees its tree.
  const fileOf = new WeakMap<Node, SourceFile>();
  const parentOf = new WeakMap<Node, Node>();
  const getFile = (name: string) => {
    const existing = files.get(name);
    if (existing) {
      return existing;
    }
    const source = sources.get(name);
    if (source === undefined) {
      return undefined;
    }
    const { program } = parseSource(name, source);
    const file = {
      fileName: name,
      program,
      imports: program.body.filter(
        (statement): statement is ImportDeclaration =>
          statement.type === "ImportDeclaration",
      ),
      bindingsOf: indexBindings(program),
      sourceText: source,
    };
    files.set(name, file);
    return file;
  };
  const register = (
    file: SourceFile,
    node: Node,
    ancestors: readonly Node[],
  ) => {
    fileOf.set(node, file);
    const parent = ancestors.at(-1);
    if (parent) {
      parentOf.set(node, parent);
    }
  };
  /** Registers a statement the census reaches; the rest of its file stays out. */
  const reach = (file: SourceFile, statement: Node) => {
    if (!fileOf.has(statement)) {
      walk(statement, (node, ancestors) => register(file, node, ancestors));
    }
  };
  /**
   * Whether a root can hold a seed, answered without building its tree. A
   * callee is known by a name in the root's own text, except where a default
   * import or a re-export brings in a factory under another name. An import
   * may spell the name as a string, so the parser reads that one.
   */
  const mayHoldSeed = (name: string, source: string) => {
    if (
      routeRoots.has(name) ||
      ASCII_ESCAPE.test(source) ||
      [...factories].some((factory) => source.includes(factory))
    ) {
      return true;
    }
    const { staticExports, staticImports } = parseSource(name, source).module;
    return (
      staticExports.some(({ entries }) =>
        entries.some(({ moduleRequest }) => moduleRequest !== null),
      ) ||
      staticImports.some(({ entries }) =>
        entries.some(({ importName }) => {
          // oxc-parser declares the kind as an ambient const enum of strings.
          const kind: string = importName.kind;
          return kind === "Default" || factories.has(importName.name ?? "");
        }),
      )
    );
  };
  /** Every call of a root in source order: its handler seeds. */
  const callsOf = (file: SourceFile) => {
    const calls: CallExpression[] = [];
    walk(file.program, (node, ancestors) => {
      register(file, node, ancestors);
      if (node.type === "CallExpression") {
        calls.push(node);
      }
    });
    return calls;
  };
  const sourceFileOf = (node: Node) => {
    const file = fileOf.get(node);
    if (!file) {
      return panic(
        "registration-retention-census: a node outside the parsed sources reached the resolver; parse its file through getFile first",
      );
    }
    return file;
  };
  const textOf = (node: Node) =>
    sourceFileOf(node).sourceText.slice(node.start, node.end);
  /** An entry's written name; a computed name never matches a plain one. */
  const keyText = (entry: Node) => {
    if (
      (entry.type === "Property" ||
        entry.type === "MethodDefinition" ||
        entry.type === "TSAbstractMethodDefinition" ||
        entry.type === "PropertyDefinition" ||
        entry.type === "TSAbstractPropertyDefinition" ||
        entry.type === "AccessorProperty" ||
        entry.type === "TSAbstractAccessorProperty") &&
      !entry.computed &&
      !(
        (entry.type === "MethodDefinition" ||
          entry.type === "TSAbstractMethodDefinition") &&
        entry.kind === "constructor"
      )
    ) {
      return textOf(entry.key);
    }
    return undefined;
  };
  const issues = new Set<string>();
  const tables = new Set<string>();
  const visited = new Set<Node>();
  const routeRoots = new Set(routeFiles);
  const externalBindings = new Set<string>();
  const modules = new Map<string, string | undefined>();
  const resolveModule = (file: string, specifier: string) => {
    const key = `${path.posix.dirname(file)}:${specifier}`;
    if (!modules.has(key)) {
      modules.set(key, findModule(file, specifier));
    }
    return modules.get(key);
  };
  const findModule = (file: string, specifier: string) => {
    let base: string | undefined;
    if (specifier.startsWith("@/api/")) {
      base = `src/${specifier.slice("@/api/".length)}`;
    } else if (specifier.startsWith(".")) {
      base = path.posix.normalize(
        path.posix.join(path.posix.dirname(file), specifier),
      );
    }
    if (!base) {
      return undefined;
    }
    return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find(
      (candidate) => sources.has(candidate),
    );
  };
  type ResolveOptions = {
    file: SourceFile;
    name: string;
    seen?: Set<string>;
  };
  type ResolveImportOptions = {
    statement: ImportDeclaration;
    file: SourceFile;
    name: string;
    seen: Set<string>;
  };
  const resolveImport = ({
    statement,
    file,
    name,
    seen,
  }: ResolveImportOptions): Node | undefined => {
    const key = `${file.fileName}:${name}`;
    if (statement.specifiers.length === 0 || statement.importKind === "type") {
      return undefined;
    }
    if (
      statement.attributes.some(
        (attribute) =>
          exportName(attribute.key) === "type" &&
          ["file", "json", "text"].includes(attribute.value.value),
      )
    ) {
      return undefined;
    }
    let imported: string | undefined;
    for (const specifier of statement.specifiers) {
      if (specifier.local.name !== name) {
        continue;
      }
      if (specifier.type === "ImportDefaultSpecifier") {
        imported = "default";
      } else if (specifier.type === "ImportNamespaceSpecifier") {
        imported = "*";
      } else if (specifier.importKind !== "type") {
        imported = exportName(specifier.imported);
      }
    }
    if (!imported) {
      return undefined;
    }
    const moduleName = statement.source.value;
    const target = resolveModule(file.fileName, moduleName);
    const targetFile = target === undefined ? undefined : getFile(target);
    if (targetFile !== undefined && imported === "*") {
      return undefined;
    }
    if (targetFile !== undefined) {
      const targetNode = resolve({
        file: targetFile,
        name: imported,
        seen,
      });
      if (
        !targetNode &&
        externalBindings.has(`${targetFile.fileName}:${imported}`)
      ) {
        externalBindings.add(key);
      } else if (!targetNode) {
        issues.add(`${key}: unresolved imported binding`);
      }
      return targetNode;
    }
    if (moduleName.startsWith("@/api/") || moduleName.startsWith(".")) {
      issues.add(`${key}: unresolved import`);
    } else {
      externalBindings.add(key);
    }
    return undefined;
  };
  type ResolveExportOptions = {
    statement: ExportDeclaration;
    file: SourceFile;
    name: string;
    seen: Set<string>;
  };
  const resolveExport = ({
    statement,
    file,
    name,
    seen,
  }: ResolveExportOptions): Node | undefined => {
    const key = `${file.fileName}:${name}`;
    const moduleName = statement.source?.value;
    const target =
      moduleName === undefined
        ? file.fileName
        : resolveModule(file.fileName, moduleName);
    const targetFile = target === undefined ? undefined : getFile(target);
    if (!targetFile) {
      const exportsName =
        statement.type === "ExportAllDeclaration"
          ? !statement.exported || exportName(statement.exported) === name
          : statement.specifiers.some(
              (element) => exportName(element.exported) === name,
            );
      if (
        moduleName !== undefined &&
        !moduleName.startsWith(".") &&
        !moduleName.startsWith("@/api/") &&
        exportsName
      ) {
        externalBindings.add(key);
      }
      return undefined;
    }
    if (statement.type === "ExportAllDeclaration") {
      if (statement.exported) {
        return undefined;
      }
      const found = resolve({
        file: targetFile,
        name,
        seen: new Set(seen),
      });
      if (found) {
        return found;
      }
      if (externalBindings.has(`${targetFile.fileName}:${name}`)) {
        externalBindings.add(key);
      }
      return undefined;
    }
    const binding = statement.specifiers.find(
      (element) => exportName(element.exported) === name,
    );
    if (binding) {
      const imported = exportName(binding.local);
      const found = resolve({ file: targetFile, name: imported, seen });
      if (
        !found &&
        externalBindings.has(`${targetFile.fileName}:${imported}`)
      ) {
        externalBindings.add(key);
      }
      return found;
    }
    return undefined;
  };
  const resolve = ({
    file,
    name,
    seen = new Set<string>(),
  }: ResolveOptions): Node | undefined => {
    const key = `${file.fileName}:${name}`;
    if (seen.has(key)) {
      return undefined;
    }
    seen.add(key);
    for (const binding of file.bindingsOf(name)) {
      if (binding.type === "value") {
        reach(file, binding.statement);
        return binding.node;
      }
      if (binding.type === "default-alias") {
        return resolve({ file, name: binding.name, seen });
      }
      const { statement } = binding;
      const target =
        statement.type === "ImportDeclaration"
          ? resolveImport({ statement, file, name, seen })
          : resolveExport({ statement, file, name, seen });
      if (target) {
        return target;
      }
    }
    return undefined;
  };
  const classMember = (receiver: Class, name: string) =>
    receiver.body.body.find((entry) => keyText(entry) === name);
  const resolveReference = (
    reference: Node,
    seen = new Set<Node>(),
  ): Node | undefined => {
    const node =
      reference.type === "ChainExpression" ? reference.expression : reference;
    if (seen.has(node)) {
      return undefined;
    }
    seen.add(node);
    if (node.type === "ThisExpression") {
      for (
        let ancestor = parentOf.get(node);
        ancestor !== undefined;
        ancestor = parentOf.get(ancestor)
      ) {
        if (isClassDeclaration(ancestor)) {
          return ancestor;
        }
      }
      return undefined;
    }
    if (node.type === "Identifier") {
      const target = resolve({ file: sourceFileOf(node), name: node.name });
      if (target?.type === "Identifier") {
        return resolveReference(target, seen);
      }
      return target;
    }
    if (isNamedAccess(node)) {
      const name = accessName(node);
      const file = sourceFileOf(node);
      if (node.object.type === "Identifier") {
        for (const statement of file.imports) {
          const namespace = statement.specifiers.find(
            (specifier) => specifier.type === "ImportNamespaceSpecifier",
          );
          if (!namespace || namespace.local.name !== node.object.name) {
            continue;
          }
          const module = resolveModule(file.fileName, statement.source.value);
          const target = module === undefined ? undefined : getFile(module);
          if (target !== undefined) {
            const targetNode = resolve({ file: target, name });
            if (!targetNode) {
              issues.add(
                `${file.fileName}:${textOf(node)}: unresolved namespace binding`,
              );
            }
            return targetNode;
          }
          if (
            statement.source.value.startsWith(".") ||
            statement.source.value.startsWith("@/api/")
          ) {
            issues.add(`${file.fileName}: unresolved namespace import`);
          }
        }
      }
      const receiver = resolveReference(node.object, seen);
      if (receiver?.type === "ObjectExpression") {
        const property = receiver.properties.find(
          (entry) =>
            entry.type === "Property" &&
            keyText(entry)?.replaceAll('"', "").replaceAll("'", "") === name,
        );
        if (property?.type === "Property" && property.kind === "init") {
          if (property.method) {
            return property;
          }
          if (!property.shorthand) {
            return property.value;
          }
          if (property.key.type === "Identifier") {
            return resolve({
              file: sourceFileOf(property),
              name: property.key.name,
            });
          }
        }
      }
      if (isClassDeclaration(receiver)) {
        const member = classMember(receiver, name);
        if (member) {
          return member;
        }
        const bases = [
          receiver.superClass,
          ...(receiver.implements ?? []).map((clause) => clause.expression),
        ];
        for (const type of bases) {
          // A class without `extends` has no superclass to search.
          if (type === null) {
            continue;
          }
          const base = resolveReference(type, seen);
          if (isClassDeclaration(base)) {
            const inherited = classMember(base, name);
            if (inherited) {
              return inherited;
            }
          }
        }
      }
    }
    return undefined;
  };
  const tableName = (
    node: Node,
    seen = new Set<Node>(),
  ): string | undefined => {
    if (seen.has(node)) {
      return undefined;
    }
    seen.add(node);
    if (
      node.type === "Identifier" ||
      isNamedAccess(node) ||
      (node.type === "ChainExpression" && isNamedAccess(node.expression))
    ) {
      const target = resolveReference(node);
      return target && tableName(target, seen);
    }
    if (
      node.type === "ParenthesizedExpression" ||
      node.type === "TSAsExpression" ||
      node.type === "TSSatisfiesExpression"
    ) {
      return tableName(node.expression, seen);
    }
    if (node.type === "CallExpression") {
      const callee = textOf(node.callee);
      const first = stringValue(node.arguments.at(0));
      if (
        /(?:^|\.)pgTable(?:\.withRLS)?$/u.test(callee) &&
        first !== undefined
      ) {
        return first;
      }
    }
    return undefined;
  };
  type RecordTableOptions = {
    node: Node;
    table: string | undefined;
    target: string;
  };
  const recordTable = ({ node, table, target }: RecordTableOptions) => {
    if (!table) {
      issues.add(
        `${sourceFileOf(node).fileName}: unresolved insert target ${target}`,
      );
      return;
    }
    tables.add(table);
    if (!declarations.has(table)) {
      issues.add(
        `${sourceFileOf(node).fileName}: missing retention declaration for ${table}`,
      );
    }
  };
  const sessionSetting = (property: Node) =>
    isValueProperty(property) &&
    ["validateAuth", "validateSession"].includes(keyText(property) ?? "");
  const isTrue = (node: Node) => node.type === "Literal" && node.value === true;
  const hasSessionGuard = (node: Node): boolean => {
    if (node.type === "ObjectExpression") {
      return node.properties.some(
        (property) =>
          sessionSetting(property) &&
          property.type === "Property" &&
          isTrue(property.value),
      );
    }
    if (node.type === "CallExpression" && isNamedAccess(node.callee)) {
      if (accessName(node.callee) === "guard") {
        const configuration = node.arguments.at(0);
        if (configuration?.type === "ObjectExpression") {
          const setting = configuration.properties.find(sessionSetting);
          if (setting?.type === "Property") {
            return isTrue(setting.value);
          }
        }
      }
      return hasSessionGuard(node.callee.object);
    }
    if (node.type === "Identifier") {
      const target = resolve({ file: sourceFileOf(node), name: node.name });
      return !!target && hasSessionGuard(target);
    }
    return false;
  };
  const factoryName = (
    node: Node,
    seen = new Set<Node>(),
  ): string | undefined => {
    if (seen.has(node)) {
      return undefined;
    }
    seen.add(node);
    if (isNamedAccess(node)) {
      return accessName(node);
    }
    if (node.type !== "Identifier") {
      return undefined;
    }
    for (const statement of sourceFileOf(node).imports) {
      for (const binding of statement.specifiers) {
        if (
          binding.type === "ImportSpecifier" &&
          binding.local.name === node.name
        ) {
          return exportName(binding.imported);
        }
      }
    }
    const alias = resolve({ file: sourceFileOf(node), name: node.name });
    if (alias && (alias.type === "Identifier" || isNamedAccess(alias))) {
      return factoryName(alias, seen);
    }
    return node.name;
  };
  const templateSql = (node: TemplateLiteral) => {
    const text = (index: number) => {
      const quasi = node.quasis.at(index);
      return quasi?.value.cooked ?? quasi?.value.raw ?? "";
    };
    let sql = text(0);
    for (const index of node.expressions.keys()) {
      sql += `__slot_${index}__${text(index + 1)}`;
    }
    return { sql, expressions: [...node.expressions] };
  };
  const readSql = (
    node: Node,
    seen = new Set<Node>(),
  ): { sql: string; expressions: Node[] } | undefined => {
    if (seen.has(node)) {
      return undefined;
    }
    seen.add(node);
    const text = stringValue(node);
    if (text !== undefined) {
      return { sql: text, expressions: [] };
    }
    if (node.type === "TemplateLiteral") {
      return templateSql(node);
    }
    if (node.type === "Identifier" || isNamedAccess(node)) {
      const target = resolveReference(node);
      if (
        target &&
        (target.type === "Identifier" ||
          isNamedAccess(target) ||
          stringValue(target) !== undefined ||
          target.type === "TemplateLiteral")
      ) {
        return readSql(target, seen);
      }
    }
    return undefined;
  };
  type RecordSqlOptions = {
    node: Node;
    sql: string;
    expressions: Node[];
  };
  const recordSql = ({ node, sql, expressions }: RecordSqlOptions) => {
    for (const match of sql.matchAll(
      /\bINSERT\s+INTO\s+((?:"?[\w]+"?\.)?"?[\w]+"?)/giu,
    )) {
      const raw = match.at(1) ?? "";
      const slot = /^__slot_(\d+)__$/u.exec(raw);
      const expression = slot && expressions.at(Number(slot.at(1)));
      let table: string | undefined;
      if (expression) {
        table = tableName(expression);
      } else if (!slot) {
        table = raw.split(".").at(-1)?.replaceAll('"', "");
      }
      recordTable({
        node,
        table,
        target: expression ? textOf(expression) : raw,
      });
    }
  };
  const isRawSql = (node: Node) =>
    node.type === "CallExpression" &&
    isNamedAccess(node.callee) &&
    accessName(node.callee) === "raw" &&
    factoryName(node.callee.object) === "sql";
  const checkNamespaceAccess = (node: MemberExpression) => {
    if (node.object.type !== "Identifier") {
      return;
    }
    const file = sourceFileOf(node);
    for (const statement of file.imports) {
      const namespace = statement.specifiers.find(
        (specifier) => specifier.type === "ImportNamespaceSpecifier",
      );
      if (
        namespace &&
        namespace.local.name === node.object.name &&
        resolveModule(file.fileName, statement.source.value)
      ) {
        issues.add(
          `${file.fileName}: unresolved namespace access ${textOf(node)}`,
        );
      }
    }
  };
  /** Whether an identifier only declares or names a member, never reads a value. */
  const isDeclaredName = (node: Node, parent: Node | undefined) => {
    if (parent?.type === "MemberExpression") {
      return !parent.computed && parent.property === node;
    }
    if (parent?.type === "Property") {
      return (
        parent.key === node &&
        !parent.computed &&
        parentOf.get(parent)?.type === "ObjectExpression" &&
        parent.kind === "init" &&
        (parent.method || !parent.shorthand)
      );
    }
    if (
      parent?.type === "MethodDefinition" ||
      parent?.type === "TSAbstractMethodDefinition"
    ) {
      return (
        parent.key === node &&
        !parent.computed &&
        (parent.kind === "method" || parent.kind === "constructor")
      );
    }
    if (parent?.type === "CatchClause") {
      return parent.param === node;
    }
    if (
      parent?.type === "VariableDeclarator" ||
      parent?.type === "FunctionDeclaration" ||
      parent?.type === "TSDeclareFunction" ||
      parent?.type === "ClassDeclaration"
    ) {
      return parent.id === node;
    }
    if (parent?.type === "TSParameterProperty") {
      return true;
    }
    if (
      parent?.type === "AssignmentPattern" ||
      parent?.type === "RestElement"
    ) {
      const owner = parentOf.get(parent);
      return (
        (parent.type === "AssignmentPattern"
          ? parent.left === node
          : parent.argument === node) &&
        (owner?.type === "TSParameterProperty" || isParameterOf(parent, owner))
      );
    }
    return isParameterOf(node, parent);
  };
  const isParameterOf = (node: Node, owner: Node | undefined) =>
    (owner?.type === "FunctionDeclaration" ||
      owner?.type === "FunctionExpression" ||
      owner?.type === "TSDeclareFunction" ||
      owner?.type === "TSEmptyBodyFunctionExpression" ||
      owner?.type === "ArrowFunctionExpression") &&
    owner.params.some((parameter) => parameter === node);
  const visit = (node: Node) => {
    if (visited.has(node)) {
      return;
    }
    visited.add(node);
    const parent = parentOf.get(node);
    if (
      isTypeNode(node) ||
      ((parent?.type === "ClassDeclaration" ||
        parent?.type === "ClassExpression") &&
        parent.superClass === node)
    ) {
      return;
    }
    if (node.type === "MemberExpression" && node.computed) {
      checkNamespaceAccess(node);
    }
    if (
      node.type === "CallExpression" &&
      isNamedAccess(node.callee) &&
      accessName(node.callee) === "insert"
    ) {
      const target = node.arguments.at(0);
      const table = target && tableName(target);
      const implementation = resolveReference(node.callee);
      if (!implementation) {
        recordTable({
          node,
          table,
          target: target ? textOf(target) : "<missing>",
        });
      }
    }
    if (
      node.type === "TaggedTemplateExpression" &&
      factoryName(node.tag) === "sql"
    ) {
      recordSql({ node, ...templateSql(node.quasi) });
    }
    if (node.type === "CallExpression" && isRawSql(node)) {
      const argument = node.arguments.at(0);
      const content = argument && readSql(argument);
      if (content) {
        recordSql({ node, ...content });
      }
    }
    if (
      node.type === "CallExpression" &&
      isNamedAccess(node.callee) &&
      accessName(node.callee) === "execute"
    ) {
      const argument = node.arguments.at(0);
      const command = argument && (resolveReference(argument) ?? argument);
      if (command?.type === "CallExpression" && isRawSql(command)) {
        const raw = command.arguments.at(0);
        if (!raw || !readSql(raw)) {
          issues.add(`${sourceFileOf(node).fileName}: unresolved SQL command`);
        }
      }
    }
    if (
      node.type === "CallExpression" ||
      node.type === "NewExpression" ||
      isNamedAccess(node)
    ) {
      const target = resolveReference(
        node.type === "MemberExpression" ? node : node.callee,
      );
      if (target) {
        visit(target);
      }
    }
    if (
      (node.type === "Identifier" || node.type === "JSXIdentifier") &&
      !isDeclaredName(node, parent)
    ) {
      const target = resolve({ file: sourceFileOf(node), name: node.name });
      if (target) {
        visit(target);
      }
    }
    walk(node, (child) => {
      if (child === node) {
        return undefined;
      }
      visit(child);
      return "skip-children";
    });
  };
  for (const name of routeRoots) {
    const file = getFile(name);
    if (!file) {
      continue;
    }
    for (const statement of file.program.body) {
      if (
        (statement.type !== "ExportNamedDeclaration" &&
          statement.type !== "ExportAllDeclaration") ||
        !statement.source
      ) {
        continue;
      }
      const target = resolveModule(name, statement.source.value);
      if (target) {
        routeRoots.add(target);
      } else {
        issues.add(`${name}: unresolved route export`);
      }
    }
  }
  for (const name of new Set([...roots, ...routeRoots])) {
    const wasRead = files.has(name);
    let seeded = false;
    const source = files.get(name)?.sourceText ?? sources.get(name);
    if (source === undefined) {
      issues.add(`${name}: unresolved root`);
      continue;
    }
    const file = mayHoldSeed(name, source) ? getFile(name) : undefined;
    if (!file) {
      continue;
    }
    for (const node of callsOf(file)) {
      if (factories.has(factoryName(node.callee) ?? "")) {
        seeded = true;
        visit(node);
      }
      if (
        routeRoots.has(name) &&
        isNamedAccess(node.callee) &&
        routeMethods.has(accessName(node.callee))
      ) {
        const handler = node.arguments.at(1);
        const options = node.arguments.at(2);
        const overridesSession =
          options?.type === "ObjectExpression" &&
          options.properties.some(sessionSetting);
        const requiresSession = hasSessionGuard(
          overridesSession ? options : node.callee.object,
        );
        if (handler && !requiresSession) {
          seeded = true;
          visit(handler);
        }
      }
    }
    // Most roots hold no seed. Keeping their trees would grow the census with
    // every handler; a later import parses the file again.
    if (!wasRead && !seeded) {
      files.delete(name);
    }
  }
  return { tables: [...tables].toSorted(), issues: [...issues].toSorted() };
};

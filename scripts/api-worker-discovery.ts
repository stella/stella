import { panic } from "better-result";
import path from "node:path";
import * as ts from "tsrs/ast";
import type { Symbol as CompilerSymbol } from "tsrs/async";

import { repoRelativePath } from "@stll/portable-path";

import { API_TEST_PRELOADS } from "../apps/api/scripts/test-preloads";
import {
  bindSource,
  openIsolatedSources,
  type SourceBindings,
} from "../packages/scripts/src/typescript-program";

const root = path.resolve(import.meta.dir, "..");
const nodeCalls = new Set([
  "spawn",
  "spawnSync",
  "execFile",
  "execFileSync",
  "fork",
  "exec",
  "execSync",
]);
const moduleExtension = /\.[cm]?[jt]sx?$/u;

const resolveParts = (dir: string, parts: readonly string[]) => {
  let resolved = path.resolve(dir);
  for (const part of parts) {
    resolved = path.resolve(resolved, part);
  }
  return resolved;
};

// Local declarations bound with lexical scope, without loading dependencies.
const resolver = (
  file: string,
  tree: ts.SourceFile,
  bindings: SourceBindings,
) => {
  const dir = path.resolve(root, path.dirname(file));
  const binding = (expr: ts.Expression) => {
    const symbol = bindings.symbolAt(expr);
    return symbol && bindings.declarationsOf(symbol).at(0);
  };
  const unwrap = (expr: ts.Expression, depth = 0): ts.Expression => {
    if (depth > 24) {
      return expr;
    }
    if (
      ts.isAsExpression(expr) ||
      ts.isParenthesizedExpression(expr) ||
      ts.isSatisfiesExpression(expr)
    ) {
      return unwrap(expr.expression, depth + 1);
    }
    if (ts.isIdentifier(expr)) {
      const decl = binding(expr);
      if (
        decl &&
        ts.isVariableDeclaration(decl) &&
        decl.initializer &&
        decl.parent.getFirstToken(tree)?.kind === ts.SyntaxKind.ConstKeyword
      ) {
        return unwrap(decl.initializer, depth + 1);
      }
    }
    return expr;
  };
  const propertyKey = (name: ts.PropertyName): string | undefined => {
    if (ts.isComputedPropertyName(name)) {
      return str(name.expression);
    }
    return ts.isStringLiteralLikeNode(name) || ts.isIdentifier(name)
      ? name.text
      : name.getText(tree);
  };
  const field = (expr: ts.Expression | undefined, key: string) => {
    const obj = expr && unwrap(expr);
    if (obj && ts.isObjectLiteralExpression(obj)) {
      for (const prop of obj.properties) {
        if (ts.isPropertyAssignment(prop) && propertyKey(prop.name) === key) {
          return prop.initializer;
        }
        if (
          ts.isShorthandPropertyAssignment(prop) &&
          ts.isIdentifier(prop.name) &&
          prop.name.text === key
        ) {
          const symbol = bindings.shorthandValueSymbol(prop);
          const value = symbol && bindings.valueDeclarationOf(symbol);
          // Only a const binding pins the value; anything else stays opaque.
          return value &&
            ts.isVariableDeclaration(value) &&
            value.initializer &&
            value.parent.getFirstToken(tree)?.kind ===
              ts.SyntaxKind.ConstKeyword
            ? value.initializer
            : prop.name;
        }
      }
    }
    return undefined;
  };
  const str = (
    input: ts.Expression | undefined,
    depth = 0,
  ): string | undefined => {
    if (!input || depth > 24) {
      return undefined;
    }
    const expr = unwrap(input);
    const read = (part: ts.Expression | undefined) => str(part, depth + 1);
    if (ts.isStringLiteralLikeNode(expr) || ts.isNumericLiteral(expr)) {
      return expr.text;
    }
    const text = expr.getText(tree);
    if (
      ["import.meta.dir", "import.meta.dirname", "__dirname"].includes(text)
    ) {
      return dir;
    }
    if (text === "process.execPath") {
      return "bun";
    }
    if (ts.isTemplateExpression(expr)) {
      let value = expr.head.text;
      for (const span of expr.templateSpans) {
        const part = read(span.expression);
        if (part === undefined) {
          return undefined;
        }
        value += part + span.literal.text;
      }
      return value;
    }
    if (
      ts.isPropertyAccessExpression(expr) &&
      ["href", "pathname"].includes(expr.name.text)
    ) {
      return read(expr.expression);
    }
    if (
      ts.isNewExpression(expr) &&
      expr.expression.getText(tree) === "URL" &&
      expr.arguments?.at(1)?.getText(tree) === "import.meta.url"
    ) {
      const name = read(expr.arguments.at(0));
      if (name) {
        return path.resolve(dir, name);
      }
    }
    if (ts.isCallExpression(expr)) {
      const name = expr.expression.getText(tree).split(".").at(-1);
      const arg = expr.arguments.at(0);
      if (name === "pdfWorkerPath") {
        return path.join(root, "apps/api/src/lib/files/pdf-worker.ts");
      }
      if (name === "fileURLToPath") {
        return read(arg);
      }
      if (name === "resolveRuntimeWorkerPath") {
        const base = read(field(arg, "sourceDir"));
        const fileName = read(field(arg, "sourceFile"));
        if (base && fileName) {
          return path.resolve(base, fileName);
        }
      }
      if (name === "join" || name === "resolve") {
        const parts = expr.arguments.map(read);
        if (parts.every((part) => part !== undefined)) {
          if (name === "join") {
            const [first = "", ...rest] = parts.filter(Boolean);
            return path.join(first, rest.join(path.sep));
          }
          return resolveParts(dir, parts);
        }
      }
    }
    return undefined;
  };
  const array = (input: ts.Expression | undefined) => {
    const expr = input && unwrap(input);
    return expr && ts.isArrayLiteralExpression(expr)
      ? expr.elements
      : undefined;
  };
  return {
    tree,
    propertyKey,
    bindings,
    binding,
    unwrap,
    str,
    field,
    array,
    file,
    dir,
  };
};
type Resolver = ReturnType<typeof resolver>;
const nativeCommands = ({ tree, binding, unwrap, str, array }: Resolver) => {
  // Follow local argv forwarders only when every caller supplies a native command.
  const nativeArgs = (input: ts.Expression, depth = 0): boolean => {
    if (depth > 8) {
      return false;
    }
    const expr = unwrap(input);
    const native = (value: ts.Expression) => nativeArgs(value, depth + 1);
    if (ts.isConditionalExpression(expr)) {
      return native(expr.whenTrue) && native(expr.whenFalse);
    }
    if (ts.isArrayLiteralExpression(expr)) {
      const program = expr.elements.at(0);
      if (!program) {
        return false;
      }
      if (ts.isSpreadElement(program)) {
        return native(program.expression);
      }
      const executable = str(program);
      if (executable === "runuser") {
        const tail = expr.elements.at(-1);
        return !!tail && ts.isSpreadElement(tail) && native(tail.expression);
      }
      return (
        program.getText(tree) === "fixture.initdb" ||
        (!!executable &&
          [
            "docker",
            "git",
            "pg_ctl",
            "pg_isready",
            "createdb",
            "sudo",
            "curl",
          ].includes(executable))
      );
    }
    const decl = binding(expr);
    if (
      decl &&
      ts.isVariableDeclaration(decl) &&
      ts.isForOfStatement(decl.parent.parent)
    ) {
      const commands = array(decl.parent.parent.expression);
      return !!commands?.length && commands.every(native);
    }
    if (
      !decl ||
      !ts.isParameterDeclaration(decl) ||
      !ts.isArrowFunction(decl.parent) ||
      !ts.isVariableDeclaration(decl.parent.parent)
    ) {
      return false;
    }
    const index = decl.parent.parameters.indexOf(decl);
    const owner = decl.parent.parent;
    const values: ts.Expression[] = [];
    const calls = (child: ts.Node): void => {
      if (ts.isCallExpression(child) && binding(child.expression) === owner) {
        const arg = child.arguments.at(index);
        if (arg) {
          values.push(arg);
        }
      }
      child.forEachChild(calls);
    };
    calls(tree);
    return values.length > 0 && values.every(native);
  };
  return nativeArgs;
};
const namespace = (name: string | undefined) => {
  if (name === "bun") {
    return "Bun";
  }
  if (name === "child_process" || name === "node:child_process") {
    return "node";
  }
  if (name === "worker_threads" || name === "node:worker_threads") {
    return "threads";
  }
  if (name && /(?:^|\/)subprocess(?:\.[cm]?[jt]s)?$/u.test(name)) {
    return "helpers";
  }
  return undefined;
};

/** Names that refer to the global object itself. */
// Bun defines no `window`, so browser code that uses it is not a launch path.
const GLOBAL_OBJECTS: readonly string[] = ["globalThis", "global", "self"];

/** Every process launch API rejects an argument with a NUL byte, so nothing runs. */
const unlaunchable = (modulePath: string): boolean => modulePath.includes("\0");

const launchesNothing = (
  command: string,
  operands: readonly (string | undefined)[] | undefined,
): boolean =>
  [command, ...(operands ?? [])].some(
    (value) => value !== undefined && unlaunchable(value),
  );

const member = (owner: string, key: string | undefined) => {
  if (!key) {
    return "unknown";
  }
  if (key === "default") {
    return owner;
  }
  if (owner === "global" && key === "Bun") {
    return "Bun";
  }
  if (owner === "global" && GLOBAL_OBJECTS.includes(key)) {
    return "global";
  }
  if (key === "Worker" && ["threads", "global", "Bun"].includes(owner)) {
    return "worker";
  }
  if (owner === "Bun" && (key === "spawn" || key === "spawnSync")) {
    return "bun";
  }
  if (owner === "node" && nodeCalls.has(key)) {
    return key;
  }
  if (
    owner === "helpers" &&
    ["spawnWorker", "spawnBinaryWorker"].includes(key)
  ) {
    return "helper";
  }
  return undefined;
};

// Follow values from their origins. Every use must select a known member,
// introduce another local binding, or terminate in a classified invocation.
const namespaces = new Set(["global", "Bun", "node", "threads", "helpers"]);
const collectReferences = ({ tree, bindings, str }: Resolver) => {
  const references = new Map<CompilerSymbol, ts.Identifier[]>();
  const pending: { node: ts.Node; kind: string }[] = [];
  const calls = new Map<ts.Node, string>();

  const track = (node: ts.Node, kind: string | undefined) => {
    if (kind) {
      pending.push({ node, kind });
    }
  };
  const globals = new Map([
    ["Bun", "Bun"],
    ["Worker", "worker"],
    ...GLOBAL_OBJECTS.map((name) => [name, "global"] as const),
  ]);
  const identifier = (node: ts.Identifier) => {
    const parent = node.parent;
    if (
      (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
      ((ts.isVariableDeclaration(parent) ||
        ts.isParameterDeclaration(parent) ||
        ts.isBindingElement(parent) ||
        ts.isPropertyAssignment(parent)) &&
        parent.name === node) ||
      (ts.isBindingElement(parent) && parent.propertyName === node)
    ) {
      return;
    }
    const symbol = ts.isShorthandPropertyAssignment(parent)
      ? bindings.shorthandValueSymbol(parent)
      : bindings.symbolAt(node);
    if (symbol && bindings.declarationsOf(symbol).length > 0) {
      const uses = references.get(symbol) ?? [];
      uses.push(node);
      references.set(symbol, uses);
    } else {
      track(node, globals.get(node.text));
    }
  };
  const collect = (node: ts.Node): void => {
    // Heritage clauses and instantiation expressions are type syntax too, and
    // a JSDoc `@import` only ever imports types.
    if (
      ts.isTypeNode(node) ||
      ts.isExpressionWithTypeArguments(node) ||
      node.kind === ts.SyntaxKind.JSImportDeclaration
    ) {
      return;
    }
    if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier
    ) {
      const owner = namespace(str(node.moduleSpecifier));
      const clause = node.exportClause;
      if (
        owner &&
        (!clause ||
          !ts.isNamedExports(clause) ||
          clause.elements.some(
            (spec) =>
              !spec.isTypeOnly &&
              member(owner, (spec.propertyName ?? spec.name).text),
          ))
      ) {
        calls.set(node, "unknown");
      }
      return;
    }
    if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      track(node.name, namespace(str(node.moduleReference.expression)));
      return;
    }
    if (ts.isImportDeclaration(node)) {
      const owner = namespace(str(node.moduleSpecifier));
      const clause = node.importClause;
      if (
        !owner ||
        !clause ||
        clause.phaseModifier === ts.SyntaxKind.TypeKeyword
      ) {
        return;
      }
      if (clause.name) {
        track(clause.name, owner);
      }
      const imports = clause.namedBindings;
      if (imports && ts.isNamespaceImport(imports)) {
        track(imports.name, owner);
      }
      if (imports && ts.isNamedImports(imports)) {
        for (const spec of imports.elements) {
          if (!spec.isTypeOnly) {
            track(
              spec.name,
              member(owner, (spec.propertyName ?? spec.name).text),
            );
          }
        }
      }
      return;
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        node.expression.getText(tree) === "require")
    ) {
      track(node, namespace(str(node.arguments.at(0))));
    }
    if (ts.isIdentifier(node)) {
      identifier(node);
    }
    node.forEachChild(collect);
  };
  collect(tree);
  return { pending, calls, track, references };
};
/** The module specifier of the import that declares `specifier`. */
const importedModule = (specifier: ts.ImportSpecifier) => {
  const declaration = specifier.parent.parent.parent;
  return ts.isImportDeclaration(declaration)
    ? declaration.moduleSpecifier
    : undefined;
};
/**
 * The callee is the named built-in, not a local that shadows it: its root
 * identifier is unbound, or is `spyOn` imported from bun:test.
 */
const builtin = (
  callee: ts.Expression,
  names: readonly string[],
  { tree, bindings }: Pick<Resolver, "tree" | "bindings">,
) => {
  if (!names.includes(callee.getText(tree))) {
    return false;
  }
  let head = callee;
  while (ts.isPropertyAccessExpression(head)) {
    head = head.expression;
  }
  const symbol = ts.isIdentifier(head) ? bindings.symbolAt(head) : undefined;
  const declarations = symbol ? bindings.declarationsOf(symbol) : [];
  if (declarations.length === 0) {
    return ts.isIdentifier(head);
  }
  const [declaration] = declarations;
  if (
    declarations.length !== 1 ||
    head.getText(tree) !== "spyOn" ||
    declaration === undefined ||
    !ts.isImportSpecifier(declaration) ||
    declaration.propertyName
  ) {
    return false;
  }
  const module = importedModule(declaration);
  return (
    module !== undefined &&
    ts.isStringLiteral(module) &&
    module.text === "bun:test"
  );
};
const calledWith = (
  node: ts.Node,
  index: number,
  names: readonly string[],
  context: Pick<Resolver, "tree" | "bindings">,
) =>
  ts.isCallExpression(node.parent) &&
  node.parent.arguments.at(index) === node &&
  builtin(node.parent.expression, names, context);
/** Uses that can't hand out a launch API: type queries, presence checks, deletion. */
const inertUse = (
  node: ts.Node,
  kind: string,
  context: Pick<Resolver, "tree" | "bindings">,
) =>
  ts.isTypeOfExpression(node.parent) ||
  (kind === "global" &&
    (calledWith(node, 1, ["Reflect.apply"], context) ||
      calledWith(
        node,
        0,
        ["Object.hasOwn", "Reflect.deleteProperty", "Reflect.has"],
        context,
      ) ||
      (ts.isBinaryExpression(node.parent) &&
        node.parent.operatorToken.kind === ts.SyntaxKind.InKeyword &&
        node.parent.right === node)));
/** Property operations whose key decides whether a launch API is reached. */
const keyedOperation = (
  node: ts.Node,
  kind: string,
  context: Pick<Resolver, "tree" | "bindings">,
) =>
  namespaces.has(kind) &&
  calledWith(
    node,
    0,
    [
      "Object.defineProperty",
      "Object.getOwnPropertyDescriptor",
      "Reflect.defineProperty",
      "Reflect.get",
      "Reflect.getOwnPropertyDescriptor",
      "Reflect.set",
      "spyOn",
    ],
    context,
  );
/** A symbol key can never name a launch API. */
const symbolKey = (
  key: ts.Expression | undefined,
  context: Pick<Resolver, "tree" | "bindings">,
) =>
  key !== undefined &&
  ts.isCallExpression(key) &&
  builtin(key.expression, ["Symbol", "Symbol.for"], context);
/** A declaration's binding name: every binding declares one. */
const bindingName = (
  node: ts.BindingElement | ts.VariableDeclaration | ts.ParameterDeclaration,
) => node.name ?? panic("A binding declares a name");
const launchReferences = (context: Resolver) => {
  const { tree, bindings, str, unwrap, propertyKey } = context;
  const { pending, calls, track, references } = collectReferences(context);
  const seen = new Set<ts.Node>();
  const bind = (name: ts.BindingName, kind: string): void => {
    if (ts.isObjectBindingPattern(name)) {
      for (const element of name.elements) {
        const key = element.propertyName
          ? propertyKey(element.propertyName)
          : bindingName(element).getText(tree);
        const next =
          element.dotDotDotToken || !namespaces.has(kind)
            ? "unknown"
            : member(kind, key);
        if (next) {
          bind(bindingName(element), next);
        }
      }
      return;
    }
    const symbol = bindings.symbolAt(name);
    const uses = symbol && references.get(symbol);
    if (!uses?.length) {
      calls.set(name, "unknown");
      return;
    }
    for (const use of uses) {
      track(use, kind);
    }
  };
  const followAlias = (node: ts.Node, kind: string) => {
    const parent = node.parent;
    if (
      ts.isIdentifier(node) &&
      (ts.isImportSpecifier(parent) ||
        ts.isNamespaceImport(parent) ||
        ts.isImportClause(parent) ||
        ts.isImportEqualsDeclaration(parent))
    ) {
      bind(node, kind);
    } else if (
      ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isNonNullExpression(parent) ||
      ts.isSatisfiesExpression(parent) ||
      ts.isAwaitExpression(parent)
    ) {
      track(parent, kind);
    } else if (
      (ts.isVariableDeclaration(parent) ||
        ts.isParameterDeclaration(parent) ||
        ts.isBindingElement(parent)) &&
      parent.initializer === node
    ) {
      if (
        ts.isVariableDeclaration(parent) &&
        ts.isVariableStatement(parent.parent.parent) &&
        parent.parent.parent.modifiers?.some(
          (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
        )
      ) {
        calls.set(parent, "unknown");
      }
      bind(bindingName(parent), kind);
    } else {
      return false;
    }
    return true;
  };
  for (const { node, kind } of pending) {
    if (seen.has(node)) {
      continue;
    }
    seen.add(node);
    const parent = node.parent;
    if (followAlias(node, kind)) {
      continue;
    }
    if (inertUse(node, kind, context)) {
      continue;
    } else if (
      keyedOperation(node, kind, context) &&
      ts.isCallExpression(parent)
    ) {
      const key = parent.arguments.at(1);
      if (!symbolKey(key && unwrap(key), context) && member(kind, str(key))) {
        calls.set(node, "unknown");
      }
    } else if (
      namespaces.has(kind) &&
      (ts.isPropertyAccessExpression(parent) ||
        ts.isElementAccessExpression(parent)) &&
      parent.expression === node
    ) {
      track(
        parent,
        member(
          kind,
          ts.isPropertyAccessExpression(parent)
            ? parent.name.text
            : str(parent.argumentExpression),
        ),
      );
    } else if (
      (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
      parent.expression === node &&
      !namespaces.has(kind)
    ) {
      calls.set(parent, kind);
    } else {
      calls.set(node, "unknown");
    }
  }
  return calls;
};
const moduleArgument = (words: (string | undefined)[]) => {
  const [runner, tool, action, flag, host] = words;
  if (
    runner === "--bun" &&
    tool === "tear" &&
    action === "test" &&
    flag === "--host"
  ) {
    const target = host?.match(/^bun (\.\/[\w./-]+\.ts)$/u)?.at(1);
    return target ?? null;
  }
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (!word) {
      return null;
    }
    if (["build", "-e", "--eval", "-p", "--print"].includes(word)) {
      return undefined;
    }
    if (
      [
        "--preload",
        "--tsconfig-override",
        "--env-file",
        "--require",
        "-r",
      ].includes(word)
    ) {
      i++;
      continue;
    }
    if (
      word === "--no-env-file" ||
      word.startsWith("--env-file=") ||
      word === "run" ||
      word === "test"
    ) {
      continue;
    }
    if (moduleExtension.test(word)) {
      return word;
    }
    return null;
  }
  return undefined;
};
type CommandOptions = {
  command: string;
  name: string;
  operands: (string | undefined)[] | undefined;
};
const commandModule = ({ command, name, operands }: CommandOptions) => {
  const shell = name === "exec" || name === "execSync";
  if (shell && /[;&|$`]/u.test(command)) {
    return null;
  }
  const [program, ...tokens] = shell
    ? (command.match(/"[^"]*"|'[^']*'|[^\s]+/gu) ?? []).map((word) =>
        word.replace(/^["']|["']$/gu, ""),
      )
    : [command];
  if (!program) {
    return null;
  }
  if (moduleExtension.test(program)) {
    return program;
  }
  if (!/^(?:bun|node|bun\.exe|node\.exe)$/u.test(path.basename(program))) {
    return undefined;
  }
  if (shell) {
    return moduleArgument(tokens);
  }
  if (!operands) {
    return null;
  }
  return moduleArgument(operands);
};
// Compiled probes execute the native output of a prior build, with no module operand.
const nativeExecutable = (
  argv: readonly ts.Expression[] | undefined,
  { tree, binding }: Resolver,
) => {
  const executable = argv?.at(0);
  if (argv?.length !== 1 || !executable || !ts.isIdentifier(executable)) {
    return false;
  }
  const declaration = binding(executable);
  if (!declaration) {
    return false;
  }
  if (
    ts.isParameterDeclaration(declaration) &&
    tree.text.includes("DEV_PUBLIC_LAW_CONNECT_COMMAND") &&
    executable.text === "command"
  ) {
    return true;
  }
  const isOutput = (node: ts.Node): boolean => {
    if (
      ts.isArrayLiteralExpression(node) &&
      node.elements.some(
        (item) => ts.isStringLiteral(item) && item.text === "--compile",
      )
    ) {
      const flag = node.elements.findIndex(
        (item) => ts.isStringLiteral(item) && item.text === "--outfile",
      );
      const output = node.elements.at(flag + 1);
      if (flag !== -1 && output && binding(output) === declaration) {
        return true;
      }
    }
    return node.forEachChild(isOutput) ?? false;
  };
  return isOutput(tree);
};
const apiRoot = path.join(root, "apps/api");
const preload = path.resolve(apiRoot, API_TEST_PRELOADS.environment);

/** Cheap pre-filter: a source that can't reach a launch API is not parsed. */
const MAY_LAUNCH = new RegExp(
  String.raw`spawn|child_process|Worker|worker_threads|subprocess|\bBun\b(?!\s*\.)|(?:from|import\(|require\()\s*["']bun["']|\b(?:${GLOBAL_OBJECTS.join("|")})\b`,
  "u",
);
export const mayLaunchWorker = (source: string) => MAY_LAUNCH.test(source);

/**
 * Reads each source with a resolver; one program parses and binds them all,
 * each file alone.
 */
const readEach = async <Read>(
  sources: readonly (readonly [file: string, source: string])[],
  read: (context: Resolver) => Read,
): Promise<Read[]> => {
  const texts = new Map<string, string>();
  for (const [file, source] of sources) {
    const absolute = path.resolve(root, file);
    if ((texts.get(absolute) ?? source) !== source) {
      panic(`Two different sources for ${file}`);
    }
    texts.set(absolute, source);
  }
  const program = await openIsolatedSources({ sources: texts, allowJs: true });
  try {
    const results: Read[] = [];
    for (const [file] of sources) {
      const { source: tree, checker } = await program.open(
        path.resolve(root, file),
      );
      results.push(read(resolver(file, tree, await bindSource(checker, tree))));
    }
    return results;
  } finally {
    await program.close();
  }
};

const batchPreloads = ({ tree, array, field, str, unwrap }: Resolver) => {
  const preloads: boolean[] = [];
  const visit = (node: ts.Node): void => {
    node.forEachChild(visit);
    if (!ts.isCallExpression(node)) {
      return;
    }
    if (
      ["spawn", "spawnPostgresTestProcess"].includes(
        node.expression.getText(tree),
      )
    ) {
      const cmd = field(node.arguments.at(0), "cmd");
      const args =
        cmd &&
        ts.isCallExpression(cmd) &&
        cmd.expression.getText(tree) === "buildApiTestCommand"
          ? array(field(cmd.arguments.at(0), "testArguments"))
          : undefined;
      preloads.push(
        str(args?.at(0)) === "--max-concurrency=1" &&
          str(args?.at(1)) === "--preload" &&
          args?.at(2)?.getText(tree) === "API_TEST_PRELOADS.environment",
      );
      return;
    }
    if (node.expression.getText(tree) !== "processSupervisor.run") {
      return;
    }
    const options = node.arguments.at(0);
    const command = field(options, "command");
    if (
      !command ||
      !ts.isArrowFunction(command) ||
      !ts.isCallExpression(command.body) ||
      command.body.expression.getText(tree) !== "buildApiTestCommand"
    ) {
      return;
    }
    const args = array(field(command.body.arguments.at(0), "testArguments"));
    const setup = args?.at(1);
    const join = setup && unwrap(setup);
    preloads.push(
      str(args?.at(0)) === "--preload" &&
        !!join &&
        ts.isCallExpression(join) &&
        join.expression.getText(tree) === "path.join" &&
        join.arguments.length === 2 &&
        str(join.arguments.at(0)) === apiRoot &&
        join.arguments.at(1)?.getText(tree) === "API_TEST_PRELOADS.environment",
    );
  };
  visit(tree);
  return preloads;
};

export const apiBatchPreloads = async (source: string) =>
  (
    await readEach([["apps/api/scripts/run-tests.ts", source]], batchPreloads)
  ).at(0) ?? panic("No preloads read");

export type Configuration = "preload" | "inherited" | "unverified";
type SpawnOptions = {
  name: string;
  command: string;
  options: ts.Expression | undefined;
  operands: (string | undefined)[] | undefined;
};

const testConfiguration = (
  { tree, str, field, binding, unwrap, propertyKey }: Resolver,
  { name, command, options, operands }: SpawnOptions,
): Configuration => {
  if (
    name !== "bun" ||
    command !== "bun" ||
    !options ||
    !ts.isObjectLiteralExpression(options)
  ) {
    return "unverified";
  }
  // setup-env uses ??=, so a conflicting explicit value would survive the preload.
  const knownOption = (prop: ts.ObjectLiteralElementLike): boolean => {
    if (ts.isSpreadAssignment(prop)) {
      const expr = unwrap(prop.expression);
      return (
        ts.isConditionalExpression(expr) &&
        [expr.whenTrue, expr.whenFalse].every(
          (branch) =>
            ts.isObjectLiteralExpression(branch) &&
            branch.properties.every(
              (item) =>
                ts.isPropertyAssignment(item) &&
                item.name.getText(tree) === "timeout",
            ),
        )
      );
    }
    return ts.isIdentifier(prop.name);
  };
  if (!options.properties.every(knownOption)) {
    return "unverified";
  }
  const rawEnv = field(options, "env");
  if (
    options.properties.filter(
      (prop) =>
        !ts.isSpreadAssignment(prop) && prop.name.getText(tree) === "env",
    ).length !== (rawEnv ? 1 : 0)
  ) {
    return "unverified";
  }
  const env = rawEnv && unwrap(rawEnv);
  const parentEnv = (expr: ts.Expression) =>
    ts.isPropertyAccessExpression(expr) &&
    expr.getText(tree) === "process.env" &&
    !binding(expr.expression);
  const safeProperty = (prop: ts.ObjectLiteralElementLike) => {
    if (ts.isSpreadAssignment(prop)) {
      return parentEnv(prop.expression);
    }
    if (!ts.isPropertyAssignment(prop)) {
      return false;
    }
    const keyNode = prop.name;
    if (
      ts.isComputedPropertyName(keyNode) &&
      keyNode.expression.getText(tree) === "BODY_ORACLE_SHARD_ENV"
    ) {
      const decl = binding(keyNode.expression);
      return (
        decl &&
        ts.isImportSpecifier(decl) &&
        !decl.propertyName &&
        str(importedModule(decl)) ===
          "@/api/tests/helpers/body-resolution-oracle-snapshot"
      );
    }
    const key = propertyKey(keyNode);
    return (
      key !== undefined &&
      (key !== "STELLA_LOCAL_DEV" || str(prop.initializer) === "1")
    );
  };
  const safeEnv = () =>
    !env ||
    parentEnv(env) ||
    (ts.isObjectLiteralExpression(env) && env.properties.every(safeProperty));
  if (!safeEnv()) {
    return "unverified";
  }
  const preloadsEnvironment = () => {
    const flag = operands?.at(1) === "--tsconfig-override" ? 3 : 1;
    const setup = operands?.at(flag + 1);
    return (
      operands?.at(0) === "test" &&
      operands.at(flag) === "--preload" &&
      operands.length === flag + 3 &&
      setup &&
      (setup === preload ||
        (setup === API_TEST_PRELOADS.environment &&
          options.properties.every(
            (prop) =>
              !ts.isSpreadAssignment(prop) &&
              ts.isIdentifier(prop.name) &&
              prop.name.text !== "cwd",
          )))
    );
  };
  if (preloadsEnvironment()) {
    return "preload";
  }
  if (
    !tree.fileName.endsWith(".test.ts") ||
    !tree.statements.some(
      (stmt) =>
        ts.isImportDeclaration(stmt) &&
        str(stmt.moduleSpecifier) === "bun:test",
    ) ||
    !options.properties.every(
      (prop) => ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name),
    )
  ) {
    return "unverified";
  }
  if (!env) {
    return "unverified";
  }
  if (parentEnv(env)) {
    return "inherited";
  }
  if (ts.isObjectLiteralExpression(env)) {
    const [spread, ...overrides] = env.properties;
    if (
      spread &&
      ts.isSpreadAssignment(spread) &&
      parentEnv(spread.expression) &&
      overrides.every(
        (prop) =>
          ts.isPropertyAssignment(prop) &&
          ts.isIdentifier(prop.name) &&
          ["DISABLED_ADAPTERS", "OPT_IN_ADAPTERS"].includes(prop.name.text),
      )
    ) {
      return "inherited";
    }
  }
  return "unverified";
};

const discoverLaunches = (context: Resolver) => {
  const launches: {
    site: string;
    worker: string | undefined;
    configuration: Configuration;
  }[] = [];
  const forwarded = new Set<string>();
  const workers = new Set<string>();
  const unresolved: string[] = [];
  const { tree, file, dir, field, str, array } = context;
  const nativeArgs = nativeCommands(context);
  const references = launchReferences(context);
  const visit = (node: ts.Node, name: string): void => {
    const bun = name === "bun";

    const site = `${file}:${String(
      tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1,
    )}`;
    let configuration: Configuration = "unverified";
    const fail = () => {
      launches.push({ site, worker: undefined, configuration });
      unresolved.push(site);
    };
    if (
      name === "unknown" ||
      (!ts.isCallExpression(node) && !ts.isNewExpression(node))
    ) {
      fail();
      return;
    }
    const args = node.arguments;
    const first = args?.at(0);
    const forward = (workerPath: string | undefined) => {
      if (!workerPath) {
        fail();
        return;
      }
      if (unlaunchable(workerPath)) {
        return;
      }
      const worker = repoRelativePath(root, path.resolve(dir, workerPath));
      launches.push({ site, worker, configuration });
      forwarded.add(worker);
    };
    if (name === "helper") {
      forward(str(field(first, "workerPath")));
      return;
    }
    let optionsArg = args?.at(2);
    if (bun) {
      optionsArg = array(first) ? args?.at(1) : first;
    }
    const record = (value: string | undefined) => {
      // A Worker URL may carry a NUL in its query, fragment or data payload
      // and still run, so only process launches are known to start nothing.
      if (name !== "worker" && value !== undefined && unlaunchable(value)) {
        return;
      }
      if (!value || value.startsWith("/app/")) {
        fail();
        return;
      }
      const cwdArg = field(optionsArg, "cwd");
      const cwd = str(cwdArg);
      let base = value.startsWith("scripts/") ? root : dir;
      if (file.startsWith("packages/") && value.startsWith("apps/api/")) {
        base = root;
      }
      if (
        cwdArg &&
        ts.isCallExpression(cwdArg) &&
        str(cwdArg.arguments.at(-1)) === "apps/api"
      ) {
        base = apiRoot;
      } else if (cwd) {
        base = path.resolve(file.startsWith("packages/") ? root : apiRoot, cwd);
      } else if (cwdArg && !path.isAbsolute(value)) {
        // A relative module under an unknown working directory can't be found.
        fail();
        return;
      }
      const worker = repoRelativePath(root, path.resolve(base, value));
      launches.push({ site, worker, configuration });
      workers.add(worker);
    };
    if (name === "worker" || name === "fork") {
      record(str(first));
      return;
    }
    const argv = bun ? array(field(first, "cmd") ?? first) : array(args?.at(1));
    const command = str(bun ? argv?.at(0) : first);
    if (!command) {
      if (bun && first && nativeArgs(first)) {
        return;
      }
      if (nativeExecutable(argv, context)) {
        return;
      }
      fail();
      return;
    }
    const operands = argv
      ?.slice(bun ? 1 : 0)
      .map((arg) =>
        ts.isTemplateExpression(arg) && arg.head.text.startsWith("--env-file=")
          ? "--env-file="
          : str(arg),
      );
    if (launchesNothing(command, operands)) {
      return;
    }
    configuration = testConfiguration(context, {
      name,
      command,
      options: optionsArg,
      operands,
    });
    const value = commandModule({
      command,
      name,
      operands: args?.at(1) ? operands : (operands ?? []),
    });
    if (value === null) {
      fail();
    } else if (value !== undefined) {
      record(value);
    }
  };
  for (const [node, name] of [...references].toSorted(
    ([a], [b]) => a.getStart(tree) - b.getStart(tree),
  )) {
    visit(node, name);
  }
  return { workers: [...workers], unresolved, forwarded, launches };
};

/** Each source's launches; one program parses and binds the whole batch. */
export const discoverEach = async (
  sources: readonly (readonly [file: string, source: string])[],
) => await readEach(sources, discoverLaunches);

export const discover = async (file: string, source: string) =>
  (await discoverEach([[file, source]])).at(0) ??
  panic(`No discovery for ${file}`);

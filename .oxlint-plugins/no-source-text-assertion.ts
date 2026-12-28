import type { Context, Plugin, Variable } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  everyNode,
  filenameForContext,
  FUNCTION_NODE_TYPES,
  isAstNode,
  isCallTo,
  isIdentifier,
  isIdentifierReference,
  isMemberAccess,
  isStringLiteral,
  isUnshadowedGlobalIdentifier,
  memberPropertyName,
  patternKeyFor,
  resolveImportedExpressionForEnforcement,
  resolveLocalFunction,
  resolveVariable,
  returnArguments,
  stableInitializer,
  unwrapExpression,
} from "./utils.ts";
import type { AstNode } from "./utils.ts";

// Keep tests from searching the text of one source file to stand for behaviour.
//
// `expect(readFileSync("delete.ts")).toContain("softDelete(")` passes while the
// call sits in a dead branch and fails when the function is renamed. It reports
// on spelling, never on what the code does.
//
// A finding needs both halves in one test file:
//
//   1. A read that names one .ts, .tsx, .js, .jsx or .rs file of the checkout:
//      `readFileSync` / `readFile`, `Bun.file(...).text()`, or a text import.
//      The name may pass through `path.join`, `new URL`, templates, constants
//      and local helpers. Every read is reported once, where the file is named.
//   2. An assertion (`expect` or `node:assert`) on that text or on something
//      cut from it: `toContain`, `toMatch`, `indexOf`, `slice`, `split`,
//      `regex.test`, a loop or callback over its lines, a local helper's result.
//
// Accepted:
//   - A sweep, where a loop or a callback over a glob, a directory or a list
//     gives the file name, a folder above it or a piece of either.
//   - Source text handed to an imported function (a parser, linter, compiler or
//     codemod), and assertions on what that function returns.
//   - Source text handed to a local function that the file also runs on other
//     text: the detector of a census, checked against a real or altered file.
//   - The whole file compared for equality, as in a generated-file check.
//   - Tests, fixtures, declaration files and generated files as the file read.
//   - Files below a directory the test made, and paths of unknown origin.
//
// Boundary: one file at a time. A reader or an assertion helper imported from
// another module, a value collected through `push`, and a list of file names
// written out by hand are outside this syntactic guard.

const RULE_ID = "no-source-text-assertion/no-source-text-assertion";

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|rs)$/u;
const NOT_PRODUCT_SOURCE =
  /(?:^|\/)(?:__fixtures__|fixtures|__snapshots__|testdata|generated|__generated__)\/|\.(?:test|spec|fixture|gen|generated|d)\.[^/]+$/u;
// Cheap gates before the walk: something reads a file, and something ends in a
// source extension.
const MAY_READ_FILE = /readFile|\bfile\b|type:\s*["']text["']/u;
const NAMES_SOURCE_FILE = /\.(?:[cm]?[jt]sx?|rs)["'`]/u;

const FILE_SYSTEM_MODULES = new Set([
  "node:fs",
  "fs",
  "node:fs/promises",
  "fs/promises",
]);
const READ_FUNCTIONS = new Set(["readFile", "readFileSync"]);
const PATH_MODULES = new Set([
  "node:path",
  "path",
  "node:path/posix",
  "path/posix",
]);
const PATH_JOINERS = new Set(["join", "resolve"]);
const PATH_PRESERVING = new Set([
  "dirname",
  "fileURLToPath",
  "normalize",
  "pathToFileURL",
  "realpath",
  "realpathSync",
]);
const ASSERT_MODULES = new Set([
  "node:assert",
  "node:assert/strict",
  "assert",
  "assert/strict",
]);

// Methods whose result is still the file's whole text.
const WHOLE_TEXT_METHODS = new Set([
  "normalize",
  "replace",
  "replaceAll",
  "toString",
  "trim",
  "trimEnd",
  "trimStart",
]);
// Callback methods whose result depends on what the callback returns.
const CALLBACK_METHODS = new Set([
  "every",
  "filter",
  "find",
  "findIndex",
  "flatMap",
  "map",
  "some",
]);
const REGEX_METHODS = new Set(["exec", "test"]);
// Comparing or checking a whole file is not a search in it.
const WHOLE_TEXT_MATCHERS = new Set([
  "toBe",
  "toBeDefined",
  "toBeString",
  "toEqual",
  "toMatchInlineSnapshot",
  "toMatchSnapshot",
  "toStrictEqual",
]);
const WHOLE_TEXT_ASSERTS = new Set([
  "deepEqual",
  "deepStrictEqual",
  "equal",
  "strictEqual",
]);
const EXPECT_MODIFIERS = new Set(["not", "rejects", "resolves"]);
const LOOPS_OVER_VALUES = new Set(["ForInStatement", "ForOfStatement"]);

/** One value this file does not spell out: a root, an imported constant. */
const FIXED_PART = "?";
/** A value that changes from one read to the next: a loop or callback item. */
const VARYING_PART = "*";
const MAX_DEPTH = 60;

/** The arguments local calls bind, each with the call that passed it. */
type Frame = {
  readonly bindings: ReadonlyMap<
    Variable,
    { node: AstNode; frame: Frame; call: AstNode }
  >;
  /** The local functions entered on the way here. */
  readonly functions: ReadonlySet<AstNode>;
};
const TOP_FRAME: Frame = {
  bindings: new Map(),
  functions: new Set(),
};

type FilePath = {
  /** The path as written; `?` and `*` stand for the parts that are not. */
  readonly text: string;
  readonly inCheckout: boolean;
  /** The local helper call that supplied the name, when one did. */
  readonly namedBy: AstNode | null;
};

/** A directory of the checkout whose own path does not matter. */
const CHECKOUT: FilePath = {
  text: FIXED_PART,
  inCheckout: true,
  namedBy: null,
};
const VARYING: FilePath = {
  text: VARYING_PART,
  inCheckout: false,
  namedBy: null,
};

type SourceText = {
  /** Where each file that reached this value is named. */
  readonly sites: ReadonlySet<AstNode>;
  readonly shape: "whole" | "part";
};

const nodes = (value: unknown): AstNode[] =>
  Array.isArray(value) ? value.filter(isAstNode) : [];

const argumentsOf = (call: AstNode): AstNode[] => nodes(call.arguments);

const partOf = (text: SourceText | null): SourceText | null =>
  text === null ? null : { sites: text.sites, shape: "part" };

const union = (texts: readonly (SourceText | null)[]): SourceText | null => {
  const found = texts.filter((text) => text !== null);
  if (found.length === 0) {
    return null;
  }
  return {
    sites: new Set(found.flatMap(({ sites }) => [...sites])),
    shape: found.every(({ shape }) => shape === "whole") ? "whole" : "part",
  };
};

const isImportMeta = (node: AstNode | null): boolean =>
  node?.type === "MetaProperty";

const returnedExpressions = (fn: AstNode): AstNode[] =>
  isAstNode(fn.body) && fn.body.type !== "BlockStatement"
    ? [fn.body]
    : returnArguments(fn.body);

type Reader = {
  readonly context: Context;
  /** The variables whose text is being worked out. */
  readonly activeVariables: Set<Variable>;
  /**
   * A variable met again while its own text is being worked out contributes
   * nothing at that point. Results cached on the way miss its text, so they
   * are dropped once the outermost variable is done.
   */
  metActiveVariable: boolean;
  /** One frame per call and caller, so a helper reached twice is walked once. */
  readonly frames: WeakMap<Frame, Map<AstNode, Frame>>;
  texts: WeakMap<Frame, Map<AstNode, SourceText | null>>;
  depth: number;
};

const createReader = (context: Context): Reader => ({
  context,
  activeVariables: new Set(),
  metActiveVariable: false,
  frames: new WeakMap(),
  texts: new WeakMap(),
  depth: 0,
});

const calleeImport = (reader: Reader, callee: unknown) => {
  const node = unwrapExpression(callee);
  const direct = resolveImportedExpressionForEnforcement(reader.context, node);
  if (direct !== null || node?.type !== "MemberExpression") {
    return direct;
  }
  // `fs.readFile`, `path.posix.join`: a member of a default import.
  const base: { source: string } | null = calleeImport(reader, node.object);
  const imported = memberPropertyName(node);
  return base === null || imported === null
    ? null
    : { source: base.source, imported };
};

const isImportedCall = (
  reader: Reader,
  call: AstNode,
  modules: ReadonlySet<string>,
  names: ReadonlySet<string>,
): boolean => {
  const binding = calleeImport(reader, call.callee);
  return (
    binding !== null &&
    modules.has(binding.source) &&
    names.has(binding.imported)
  );
};

// Null when `fn` calls itself: the outer call already reads what it returns.
const frameFor = (
  reader: Reader,
  fn: AstNode,
  call: AstNode,
  outer: Frame,
): Frame | null => {
  if (outer.functions.has(fn)) {
    return null;
  }
  const known = reader.frames.get(outer) ?? new Map<AstNode, Frame>();
  reader.frames.set(outer, known);
  const existing = known.get(call);
  if (existing !== undefined) {
    return existing;
  }
  const bindings = new Map(outer.bindings);
  const supplied = argumentsOf(call);
  for (const [index, parameter] of nodes(fn.params).entries()) {
    const target =
      parameter.type === "AssignmentPattern" ? parameter.left : parameter;
    const fallback =
      parameter.type === "AssignmentPattern" ? parameter.right : null;
    const node = supplied.at(index) ?? fallback;
    const variable = isIdentifierReference(target)
      ? resolveVariable(reader.context, target)
      : null;
    if (variable !== null && isAstNode(node)) {
      bindings.set(variable, { node, frame: outer, call });
    }
  }
  const frame = {
    bindings,
    functions: new Set([...outer.functions, fn]),
  };
  known.set(call, frame);
  return frame;
};

const joinPath = (
  parts: readonly (FilePath | null)[],
  separator: string,
): FilePath => ({
  text: parts.map((part) => part?.text ?? FIXED_PART).join(separator),
  inCheckout: parts.at(0)?.inCheckout ?? false,
  namedBy: parts.find((part) => part?.namedBy)?.namedBy ?? null,
});

/** A part of a longer path. */
const pathPart = (
  reader: Reader,
  value: unknown,
  frame: Frame,
): FilePath | null =>
  pathOf(reader, value, frame) ??
  (varies(reader, value, frame) ? VARYING : null);

/** `pending.pop()`: the next item of a worklist. */
const takesNext = (node: AstNode): boolean => {
  const callee =
    node.type === "CallExpression" ? unwrapExpression(node.callee) : null;
  const method =
    callee?.type === "MemberExpression" ? memberPropertyName(callee) : null;
  return method === "pop" || method === "shift";
};

// Whether a value uses a loop variable, a callback's parameter or a worklist's
// next item, directly or through a local variable or a helper's parameter.
// Anything else, a constant, an import, a lookup by a fixed key, is one value.
const varies = (
  reader: Reader,
  value: unknown,
  frame: Frame,
  seen: ReadonlySet<Variable> = new Set(),
): boolean => {
  const inside = everyNode(value);
  const callbacks = inside.filter(({ type }) => FUNCTION_NODE_TYPES.has(type));
  return inside.some((node) => {
    if (
      callbacks.some(
        ({ range }) => range[0] <= node.range[0] && node.range[1] <= range[1],
      )
    ) {
      return false;
    }
    if (takesNext(node)) {
      return true;
    }
    if (!isIdentifierReference(node) || isPropertyName(node)) {
      return false;
    }
    const variable = resolveVariable(reader.context, node);
    return (
      variable !== null &&
      !seen.has(variable) &&
      variableVaries(reader, variable, frame, new Set([...seen, variable]))
    );
  });
};

const isPropertyName = (node: AstNode): boolean => {
  const parent = isAstNode(node.parent) ? node.parent : null;
  return (
    parent !== null &&
    parent.computed !== true &&
    ((parent.type === "MemberExpression" && parent.property === node) ||
      (parent.type === "Property" && parent.key === node))
  );
};

const variableVaries = (
  reader: Reader,
  variable: Variable,
  frame: Frame,
  seen: ReadonlySet<Variable>,
): boolean => {
  const bound = frame.bindings.get(variable);
  if (bound !== undefined) {
    return varies(reader, bound.node, bound.frame, seen);
  }
  const definition = variable.defs.at(0);
  const node: unknown = definition?.node;
  if (definition === undefined || !isAstNode(node)) {
    return false;
  }
  if (definition.type === "Parameter") {
    return parameterVaries(reader, node, definition.name, seen);
  }
  if (definition.type !== "Variable") {
    return false;
  }
  const declaration = definition.parent;
  const loop: unknown = isAstNode(declaration) ? declaration.parent : null;
  return (
    (isAstNode(loop) &&
      ((LOOPS_OVER_VALUES.has(loop.type) && loop.left === declaration) ||
        (loop.type === "ForStatement" && loop.init === declaration))) ||
    variable.references.some(({ writeExpr }) =>
      varies(reader, writeExpr, frame, seen),
    )
  );
};

// A callback's parameter varies. A helper's parameter does when one of its
// calls passes a varying value, or when the helper itself is a callback.
const parameterVaries = (
  reader: Reader,
  fn: AstNode,
  name: unknown,
  seen: ReadonlySet<Variable>,
): boolean => {
  const parent = isAstNode(fn.parent) ? fn.parent : null;
  if (parent?.type === "CallExpression" && parent.callee !== fn) {
    return true;
  }
  const index = nodes(fn.params).findIndex((parameter) =>
    everyNode(parameter).some((part) => part === name),
  );
  const pattern = nodes(fn.params).at(index);
  return referencesOf(reader, fn).some((reference) => {
    const user: unknown = Reflect.get(reference, "parent");
    if (!isAstNode(user) || user.type !== "CallExpression") {
      return false;
    }
    if (user.callee !== reference) {
      return true;
    }
    const passed = argumentsOf(user).at(index);
    const key = pattern === undefined ? null : patternKeyFor(pattern, name);
    const property =
      passed?.type === "ObjectExpression" && key !== null
        ? nodes(passed.properties).find((entry) => isIdentifier(entry.key, key))
        : undefined;
    return varies(reader, property?.value ?? passed, TOP_FRAME, seen);
  });
};

const pathOf = (
  reader: Reader,
  value: unknown,
  frame: Frame,
): FilePath | null => {
  const node = unwrapExpression(value);
  if (node === null || reader.depth > MAX_DEPTH) {
    return null;
  }
  reader.depth += 1;
  try {
    return resolvePath(reader, node, frame);
  } finally {
    reader.depth -= 1;
  }
};

const resolvePath = (
  reader: Reader,
  node: AstNode,
  frame: Frame,
): FilePath | null => {
  if (isStringLiteral(node)) {
    return {
      text: node.value,
      inCheckout: !node.value.startsWith("/"),
      namedBy: null,
    };
  }
  switch (node.type) {
    case "AwaitExpression":
      return pathOf(reader, node.argument, frame);
    case "TemplateLiteral":
      return pathFromTemplate(reader, node, frame);
    case "BinaryExpression":
      return node.operator === "+"
        ? joinPath(
            [
              pathPart(reader, node.left, frame),
              pathPart(reader, node.right, frame),
            ],
            "",
          )
        : null;
    case "MemberExpression": {
      const property = memberPropertyName(node);
      if (isImportMeta(unwrapExpression(node.object))) {
        return CHECKOUT;
      }
      if (property === "href" || property === "pathname") {
        return pathOf(reader, node.object, frame);
      }
      return resolveImportedExpressionForEnforcement(reader.context, node) ===
        null
        ? null
        : CHECKOUT;
    }
    case "NewExpression": {
      const [file, base] = argumentsOf(node);
      if (!isIdentifier(node.callee, "URL") || base === undefined) {
        return null;
      }
      const name = pathOf(reader, file, frame);
      const root = pathOf(reader, base, frame);
      return name === null
        ? null
        : {
            text: name.text,
            inCheckout: root?.inCheckout ?? false,
            namedBy: name.namedBy ?? root?.namedBy ?? null,
          };
    }
    case "CallExpression":
      return pathFromCall(reader, node, frame);
    case "Identifier":
      return pathFromIdentifier(reader, node, frame);
    default:
      return null;
  }
};

const pathFromTemplate = (
  reader: Reader,
  node: AstNode,
  frame: Frame,
): FilePath => {
  const expressions = nodes(node.expressions);
  const parts: (FilePath | null)[] = [];
  for (const [index, quasi] of nodes(node.quasis).entries()) {
    const cooked: unknown =
      typeof quasi.value === "object" && quasi.value !== null
        ? Reflect.get(quasi.value, "cooked")
        : undefined;
    if (typeof cooked === "string" && cooked !== "") {
      parts.push({
        text: cooked,
        inCheckout: !cooked.startsWith("/"),
        namedBy: null,
      });
    }
    const expression = expressions.at(index);
    if (index < expressions.length && expression !== undefined) {
      parts.push(pathPart(reader, expression, frame));
    }
  }
  return joinPath(parts, "");
};

const pathFromIdentifier = (
  reader: Reader,
  node: AstNode,
  frame: Frame,
): FilePath | null => {
  if (!isIdentifierReference(node)) {
    return null;
  }
  if (node.name === "__dirname" || node.name === "__filename") {
    return CHECKOUT;
  }
  const variable = resolveVariable(reader.context, node);
  if (variable === null) {
    return null;
  }
  const bound = frame.bindings.get(variable);
  if (bound !== undefined) {
    const supplied = pathOf(reader, bound.node, bound.frame);
    return supplied === null
      ? null
      : { ...supplied, namedBy: supplied.namedBy ?? bound.call };
  }
  if (variable.defs.at(0)?.type === "ImportBinding") {
    return CHECKOUT;
  }
  const declarator = variable.defs.at(0)?.node;
  return isAstNode(declarator) && isIdentifier(declarator.id)
    ? pathOf(reader, stableInitializer(variable), frame)
    : null;
};

const pathFromCall = (
  reader: Reader,
  call: AstNode,
  frame: Frame,
): FilePath | null => {
  const args = argumentsOf(call);
  const binding = calleeImport(reader, call.callee);
  if (binding !== null) {
    if (
      PATH_MODULES.has(binding.source) &&
      PATH_JOINERS.has(binding.imported)
    ) {
      return joinPath(
        args.map((arg) => pathPart(reader, arg, frame)),
        "/",
      );
    }
    return PATH_PRESERVING.has(binding.imported)
      ? pathOf(reader, args.at(0), frame)
      : null;
  }
  if (isMemberAccess(call.callee, "process", "cwd")) {
    return CHECKOUT;
  }
  if (
    isMemberAccess(call.callee, "require", "resolve") ||
    (isAstNode(call.callee) &&
      call.callee.type === "MemberExpression" &&
      isImportMeta(unwrapExpression(call.callee.object)))
  ) {
    const module = pathOf(reader, args.at(0), frame);
    return module === null ? null : { ...module, inCheckout: true };
  }
  if (isCallTo(call, "String")) {
    return pathOf(reader, args.at(0), frame);
  }
  const entered = enterHelper(reader, call, frame);
  return entered === null
    ? null
    : pathOf(reader, entered.returned, entered.frame);
};

/** What a call of a local function with one `return` evaluates. */
const enterHelper = (reader: Reader, call: AstNode, outer: Frame) => {
  const fn = resolveLocalFunction(reader.context, call.callee);
  const [returned, ...others] = fn === null ? [] : returnedExpressions(fn);
  const frame = fn === null ? null : frameFor(reader, fn, call, outer);
  return frame === null || returned === undefined || others.length > 0
    ? null
    : { returned, frame };
};

const readSite = (path: FilePath | null, read: AstNode): SourceText | null => {
  if (
    path === null ||
    !path.inCheckout ||
    !SOURCE_FILE.test(path.text) ||
    NOT_PRODUCT_SOURCE.test(path.text) ||
    path.text.includes(VARYING_PART)
  ) {
    return null;
  }
  return { sites: new Set([path.namedBy ?? read]), shape: "whole" };
};

// The path of the `Bun.file(...)` handle a value holds.
const fileHandlePath = (
  reader: Reader,
  value: unknown,
  frame: Frame,
): FilePath | null => {
  const node = unwrapExpression(value);
  if (node?.type === "CallExpression") {
    const binding = calleeImport(reader, node.callee);
    const callee = unwrapExpression(node.callee);
    const opensFile =
      (binding?.source === "bun" && binding.imported === "file") ||
      (isMemberAccess(callee, "Bun", "file") &&
        isAstNode(callee) &&
        isUnshadowedGlobalIdentifier(
          reader.context,
          unwrapExpression(callee.object),
        ));
    if (opensFile) {
      return pathOf(reader, argumentsOf(node).at(0), frame);
    }
    const entered = enterHelper(reader, node, frame);
    return entered === null
      ? null
      : fileHandlePath(reader, entered.returned, entered.frame);
  }
  const variable = isIdentifierReference(node)
    ? resolveVariable(reader.context, node)
    : null;
  if (variable === null) {
    return null;
  }
  const bound = frame.bindings.get(variable);
  if (bound !== undefined) {
    const supplied = fileHandlePath(reader, bound.node, bound.frame);
    return supplied === null
      ? null
      : { ...supplied, namedBy: supplied.namedBy ?? bound.call };
  }
  const initializer = stableInitializer(variable);
  return initializer === null
    ? null
    : fileHandlePath(reader, initializer, frame);
};

const textOf = (
  reader: Reader,
  value: unknown,
  frame: Frame,
): SourceText | null => {
  const node = unwrapExpression(value);
  if (node === null || reader.depth > MAX_DEPTH) {
    return null;
  }
  const known =
    reader.texts.get(frame) ?? new Map<AstNode, SourceText | null>();
  reader.texts.set(frame, known);
  const existing = known.get(node);
  if (existing !== undefined) {
    return existing;
  }
  reader.depth += 1;
  try {
    const text = resolveText(reader, node, frame);
    known.set(node, text);
    return text;
  } finally {
    reader.depth -= 1;
  }
};

const textOfEach = (
  reader: Reader,
  values: unknown,
  frame: Frame,
): SourceText | null =>
  union(nodes(values).map((value) => textOf(reader, value, frame)));

const resolveText = (
  reader: Reader,
  node: AstNode,
  frame: Frame,
): SourceText | null => {
  switch (node.type) {
    case "AwaitExpression":
    case "SpreadElement":
      return textOf(reader, node.argument, frame);
    case "UnaryExpression":
      return partOf(textOf(reader, node.argument, frame));
    case "BinaryExpression":
      return partOf(textOfEach(reader, [node.left, node.right], frame));
    case "LogicalExpression":
      return textOfEach(reader, [node.left, node.right], frame);
    case "ConditionalExpression":
      return union([
        partOf(textOf(reader, node.test, frame)),
        textOfEach(reader, [node.consequent, node.alternate], frame),
      ]);
    case "TemplateLiteral":
      return textOfEach(reader, node.expressions, frame);
    case "ArrayExpression":
      return textOfEach(reader, node.elements, frame);
    case "ObjectExpression":
      return union(
        nodes(node.properties).map((property) =>
          textOf(
            reader,
            property.type === "SpreadElement" ? property : property.value,
            frame,
          ),
        ),
      );
    case "NewExpression":
      return isIdentifier(node.callee, "Set") ||
        isIdentifier(node.callee, "Map")
        ? partOf(textOfEach(reader, node.arguments, frame))
        : null;
    case "MemberExpression":
      return textFromMember(reader, node, frame);
    case "CallExpression":
      return textFromCall(reader, node, frame);
    case "Identifier":
      return textFromIdentifier(reader, node, frame);
    default:
      return null;
  }
};

// `sources.delete`, where `sources` is an object literal of file texts.
const textFromMember = (
  reader: Reader,
  member: AstNode,
  frame: Frame,
): SourceText | null => {
  const property = memberPropertyName(member);
  const object = unwrapExpression(member.object);
  const variable = isIdentifierReference(object)
    ? resolveVariable(reader.context, object)
    : null;
  const literal = unwrapExpression(
    variable === null ? object : stableInitializer(variable),
  );
  if (literal?.type === "ObjectExpression" && property !== null) {
    const named = nodes(literal.properties).find(
      (entry) =>
        entry.type === "Property" &&
        memberPropertyName({ ...entry, property: entry.key }) === property,
    );
    if (named !== undefined) {
      return textOf(reader, named.value, frame);
    }
  }
  return partOf(textOf(reader, object, frame));
};

/** The uses of a function by the name this file binds it to. */
const referencesOf = (reader: Reader, fn: AstNode) => {
  const parent = isAstNode(fn.parent) ? fn.parent : null;
  let binding: unknown = null;
  if (fn.type === "FunctionDeclaration") {
    binding = fn.id;
  } else if (parent?.type === "VariableDeclarator") {
    binding = parent.id;
  }
  const helper = isIdentifierReference(binding)
    ? resolveVariable(reader.context, binding)
    : null;
  return (helper?.references ?? []).map(({ identifier }) => identifier);
};

const callsOf = (reader: Reader, fn: AstNode): AstNode[] =>
  referencesOf(reader, fn).flatMap((reference) => {
    const call: unknown = Reflect.get(reference, "parent");
    return isAstNode(call) &&
      call.type === "CallExpression" &&
      call.callee === reference
      ? [call]
      : [];
  });

// A census's own detector: the file also runs it on text that names no source
// file (a sweep, a sample), so the named file is one of its inputs.
const isDetector = (
  reader: Reader,
  fn: AstNode,
  call: AstNode,
  frame: Frame,
): boolean => {
  const args = argumentsOf(call);
  const textAt = args.findIndex((arg) => textOf(reader, arg, frame) !== null);
  return (
    textAt !== -1 &&
    callsOf(reader, fn).some((other) => {
      const argument = argumentsOf(other).at(textAt);
      return (
        other !== call &&
        argument !== undefined &&
        textOf(reader, argument, TOP_FRAME) === null
      );
    })
  );
};

const textFromCall = (
  reader: Reader,
  call: AstNode,
  frame: Frame,
): SourceText | null => {
  const args = argumentsOf(call);
  if (isImportedCall(reader, call, FILE_SYSTEM_MODULES, READ_FUNCTIONS)) {
    return readSite(pathOf(reader, args.at(0), frame), call);
  }
  const fn = resolveLocalFunction(reader.context, call.callee);
  if (fn !== null) {
    const inner = frameFor(reader, fn, call, frame);
    const result =
      inner === null
        ? null
        : union(
            returnedExpressions(fn).map((returned) =>
              textOf(reader, returned, inner),
            ),
          );
    return result?.shape === "part" && isDetector(reader, fn, call, frame)
      ? null
      : result;
  }
  if (isCallTo(call, "String")) {
    return textOf(reader, args.at(0), frame);
  }
  if (isCallTo(call, "Number")) {
    return partOf(textOf(reader, args.at(0), frame));
  }
  const callee = unwrapExpression(call.callee);
  if (callee?.type !== "MemberExpression") {
    return null;
  }
  const method = memberPropertyName(callee);
  if (method === null) {
    return partOf(textOf(reader, callee.object, frame));
  }
  if (method === "text") {
    const file = readSite(fileHandlePath(reader, callee.object, frame), call);
    if (file !== null) {
      return file;
    }
  }
  if (isMemberAccess(callee, "Promise", "all")) {
    return textOf(reader, args.at(0), frame);
  }
  if (isMemberAccess(callee, "Array", "from") || REGEX_METHODS.has(method)) {
    return partOf(textOf(reader, args.at(0), frame));
  }
  const text = textOf(reader, callee.object, frame);
  if (text !== null) {
    return WHOLE_TEXT_METHODS.has(method) ? text : partOf(text);
  }
  const callback = CALLBACK_METHODS.has(method)
    ? resolveLocalFunction(reader.context, args.at(0))
    : null;
  return callback === null
    ? null
    : partOf(
        union(
          returnedExpressions(callback).map((returned) =>
            textOf(reader, returned, frame),
          ),
        ),
      );
};

const textFromIdentifier = (
  reader: Reader,
  node: AstNode,
  frame: Frame,
): SourceText | null => {
  const variable = isIdentifierReference(node)
    ? resolveVariable(reader.context, node)
    : null;
  if (variable === null) {
    return null;
  }
  const bound = frame.bindings.get(variable);
  if (bound !== undefined) {
    return textOf(reader, bound.node, bound.frame);
  }
  if (reader.activeVariables.has(variable)) {
    reader.metActiveVariable = true;
    return null;
  }
  reader.activeVariables.add(variable);
  try {
    return textFromVariable(reader, variable, frame);
  } finally {
    reader.activeVariables.delete(variable);
    if (reader.metActiveVariable && reader.activeVariables.size === 0) {
      reader.texts = new WeakMap();
      reader.metActiveVariable = false;
    }
  }
};

const textFromVariable = (
  reader: Reader,
  variable: Variable,
  frame: Frame,
): SourceText | null => {
  const definition = variable.defs.at(0);
  const node: unknown = definition?.node;
  if (definition === undefined || !isAstNode(node)) {
    return null;
  }
  if (definition.type === "ImportBinding") {
    return textFromImport(definition.parent, node);
  }
  if (definition.type === "Parameter") {
    return textFromParameter(reader, node, definition.name, frame);
  }
  if (definition.type !== "Variable") {
    return null;
  }
  // `for (const line of source.split("\n"))`.
  const loop: unknown = isAstNode(definition.parent)
    ? definition.parent.parent
    : null;
  if (
    isAstNode(loop) &&
    loop.type === "ForOfStatement" &&
    loop.left === definition.parent
  ) {
    return partOf(textOf(reader, loop.right, frame));
  }
  if (isIdentifier(node.id)) {
    return union(
      variable.references.map(({ writeExpr }) =>
        isAstNode(writeExpr) ? textOf(reader, writeExpr, frame) : null,
      ),
    );
  }
  return textFromPattern(reader, node, definition.name, frame);
};

// `const [a, b] = await Promise.all([...])` and `const { a } = { a: ... }`.
const textFromPattern = (
  reader: Reader,
  declarator: AstNode,
  name: unknown,
  frame: Frame,
): SourceText | null => {
  const pattern = isAstNode(declarator.id) ? declarator.id : null;
  let init = unwrapExpression(declarator.init);
  if (init?.type === "AwaitExpression") {
    init = unwrapExpression(init.argument);
  }
  if (
    init?.type === "CallExpression" &&
    isMemberAccess(init.callee, "Promise", "all")
  ) {
    init = unwrapExpression(argumentsOf(init).at(0));
  }
  if (
    pattern?.type === "ArrayPattern" &&
    init?.type === "ArrayExpression" &&
    Array.isArray(pattern.elements) &&
    Array.isArray(init.elements)
  ) {
    return textOf(
      reader,
      init.elements.at(pattern.elements.indexOf(name)),
      frame,
    );
  }
  const key =
    pattern?.type === "ObjectPattern" ? patternKeyFor(pattern, name) : null;
  if (init?.type === "ObjectExpression" && key !== null) {
    const entry = nodes(init.properties).find(
      (property) =>
        property.type === "Property" && isIdentifier(property.key, key),
    );
    return entry === undefined ? null : textOf(reader, entry.value, frame);
  }
  return partOf(textOf(reader, declarator.init, frame));
};

const textFromImport = (
  declaration: unknown,
  specifier: AstNode,
): SourceText | null => {
  if (
    !isAstNode(declaration) ||
    !isStringLiteral(declaration.source) ||
    !nodes(declaration.attributes).some(
      (attribute) =>
        memberPropertyName({ ...attribute, property: attribute.key }) ===
          "type" &&
        isStringLiteral(attribute.value) &&
        attribute.value.value === "text",
    )
  ) {
    return null;
  }
  return readSite(
    { text: declaration.source.value, inCheckout: true, namedBy: null },
    specifier,
  );
};

// An unbound parameter is the text's lines in a callback over them, or what
// the callers of a local helper pass in.
const textFromParameter = (
  reader: Reader,
  fn: AstNode,
  name: unknown,
  frame: Frame,
): SourceText | null => {
  const index = nodes(fn.params).findIndex(
    (parameter) =>
      parameter === name ||
      (parameter.type === "AssignmentPattern" && parameter.left === name),
  );
  const parent = isAstNode(fn.parent) ? fn.parent : null;
  if (index === -1 || !FUNCTION_NODE_TYPES.has(fn.type) || parent === null) {
    return null;
  }
  if (parent.type === "CallExpression" && parent.callee !== fn) {
    const callee = unwrapExpression(parent.callee);
    return callee?.type === "MemberExpression"
      ? partOf(textOf(reader, callee.object, frame))
      : null;
  }
  return union(
    callsOf(reader, fn).map((call) =>
      textOf(reader, argumentsOf(call).at(index), frame),
    ),
  );
};

/** The matcher an `expect(...)` call ends in, with the matcher's call. */
const matcherOf = (
  expectCall: AstNode,
): { name: string; call: AstNode } | null => {
  let current: AstNode = expectCall;
  while (isAstNode(current.parent)) {
    const parent: AstNode = current.parent;
    if (parent.type !== "MemberExpression" || parent.object !== current) {
      return null;
    }
    const name = memberPropertyName(parent);
    if (name === null) {
      return null;
    }
    if (!EXPECT_MODIFIERS.has(name)) {
      return isAstNode(parent.parent) && parent.parent.type === "CallExpression"
        ? { name, call: parent.parent }
        : null;
    }
    current = parent;
  }
  return null;
};

export default {
  meta: { name: "no-source-text-assertion" },
  rules: {
    "no-source-text-assertion": {
      meta: {
        type: "problem",
        messages: {
          sourceText:
            "This test reads one source file and asserts on its text, so it " +
            "checks how the code is spelled and not what it does. Run the " +
            "code and assert on what it returns, stores or sends. If only " +
            "the text can show the rule, keep the check with a disable " +
            "comment that says why running the code cannot.",
        },
      },
      createOnce(context) {
        let reported = new Set<AstNode>();
        let reader: ReturnType<typeof createReader> | undefined;

        // A kept check has a disable comment above it. It is reported outside
        // the changed lines too, or the comment would read as unused there.
        const isDisabled = (line: number) =>
          context.sourceCode
            .getAllComments()
            .some(
              (comment) =>
                context.sourceCode.getLocFromIndex(comment.range[1]).line ===
                  line - 1 && comment.value.includes(RULE_ID),
            );

        const report = (text: SourceText | null) => {
          for (const node of text?.sites ?? []) {
            if (reported.has(node)) {
              continue;
            }
            reported.add(node);
            const first = context.sourceCode.getLocFromIndex(
              node.range[0],
            ).line;
            const last = context.sourceCode.getLocFromIndex(
              node.range[1] - 1,
            ).line;
            const lines = Array.from(
              { length: last - first + 1 },
              (_, index) => first + index,
            );
            if (
              isDisabled(first) ||
              lines.some((line) =>
                guardEnforcesLine({
                  guard: "no-source-text-assertion",
                  file: filenameForContext(context),
                  line,
                }),
              )
            ) {
              context.report({ node, messageId: "sourceText" });
            }
          }
        };

        return {
          before() {
            reported = new Set();
            reader = undefined;
            const { text } = context.sourceCode;
            return MAY_READ_FILE.test(text) && NAMES_SOURCE_FILE.test(text);
          },
          CallExpression(node) {
            if (!isAstNode(node)) {
              return;
            }
            reader ??= createReader(context);
            if (isCallTo(node, "expect")) {
              const matcher = matcherOf(node);
              if (matcher === null) {
                return;
              }
              const actual = textOf(reader, argumentsOf(node).at(0), TOP_FRAME);
              if (
                actual?.shape !== "whole" ||
                !WHOLE_TEXT_MATCHERS.has(matcher.name)
              ) {
                report(actual);
              }
              for (const argument of argumentsOf(matcher.call)) {
                const expected = textOf(reader, argument, TOP_FRAME);
                if (expected?.shape === "part") {
                  report(expected);
                }
              }
              return;
            }
            const binding = calleeImport(reader, node.callee);
            if (binding === null || !ASSERT_MODULES.has(binding.source)) {
              return;
            }
            for (const argument of argumentsOf(node)) {
              const text = textOf(reader, argument, TOP_FRAME);
              if (
                text?.shape === "part" ||
                !WHOLE_TEXT_ASSERTS.has(binding.imported)
              ) {
                report(text);
              }
            }
          },
        };
      },
    },
  },
} satisfies Plugin;

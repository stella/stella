// A spread in call arguments passes every element as one argument, and an
// engine takes only so many: past its limit (in Bun between half a million
// and a million) the call throws RangeError. `push(...xs)`,
// `Math.max(...xs)` and `String.fromCharCode(...codes)` work in every test
// and fail on the one input long enough, so the size of a spread list is
// proven, not assumed.
//
// Flags a spread argument of a call or `new`, and the list handed to
// `fn.apply(thisArg, list)` or `Reflect.apply(fn, thisArg, list)`, unless
// that list is bounded:
// - an array literal whose own spreads are bounded;
// - a `const` of this module bound once to such a literal with `as const`
//   (optionally checked with `satisfies`): the readonly tuple type forbids
//   growing it, so its size is the literal's;
// - an unmodified rest parameter or proxy apply trap argument list, a one-to-one
//   map of either, or the implicit `arguments`. Each
//   holds what one call passed, and that call's own spread is checked where
//   it is written.
// We rely on the readonly tuple contract. Deliberate mutation through
// Object.assign or another alias is outside this syntactic check.
// Autofix assumes ordinary arrays. Accessors that observe the target during append can see interleaved reads and writes.
// A spread into apply can shift the list slot, so report even a fixed pair.
// Anything else fails closed: imports, plain arrays, a `const` aliasing
// another binding, tuples typed without `as const`. The analysis is
// syntactic, so a list it cannot prove bounded is a hit.
import type { Context, ESTree, FixFn, Plugin } from "@oxlint/plugins";
import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import { isPublishedPackageFile } from "../scripts/published-packages.ts";
import {
  type AstNode,
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isSingleAssignment,
  isUnshadowedGlobalIdentifier,
  memberPropertyName,
  resolveVariable,
  stableInitializer,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-spread-into-call";

/**
 * The array literal of `[...] as const`, also under `satisfies`. A plain
 * `satisfies readonly [...]` leaves the binding a mutable array or tuple, so
 * it proves nothing.
 */
const constTupleLiteral = (init: unknown): unknown => {
  const asserted =
    isAstNode(init) && init.type === "TSSatisfiesExpression"
      ? init.expression
      : init;
  if (
    !isAstNode(asserted) ||
    asserted.type !== "TSAsExpression" ||
    !isAstNode(asserted.typeAnnotation) ||
    asserted.typeAnnotation.type !== "TSTypeReference" ||
    !isIdentifier(asserted.typeAnnotation.typeName, "const")
  ) {
    return undefined;
  }
  const { expression } = asserted;
  return isAstNode(expression) && expression.type === "ArrayExpression"
    ? expression
    : undefined;
};

const mutators = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "fill",
  "sort",
  "reverse",
  "copyWithin",
]);

const writesList = (identifier: unknown): boolean => {
  if (!isAstNode(identifier)) {
    return false;
  }
  const member = identifier.parent;
  if (
    !isAstNode(member) ||
    member.type !== "MemberExpression" ||
    member.object !== identifier
  ) {
    return false;
  }
  const use = member.parent;
  if (!isAstNode(use)) {
    return false;
  }
  return (
    (use.type === "AssignmentExpression" && use.left === member) ||
    use.type === "UpdateExpression" ||
    (use.type === "UnaryExpression" && use.operator === "delete") ||
    (use.type === "CallExpression" &&
      use.callee === member &&
      mutators.has(memberPropertyName(member) ?? ""))
  );
};

const directRest = (rest: AstNode): boolean => {
  const fn = rest.parent;
  return (
    rest.type === "RestElement" &&
    isAstNode(fn) &&
    Array.isArray(fn.params) &&
    fn.params.includes(rest)
  );
};

// A proxy apply trap receives the original call's arguments as its third
// parameter. A method named apply on another object proves nothing.
const proxyArguments = (context: Context, parameter: AstNode) => {
  const fn = parameter.parent;
  if (
    !isAstNode(fn) ||
    !Array.isArray(fn.params) ||
    fn.params.at(2) !== parameter
  ) {
    return false;
  }
  const property = fn.parent;
  if (
    !isAstNode(property) ||
    property.type !== "Property" ||
    property.computed ||
    getPropertyName(property.key) !== "apply"
  ) {
    return false;
  }
  const handler = property.parent;
  if (!isAstNode(handler) || handler.type !== "ObjectExpression") {
    return false;
  }
  const proxy = handler.parent;
  return (
    isAstNode(proxy) &&
    proxy.type === "NewExpression" &&
    isIdentifier(proxy.callee, "Proxy") &&
    isUnshadowedGlobalIdentifier(context, proxy.callee) &&
    Array.isArray(proxy.arguments) &&
    proxy.arguments.at(1) === handler
  );
};

// Mapping a forwarded list changes its elements one-for-one.
const mappedParameter = (context: Context, node: AstNode) => {
  const { callee } = node;
  if (
    node.type !== "CallExpression" ||
    !isAstNode(callee) ||
    callee.type !== "MemberExpression" ||
    memberPropertyName(callee) !== "map" ||
    !isIdentifierReference(callee.object)
  ) {
    return undefined;
  }
  const source = resolveVariable(context, callee.object);
  return source?.defs.at(0)?.type === "Parameter" ? callee.object : undefined;
};

const isBoundedList = (
  context: Context,
  input: unknown,
  seen: ReadonlySet<unknown> = new Set(),
): boolean => {
  const node = unwrapExpression(input);
  if (!node || seen.has(node)) {
    return false;
  }
  const visited = new Set(seen).add(node);
  if (node.type === "ArrayExpression") {
    const elements: unknown = node.elements;
    return (
      Array.isArray(elements) &&
      elements.every(
        (element: unknown) =>
          element === null ||
          !isAstNode(element) ||
          element.type !== "SpreadElement" ||
          isBoundedList(context, element.argument, visited),
      )
    );
  }
  const mapped = mappedParameter(context, node);
  if (mapped) {
    return isBoundedList(context, mapped, visited);
  }
  if (!isIdentifierReference(node)) {
    return false;
  }
  const variable = resolveVariable(context, node);
  if (variable === null) {
    return node.name === "arguments";
  }
  if (node.name === "arguments") {
    // The implicit binding has no declaration; a local `arguments` does.
    return variable.defs.length === 0;
  }
  if (variable.defs.length !== 1) {
    return false;
  }
  const definition = variable.defs.at(0);
  if (definition?.type === "Variable") {
    const { node: declarator, parent } = definition;
    return (
      isAstNode(parent) &&
      parent.kind === "const" &&
      isAstNode(declarator) &&
      declarator.type === "VariableDeclarator" &&
      isIdentifier(declarator.id) &&
      isSingleAssignment(variable) &&
      isBoundedList(context, constTupleLiteral(declarator.init), visited)
    );
  }
  return (
    definition?.type === "Parameter" &&
    isAstNode(definition.name) &&
    isAstNode(definition.name.parent) &&
    (directRest(definition.name.parent) ||
      proxyArguments(context, definition.name)) &&
    !variable.references.some(({ identifier }) => writesList(identifier)) &&
    isSingleAssignment(variable)
  );
};

const globalReflect = (context: Context, receiver: unknown): boolean => {
  const object = unwrapExpression(receiver);
  if (isIdentifier(object, "Reflect")) {
    return isUnshadowedGlobalIdentifier(context, object);
  }
  return (
    object?.type === "MemberExpression" &&
    memberPropertyName(object) === "Reflect" &&
    isIdentifier(object.object, "globalThis") &&
    isUnshadowedGlobalIdentifier(context, object.object)
  );
};

const isApply = (callee: unknown) =>
  isAstNode(callee) &&
  callee.type === "MemberExpression" &&
  memberPropertyName(callee) === "apply";

/** The argument a call hands over as its argument list, if it has one. */
const appliedList = (
  context: Context,
  node: ESTree.CallExpression | ESTree.NewExpression,
): unknown => {
  const { callee } = node;
  const args: unknown = node.arguments;
  if (
    !isAstNode(callee) ||
    !isApply(callee) ||
    !Array.isArray(args) ||
    args.some((arg) => isAstNode(arg) && arg.type === "SpreadElement")
  ) {
    return undefined;
  }
  if (globalReflect(context, callee.object)) {
    return args.at(2);
  }
  const list = unwrapExpression(args.at(1));
  if (
    (list?.type === "Literal" && list.value === null) ||
    (isIdentifier(list, "undefined") &&
      isUnshadowedGlobalIdentifier(context, list))
  ) {
    return undefined;
  }
  return list;
};

const COLLECTIONS = "@stll/collections";

// Apps and private packages share the collection operations. Published
// packages and install-free scripts/plugins must remain standalone.
const collectionTarget = (context: Context) => {
  const filename = filenameForContext(context);
  const match = /(?:^|\/)((?:apps|packages)\/[^/]+)\//u.exec(filename);
  const root = match?.at(1);
  if (!root) {
    // Bootstrap scripts use only relative modules and built-ins. Never
    // introduce their first dependency on a workspace install.
    const installed =
      /(?:^|\/)scripts\//u.test(filename) &&
      context.sourceCode.ast.body.some(
        (statement) =>
          statement.type === "ImportDeclaration" &&
          statement.importKind !== "type" &&
          !statement.source.value.startsWith(".") &&
          !isBuiltin(statement.source.value) &&
          statement.specifiers.some(
            (spec) =>
              spec.type !== "ImportSpecifier" || spec.importKind !== "type",
          ),
      );
    return installed ? "shared" : "standalone";
  }
  if (isPublishedPackageFile(`${root}/`)) {
    return "standalone";
  }
  const path = new URL(`../${root}/package.json`, import.meta.url);
  if (!existsSync(path)) {
    return "undeclared";
  }
  const manifest: unknown = JSON.parse(readFileSync(path, "utf-8"));
  // Executable packages may also supply tools to isolated workflow checkouts.
  if (typeof manifest !== "object" || manifest === null || "bin" in manifest) {
    return "undeclared";
  }
  return "dependencies" in manifest &&
    typeof manifest.dependencies === "object" &&
    manifest.dependencies !== null &&
    COLLECTIONS in manifest.dependencies
    ? "shared"
    : "undeclared";
};

// Playwright and injected page scripts run a copy of the function without
// its module scope. A callback, export or other escaping function can be
// serialized by its consumer, even when the serializer is in another file.
const runsInModule = (context: Context, enclosing: ESTree.Node): boolean => {
  if (
    enclosing.type === "ClassDeclaration" ||
    enclosing.type === "ClassExpression"
  ) {
    return false;
  }
  if (
    enclosing.type !== "FunctionDeclaration" &&
    enclosing.type !== "ArrowFunctionExpression" &&
    enclosing.type !== "FunctionExpression"
  ) {
    return true;
  }
  const binding =
    enclosing.type === "FunctionDeclaration" ? enclosing : enclosing.parent;
  if (
    binding.type !== "FunctionDeclaration" &&
    binding.type !== "VariableDeclarator"
  ) {
    return false;
  }
  const declaration =
    binding.type === "VariableDeclarator" ? binding.parent : binding;
  if (
    declaration.parent?.type === "ExportNamedDeclaration" ||
    declaration.parent?.type === "ExportDefaultDeclaration" ||
    binding.id?.type !== "Identifier"
  ) {
    return false;
  }
  const id = binding.id;
  const variable = context.sourceCode
    .getDeclaredVariables(binding)
    .find((candidate) => candidate.identifiers.includes(id));
  return (
    variable !== undefined &&
    variable.references.every(
      ({ identifier, init }) =>
        init ||
        (identifier.parent?.type === "CallExpression" &&
          identifier.parent.callee === identifier),
    )
  );
};

const collectionOperation = (context: Context, node: ESTree.CallExpression) => {
  const { callee, arguments: args } = node;
  const spread = args.at(0);
  if (
    node.optional ||
    node.typeArguments ||
    callee.type !== "MemberExpression" ||
    callee.optional ||
    callee.computed ||
    callee.property.type !== "Identifier" ||
    callee.object.type !== "Identifier" ||
    args.length !== 1 ||
    spread?.type !== "SpreadElement" ||
    context.sourceCode.getCommentsInside(node).length > 0
  ) {
    return undefined;
  }
  const receiver = callee.object;
  const method = callee.property.name;
  const { sourceCode } = context;
  const list = sourceCode.getText(spread.argument);
  if (spread.argument.type === "SequenceExpression") {
    return undefined;
  }
  if (method !== "push" && method !== "min" && method !== "max") {
    return undefined;
  }
  for (
    let parent: ESTree.Node | null = node.parent;
    parent;
    parent = parent.parent
  ) {
    if (!runsInModule(context, parent)) {
      return undefined;
    }
  }
  return { receiver, method, list };
};

const collectionFix = (
  context: Context,
  node: ESTree.CallExpression,
): FixFn | undefined => {
  const operation = collectionOperation(context, node);
  if (!operation) {
    return undefined;
  }
  const { receiver, method, list } = operation;
  const { sourceCode } = context;
  const target = collectionTarget(context);
  let helper: string;
  let parameters: string;
  if (method === "push" && node.parent.type === "ExpressionStatement") {
    const variable = resolveVariable(context, receiver);
    const array = variable && stableInitializer(variable);
    const declaration = variable?.defs.at(0)?.node;
    if (
      array?.type !== "ArrayExpression" ||
      declaration?.type !== "VariableDeclarator" ||
      declaration.id.type !== "Identifier" ||
      declaration.id.name !== receiver.name
    ) {
      return undefined;
    }
    if (target === "standalone") {
      // Snapshot before mutating, including when a second name aliases the target.
      if (sourceCode.text.includes("appendedItem")) {
        return undefined;
      }
      return (fixer) =>
        fixer.replaceText(
          node.parent,
          `for (const appendedItem of [...(${list})]) { ${receiver.name}.push(appendedItem); }`,
        );
    }
    // TypeScript infers the element type of an unannotated [] from push
    // calls. A helper call would leave such an array implicitly any[].
    if (
      Array.isArray(array.elements) &&
      array.elements.length === 0 &&
      !declaration.id.typeAnnotation
    ) {
      return undefined;
    }
    helper = "pushEach";
    parameters = `${receiver.name}, ${list}`;
  } else if (
    receiver.name === "Math" &&
    isUnshadowedGlobalIdentifier(context, receiver) &&
    (method === "min" || method === "max")
  ) {
    helper = method === "min" ? "minOf" : "maxOf";
    parameters = list;
  } else {
    return undefined;
  }
  if (target !== "shared") {
    return undefined;
  }
  const firstImport = sourceCode.ast.body.find(
    (statement) => statement.type === "ImportDeclaration",
  );
  if (
    !firstImport ||
    sourceCode.text.includes(helper) ||
    sourceCode.text.includes(COLLECTIONS)
  ) {
    return undefined;
  }
  return (fixer) => [
    fixer.insertTextBefore(
      firstImport,
      `import { ${helper} } from "${COLLECTIONS}";\n`,
    ),
    fixer.replaceText(node, `${helper}(${parameters})`),
  ];
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        schema: [],
        fixable: "code",
        messages: {
          spread:
            "Spreading a list into call arguments passes each element as one argument, and past the engine's limit the call throws RangeError. Use @stll/collections in apps and private packages, a loop in standalone code, or spread a list whose size is bounded (an array literal, a const of this module bound to one `as const`, a rest parameter or `arguments`).",
          applied:
            "Applying a list as call arguments passes each element as one argument, and past the engine's limit the call throws RangeError. Loop over the list, or apply a list whose size is bounded (an array literal, a const of this module bound to one `as const`, a rest parameter or `arguments`).",
        },
      },
      createOnce(context) {
        const enforced = (start: number) =>
          guardEnforcesLine({
            guard: RULE_NAME,
            file: filenameForContext(context),
            line: context.sourceCode.getLocFromIndex(start).line,
          });
        const check = (node: ESTree.CallExpression | ESTree.NewExpression) => {
          for (const argument of node.arguments) {
            if (
              argument.type !== "SpreadElement" ||
              (!isApply(node.callee) &&
                isBoundedList(context, argument.argument)) ||
              !enforced(argument.range[0])
            ) {
              continue;
            }
            const fix =
              node.type === "CallExpression"
                ? collectionFix(context, node)
                : undefined;
            context.report({
              node: argument,
              messageId: "spread",
              ...(fix ? { fix } : {}),
            });
          }
          const list = appliedList(context, node);
          if (
            isAstNode(list) &&
            !isBoundedList(context, list) &&
            enforced(list.range[0])
          ) {
            context.report({ node: list, messageId: "applied" });
          }
        };
        return { CallExpression: check, NewExpression: check };
      },
    },
  },
} satisfies Plugin;

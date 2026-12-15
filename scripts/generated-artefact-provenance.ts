import { panic } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  MODEL_OPERATION_BOUNDARIES,
  MODEL_OPERATION_NAMES,
} from "../apps/api/src/lib/ai-generation/model-operation-registry.ts";
import {
  ancestorsOf,
  isObjectLiteralProperty,
  isTypeSyntax,
  locator,
  type Node,
  parentMap,
  parseSource,
  templateElementText,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";
import MODEL_OPERATIONS from "./ownership/model-operation-callers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const LEDGER = "scripts/generated-artefact-provenance-transition.json";
const MODEL_MODULES = new Set([
  "apps/api/src/lib/tanstack-ai-generate",
  "apps/api/src/lib/chat/tanstack-chat-runtime",
]);
const PROVENANCE_MODULE = "apps/api/src/lib/ai-generation/provenance";
const SCAN_TOKENS = [
  ...[...MODEL_MODULES, PROVENANCE_MODULE].map((module) =>
    path.posix.basename(module),
  ),
  "generationProvenance",
  "\\",
];
type ProvenancePropertyOwner =
  | { type: "module"; file: string; reason: string }
  | {
      type: "table-definition";
      file: string;
      table: string;
      binding: string;
      reason: string;
    };
export const PROVENANCE_PROPERTY_OWNERS = [
  {
    type: "module",
    file: `${PROVENANCE_MODULE}.ts`,
    reason:
      "The generation owner atomically writes generated values and provenance.",
  },
  {
    type: "module",
    file: "apps/api/src/lib/chat/artefact-provenance.ts",
    reason:
      "The persisted provenance owner validates read projections and copies recorded origins.",
  },
  {
    type: "table-definition",
    file: "apps/api/src/db/schema/chat.ts",
    table: "chat_threads",
    binding: "chatThreads",
    reason:
      "Drizzle declares the provenance column in its canonical table schema.",
  },
] as const satisfies readonly ProvenancePropertyOwner[];

const names = new Set<string>(MODEL_OPERATION_NAMES);
const registered = new Set<string>(MODEL_OPERATIONS.owner);
const implementations = new Set(
  [...MODEL_MODULES, PROVENANCE_MODULE].map((name) => `${name}.ts`),
);

const modulePath = (file: string, specifier: string) =>
  (specifier.startsWith("@/api/")
    ? specifier.replace("@/api/", "apps/api/src/")
    : path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier))
  ).replace(/\.(?:ts|js)$/u, "");

type ScanOptions = { file: string; source: string };

/** oxc wraps an optional chain in a node of its own; the census reads through it. */
const unchain = (node: Node): Node =>
  node.type === "ChainExpression" ? unchain(node.expression) : node;

const stringValue = (node: Node | null | undefined): string | undefined =>
  node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : undefined;

/** A string literal or a template without substitutions. */
const stringLikeValue = (node: Node | null | undefined): string | undefined => {
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    const quasi = node.quasis.at(0);
    return quasi === undefined ? undefined : templateElementText(quasi);
  }
  return stringValue(node);
};

/** The name of a key written as an identifier or a string literal, not computed. */
const declaredKeyName = (key: Node, computed: boolean): string | undefined => {
  if (computed) {
    return undefined;
  }
  return key.type === "Identifier" ? key.name : stringValue(key);
};

/** A member's name: a private name keeps its `#`, a computed name is a string literal. */
const memberName = (node: Node, stringLike: boolean): string | undefined => {
  if (node.type === "JSXMemberExpression") {
    return node.property.name;
  }
  if (node.type !== "MemberExpression") {
    return undefined;
  }
  if (node.computed) {
    return stringLike
      ? stringLikeValue(node.property)
      : stringValue(node.property);
  }
  return node.property.type === "PrivateIdentifier"
    ? `#${node.property.name}`
    : node.property.name;
};

type BindingElement = {
  name: Node;
  initializer: Node | undefined;
  /** The property key; a shorthand's key is a second copy of its name. */
  key: Node | undefined;
  computed: boolean;
  shorthand: boolean;
  rest: boolean;
};
const withDefault = (node: Node) =>
  node.type === "AssignmentPattern"
    ? { name: node.left, initializer: node.right }
    : { name: node, initializer: undefined };
const bindingElements = (pattern: Node): BindingElement[] => {
  const plain = { key: undefined, computed: false, shorthand: false };
  if (pattern.type === "ObjectPattern") {
    return pattern.properties.map((property): BindingElement =>
      property.type === "RestElement"
        ? {
            ...plain,
            name: property.argument,
            initializer: undefined,
            rest: true,
          }
        : {
            ...withDefault(property.value),
            key: property.key,
            computed: property.computed,
            shorthand: property.shorthand,
            rest: false,
          },
    );
  }
  if (pattern.type === "ArrayPattern") {
    return pattern.elements.flatMap((element): BindingElement[] => {
      if (element === null) {
        return [];
      }
      return element.type === "RestElement"
        ? [
            {
              ...plain,
              name: element.argument,
              initializer: undefined,
              rest: true,
            },
          ]
        : [{ ...plain, ...withDefault(element), rest: false }];
    });
  }
  return [];
};
/** The property an element reads: its own name without a key, else a plain key's name. */
const elementPropertyName = (element: BindingElement) =>
  element.key === undefined || element.shorthand
    ? { written: false, name: undefined }
    : {
        written: true,
        name: declaredKeyName(element.key, element.computed),
      };

const parameterBinding = (parameter: Node) => {
  const inner =
    parameter.type === "TSParameterProperty" ? parameter.parameter : parameter;
  return inner.type === "RestElement"
    ? { name: inner.argument, initializer: undefined }
    : withDefault(inner);
};

type FunctionRole = "function" | "method" | "accessor" | "constructor";
/** Methods, accessors and constructors hold their function as a value. */
const functionRole = (node: Node, parent: Node | undefined): FunctionRole => {
  if (
    parent?.type === "Property" &&
    parent.value === node &&
    (parent.method || parent.kind !== "init")
  ) {
    return parent.kind === "init" ? "method" : "accessor";
  }
  if (
    (parent?.type === "MethodDefinition" ||
      parent?.type === "TSAbstractMethodDefinition") &&
    parent.value === node
  ) {
    switch (parent.kind) {
      case "method":
        return "method";
      case "constructor":
        return "constructor";
      case "get":
      case "set":
        return "accessor";
    }
  }
  return "function";
};

type Declaration = {
  kind: "variable" | "parameter" | "element";
  name: Node;
  initializer: Node | undefined;
  exported: boolean;
};

type Syntax = {
  program: Node;
  parents: ReadonlyMap<Node, Node>;
  line: (offset: number) => number;
  /** Destructuring assignment targets, which TypeScript reads as literals. */
  targets: ReadonlySet<Node>;
  /** `=` assignments, including defaults inside destructuring assignment targets. */
  assignments: ReadonlySet<Node>;
  /** Simple assignment targets whose parentheses oxc drops, to the outer `(`. */
  parenthesized: ReadonlyMap<Node, number>;
  declarations: readonly Declaration[];
  /** Each declaration's initializer, read through an optional chain. */
  initialized: ReadonlyMap<Node, Declaration>;
  /** First parameters of callbacks passed first to a call, for `.then`. */
  continuations: readonly { name: Node; callee: Node }[];
  /** Names that declare, key or assign rather than reference a value. */
  bindingNames: ReadonlySet<Node>;
};

const PARAMETER_OWNERS: ReadonlySet<Node["type"]> = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "TSDeclareFunction",
  "TSEmptyBodyFunctionExpression",
  "TSMethodSignature",
  "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration",
  "TSFunctionType",
  "TSConstructorType",
]);

/** The outer `(` around an assignment target, which oxc drops but TypeScript keeps. */
const parenthesesAround = (
  source: string,
  comments: readonly { start: number; end: number }[],
) => {
  const commentStarts = new Map(comments.map(({ start, end }) => [start, end]));
  const commentEnds = new Map(comments.map(({ start, end }) => [end, start]));
  const tokenBefore = (offset: number) => {
    let index = offset - 1;
    for (;;) {
      const comment = commentEnds.get(index + 1);
      if (comment !== undefined) {
        index = comment - 1;
      } else if (/\s/u.test(source.charAt(index))) {
        index--;
      } else {
        return index;
      }
    }
  };
  const tokenAfter = (offset: number) => {
    let index = offset;
    for (;;) {
      const comment = commentStarts.get(index);
      if (comment !== undefined) {
        index = comment;
      } else if (/\s/u.test(source.charAt(index))) {
        index++;
      } else {
        return index;
      }
    }
  };
  return (node: Node) => {
    let { start, end } = node;
    let open: number | undefined;
    for (;;) {
      const before = tokenBefore(start);
      const after = tokenAfter(end);
      if (source.charAt(before) !== "(" || source.charAt(after) !== ")") {
        break;
      }
      open = before;
      start = before;
      end = after + 1;
    }
    return open;
  };
};

/** The identifiers at a node that TypeScript reads as names, not references. */
const namesAt = (node: Node, parent: Node | undefined): readonly Node[] => {
  if (node.type === "TSIndexSignature") {
    return node.parameters;
  }
  if (node.type === "MemberExpression") {
    return node.computed ? [] : [node.property];
  }
  if (node.type === "JSXMemberExpression") {
    return [node.property];
  }
  if (node.type === "Property") {
    return isObjectLiteralProperty(node, parent) &&
      !node.computed &&
      (node.method || (node.kind === "init" && !node.shorthand))
      ? [node.key]
      : [];
  }
  if (
    node.type === "MethodDefinition" ||
    node.type === "TSAbstractMethodDefinition"
  ) {
    // A constructor's key is not a TypeScript node.
    return !node.computed &&
      (node.kind === "method" || node.kind === "constructor")
      ? [node.key]
      : [];
  }
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "TSDeclareFunction"
  ) {
    return node.id === null ? [] : [node.id];
  }
  if (node.type === "MetaProperty") {
    return [node.meta];
  }
  return [];
};

const readSyntax = (file: string, source: string): Syntax => {
  const { program, comments } = parseSource(file, source);
  const parents = parentMap(program);
  const locate = locator(source);
  const parentheses = parenthesesAround(source, comments);
  const targets = new Set<Node>();
  const assignments = new Set<Node>();
  const parenthesized = new Map<Node, number>();
  const declarations: Declaration[] = [];
  const initialized = new Map<Node, Declaration>();
  const continuations: { name: Node; callee: Node }[] = [];
  const bindingNames = new Set<Node>();
  const markParentheses = (node: Node) => {
    const open = parentheses(node);
    if (open !== undefined) {
      parenthesized.set(node, open);
    }
  };
  const markTarget = (node: Node, shorthand = false): void => {
    if (node.type === "ObjectPattern") {
      targets.add(node);
      for (const property of node.properties) {
        targets.add(property);
        if (property.type === "RestElement") {
          markTarget(property.argument);
          continue;
        }
        if (!property.shorthand && !property.computed) {
          bindingNames.add(property.key);
        }
        markTarget(property.value, property.shorthand);
      }
      return;
    }
    if (node.type === "ArrayPattern") {
      targets.add(node);
      for (const element of node.elements) {
        if (element !== null) {
          markTarget(element);
        }
      }
      return;
    }
    if (node.type === "AssignmentPattern") {
      targets.add(node);
      if (!shorthand) {
        assignments.add(node);
        bindingNames.add(node.left);
      }
      markTarget(node.left);
      return;
    }
    if (node.type === "RestElement") {
      targets.add(node);
      markTarget(node.argument);
      return;
    }
    markParentheses(node);
  };
  const declare = (
    kind: Declaration["kind"],
    { name, initializer }: { name: Node; initializer: Node | undefined },
    exported = false,
  ): void => {
    const declaration = { kind, name, initializer, exported };
    declarations.push(declaration);
    if (initializer !== undefined) {
      initialized.set(unchain(initializer), declaration);
    }
    bindingNames.add(name);
    for (const element of bindingElements(name)) {
      if (element.key !== undefined && !element.computed) {
        bindingNames.add(element.key);
      }
      declare("element", element);
    }
  };

  walk(program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (PARAMETER_OWNERS.has(node.type) && "params" in node) {
      for (const parameter of node.params) {
        declare("parameter", parameterBinding(parameter));
      }
      const first = node.params.at(0);
      if (
        (node.type === "ArrowFunctionExpression" ||
          node.type === "FunctionExpression") &&
        first !== undefined &&
        parent?.type === "CallExpression" &&
        parent.arguments.at(0) === node
      ) {
        continuations.push({
          name: parameterBinding(first).name,
          callee: parent.callee,
        });
      }
    }
    if (node.type === "AssignmentExpression") {
      markTarget(node.left);
      if (node.operator === "=") {
        assignments.add(node);
        bindingNames.add(node.left);
      }
    } else if (node.type === "UpdateExpression") {
      markParentheses(node.argument);
    } else if (
      node.type === "ForInStatement" ||
      node.type === "ForOfStatement"
    ) {
      if (node.left.type !== "VariableDeclaration") {
        markTarget(node.left);
      }
    } else if (node.type === "VariableDeclarator") {
      declare(
        "variable",
        { name: node.id, initializer: node.init ?? undefined },
        parent?.type === "VariableDeclaration" &&
          parents.get(parent)?.type === "ExportNamedDeclaration",
      );
    } else if (node.type === "CatchClause" && node.param !== null) {
      declare("variable", { name: node.param, initializer: undefined });
    }
    for (const name of namesAt(node, parent)) {
      bindingNames.add(name);
    }
  });
  return {
    program,
    parents,
    line: (offset) => locate(offset).line,
    targets,
    assignments,
    parenthesized,
    declarations,
    initialized,
    continuations,
    bindingNames,
  };
};

/** The nearest ancestor TypeScript has: an optional chain has no node there. */
const parentOf = ({ parents }: Syntax, node: Node) => {
  let parent = parents.get(node);
  while (parent?.type === "ChainExpression") {
    parent = parents.get(parent);
  }
  return parent;
};

const assignmentSides = (node: Node) =>
  node.type === "AssignmentExpression" || node.type === "AssignmentPattern"
    ? { left: node.left, right: node.right }
    : undefined;

/** An `=` assignment whose target is a plain identifier, without parentheses. */
const identifierAssignment = (syntax: Syntax, node: Node) => {
  const sides = syntax.assignments.has(node)
    ? assignmentSides(node)
    : undefined;
  return sides?.left.type === "Identifier" &&
    !syntax.parenthesized.has(sides.left)
    ? { name: sides.left.name, value: sides.right }
    : undefined;
};

/** Count calls, including aliases/injected defaults, rather than grandfathering a file. */
const bindingContains = (binding: Node, name: string): boolean => {
  if (binding.type === "Identifier") {
    return binding.name === name;
  }
  return bindingElements(binding).some((element) =>
    bindingContains(element.name, name),
  );
};
const declaresInBlock = (statements: readonly Node[], name: string) =>
  statements.some(
    (statement) =>
      ((statement.type === "FunctionDeclaration" ||
        statement.type === "TSDeclareFunction") &&
        statement.id?.name === name) ||
      (statement.type === "VariableDeclaration" &&
        statement.declarations.some((declaration) =>
          bindingContains(declaration.id, name),
        )),
  );
/**
 * A method's parameters, read at the method itself: TypeScript's method node
 * also holds the computed key and decorators, which oxc keeps beside the
 * function value rather than inside it.
 */
const methodParameters = (scope: Node): readonly Node[] => {
  if (
    (scope.type === "MethodDefinition" ||
      scope.type === "TSAbstractMethodDefinition") &&
    scope.kind === "method"
  ) {
    return scope.value.params;
  }
  if (
    scope.type === "Property" &&
    scope.method &&
    scope.kind === "init" &&
    scope.value.type === "FunctionExpression"
  ) {
    return scope.value.params;
  }
  return [];
};
const shadowed = (syntax: Syntax, node: Node, name: string) => {
  for (const scope of ancestorsOf(node, syntax.parents)) {
    const role =
      scope.type === "FunctionExpression"
        ? functionRole(scope, syntax.parents.get(scope))
        : undefined;
    const parameters =
      scope.type === "ArrowFunctionExpression" ||
      scope.type === "FunctionDeclaration" ||
      scope.type === "TSDeclareFunction" ||
      (scope.type === "FunctionExpression" && role === "function")
        ? scope.params
        : methodParameters(scope);
    if (
      parameters.some((parameter) =>
        bindingContains(parameterBinding(parameter).name, name),
      )
    ) {
      return true;
    }
    if (
      scope.type === "FunctionExpression" &&
      role === "function" &&
      scope.id?.name === name
    ) {
      return true;
    }
    if (
      (scope.type === "BlockStatement" || scope.type === "StaticBlock") &&
      declaresInBlock(scope.body, name)
    ) {
      return true;
    }
  }
  return false;
};
type WrappedOptions = {
  syntax: Syntax;
  call: Node;
  wrappers: ReadonlySet<string>;
  wrapperNamespaces: ReadonlySet<string>;
};
const wrapped = ({
  syntax,
  call: node,
  wrappers,
  wrapperNamespaces,
}: WrappedOptions) => {
  const { parents } = syntax;
  for (const callback of ancestorsOf(node, parents)) {
    let property: Node | undefined;
    if (callback.type === "Property" && callback.method) {
      property = callback;
    } else if (
      callback.type === "ArrowFunctionExpression" ||
      (callback.type === "FunctionExpression" &&
        functionRole(callback, parents.get(callback)) === "function")
    ) {
      property = parents.get(callback);
    }
    if (
      property?.type !== "Property" ||
      property.kind !== "init" ||
      property.shorthand ||
      declaredKeyName(property.key, property.computed) !== "generate"
    ) {
      continue;
    }
    const object = parents.get(property);
    const call = object === undefined ? undefined : parents.get(object);
    if (
      object?.type !== "ObjectExpression" ||
      call?.type !== "CallExpression" ||
      !call.arguments.includes(object)
    ) {
      continue;
    }
    const { callee } = call;
    if (
      callee.type === "Identifier" &&
      wrappers.has(callee.name) &&
      !shadowed(syntax, call, callee.name)
    ) {
      return true;
    }
    if (
      callee.type === "MemberExpression" &&
      !callee.computed &&
      callee.object.type === "Identifier" &&
      wrapperNamespaces.has(callee.object.name) &&
      callee.property.type === "Identifier" &&
      callee.property.name === "generateArtefact" &&
      !shadowed(syntax, call, callee.object.name)
    ) {
      return true;
    }
  }
  return false;
};

type ModelBindings = {
  file: string;
  syntax: Syntax;
  bindings: ReadonlySet<string>;
  namespaces: ReadonlySet<string>;
};
type ModelReferenceKind = "module" | "operation" | "continuation";
type ModelReference = ReadonlySet<ModelReferenceKind>;
const combineModelReferences = (
  references: readonly ModelReference[],
): ModelReference => new Set(references.flatMap((reference) => [...reference]));
const memberOf = (expression: Node) =>
  expression.type === "MemberExpression" ||
  expression.type === "JSXMemberExpression"
    ? { receiver: expression.object, name: memberName(expression, false) }
    : undefined;
/** Resolve module receivers and operation values through the same expression graph. */
const modelReference = ({
  file,
  syntax,
  bindings,
  namespaces,
}: ModelBindings) => {
  const resolve = (expression: Node): ModelReference => {
    if (
      expression.type === "Identifier" ||
      expression.type === "JSXIdentifier"
    ) {
      const kinds = new Set<ModelReferenceKind>();
      if (namespaces.has(expression.name)) {
        kinds.add("module");
      }
      if (bindings.has(expression.name)) {
        kinds.add("operation");
      }
      return kinds;
    }
    if (
      expression.type === "ChainExpression" ||
      expression.type === "ParenthesizedExpression" ||
      expression.type === "TSAsExpression" ||
      expression.type === "TSSatisfiesExpression" ||
      expression.type === "TSNonNullExpression" ||
      expression.type === "TSTypeAssertion"
    ) {
      return resolve(expression.expression);
    }
    if (expression.type === "AwaitExpression") {
      return resolve(expression.argument);
    }
    if (expression.type === "ConditionalExpression") {
      return combineModelReferences([
        resolve(expression.consequent),
        resolve(expression.alternate),
      ]);
    }
    if (
      expression.type === "BinaryExpression" ||
      expression.type === "LogicalExpression" ||
      expression.type === "AssignmentExpression"
    ) {
      return combineModelReferences([
        resolve(expression.left),
        resolve(expression.right),
      ]);
    }
    if (expression.type === "AssignmentPattern") {
      return syntax.assignments.has(expression)
        ? combineModelReferences([
            resolve(expression.left),
            resolve(expression.right),
          ])
        : new Set();
    }
    if (expression.type === "SequenceExpression") {
      return combineModelReferences(expression.expressions.map(resolve));
    }
    if (expression.type === "ImportExpression") {
      const specifier = stringValue(expression.source);
      return expression.phase === null &&
        specifier !== undefined &&
        MODEL_MODULES.has(modulePath(file, specifier))
        ? new Set(["module"])
        : new Set();
    }
    const member = memberOf(expression);
    if (member === undefined) {
      return new Set();
    }
    const kinds = new Set<ModelReferenceKind>();
    const receiver = resolve(member.receiver);
    if (receiver.has("module")) {
      if (member.name === "then") {
        kinds.add("continuation");
      } else if (member.name === undefined || names.has(member.name)) {
        kinds.add("operation");
      }
    }
    if (member.name !== undefined && bindings.has(member.name)) {
      kinds.add("operation");
    }
    return kinds;
  };
  return resolve;
};
type BindModuleOptions = {
  binding: Node;
  bindings: Set<string>;
  namespaces: Set<string>;
};
const bindModelModule = ({
  binding,
  bindings,
  namespaces,
}: BindModuleOptions) => {
  if (binding.type === "Identifier") {
    const changed = !namespaces.has(binding.name);
    namespaces.add(binding.name);
    return changed;
  }
  let changed = false;
  for (const element of bindingElements(binding)) {
    if (element.name.type !== "Identifier") {
      continue;
    }
    const property = elementPropertyName(element);
    const name = property.written ? property.name : element.name.name;
    if (name !== undefined && names.has(name)) {
      changed ||= !bindings.has(element.name.name);
      bindings.add(element.name.name);
    }
  }
  return changed;
};

const followedModuleBinding = (binding: Node): boolean =>
  binding.type === "Identifier" ||
  (binding.type === "ObjectPattern" &&
    bindingElements(binding).every((element) => {
      const property = elementPropertyName(element);
      return (
        !element.rest &&
        element.name.type === "Identifier" &&
        (!property.written || property.name !== undefined)
      );
    }));

/** Parents that pass a model reference on to their own parent. */
const FORWARDING_PARENTS: ReadonlySet<Node["type"]> = new Set([
  "ParenthesizedExpression",
  "AwaitExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "BinaryExpression",
  "LogicalExpression",
  "SequenceExpression",
]);

/** Every forwarded value must terminate in a counted call or a tracked alias. */
const accountedModelReference = (
  syntax: Syntax,
  node: Node,
  resolve: ReturnType<typeof modelReference>,
): boolean => {
  const parent = parentOf(syntax, node);
  if (
    identifierAssignment(syntax, node) !== undefined &&
    parent?.type === "ExpressionStatement"
  ) {
    return true;
  }
  // The parentheses oxc drops from an assignment target hold the reference.
  if (syntax.parenthesized.has(node)) {
    return true;
  }
  const declaration = syntax.initialized.get(node);
  if (declaration !== undefined) {
    return (
      !declaration.exported &&
      ((resolve(node).has("operation") &&
        declaration.name.type === "Identifier") ||
        (resolve(node).has("module") &&
          followedModuleBinding(declaration.name)))
    );
  }
  if (parent === undefined) {
    return false;
  }
  if (syntax.assignments.has(parent)) {
    const sides = assignmentSides(parent);
    return (
      sides !== undefined &&
      identifierAssignment(syntax, parent) !== undefined &&
      (resolve(sides.right).has("operation") ||
        resolve(sides.right).has("module"))
    );
  }
  if (FORWARDING_PARENTS.has(parent.type)) {
    return true;
  }
  if (parent.type === "ConditionalExpression") {
    return (
      unchain(parent.consequent) === node || unchain(parent.alternate) === node
    );
  }
  if (parent.type === "CallExpression") {
    return (
      unchain(parent.callee) === node &&
      (resolve(node).has("operation") || resolve(node).has("continuation"))
    );
  }
  if (
    parent.type === "MemberExpression" ||
    parent.type === "JSXMemberExpression"
  ) {
    return unchain(parent.object) === node && resolve(node).has("module");
  }
  return false;
};

type OwnsProvenancePropertyOptions = {
  file: string;
  syntax: Syntax;
  node: Node;
};
const ownsProvenanceProperty = ({
  file,
  syntax,
  node,
}: OwnsProvenancePropertyOptions): boolean =>
  PROVENANCE_PROPERTY_OWNERS.some((owner) => {
    if (owner.file !== file) {
      return false;
    }
    switch (owner.type) {
      case "module":
        return true;
      case "table-definition": {
        const { parents } = syntax;
        const object = parents.get(node);
        const call = object === undefined ? undefined : parents.get(object);
        if (
          object?.type !== "ObjectExpression" ||
          call?.type !== "CallExpression" ||
          call.arguments.at(1) !== object
        ) {
          return false;
        }
        const table = call.arguments.at(0);
        const { callee } = call;
        const declaration = parentOf(syntax, call);
        const list =
          declaration === undefined ? undefined : parents.get(declaration);
        const statement = list === undefined ? undefined : parents.get(list);
        if (
          declaration?.type !== "VariableDeclarator" ||
          list?.type !== "VariableDeclaration" ||
          statement?.type !== "ExportNamedDeclaration" ||
          parents.get(statement)?.type !== "Program"
        ) {
          return false;
        }
        return (
          stringValue(table) === owner.table &&
          ((callee.type === "Identifier" && callee.name === "pgTable") ||
            (callee.type === "MemberExpression" &&
              !callee.computed &&
              callee.property.type === "Identifier" &&
              callee.property.name === "pgTable")) &&
          declaration.id.type === "Identifier" &&
          declaration.id.name === owner.binding &&
          declaration.init !== null &&
          unchain(declaration.init) === call
        );
      }
      default:
        owner satisfies never;
        return panic("Unknown provenance property owner");
    }
  });

/** The property an assignment target names; parentheses hide it. */
const assignedPropertyName = (
  syntax: Syntax,
  target: Node,
): string | undefined =>
  syntax.parenthesized.has(target) ? undefined : memberName(target, true);

type ProvenanceAccessOptions = {
  file: string;
  syntax: Syntax;
  wrapperNamespaces: Set<string>;
};
/** Records namespaces bound to a dynamic import of the provenance module, and
 *  says whether the file reads `generateArtefact` off one. A dynamic import
 *  consumed through `.then` is outside this analysis; the ownership lint limits
 *  who may import the module at all. */
const reachesGenerateArtefactDynamically = ({
  file,
  syntax,
  wrapperNamespaces,
}: ProvenanceAccessOptions): boolean => {
  const isImportCall = (expression: Node): boolean => {
    let current = expression;
    while (
      current.type === "ParenthesizedExpression" ||
      current.type === "AwaitExpression"
    ) {
      current =
        current.type === "AwaitExpression"
          ? current.argument
          : current.expression;
    }
    if (current.type !== "ImportExpression" || current.phase !== null) {
      return false;
    }
    const specifier = stringLikeValue(current.source);
    return (
      specifier !== undefined &&
      modulePath(file, specifier) === PROVENANCE_MODULE
    );
  };
  const members: Node[] = [];
  walk(syntax.program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init !== null &&
      isImportCall(node.init)
    ) {
      wrapperNamespaces.add(node.id.name);
    }
    if (
      node.type === "MemberExpression" ||
      node.type === "JSXMemberExpression"
    ) {
      members.push(node);
    }
  });
  return members.some((node) => {
    const receiver = memberOf(node)?.receiver;
    return (
      receiver !== undefined &&
      memberName(node, true) === "generateArtefact" &&
      (((receiver.type === "Identifier" || receiver.type === "JSXIdentifier") &&
        wrapperNamespaces.has(receiver.name)) ||
        isImportCall(receiver))
    );
  });
};

/** TypeScript's type nodes: a type alias's name and parameters stay values to
 *  the census, and an instantiation expression (`f<T>`) is a type node. */
const typeOnly = (node: Node, parent: Node | undefined) =>
  node.type === "TSInstantiationExpression" ||
  (node.type !== "TSTypeAliasDeclaration" && isTypeSyntax(node, parent));

export const inspectArtefactGenerators = ({ file, source }: ScanOptions) => {
  // Escaped strings still take the AST path; unrelated modules need no parse.
  if (!SCAN_TOKENS.some((token) => source.includes(token))) {
    return { modelImport: false, legacyCalls: 0, writes: [], escapes: [] };
  }
  const syntax = readSyntax(file, source);
  const { program, line } = syntax;
  const bindings = new Set<string>();
  const namespaces = new Set<string>();
  const wrappers = new Set<string>();
  const wrapperNamespaces = new Set<string>();
  let modelImport = false;
  walk(program, (node) => {
    if (node.type !== "ImportDeclaration" || node.importKind === "type") {
      return;
    }
    const module = modulePath(file, node.source.value);
    const model = MODEL_MODULES.has(module);
    const provenance = module === PROVENANCE_MODULE;
    const namespace = node.specifiers.find(
      (item) => item.type === "ImportNamespaceSpecifier",
    );
    if (namespace !== undefined) {
      if (model) {
        namespaces.add(namespace.local.name);
        modelImport = true;
      }
      if (provenance) {
        wrapperNamespaces.add(namespace.local.name);
      }
      return;
    }
    for (const item of node.specifiers) {
      if (item.type !== "ImportSpecifier" || item.importKind === "type") {
        continue;
      }
      const name =
        item.imported.type === "Identifier"
          ? item.imported.name
          : item.imported.value;
      if (model && names.has(name)) {
        bindings.add(item.local.name);
        modelImport = true;
      }
      if (provenance && name === "generateArtefact") {
        wrappers.add(item.local.name);
        modelImport = true;
      }
    }
  });
  modelImport =
    reachesGenerateArtefactDynamically({ file, syntax, wrapperNamespaces }) ||
    modelImport;
  const resolve = modelReference({ file, syntax, bindings, namespaces });
  const aliases = [
    ...syntax.declarations.flatMap(({ name, initializer }) =>
      name.type === "Identifier" && initializer !== undefined
        ? [{ name: name.name, value: initializer }]
        : [],
    ),
    ...[...syntax.assignments].flatMap((node) => {
      const alias = identifierAssignment(syntax, node);
      return alias === undefined ? [] : [alias];
    }),
  ];
  // Resolve aliases to a fixed point, including a chain declared before its source.
  let changed = true;
  while (changed) {
    changed = false;
    for (const { kind, name, initializer } of syntax.declarations) {
      if (
        kind === "variable" &&
        initializer !== undefined &&
        resolve(initializer).has("module")
      ) {
        changed =
          bindModelModule({ binding: name, bindings, namespaces }) || changed;
      }
    }
    for (const { name, callee } of syntax.continuations) {
      if (resolve(callee).has("continuation")) {
        changed =
          bindModelModule({ binding: name, bindings, namespaces }) || changed;
      }
    }
    for (const alias of aliases) {
      const kinds = resolve(alias.value);
      if (kinds.has("operation") && !bindings.has(alias.name)) {
        bindings.add(alias.name);
        changed = true;
      }
      if (kinds.has("module") && !namespaces.has(alias.name)) {
        namespaces.add(alias.name);
        changed = true;
      }
    }
  }
  let legacyCalls = 0;
  const writes: number[] = [];
  walk(program, (node, ancestors) => {
    if (node.type === "ImportExpression" && resolve(node).has("module")) {
      modelImport = true;
    }
    const sides = syntax.assignments.has(node)
      ? assignmentSides(node)
      : undefined;
    if (
      sides !== undefined &&
      assignedPropertyName(syntax, sides.left) === "generationProvenance" &&
      !PROVENANCE_PROPERTY_OWNERS.some(
        (owner) => owner.type === "module" && owner.file === file,
      )
    ) {
      writes.push(line(node.start));
    }
    if (
      node.type === "CallExpression" &&
      resolve(node.callee).has("operation") &&
      !wrapped({ syntax, call: node, wrappers, wrapperNamespaces })
    ) {
      legacyCalls++;
    }
    if (
      node.type !== "Property" ||
      !(
        syntax.targets.has(node) ||
        (isObjectLiteralProperty(node, ancestors.at(-1)) &&
          node.kind === "init" &&
          !node.method)
      )
    ) {
      return;
    }
    const key =
      (node.computed
        ? stringLikeValue(node.key)
        : declaredKeyName(node.key, false)) ?? "";
    if (
      key === "generationProvenance" &&
      !ownsProvenanceProperty({ file, syntax, node })
    ) {
      writes.push(line(node.start));
    }
  });
  const escapes = new Set<number>();
  walk(program, (node, ancestors) => {
    if (
      node.type === "ImportDeclaration" ||
      typeOnly(node, ancestors.at(-1)) ||
      (((node.type === "ExportNamedDeclaration" && node.declaration === null) ||
        node.type === "ExportAllDeclaration") &&
        node.exportKind === "type") ||
      (node.type === "ExportSpecifier" && node.exportKind === "type")
    ) {
      return "skip-children";
    }
    if (
      (node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration") &&
      node.source !== null &&
      MODEL_MODULES.has(modulePath(file, node.source.value))
    ) {
      modelImport = true;
      escapes.add(line(node.start));
    }
    if (node.type === "ChainExpression" || syntax.bindingNames.has(node)) {
      return undefined;
    }
    if (resolve(node).size === 0) {
      return undefined;
    }
    // TypeScript keeps the dropped parentheses as the escaping expression.
    const parenthesis = syntax.parenthesized.get(node);
    if (parenthesis !== undefined) {
      escapes.add(line(parenthesis));
    } else if (!accountedModelReference(syntax, node, resolve)) {
      escapes.add(line(node.start));
    }
    return undefined;
  });
  return { modelImport, legacyCalls, writes, escapes: [...escapes] };
};

/** Generation dispatch exports follow the existing collect/generate/stream API. */
export const exportedModelOperations = ({
  file,
  source,
}: ScanOptions): string[] => {
  const { program } = parseSource(file, source);
  const result: string[] = [];
  const wildcards: string[] = [];
  for (const statement of program.body) {
    if (statement.type === "ExportAllDeclaration") {
      if (statement.exportKind !== "type") {
        // Its names are unknown here, so it can never match the registry.
        wildcards.push(
          `export *: ${source.slice(statement.start, statement.end)}`,
        );
      }
      continue;
    }
    if (
      statement.type === "ExportNamedDeclaration" &&
      statement.declaration === null
    ) {
      if (statement.exportKind !== "type") {
        for (const element of statement.specifiers) {
          if (element.exportKind !== "type") {
            result.push(
              element.exported.type === "Identifier"
                ? element.exported.name
                : element.exported.value,
            );
          }
        }
      }
      continue;
    }
    if (
      statement.type !== "ExportNamedDeclaration" &&
      statement.type !== "ExportDefaultDeclaration"
    ) {
      continue;
    }
    const { declaration } = statement;
    if (
      (declaration?.type === "FunctionDeclaration" ||
        declaration?.type === "TSDeclareFunction") &&
      declaration.id !== null
    ) {
      result.push(declaration.id.name);
    }
    if (declaration?.type === "VariableDeclaration") {
      for (const item of declaration.declarations) {
        if (item.id.type === "Identifier") {
          result.push(item.id.name);
        }
      }
    }
  }
  return [
    ...result.filter((name) => /^(?:collect|generate|stream)/u.test(name)),
    ...wildcards,
  ].toSorted();
};

type Ledger = Record<string, number>;
type AssessOptions = {
  file: string;
  scanned: ReturnType<typeof inspectArtefactGenerators>;
  ledger: Ledger;
};
export const assessArtefactGenerator = ({
  file,
  scanned,
  ledger,
}: AssessOptions): string[] => {
  const errors: string[] = [];
  if (scanned.modelImport && !registered.has(file)) {
    errors.push(`${file}: unregistered model generator`);
  }
  if (scanned.legacyCalls !== (ledger[file] ?? 0)) {
    errors.push(
      `${file}: raw generation count ${scanned.legacyCalls}; migrate through generateArtefact and shrink the transition list`,
    );
  }
  for (const line of scanned.escapes) {
    errors.push(
      `${file}:${line}: model operation reference escapes the provenance census`,
    );
  }
  for (const line of scanned.writes) {
    errors.push(
      `${file}:${line}: provenance writes belong to the artefact owner`,
    );
  }
  return errors;
};
const parseLedger = (text: string): Ledger => {
  const input: unknown = JSON.parse(text);
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return panic("Invalid provenance transition list");
  }
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => {
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value <= 0
      ) {
        return panic("Invalid provenance transition count");
      }
      return [key, value] as const;
    }),
  );
};
const baseSources = (
  root: string,
  revision: string,
  files: readonly string[],
) => {
  const result = Bun.spawnSync(["git", "cat-file", "--batch"], {
    cwd: root,
    stdin: Buffer.from(files.map((file) => `${revision}:${file}\n`).join("")),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    return panic("Cannot read provenance transition base blobs");
  }
  const sources = new Map<string, string>();
  let offset = 0;
  for (const file of files) {
    const lineEnd = result.stdout.indexOf(10, offset);
    if (lineEnd < offset) {
      return panic("Incomplete provenance transition blob header");
    }
    const header = result.stdout.subarray(offset, lineEnd).toString();
    offset = lineEnd + 1;
    if (header === `${revision}:${file} missing`) {
      continue;
    }
    const match = /^[a-f0-9]+ blob ([0-9]+)$/u.exec(header);
    const sizeText = match?.at(1);
    if (sizeText === undefined) {
      return panic("Unexpected provenance transition blob response");
    }
    const size = Number(sizeText);
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      result.stdout[offset + size] !== 10
    ) {
      return panic("Invalid provenance transition blob length");
    }
    sources.set(file, result.stdout.subarray(offset, offset + size).toString());
    offset += size + 1;
  }
  return sources;
};
type CheckOptions = { root?: string; base?: string };
export const checkArtefactProvenance = ({
  root = ROOT,
  base = "origin/main",
}: CheckOptions = {}) => {
  const ledger = parseLedger(readFileSync(path.join(root, LEDGER), "utf-8"));
  const baseResult = Bun.spawnSync(["git", "merge-base", "HEAD", base], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (baseResult.exitCode !== 0) {
    return panic("Cannot establish provenance transition base");
  }
  const revision = baseResult.stdout.toString().trim();
  const previousSources = baseSources(root, revision, [
    LEDGER,
    ...Object.keys(ledger),
  ]);
  const previous = previousSources.get(LEDGER);
  const baseLedger = previous === undefined ? undefined : parseLedger(previous);
  const errors: string[] = [];
  const changed = Bun.spawnSync(
    [
      "git",
      "diff",
      "--name-only",
      "--diff-filter=ACMR",
      "-z",
      revision,
      "--",
      "apps/api/src",
    ],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  const untracked = Bun.spawnSync(
    [
      "git",
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      "apps/api/src",
    ],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  if (changed.exitCode !== 0 || untracked.exitCode !== 0) {
    return panic("Cannot discover changed provenance consumers");
  }
  const files = new Set([
    ...registered,
    ...changed.stdout.toString().split("\0"),
    ...untracked.stdout.toString().split("\0"),
  ]);
  for (const file of files) {
    if (
      !/\.[cm]?tsx?$/u.test(file) ||
      file.includes("/tests/") ||
      /\.(?:test|fixture)\.[cm]?tsx?$/u.test(file) ||
      implementations.has(file) ||
      !existsSync(path.join(root, file))
    ) {
      continue;
    }
    const scanned = inspectArtefactGenerators({
      file,
      source: readFileSync(path.join(root, file), "utf-8"),
    });
    errors.push(...assessArtefactGenerator({ file, scanned, ledger }));
  }
  for (const [module, boundary] of Object.entries(MODEL_OPERATION_BOUNDARIES)) {
    const file =
      module === "facade"
        ? "apps/api/src/lib/tanstack-ai-generate.ts"
        : "apps/api/src/lib/chat/tanstack-chat-runtime.ts";
    const exported = exportedModelOperations({
      file,
      source: readFileSync(path.join(root, file), "utf-8"),
    });
    if (JSON.stringify(exported) !== JSON.stringify([...boundary].toSorted())) {
      errors.push(
        `${file}: model-operation boundary registry does not match generation exports`,
      );
    }
  }
  for (const [file, count] of Object.entries(ledger)) {
    if (!registered.has(file) || !existsSync(path.join(root, file))) {
      errors.push(`${file}: transition entry is not a registered generator`);
    }
    const oldSource =
      baseLedger === undefined ? previousSources.get(file) : undefined;
    const maximum =
      baseLedger?.[file] ??
      (oldSource === undefined
        ? 0
        : inspectArtefactGenerators({ file, source: oldSource }).legacyCalls);
    if (count > maximum) {
      errors.push(`${file}: provenance transition list may only shrink`);
    }
  }
  return errors;
};

export const artefactProvenanceGuardSelfTest = () => {
  const file = "apps/api/src/example.ts";
  const source =
    'import { generateTanStackTextForTask as raw } from "@/api/lib/tanstack-ai-generate";';
  const cases = [
    { code: `${source} raw({});`, count: 1 },
    { code: `${source} const alias = raw; alias({}); alias({});`, count: 2 },
    {
      code: `${source} const make = ({ generate = raw }) => generate({});`,
      count: 1,
    },
    {
      code: `${source} function f(generate = raw) { return generate({}); }`,
      count: 1,
    },
    {
      code: 'import * as m from "@/api/lib/tanstack-ai-generate"; m["collectTanStackTextRun"]({});',
      count: 1,
    },
    {
      code: `${source} import { generateArtefact as wrap } from "@/api/lib/ai-generation/provenance"; wrap({ generate: () => raw({}) });`,
      count: 0,
    },
    {
      code: `${source} function generateArtefact(f) { return f(); } generateArtefact(() => raw({}));`,
      count: 1,
    },
  ];
  cases.push(
    {
      code: `${source} import { generateArtefact as wrap } from "@/api/lib/ai-generation/provenance"; wrap({ sources: raw({}), generate: () => "text" });`,
      count: 1,
    },
    {
      code: `${source} import { generateArtefact as wrap } from "@/api/lib/ai-generation/provenance"; function f(wrap) { return wrap({ generate: () => raw({}) }); }`,
      count: 1,
    },
    {
      code: `${source} import { generateArtefact as wrap } from "@/api/lib/ai-generation/provenance"; function f() { const wrap = (o) => o.generate(); return wrap({ generate: () => raw({}) }); }`,
      count: 1,
    },
    {
      code: `${source} import { generateArtefact as wrap } from "@/api/lib/ai-generation/provenance"; wrap({ generate() { return raw({}); } });`,
      count: 0,
    },
    {
      code: 'import * as m from "@/api/lib/tanstack-ai-generate"; const { generateTanStackTextForTask: run } = m; run({});',
      count: 1,
    },
    {
      code: 'import * as m from "@/api/lib/tanstack-ai-generate"; m[name]({});',
      count: 1,
    },
    {
      code: `${source} const alias = (true ? raw : raw) satisfies Function; alias({});`,
      count: 1,
    },
    {
      code: 'const m = await import("@/api/lib/tanstack-ai-generate"); m.generateTanStackTextForTask({});',
      count: 1,
    },
  );
  for (const item of cases) {
    if (
      inspectArtefactGenerators({ file, source: item.code }).legacyCalls !==
      item.count
    ) {
      return false;
    }
  }
  const unregistered = assessArtefactGenerator({
    file,
    ledger: {},
    scanned: inspectArtefactGenerators({ file, source: `${source} raw({});` }),
  });
  return (
    unregistered.some((error) =>
      error.includes("unregistered model generator"),
    ) &&
    inspectArtefactGenerators({
      file,
      source: 'db.update(t).set({ ["generationProvenance"]: {} })',
    }).writes.length === 1
  );
};

if (import.meta.main) {
  if (process.argv.includes("--self-test")) {
    if (!artefactProvenanceGuardSelfTest()) {
      process.exit(1);
    }
    console.log("generated artefact provenance detector: PASS");
  } else {
    const errors = checkArtefactProvenance();
    for (const error of errors) {
      console.error(error);
    }
    if (errors.length > 0) {
      process.exit(1);
    }
    console.log("generated artefact provenance census: PASS");
  }
}

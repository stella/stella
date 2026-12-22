// A mounted <div hidden={!active}> still runs useQuery(options). Require
// enabled: active (or defer mounting). An open prop alone does not establish
// a closed overlay. Trace it to a local false state or one same-file caller.
import type { Plugin } from "@oxlint/plugins";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseSync, visitorKeys } from "oxc-parser";
import type {
  ArrowFunctionExpression,
  BindingIdentifier,
  BindingPattern,
  BindingRestElement,
  BooleanLiteral,
  CallExpression,
  Expression,
  FormalParameterRest,
  Function as OxcFunction,
  JSXAttributeName,
  JSXElement,
  JSXElementName,
  JSXOpeningElement,
  Node,
  ParamPattern,
  Program,
  PropertyKey,
  Statement,
  VariableDeclaration,
  VariableDeclarator,
} from "oxc-parser";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  exactModuleId,
  filenameForContext,
  repoRelativeFilename,
} from "./utils.ts";

const RULE_NAME = "require-panel-query-activation";
const QUERY_MODULE = "@tanstack/react-query";
// The rule's test checks that this module still exports the helper.
export const RESOURCE_OPTIONS_HELPER = {
  module: "@/lib/workspaces/resource-query-options",
  name: "resourceQueryOptions",
} as const;
const HOOKS = new Set(["useQuery", "useSuspenseQuery", "useQueries"]);
const OVERLAYS = new Set([
  "Dialog",
  "Sheet",
  "Drawer",
  "Popover",
  "AlertDialog",
  "Collapsible",
]);
const TRUE_LITERAL: BooleanLiteral = {
  type: "Literal",
  value: true,
  raw: "true",
  start: 0,
  end: 0,
};

type Component = OxcFunction | ArrowFunctionExpression;
type Tag = JSXOpeningElement;
type Gate = (expression: Expression) => boolean;
type Query = { call: CallExpression; hook: string };
type AnyPattern = BindingPattern | BindingRestElement | FormalParameterRest;

type Binding =
  | { kind: "import"; source: string; imported: string; node: Node }
  | {
      kind: "variable";
      isConst: boolean;
      declarator: VariableDeclarator;
      init: Expression | null;
      node: BindingIdentifier;
    }
  | {
      kind: "arrayElement";
      index: number;
      isConst: boolean;
      declarator: VariableDeclarator;
      init: Expression | null;
      node: BindingIdentifier;
    }
  | { kind: "function"; fn: OxcFunction; node: BindingIdentifier }
  | { kind: "param"; fn: Component; node: BindingIdentifier }
  | {
      kind: "paramProp";
      fn: Component;
      propName: string;
      node: BindingIdentifier;
    }
  | { kind: "other"; node: Node };

type Scope = {
  parent: Scope | undefined;
  bindings: Map<string, Binding>;
};

type WalkState = {
  bindings: Map<Node, Binding>;
  functions: Map<Binding, Component>;
  tags: Tag[];
  queries: Map<Node, Query[]>;
  returns: Map<Node, Expression[]>;
  owner: (node: Node) => Component | undefined;
  imported: (
    expr: Expression | JSXElementName,
  ) => { source: string; name: string } | undefined;
};

const isNode = (value: unknown): value is Node =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  typeof value.type === "string" &&
  "start" in value &&
  typeof value.start === "number" &&
  "end" in value &&
  typeof value.end === "number";

const isFunctionLike = (node: Node): node is Component =>
  node.type === "FunctionDeclaration" ||
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression";

const isBooleanLiteral = (expr: Expression | undefined, value: boolean) =>
  expr?.type === "Literal" && expr.value === value;

const isNullLiteral = (expr: Expression) =>
  expr.type === "Literal" && expr.value === null;

const stringText = (expr: Expression): string | undefined => {
  if (expr.type === "Literal" && typeof expr.value === "string") {
    return expr.value;
  }
  if (
    expr.type === "TemplateLiteral" &&
    expr.expressions.length === 0 &&
    expr.quasis.length === 1
  ) {
    const quasi = expr.quasis.at(0);
    return quasi?.value.cooked ?? quasi?.value.raw;
  }
  return undefined;
};

const propertyKeyName = (key: PropertyKey): string | undefined => {
  if (key.type === "Identifier") {
    return key.name;
  }
  if (key.type === "Literal") {
    if (typeof key.value === "string") {
      return key.value;
    }
    if (typeof key.value === "number") {
      return String(key.value);
    }
  }
  return undefined;
};

const jsxAttributeName = (name: JSXAttributeName): string =>
  name.type === "JSXIdentifier"
    ? name.name
    : `${name.namespace.name}:${name.name.name}`;

const jsxTagNameText = (name: JSXElementName): string => {
  if (name.type === "JSXIdentifier") {
    return name.name;
  }
  if (name.type === "JSXMemberExpression") {
    return `${jsxTagNameText(name.object)}.${name.property.name}`;
  }
  return `${name.namespace.name}:${name.name.name}`;
};

const strip = (input: Expression): Expression => {
  let expr = input;
  while (
    expr.type === "ParenthesizedExpression" ||
    expr.type === "TSAsExpression" ||
    expr.type === "TSSatisfiesExpression" ||
    expr.type === "TSNonNullExpression"
  ) {
    expr = expr.expression;
  }
  return expr;
};

const attribute = (tag: Tag, name: string): Expression | undefined => {
  for (const prop of tag.attributes.toReversed()) {
    if (prop.type === "JSXSpreadAttribute") {
      return undefined;
    }
    if (jsxAttributeName(prop.name) === name) {
      if (prop.value === null) {
        return TRUE_LITERAL;
      }
      if (prop.value.type === "JSXExpressionContainer") {
        return prop.value.expression.type === "JSXEmptyExpression"
          ? undefined
          : prop.value.expression;
      }
      return prop.value;
    }
  }
  return undefined;
};

const field = (
  expr: Expression | undefined,
  name: string,
): Expression | undefined => {
  if (expr?.type !== "ObjectExpression") {
    return undefined;
  }
  for (const prop of expr.properties.toReversed()) {
    if (prop.type === "SpreadElement" || prop.computed) {
      return undefined;
    }
    if (propertyKeyName(prop.key) !== name) {
      continue;
    }
    if (prop.kind !== "init" || prop.method) {
      return undefined;
    }
    return prop.value;
  }
  return undefined;
};

const negated = (expr: Expression | undefined) =>
  expr?.type === "UnaryExpression" && expr.operator === "!"
    ? strip(expr.argument)
    : undefined;

const classActivation = (expr: Expression): Expression | undefined => {
  const hidden = (value: Expression) => stringText(value)?.trim() === "hidden";
  if (
    expr.type === "CallExpression" &&
    expr.callee.type === "Identifier" &&
    expr.callee.name === "cn"
  ) {
    for (const arg of expr.arguments) {
      if (arg.type === "SpreadElement") {
        continue;
      }
      const activation = classActivation(strip(arg));
      if (activation) {
        return activation;
      }
    }
  }
  if (
    expr.type === "LogicalExpression" &&
    expr.operator === "&&" &&
    hidden(expr.right)
  ) {
    return negated(strip(expr.left));
  }
  if (expr.type === "ConditionalExpression") {
    if (hidden(expr.alternate)) {
      return expr.test;
    }
    if (hidden(expr.consequent)) {
      return negated(expr.test);
    }
  }
  return undefined;
};

const visibility = (tag: Tag) => {
  const hidden = negated(attribute(tag, "hidden"));
  if (hidden) {
    return hidden;
  }
  const classes = attribute(tag, "className");
  const activation = classes && classActivation(strip(classes));
  if (activation) {
    return activation;
  }
  const display = field(attribute(tag, "style"), "display");
  if (
    display?.type === "ConditionalExpression" &&
    display.alternate.type === "Literal" &&
    display.alternate.value === "none"
  ) {
    return display.test;
  }
  return undefined;
};

const importOf = (decl: Binding | undefined) =>
  decl?.kind === "import"
    ? { source: decl.source, name: decl.imported }
    : undefined;

const lookupScope = (scope: Scope, name: string): Binding | undefined => {
  for (
    let current: Scope | undefined = scope;
    current;
    current = current.parent
  ) {
    const found = current.bindings.get(name);
    if (found) {
      return found;
    }
  }
  return undefined;
};

const childNodesOf = (node: Node): Node[] => {
  const keys = visitorKeys[node.type];
  if (!keys) {
    return [];
  }
  const result: Node[] = [];
  for (const key of keys) {
    const value: unknown = Reflect.get(node, key);
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) {
          result.push(item);
        }
      }
    } else if (isNode(value)) {
      result.push(value);
    }
  }
  return result;
};

const buildParentMap = (root: Node): Map<Node, Node> => {
  const parents = new Map<Node, Node>();
  const link = (node: Node) => {
    for (const child of childNodesOf(node)) {
      parents.set(child, node);
      link(child);
    }
  };
  link(root);
  return parents;
};

const bindOtherPattern = (pattern: AnyPattern, scope: Scope): void => {
  switch (pattern.type) {
    case "Identifier":
      scope.bindings.set(pattern.name, { kind: "other", node: pattern });
      return;
    case "AssignmentPattern":
      bindOtherPattern(pattern.left, scope);
      return;
    case "RestElement":
      bindOtherPattern(pattern.argument, scope);
      return;
    case "ArrayPattern":
      for (const element of pattern.elements) {
        if (element) {
          bindOtherPattern(element, scope);
        }
      }
      return;
    case "ObjectPattern":
      for (const prop of pattern.properties) {
        bindOtherPattern(
          prop.type === "RestElement" ? prop.argument : prop.value,
          scope,
        );
      }
  }
};

const bindVariableDeclaration = (
  declaration: VariableDeclaration,
  scope: Scope,
  varScope: Scope,
  functions: Map<Binding, Component>,
): void => {
  const target = declaration.kind === "var" ? varScope : scope;
  const isConst = declaration.kind === "const";
  for (const declarator of declaration.declarations) {
    if (declarator.id.type === "Identifier") {
      const entry: Binding = {
        kind: "variable",
        isConst,
        declarator,
        init: declarator.init,
        node: declarator.id,
      };
      target.bindings.set(declarator.id.name, entry);
      if (declarator.init) {
        const init = strip(declarator.init);
        if (
          init.type === "ArrowFunctionExpression" ||
          init.type === "FunctionExpression"
        ) {
          functions.set(entry, init);
        }
      }
      continue;
    }
    if (declarator.id.type === "ArrayPattern") {
      for (const [index, element] of declarator.id.elements.entries()) {
        if (!element) {
          continue;
        }
        let identifier: BindingIdentifier | undefined;
        if (element.type === "Identifier") {
          identifier = element;
        } else if (
          element.type === "AssignmentPattern" &&
          element.left.type === "Identifier"
        ) {
          identifier = element.left;
        }
        if (identifier) {
          target.bindings.set(identifier.name, {
            kind: "arrayElement",
            index,
            isConst,
            declarator,
            init: declarator.init,
            node: identifier,
          });
        } else {
          bindOtherPattern(element, target);
        }
      }
      continue;
    }
    bindOtherPattern(declarator.id, target);
  }
};

const bindFirstParam = (
  param: ParamPattern,
  fn: Component,
  scope: Scope,
): void => {
  const unwrapped =
    param.type === "TSParameterProperty" ? param.parameter : param;
  const target =
    unwrapped.type === "AssignmentPattern" ? unwrapped.left : unwrapped;
  if (target.type === "Identifier") {
    scope.bindings.set(target.name, { kind: "param", fn, node: target });
    return;
  }
  if (target.type === "ObjectPattern") {
    for (const prop of target.properties) {
      if (prop.type === "RestElement") {
        bindOtherPattern(prop.argument, scope);
        continue;
      }
      const value =
        prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value;
      const name = prop.computed ? undefined : propertyKeyName(prop.key);
      if (value.type === "Identifier" && name !== undefined) {
        scope.bindings.set(value.name, {
          kind: "paramProp",
          fn,
          propName: name,
          node: value,
        });
      } else {
        bindOtherPattern(prop.value, scope);
      }
    }
    return;
  }
  bindOtherPattern(target, scope);
};

const declareStatement = (
  stmt: Statement,
  scope: Scope,
  varScope: Scope,
  functions: Map<Binding, Component>,
): void => {
  if (stmt.type === "ImportDeclaration") {
    if (stmt.importKind === "type") {
      return;
    }
    const source = stmt.source.value;
    for (const spec of stmt.specifiers) {
      if (spec.type === "ImportSpecifier") {
        if (spec.importKind === "type") {
          continue;
        }
        const imported =
          spec.imported.type === "Identifier"
            ? spec.imported.name
            : spec.imported.value;
        scope.bindings.set(spec.local.name, {
          kind: "import",
          source,
          imported,
          node: spec,
        });
      } else if (spec.type === "ImportDefaultSpecifier") {
        scope.bindings.set(spec.local.name, {
          kind: "import",
          source,
          imported: "default",
          node: spec,
        });
      } else {
        scope.bindings.set(spec.local.name, {
          kind: "import",
          source,
          imported: "*",
          node: spec,
        });
      }
    }
    return;
  }
  if (stmt.type === "FunctionDeclaration" && stmt.id) {
    const entry: Binding = { kind: "function", fn: stmt, node: stmt.id };
    scope.bindings.set(stmt.id.name, entry);
    if (stmt.body) {
      functions.set(entry, stmt);
    }
    return;
  }
  if (stmt.type === "VariableDeclaration") {
    bindVariableDeclaration(stmt, scope, varScope, functions);
    return;
  }
  if (stmt.type === "ClassDeclaration" && stmt.id) {
    scope.bindings.set(stmt.id.name, { kind: "other", node: stmt.id });
    return;
  }
  if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
    declareStatement(stmt.declaration, scope, varScope, functions);
    return;
  }
  if (stmt.type === "ExportDefaultDeclaration") {
    const decl = stmt.declaration;
    if (decl.type === "FunctionDeclaration" && decl.id) {
      const entry: Binding = { kind: "function", fn: decl, node: decl.id };
      scope.bindings.set(decl.id.name, entry);
      if (decl.body) {
        functions.set(entry, decl);
      }
    } else if (decl.type === "ClassDeclaration" && decl.id) {
      scope.bindings.set(decl.id.name, { kind: "other", node: decl.id });
    }
  }
};

const collectExports = (
  tree: Program,
  moduleScope: Scope,
  functions: Map<Binding, Component>,
): Map<string, Component> => {
  const exportsMap = new Map<string, Component>();
  const resolveLocal = (name: string) => {
    const entry = moduleScope.bindings.get(name);
    return entry && functions.get(entry);
  };
  for (const stmt of tree.body) {
    if (stmt.type === "ExportNamedDeclaration") {
      if (stmt.source || stmt.exportKind === "type") {
        continue;
      }
      if (stmt.declaration) {
        if (
          stmt.declaration.type === "FunctionDeclaration" &&
          stmt.declaration.id &&
          stmt.declaration.body
        ) {
          exportsMap.set(stmt.declaration.id.name, stmt.declaration);
        } else if (stmt.declaration.type === "VariableDeclaration") {
          for (const decl of stmt.declaration.declarations) {
            if (decl.id.type === "Identifier") {
              const fn = resolveLocal(decl.id.name);
              if (fn) {
                exportsMap.set(decl.id.name, fn);
              }
            }
          }
        }
      }
      for (const spec of stmt.specifiers) {
        if (spec.exportKind === "type") {
          continue;
        }
        const localName =
          spec.local.type === "Identifier" ? spec.local.name : spec.local.value;
        const exportedName =
          spec.exported.type === "Identifier"
            ? spec.exported.name
            : spec.exported.value;
        const fn = resolveLocal(localName);
        if (fn) {
          exportsMap.set(exportedName, fn);
        }
      }
    } else if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration;
      if (decl.type === "FunctionDeclaration" && decl.body) {
        exportsMap.set("default", decl);
      } else if (
        decl.type === "ArrowFunctionExpression" ||
        decl.type === "FunctionExpression"
      ) {
        exportsMap.set("default", decl);
      } else if (decl.type === "Identifier") {
        const fn = resolveLocal(decl.name);
        if (fn) {
          exportsMap.set("default", fn);
        }
      }
    }
  }
  return exportsMap;
};

const visitPatternDefaults = (
  pattern: AnyPattern | ParamPattern,
  scope: Scope,
  varScope: Scope,
  state: WalkState,
): void => {
  if (pattern.type === "TSParameterProperty") {
    visitPatternDefaults(pattern.parameter, scope, varScope, state);
    return;
  }
  if (pattern.type === "AssignmentPattern") {
    visitPatternDefaults(pattern.left, scope, varScope, state);
    visitNode(pattern.right, scope, varScope, state);
    return;
  }
  if (pattern.type === "RestElement") {
    visitPatternDefaults(pattern.argument, scope, varScope, state);
    return;
  }
  if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements) {
      if (element) {
        visitPatternDefaults(element, scope, varScope, state);
      }
    }
    return;
  }
  if (pattern.type === "ObjectPattern") {
    for (const prop of pattern.properties) {
      if (prop.type === "RestElement") {
        visitPatternDefaults(prop.argument, scope, varScope, state);
      } else {
        if (prop.computed) {
          visitNode(prop.key, scope, varScope, state);
        }
        visitPatternDefaults(prop.value, scope, varScope, state);
      }
    }
  }
};

const visitJsxName = (
  name: JSXElementName,
  scope: Scope,
  bindings: Map<Node, Binding>,
): void => {
  if (name.type === "JSXIdentifier") {
    const found = lookupScope(scope, name.name);
    if (found) {
      bindings.set(name, found);
    }
    return;
  }
  if (name.type === "JSXMemberExpression") {
    visitJsxName(name.object, scope, bindings);
  }
};

const hoistVarsInStatement = (
  stmt: Statement,
  varScope: Scope,
  functions: Map<Binding, Component>,
): void => {
  switch (stmt.type) {
    case "VariableDeclaration":
      if (stmt.kind === "var") {
        bindVariableDeclaration(stmt, varScope, varScope, functions);
      }
      return;
    case "ExportNamedDeclaration":
      if (
        stmt.declaration?.type === "VariableDeclaration" &&
        stmt.declaration.kind === "var"
      ) {
        bindVariableDeclaration(
          stmt.declaration,
          varScope,
          varScope,
          functions,
        );
      }
      return;
    case "BlockStatement":
      hoistVarsInStatements(stmt.body, varScope, functions);
      return;
    case "IfStatement":
      hoistVarsInStatement(stmt.consequent, varScope, functions);
      if (stmt.alternate) {
        hoistVarsInStatement(stmt.alternate, varScope, functions);
      }
      return;
    case "LabeledStatement":
    case "WithStatement":
    case "WhileStatement":
    case "DoWhileStatement":
      hoistVarsInStatement(stmt.body, varScope, functions);
      return;
    case "ForStatement":
      if (
        stmt.init?.type === "VariableDeclaration" &&
        stmt.init.kind === "var"
      ) {
        bindVariableDeclaration(stmt.init, varScope, varScope, functions);
      }
      hoistVarsInStatement(stmt.body, varScope, functions);
      return;
    case "ForInStatement":
    case "ForOfStatement":
      if (
        stmt.left.type === "VariableDeclaration" &&
        stmt.left.kind === "var"
      ) {
        bindVariableDeclaration(stmt.left, varScope, varScope, functions);
      }
      hoistVarsInStatement(stmt.body, varScope, functions);
      return;
    case "SwitchStatement":
      for (const switchCase of stmt.cases) {
        hoistVarsInStatements(switchCase.consequent, varScope, functions);
      }
      return;
    case "TryStatement":
      hoistVarsInStatements(stmt.block.body, varScope, functions);
      if (stmt.handler) {
        hoistVarsInStatements(stmt.handler.body.body, varScope, functions);
      }
      if (stmt.finalizer) {
        hoistVarsInStatements(stmt.finalizer.body, varScope, functions);
      }
      return;
    case "BreakStatement":
    case "ClassDeclaration":
    case "ClassExpression":
    case "ContinueStatement":
    case "DebuggerStatement":
    case "EmptyStatement":
    case "ExportAllDeclaration":
    case "ExportDefaultDeclaration":
    case "ExpressionStatement":
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ImportDeclaration":
    case "ReturnStatement":
    case "TSDeclareFunction":
    case "TSEmptyBodyFunctionExpression":
    case "TSEnumDeclaration":
    case "TSExportAssignment":
    case "TSImportEqualsDeclaration":
    case "TSInterfaceDeclaration":
    case "TSModuleDeclaration":
    case "TSNamespaceExportDeclaration":
    case "TSTypeAliasDeclaration":
    case "ThrowStatement":
      return;
  }
};

const hoistVarsInStatements = (
  statements: readonly Statement[],
  varScope: Scope,
  functions: Map<Binding, Component>,
): void => {
  for (const stmt of statements) {
    hoistVarsInStatement(stmt, varScope, functions);
  }
};

const visitStatements = (
  statements: readonly Statement[],
  scope: Scope,
  varScope: Scope,
  state: WalkState,
): void => {
  for (const stmt of statements) {
    declareStatement(stmt, scope, varScope, state.functions);
  }
  for (const stmt of statements) {
    visitNode(stmt, scope, varScope, state);
  }
};

const visitFunctionNode = (
  node: Component,
  scope: Scope,
  state: WalkState,
): void => {
  const fnScope: Scope = { parent: scope, bindings: new Map() };
  if (node.type === "FunctionExpression" && node.id) {
    fnScope.bindings.set(node.id.name, { kind: "other", node: node.id });
  }
  for (const [index, param] of node.params.entries()) {
    if (index === 0) {
      bindFirstParam(param, node, fnScope);
    } else {
      const unwrapped =
        param.type === "TSParameterProperty" ? param.parameter : param;
      bindOtherPattern(unwrapped, fnScope);
    }
  }
  for (const param of node.params) {
    visitPatternDefaults(param, fnScope, fnScope, state);
  }
  if (!node.body) {
    return;
  }
  if (
    node.type === "ArrowFunctionExpression" &&
    node.body.type !== "BlockStatement"
  ) {
    state.returns.set(node, [node.body]);
    visitNode(node.body, fnScope, fnScope, state);
    return;
  }
  if (node.body.type === "BlockStatement") {
    hoistVarsInStatements(node.body.body, fnScope, state.functions);
    visitStatements(node.body.body, fnScope, fnScope, state);
  }
};

const visitCallNode = (
  node: CallExpression,
  scope: Scope,
  varScope: Scope,
  state: WalkState,
): void => {
  visitNode(node.callee, scope, varScope, state);
  for (const arg of node.arguments) {
    visitNode(arg, scope, varScope, state);
  }
  if (
    node.callee.type !== "Identifier" &&
    !(
      node.callee.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.property.type === "Identifier" &&
      HOOKS.has(node.callee.property.name)
    )
  ) {
    return;
  }
  const hook = state.imported(node.callee);
  if (hook?.source !== QUERY_MODULE || !HOOKS.has(hook.name)) {
    return;
  }
  const fn = state.owner(node);
  if (fn) {
    state.queries.set(fn, [
      ...(state.queries.get(fn) ?? []),
      { call: node, hook: hook.name },
    ]);
  }
};

const visitScopedNode = (
  node: Node,
  scope: Scope,
  varScope: Scope,
  state: WalkState,
): boolean => {
  if (node.type === "Program") {
    hoistVarsInStatements(node.body, varScope, state.functions);
    visitStatements(node.body, scope, varScope, state);
    return true;
  }
  if (node.type === "BlockStatement") {
    visitStatements(
      node.body,
      { parent: scope, bindings: new Map() },
      varScope,
      state,
    );
    return true;
  }
  if (isFunctionLike(node)) {
    visitFunctionNode(node, scope, state);
    return true;
  }
  if (node.type === "ForStatement") {
    const loopScope: Scope = { parent: scope, bindings: new Map() };
    if (node.init) {
      if (node.init.type === "VariableDeclaration") {
        bindVariableDeclaration(
          node.init,
          loopScope,
          varScope,
          state.functions,
        );
      }
      visitNode(node.init, loopScope, varScope, state);
    }
    if (node.test) {
      visitNode(node.test, loopScope, varScope, state);
    }
    if (node.update) {
      visitNode(node.update, loopScope, varScope, state);
    }
    visitNode(node.body, loopScope, varScope, state);
    return true;
  }
  if (node.type === "ForInStatement" || node.type === "ForOfStatement") {
    const loopScope: Scope = { parent: scope, bindings: new Map() };
    if (node.left.type === "VariableDeclaration") {
      bindVariableDeclaration(node.left, loopScope, varScope, state.functions);
    }
    visitNode(node.left, loopScope, varScope, state);
    visitNode(node.right, loopScope, varScope, state);
    visitNode(node.body, loopScope, varScope, state);
    return true;
  }
  if (node.type === "CatchClause") {
    const catchScope: Scope = { parent: scope, bindings: new Map() };
    if (node.param) {
      bindOtherPattern(node.param, catchScope);
      visitPatternDefaults(node.param, catchScope, varScope, state);
    }
    visitNode(node.body, catchScope, varScope, state);
    return true;
  }
  if (node.type === "SwitchStatement") {
    visitNode(node.discriminant, scope, varScope, state);
    const switchScope: Scope = { parent: scope, bindings: new Map() };
    for (const switchCase of node.cases) {
      for (const stmt of switchCase.consequent) {
        declareStatement(stmt, switchScope, varScope, state.functions);
      }
    }
    for (const switchCase of node.cases) {
      if (switchCase.test) {
        visitNode(switchCase.test, switchScope, varScope, state);
      }
      for (const stmt of switchCase.consequent) {
        visitNode(stmt, switchScope, varScope, state);
      }
    }
    return true;
  }
  return false;
};

const visitNode = (
  node: Node,
  scope: Scope,
  varScope: Scope,
  state: WalkState,
): void => {
  if (node.type === "Identifier") {
    const found = lookupScope(scope, node.name);
    if (found) {
      state.bindings.set(node, found);
    }
    return;
  }
  if (visitScopedNode(node, scope, varScope, state)) {
    return;
  }
  if (
    node.type === "ImportDeclaration" ||
    node.type === "ExportAllDeclaration" ||
    node.type === "JSXClosingElement"
  ) {
    return;
  }
  if (node.type === "ExportNamedDeclaration") {
    if (node.declaration) {
      visitNode(node.declaration, scope, varScope, state);
    }
    return;
  }
  if (node.type === "VariableDeclarator") {
    visitPatternDefaults(node.id, scope, varScope, state);
    if (node.init) {
      visitNode(node.init, scope, varScope, state);
    }
    return;
  }
  if (node.type === "MemberExpression") {
    visitNode(node.object, scope, varScope, state);
    if (node.computed) {
      visitNode(node.property, scope, varScope, state);
    }
    return;
  }
  if (node.type === "Property") {
    if (node.computed) {
      visitNode(node.key, scope, varScope, state);
    }
    visitNode(node.value, scope, varScope, state);
    return;
  }
  if (node.type === "JSXOpeningElement") {
    state.tags.push(node);
    visitJsxName(node.name, scope, state.bindings);
    for (const attr of node.attributes) {
      visitNode(attr, scope, varScope, state);
    }
    return;
  }
  if (node.type === "JSXAttribute") {
    if (node.value) {
      visitNode(node.value, scope, varScope, state);
    }
    return;
  }
  if (node.type === "ReturnStatement") {
    if (node.argument) {
      const fn = state.owner(node);
      if (fn) {
        state.returns.set(fn, [
          ...(state.returns.get(fn) ?? []),
          node.argument,
        ]);
      }
      visitNode(node.argument, scope, varScope, state);
    }
    return;
  }
  if (node.type === "CallExpression") {
    visitCallNode(node, scope, varScope, state);
    return;
  }
  if (
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSTypeAssertion"
  ) {
    visitNode(node.expression, scope, varScope, state);
    return;
  }
  if (node.type.startsWith("TS")) {
    return;
  }
  for (const child of childNodesOf(node)) {
    visitNode(child, scope, varScope, state);
  }
};

// Bind each file in isolation. Imported children get exactly the same lexical
// shadowing and const-alias analysis, without loading a project or dependencies.
const inspect = (file: string, text: string) => {
  const { program: tree } = parseSync(file, text, {
    sourceType: "module",
    preserveParens: false,
  });
  const parents = buildParentMap(tree);
  const parentOf = (node: Node): Node | undefined => parents.get(node);
  const owner = (node: Node): Component | undefined => {
    for (let current = parentOf(node); current; current = parentOf(current)) {
      if (isFunctionLike(current)) {
        return current;
      }
    }
    return undefined;
  };
  const bindings = new Map<Node, Binding>();
  const binding = (node: Node) => bindings.get(node);
  const imported = (expr: Expression | JSXElementName) => {
    if (expr.type === "Identifier" || expr.type === "JSXIdentifier") {
      return importOf(binding(expr));
    }
    if (
      expr.type === "MemberExpression" &&
      !expr.computed &&
      expr.property.type === "Identifier"
    ) {
      const namespace = importOf(binding(expr.object));
      if (
        namespace?.name === "*" ||
        (namespace?.source === "react" && namespace.name === "default")
      ) {
        return { source: namespace.source, name: expr.property.name };
      }
    }
    return undefined;
  };
  const functions = new Map<Binding, Component>();
  const tags: Tag[] = [];
  const queries = new Map<Node, Query[]>();
  const returns = new Map<Node, Expression[]>();
  const moduleScope: Scope = { parent: undefined, bindings: new Map() };
  visitNode(tree, moduleScope, moduleScope, {
    bindings,
    functions,
    tags,
    queries,
    returns,
    owner,
    imported,
  });
  const exportsMap = collectExports(tree, moduleScope, functions);

  const resolve = (expr: Expression): Expression => {
    let current = strip(expr);
    const seen = new Set<Node>();
    while (current.type === "Identifier" && !seen.has(current)) {
      seen.add(current);
      const decl = binding(current);
      if (decl?.kind !== "variable" || !decl.isConst || !decl.init) {
        break;
      }
      current = strip(decl.init);
    }
    return current;
  };

  const closed = (expr: Expression) => {
    const value = resolve(expr);
    if (value.type !== "Identifier") {
      return false;
    }
    const decl = binding(value);
    if (
      decl?.kind !== "arrayElement" ||
      decl.index !== 0 ||
      !decl.isConst ||
      owner(decl.node) !== owner(expr)
    ) {
      return false;
    }
    const init = decl.init;
    const firstArg =
      init?.type === "CallExpression" ? init.arguments.at(0) : undefined;
    if (
      init?.type !== "CallExpression" ||
      !firstArg ||
      firstArg.type === "SpreadElement" ||
      !isBooleanLiteral(firstArg, false)
    ) {
      return false;
    }
    const hook = imported(init.callee);
    return hook?.source === "react" && hook.name === "useState";
  };

  const same = (left: Expression, right: Expression): boolean => {
    const a = resolve(left);
    const b = resolve(right);
    if (a === b) {
      return true;
    }
    if (a.type === "ChainExpression" && b.type === "ChainExpression") {
      return same(a.expression, b.expression);
    }
    if (
      a.type === "MemberExpression" &&
      b.type === "MemberExpression" &&
      a.optional === b.optional &&
      !a.computed &&
      !b.computed &&
      a.property.type === "Identifier" &&
      b.property.type === "Identifier"
    ) {
      return a.property.name === b.property.name && same(a.object, b.object);
    }
    const aText = stringText(a);
    const bText = stringText(b);
    if (aText !== undefined && bText !== undefined) {
      return aText === bText;
    }
    return (
      a.type === "Identifier" &&
      b.type === "Identifier" &&
      binding(a) !== undefined &&
      binding(a) === binding(b)
    );
  };

  const propName = (expr: Expression, fn: Component) => {
    const target = expr.type === "ChainExpression" ? expr.expression : expr;
    if (
      target.type === "MemberExpression" &&
      !target.computed &&
      target.object.type === "Identifier" &&
      target.property.type === "Identifier"
    ) {
      const decl = binding(target.object);
      if (decl?.kind === "param" && decl.fn === fn) {
        return target.property.name;
      }
      return undefined;
    }
    if (expr.type !== "Identifier") {
      return undefined;
    }
    const decl = binding(expr);
    if (decl?.kind === "paramProp" && decl.fn === fn) {
      return decl.propName;
    }
    return undefined;
  };

  return {
    parentOf,
    owner,
    binding,
    resolve,
    imported,
    closed,
    same,
    propName,
    functions,
    tags,
    queries,
    returns,
    exported: (name: string) => exportsMap.get(name),
  };
};
type Module = ReturnType<typeof inspect>;

// Prove that the expression cannot be true while inactive. Only one side
// of a conjunction needs to establish the gate.
const implies = (mod: Module, gate: Gate): Gate => {
  const check = (expr: Expression, depth = 0): boolean => {
    if (depth > 24) {
      return false;
    }
    const value = mod.resolve(expr);
    if (gate(value)) {
      return true;
    }
    const positive = negated(negated(value));
    if (positive) {
      return check(positive, depth + 1);
    }
    return (
      value.type === "LogicalExpression" &&
      value.operator === "&&" &&
      (check(value.left, depth + 1) || check(value.right, depth + 1))
    );
  };
  return check;
};

const guarded = (mod: Module, site: Node, active: Gate) => {
  let node = site;
  for (
    let parent = mod.parentOf(node);
    parent && parent.type !== "Program" && !isFunctionLike(parent);
    node = parent, parent = mod.parentOf(parent)
  ) {
    if (
      parent.type === "LogicalExpression" &&
      parent.operator === "&&" &&
      parent.right === node &&
      active(parent.left)
    ) {
      return true;
    }
    if (
      (parent.type === "ConditionalExpression" &&
        parent.consequent === node &&
        active(parent.test)) ||
      (parent.type === "IfStatement" &&
        parent.consequent === node &&
        active(parent.test))
    ) {
      return true;
    }
    if (parent.type === "BlockStatement") {
      for (const statement of parent.body) {
        if (statement === node) {
          break;
        }
        if (statement.type !== "IfStatement") {
          continue;
        }
        const test = negated(statement.test);
        const body = statement.consequent;
        const first = body.type === "BlockStatement" ? body.body.at(0) : body;
        if (test && active(test) && first?.type === "ReturnStatement") {
          return true;
        }
      }
    }
  }
  return false;
};

const eagerQueries = (mod: Module, fn: Component, gate: Gate) => {
  const active = implies(mod, gate);
  const enabled = (entry: Expression) => {
    let options = mod.resolve(entry);
    // These helpers preserve the first argument's enabled option.
    if (options.type === "CallExpression") {
      const helper = mod.imported(options.callee);
      const first = options.arguments.at(0);
      if (
        first &&
        first.type !== "SpreadElement" &&
        ((helper?.source === RESOURCE_OPTIONS_HELPER.module &&
          helper.name === RESOURCE_OPTIONS_HELPER.name) ||
          (helper?.source === QUERY_MODULE && helper.name === "queryOptions"))
      ) {
        options = mod.resolve(first);
      }
    }
    const value = field(options, "enabled");
    return (
      value !== undefined &&
      (isBooleanLiteral(mod.resolve(value), false) || active(value))
    );
  };
  return (mod.queries.get(fn) ?? []).filter(({ call, hook }) => {
    if (guarded(mod, call, active)) {
      return false;
    }
    const options = call.arguments.at(0);
    if (
      !options ||
      options.type === "SpreadElement" ||
      hook === "useSuspenseQuery"
    ) {
      return true;
    }
    if (hook === "useQuery") {
      return !enabled(options);
    }
    const queries = field(mod.resolve(options), "queries");
    if (!queries) {
      return true;
    }
    const list = mod.resolve(queries);
    if (list.type === "ConditionalExpression" && active(list.test)) {
      const inactive = mod.resolve(list.alternate);
      if (inactive.type === "ArrayExpression" && !inactive.elements.length) {
        return false;
      }
    }
    return (
      list.type !== "ArrayExpression" ||
      !list.elements.every(
        (element) =>
          element !== null &&
          element.type !== "SpreadElement" &&
          enabled(element),
      )
    );
  });
};

const overlayGate = (mod: Module, fn: Component, tag: Tag) => {
  const open = attribute(tag, "open");
  if (!open) {
    return undefined;
  }
  const gate = (expr: Expression) => mod.same(expr, open);
  if (mod.closed(open)) {
    return gate;
  }
  const prop = mod.propName(mod.resolve(open), fn);
  if (!prop) {
    return undefined;
  }
  for (const caller of mod.tags) {
    const decl = mod.binding(caller.name);
    if (!decl || mod.functions.get(decl) !== fn) {
      continue;
    }
    const passed = attribute(caller, prop);
    if (
      passed &&
      mod.closed(passed) &&
      !guarded(
        mod,
        caller,
        implies(mod, (expr) => mod.same(expr, passed)),
      )
    ) {
      return gate;
    }
  }
  return undefined;
};

const tabGate = (mod: Module, tag: Tag): Gate | undefined => {
  const name = jsxTagNameText(tag.name);
  const flag =
    name === "TabsPanel"
      ? "keepMounted"
      : name === "TabsContent"
        ? "forceMount"
        : undefined;
  if (!flag || !isBooleanLiteral(attribute(tag, flag), true)) {
    return undefined;
  }
  const active = attribute(tag, "active") ?? attribute(tag, "isActive");
  if (active) {
    if (isBooleanLiteral(active, true)) {
      return undefined;
    }
    return (expr) => mod.same(expr, active);
  }
  let tabs: JSXElement | undefined;
  for (
    let current = mod.parentOf(tag);
    current;
    current = mod.parentOf(current)
  ) {
    if (
      current.type === "JSXElement" &&
      jsxTagNameText(current.openingElement.name) === "Tabs"
    ) {
      tabs = current;
      break;
    }
  }
  const value = attribute(tag, "value");
  if (tabs && value) {
    const selected =
      attribute(tabs.openingElement, "value") ??
      attribute(tabs.openingElement, "defaultValue");
    if (selected) {
      if (mod.same(selected, value)) {
        return undefined;
      }
      return (expr) =>
        expr.type === "BinaryExpression" &&
        expr.operator === "===" &&
        ((mod.same(expr.left, selected) && mod.same(expr.right, value)) ||
          (mod.same(expr.right, selected) && mod.same(expr.left, value)));
    }
  }
  return (expr) =>
    expr.type === "Identifier" &&
    (expr.name === "active" || expr.name === "isActive");
};

const loadChild = (file: string, source: string) => {
  if (!source.startsWith(".") && !source.startsWith("@/")) {
    return undefined;
  }
  const base = exactModuleId(source, file);
  const target = [
    `${base}.tsx`,
    `${base}.ts`,
    path.join(base, "index.tsx"),
    path.join(base, "index.ts"),
  ].find(existsSync);
  if (!target) {
    return undefined;
  }
  const contents = readFileSync(target, "utf-8");
  if (contents.includes(QUERY_MODULE)) {
    return inspect(target, contents);
  }
  return undefined;
};

const findings = (file: string, text: string) => {
  const mod = inspect(file, text);
  const reports = new Set<Node>();
  const modules = new Map<string, Module | undefined>();
  const childQueries = (tag: Tag, active: Gate) => {
    if (tag.name.type !== "JSXIdentifier") {
      return;
    }
    const decl = mod.binding(tag.name);
    if (!decl) {
      return;
    }
    let child = mod;
    let fn = mod.functions.get(decl);
    const imported = mod.imported(tag.name);
    if (imported) {
      if (!modules.has(imported.source)) {
        modules.set(imported.source, loadChild(file, imported.source));
      }
      const loaded = modules.get(imported.source);
      if (!loaded) {
        return;
      }
      child = loaded;
      fn = loaded.exported(imported.name);
    }
    if (!fn) {
      return;
    }
    const component = fn;
    const gate = (expr: Expression) => {
      if (child === mod && active(expr)) {
        return true;
      }
      const prop = child.propName(expr, component);
      const passed = prop && attribute(tag, prop);
      return Boolean(passed && active(passed));
    };
    if (eagerQueries(child, component, gate).length) {
      reports.add(tag);
    }
  };
  for (const tag of mod.tags) {
    const fn = mod.owner(tag);
    if (!fn) {
      continue;
    }
    const tagName = jsxTagNameText(tag.name);
    const overlay = OVERLAYS.has(tagName);
    const activation = visibility(tag);
    if (
      !overlay &&
      !activation &&
      !["TabsPanel", "TabsContent"].includes(tagName)
    ) {
      continue;
    }
    const element = mod.parentOf(tag);
    if (element?.type !== "JSXElement") {
      continue;
    }
    const roots = (mod.returns.get(fn) ?? [])
      .map(mod.resolve)
      .filter((expr) => !isNullLiteral(expr) && !isBooleanLiteral(expr, false));
    const root = roots.length > 0 && roots.every((expr) => expr === element);
    if (overlay && !root) {
      continue;
    }
    const gate = overlay
      ? overlayGate(mod, fn, tag)
      : activation
        ? (expr: Expression) => mod.same(expr, activation)
        : tabGate(mod, tag);
    if (!gate) {
      continue;
    }
    if (root) {
      for (const { call } of eagerQueries(mod, fn, gate)) {
        reports.add(call);
      }
    }
    if (overlay) {
      continue;
    }
    const active = implies(mod, gate);
    const seen = new Set<Node>();
    const visit = (node: Node) => {
      if (seen.has(node) || guarded(mod, node, active)) {
        return;
      }
      seen.add(node);
      if (
        node.type === "JSXExpressionContainer" &&
        node.expression.type !== "JSXEmptyExpression"
      ) {
        visit(mod.resolve(node.expression));
      }
      if (node.type === "JSXFragment") {
        for (const child of node.children) {
          visit(child);
        }
      }
      if (
        node.type === "LogicalExpression" &&
        node.operator === "&&" &&
        !active(node.left)
      ) {
        visit(mod.resolve(node.right));
      }
      if (node.type === "ConditionalExpression") {
        if (!active(node.test)) {
          visit(mod.resolve(node.consequent));
        }
        const negative = negated(node.test);
        if (!negative || !active(negative)) {
          visit(mod.resolve(node.alternate));
        }
      }
      if (node.type === "JSXElement") {
        const opening = node.openingElement;
        if (/^[A-Z]/u.test(jsxTagNameText(opening.name))) {
          childQueries(opening, active);
        } else {
          for (const child of node.children) {
            visit(child);
          }
        }
      }
    };
    for (const child of element.children) {
      visit(child);
    }
  }
  return [...reports].map((site) => ({ start: site.start, end: site.end }));
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          eager:
            "This query owner stays mounted while hidden. Gate each query with enabled tied to panel activation, or mount the owner only while active.",
        },
        schema: [],
      },
      createOnce(context) {
        return {
          before() {
            const { text } = context.sourceCode;
            // A report starts at a JSX tag, which a `.ts` file cannot hold.
            if (filenameForContext(context).endsWith(".ts")) {
              return false;
            }
            return (
              /(?:\shidden\s*=|["'`]\s*hidden\s*["'`]|\bdisplay\s*:|\bkeepMounted\b|\bforceMount\b)/u.test(
                text,
              ) ||
              (text.includes(QUERY_MODULE) && /\sopen\s*=/u.test(text))
            );
          },
          Program() {
            const file = repoRelativeFilename(context);
            for (const site of findings(file, context.sourceCode.text)) {
              const line = context.sourceCode.getLocFromIndex(site.start).line;
              if (guardEnforcesLine({ guard: RULE_NAME, file, line })) {
                context.report({
                  node: { range: [site.start, site.end] },
                  messageId: "eager",
                });
              }
            }
          },
        };
      },
    },
  },
} satisfies Plugin;

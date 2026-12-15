// A mounted <div hidden={!active}> still runs useQuery(options). Require
// enabled: active (or defer mounting). An open prop alone does not establish
// a closed overlay. Trace it to a local false state or one same-file caller.
import { eslintCompatPlugin } from "@oxlint/plugins";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript6";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import { exactModuleId, repoRelativeFilename } from "./utils.ts";

const hasTypeScriptFlag = (flags: number, flag: number): boolean =>
  Math.floor(flags / flag) % 2 === 1;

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
const K = ts.SyntaxKind;
type Component =
  ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;
type Tag = ts.JsxOpeningElement | ts.JsxSelfClosingElement;
type Gate = (expression: ts.Expression) => boolean;
type Query = { call: ts.CallExpression; hook: string };

const strip = (input: ts.Expression): ts.Expression => {
  let expr = input;
  while (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isNonNullExpression(expr)
  ) {
    expr = expr.expression;
  }
  return expr;
};

const attribute = (tag: Tag, name: string) => {
  for (const prop of tag.attributes.properties.toReversed()) {
    if (ts.isJsxSpreadAttribute(prop)) {
      return undefined;
    }
    if (prop.name.getText() === name) {
      const init = prop.initializer;
      if (!init) {
        return ts.factory.createTrue();
      }
      return ts.isJsxExpression(init) ? init.expression : init;
    }
  }
  return undefined;
};

const field = (expr: ts.Expression | undefined, name: string) => {
  if (!expr || !ts.isObjectLiteralExpression(expr)) {
    return undefined;
  }
  for (const prop of expr.properties.toReversed()) {
    if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name)) {
      return undefined;
    }
    if (prop.name.getText().replace(/^['"]|['"]$/gu, "") !== name) {
      continue;
    }
    if (ts.isShorthandPropertyAssignment(prop)) {
      return prop.name;
    }
    return ts.isPropertyAssignment(prop) ? prop.initializer : undefined;
  }
  return undefined;
};

const negated = (expr: ts.Expression | undefined) =>
  expr &&
  ts.isPrefixUnaryExpression(expr) &&
  expr.operator === K.ExclamationToken
    ? strip(expr.operand)
    : undefined;

const classActivation = (expr: ts.Expression): ts.Expression | undefined => {
  const hidden = (value: ts.Expression) =>
    ts.isStringLiteralLike(value) && value.text.trim() === "hidden";
  if (ts.isCallExpression(expr) && expr.expression.getText() === "cn") {
    for (const arg of expr.arguments) {
      const activation = classActivation(strip(arg));
      if (activation) {
        return activation;
      }
    }
  }
  if (
    ts.isBinaryExpression(expr) &&
    expr.operatorToken.kind === K.AmpersandAmpersandToken &&
    hidden(expr.right)
  ) {
    return negated(strip(expr.left));
  }
  if (ts.isConditionalExpression(expr)) {
    if (hidden(expr.whenFalse)) {
      return expr.condition;
    }
    if (hidden(expr.whenTrue)) {
      return negated(expr.condition);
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
    display &&
    ts.isConditionalExpression(display) &&
    ts.isStringLiteral(display.whenFalse) &&
    display.whenFalse.text === "none"
  ) {
    return display.condition;
  }
  return undefined;
};

const owner = (node: ts.Node) =>
  ts.findAncestor(node.parent, ts.isFunctionLike);

const importOf = (decl: ts.Declaration | undefined) => {
  if (
    !decl ||
    !(
      ts.isImportSpecifier(decl) ||
      ts.isNamespaceImport(decl) ||
      ts.isImportClause(decl)
    )
  ) {
    return undefined;
  }
  const statement = ts.findAncestor(decl, ts.isImportDeclaration);
  if (!statement || !ts.isStringLiteral(statement.moduleSpecifier)) {
    return undefined;
  }
  const name = ts.isImportSpecifier(decl)
    ? (decl.propertyName ?? decl.name).text
    : ts.isNamespaceImport(decl)
      ? "*"
      : "default";
  return { source: statement.moduleSpecifier.text, name };
};

// Bind each file in isolation. Imported children get exactly the same lexical
// shadowing and const-alias analysis, without loading a project or dependencies.
const inspect = (file: string, text: string) => {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const options = { noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => (name === file ? tree : undefined);
  const checker = ts.createProgram([file], options, host).getTypeChecker();
  const binding = (expr: ts.Node) =>
    (ts.isShorthandPropertyAssignment(expr.parent)
      ? checker.getShorthandAssignmentValueSymbol(expr.parent)
      : checker.getSymbolAtLocation(expr)
    )?.declarations?.at(0);
  const resolve = (expr: ts.Expression): ts.Expression => {
    let current = strip(expr);
    const seen = new Set<ts.Node>();
    while (ts.isIdentifier(current) && !seen.has(current)) {
      seen.add(current);
      const decl = binding(current);
      if (
        !decl ||
        !ts.isVariableDeclaration(decl) ||
        !ts.isVariableDeclarationList(decl.parent) ||
        !hasTypeScriptFlag(decl.parent.flags, ts.NodeFlags.Const) ||
        !decl.initializer
      ) {
        break;
      }
      current = strip(decl.initializer);
    }
    return current;
  };
  const imported = (expr: ts.Expression) => {
    if (ts.isIdentifier(expr)) {
      return importOf(binding(expr));
    }
    if (ts.isPropertyAccessExpression(expr)) {
      const namespace = importOf(binding(expr.expression));
      if (
        namespace?.name === "*" ||
        (namespace?.source === "react" && namespace.name === "default")
      ) {
        return { source: namespace.source, name: expr.name.text };
      }
    }
    return undefined;
  };
  const closed = (expr: ts.Expression) => {
    const value = resolve(expr);
    if (!ts.isIdentifier(value)) {
      return false;
    }
    const decl = binding(value);
    if (
      !decl ||
      !ts.isBindingElement(decl) ||
      !ts.isArrayBindingPattern(decl.parent) ||
      decl.parent.elements.at(0) !== decl ||
      owner(decl) !== owner(expr)
    ) {
      return false;
    }
    const variable = decl.parent.parent;
    if (
      !ts.isVariableDeclaration(variable) ||
      !ts.isVariableDeclarationList(variable.parent) ||
      !hasTypeScriptFlag(variable.parent.flags, ts.NodeFlags.Const)
    ) {
      return false;
    }
    const init = variable.initializer;
    if (
      !init ||
      !ts.isCallExpression(init) ||
      init.arguments.at(0)?.kind !== K.FalseKeyword
    ) {
      return false;
    }
    const hook = imported(init.expression);
    return hook?.source === "react" && hook.name === "useState";
  };
  const same = (left: ts.Expression, right: ts.Expression): boolean => {
    const a = resolve(left);
    const b = resolve(right);
    if (a === b) {
      return true;
    }
    if (ts.isPropertyAccessExpression(a) && ts.isPropertyAccessExpression(b)) {
      return a.name.text === b.name.text && same(a.expression, b.expression);
    }
    if (ts.isStringLiteralLike(a) && ts.isStringLiteralLike(b)) {
      return a.text === b.text;
    }
    return (
      ts.isIdentifier(a) &&
      ts.isIdentifier(b) &&
      binding(a) !== undefined &&
      binding(a) === binding(b)
    );
  };
  const propName = (expr: ts.Expression, fn: Component) => {
    const param = fn.parameters.at(0);
    if (!param) {
      return undefined;
    }
    if (
      ts.isPropertyAccessExpression(expr) &&
      binding(expr.expression) === param
    ) {
      return expr.name.text;
    }
    if (!ts.isIdentifier(expr)) {
      return undefined;
    }
    const decl = binding(expr);
    if (decl && ts.isBindingElement(decl) && decl.parent === param.name) {
      return (decl.propertyName ?? decl.name).getText();
    }
    return undefined;
  };
  const functions = new Map<ts.Declaration, Component>();
  const tags: Tag[] = [];
  const queries = new Map<ts.Node, Query[]>();
  const returns = new Map<ts.Node, ts.Expression[]>();
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.body) {
      functions.set(node, node);
    }
    if (
      (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
      (ts.isVariableDeclaration(node.parent) ||
        ts.isExportAssignment(node.parent))
    ) {
      functions.set(node.parent, node);
      if (!ts.isBlock(node.body)) {
        returns.set(node, [node.body]);
      }
    }
    if (ts.isReturnStatement(node) && node.expression) {
      const fn = owner(node);
      if (fn) {
        returns.set(fn, [...(returns.get(fn) ?? []), node.expression]);
      }
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      tags.push(node);
    }
    if (
      ts.isCallExpression(node) &&
      (ts.isIdentifier(node.expression) ||
        (ts.isPropertyAccessExpression(node.expression) &&
          HOOKS.has(node.expression.name.text)))
    ) {
      const hook = imported(node.expression);
      if (hook?.source === QUERY_MODULE && HOOKS.has(hook.name)) {
        const fn = owner(node);
        if (fn) {
          queries.set(fn, [
            ...(queries.get(fn) ?? []),
            { call: node, hook: hook.name },
          ]);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  const exported = (name: string) => {
    const symbol = checker.getSymbolAtLocation(tree);
    const match =
      symbol &&
      checker.getExportsOfModule(symbol).find((item) => item.name === name);
    if (!match) {
      return undefined;
    }
    const target = hasTypeScriptFlag(match.flags, ts.SymbolFlags.Alias)
      ? checker.getAliasedSymbol(match)
      : match;
    const decl = target.valueDeclaration;
    return decl && functions.get(decl);
  };
  return {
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
    exported,
  };
};
type Module = ReturnType<typeof inspect>;

// Prove that the expression cannot be true while inactive. Only one side
// of a conjunction needs to establish the gate.
const implies = (mod: Module, gate: Gate): Gate => {
  const check = (expr: ts.Expression, depth = 0): boolean => {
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
      ts.isBinaryExpression(value) &&
      value.operatorToken.kind === K.AmpersandAmpersandToken &&
      (check(value.left, depth + 1) || check(value.right, depth + 1))
    );
  };
  return check;
};

const guarded = (site: ts.Node, active: Gate) => {
  let node = site;
  for (
    let parent = node.parent;
    !ts.isSourceFile(parent) && !ts.isFunctionLike(parent);
    node = parent, parent = parent.parent
  ) {
    if (
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === K.AmpersandAmpersandToken &&
      parent.right === node &&
      active(parent.left)
    ) {
      return true;
    }
    if (
      (ts.isConditionalExpression(parent) &&
        parent.whenTrue === node &&
        active(parent.condition)) ||
      (ts.isIfStatement(parent) &&
        parent.thenStatement === node &&
        active(parent.expression))
    ) {
      return true;
    }
    if (ts.isBlock(parent)) {
      for (const statement of parent.statements) {
        if (statement === node) {
          break;
        }
        if (!ts.isIfStatement(statement)) {
          continue;
        }
        const test = negated(statement.expression);
        const body = statement.thenStatement;
        const first = ts.isBlock(body) ? body.statements.at(0) : body;
        if (test && active(test) && first && ts.isReturnStatement(first)) {
          return true;
        }
      }
    }
  }
  return false;
};

const eagerQueries = (mod: Module, fn: Component, gate: Gate) => {
  const active = implies(mod, gate);
  const enabled = (entry: ts.Expression) => {
    let options = mod.resolve(entry);
    // These helpers preserve the first argument's enabled option.
    if (ts.isCallExpression(options)) {
      const helper = mod.imported(options.expression);
      const first = options.arguments.at(0);
      if (
        first &&
        ((helper?.source === RESOURCE_OPTIONS_HELPER.module &&
          helper.name === RESOURCE_OPTIONS_HELPER.name) ||
          (helper?.source === QUERY_MODULE && helper.name === "queryOptions"))
      ) {
        options = mod.resolve(first);
      }
    }
    const value = field(options, "enabled");
    return (
      value && (mod.resolve(value).kind === K.FalseKeyword || active(value))
    );
  };
  return (mod.queries.get(fn) ?? []).filter(({ call, hook }) => {
    if (guarded(call, active)) {
      return false;
    }
    const options = call.arguments.at(0);
    if (!options || hook === "useSuspenseQuery") {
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
    if (ts.isConditionalExpression(list) && active(list.condition)) {
      const inactive = mod.resolve(list.whenFalse);
      if (ts.isArrayLiteralExpression(inactive) && !inactive.elements.length) {
        return false;
      }
    }
    return !ts.isArrayLiteralExpression(list) || !list.elements.every(enabled);
  });
};

const overlayGate = (mod: Module, fn: Component, tag: Tag) => {
  const open = attribute(tag, "open");
  if (!open) {
    return undefined;
  }
  const gate = (expr: ts.Expression) => mod.same(expr, open);
  if (mod.closed(open)) {
    return gate;
  }
  const prop = mod.propName(mod.resolve(open), fn);
  if (!prop) {
    return undefined;
  }
  for (const caller of mod.tags) {
    const decl = mod.binding(caller.tagName);
    if (!decl || mod.functions.get(decl) !== fn) {
      continue;
    }
    const passed = attribute(caller, prop);
    if (
      passed &&
      mod.closed(passed) &&
      !guarded(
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
  const name = tag.tagName.getText();
  const flag =
    name === "TabsPanel"
      ? "keepMounted"
      : name === "TabsContent"
        ? "forceMount"
        : undefined;
  if (!flag || attribute(tag, flag)?.kind !== K.TrueKeyword) {
    return undefined;
  }
  const active = attribute(tag, "active") ?? attribute(tag, "isActive");
  if (active) {
    if (active.kind === K.TrueKeyword) {
      return undefined;
    }
    return (expr) => mod.same(expr, active);
  }
  const tabs = ts.findAncestor(
    tag,
    (node) =>
      ts.isJsxElement(node) && node.openingElement.tagName.getText() === "Tabs",
  );
  const value = attribute(tag, "value");
  if (tabs && ts.isJsxElement(tabs) && value) {
    const selected =
      attribute(tabs.openingElement, "value") ??
      attribute(tabs.openingElement, "defaultValue");
    if (selected) {
      if (mod.same(selected, value)) {
        return undefined;
      }
      return (expr) =>
        ts.isBinaryExpression(expr) &&
        expr.operatorToken.kind === K.EqualsEqualsEqualsToken &&
        ((mod.same(expr.left, selected) && mod.same(expr.right, value)) ||
          (mod.same(expr.right, selected) && mod.same(expr.left, value)));
    }
  }
  return (expr) =>
    ts.isIdentifier(expr) &&
    (expr.text === "active" || expr.text === "isActive");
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
  const reports = new Set<ts.Node>();
  const modules = new Map<string, Module | undefined>();
  const childQueries = (tag: Tag, active: Gate) => {
    if (!ts.isIdentifier(tag.tagName)) {
      return;
    }
    const decl = mod.binding(tag.tagName);
    if (!decl) {
      return;
    }
    let child = mod;
    let fn = mod.functions.get(decl);
    const imported = mod.imported(tag.tagName);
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
    const gate = (expr: ts.Expression) => {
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
    const fn = owner(tag);
    if (
      !fn ||
      !(
        ts.isFunctionDeclaration(fn) ||
        ts.isArrowFunction(fn) ||
        ts.isFunctionExpression(fn)
      )
    ) {
      continue;
    }
    const overlay = OVERLAYS.has(tag.tagName.getText());
    const activation = visibility(tag);
    if (
      !overlay &&
      !activation &&
      !["TabsPanel", "TabsContent"].includes(tag.tagName.getText())
    ) {
      continue;
    }
    const element = ts.isJsxOpeningElement(tag) ? tag.parent : tag;
    const roots = (mod.returns.get(fn) ?? [])
      .map(mod.resolve)
      .filter(
        (expr) => expr.kind !== K.NullKeyword && expr.kind !== K.FalseKeyword,
      );
    const root = roots.length > 0 && roots.every((expr) => expr === element);
    if (overlay && !root) {
      continue;
    }
    const gate = overlay
      ? overlayGate(mod, fn, tag)
      : activation
        ? (expr: ts.Expression) => mod.same(expr, activation)
        : tabGate(mod, tag);
    if (!gate) {
      continue;
    }
    if (root) {
      for (const { call } of eagerQueries(mod, fn, gate)) {
        reports.add(call);
      }
    }
    if (overlay || !ts.isJsxElement(element)) {
      continue;
    }
    const active = implies(mod, gate);
    const seen = new Set<ts.Node>();
    const visit = (node: ts.Node) => {
      if (seen.has(node) || guarded(node, active)) {
        return;
      }
      seen.add(node);
      if (ts.isJsxExpression(node) && node.expression) {
        visit(mod.resolve(node.expression));
      }
      if (ts.isJsxFragment(node)) {
        for (const child of node.children) {
          visit(child);
        }
      }
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === K.AmpersandAmpersandToken &&
        !active(node.left)
      ) {
        visit(mod.resolve(node.right));
      }
      if (ts.isConditionalExpression(node)) {
        if (!active(node.condition)) {
          visit(mod.resolve(node.whenTrue));
        }
        const negative = negated(node.condition);
        if (!negative || !active(negative)) {
          visit(mod.resolve(node.whenFalse));
        }
      }
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const opening = ts.isJsxElement(node) ? node.openingElement : node;
        if (/^[A-Z]/u.test(opening.tagName.getText())) {
          childQueries(opening, active);
        } else if (ts.isJsxElement(node)) {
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
  return reports;
};

export default eslintCompatPlugin({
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
              const start = site.getStart();
              const line = context.sourceCode.getLocFromIndex(start).line;
              if (guardEnforcesLine({ guard: RULE_NAME, file, line })) {
                context.report({
                  node: { range: [start, site.end] },
                  messageId: "eager",
                });
              }
            }
          },
        };
      },
    },
  },
});

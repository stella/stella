// A write reports its failure once, where it is sent. When the hook behind a
// mutation already notifies in its own `onError`, a caller that notifies too
// shows two notices for one failure.
//
// Whether a hook notifies is read from its source: the rule follows the
// mutation to the call that made it, through imports, wrapper hooks and shared
// options, to an `onError` that reaches the notifier. A prop is followed by its
// type when that names the hook (`ReturnType<typeof useSave>`), and a member
// (`props.save`, `actions.save`) into the object or hook it comes from. Any
// other mutation it cannot follow is left alone.

import type { Plugin } from "@oxlint/plugins";
import { panic } from "better-result";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  everyNode,
  filenameForContext,
  FUNCTION_NODE_TYPES,
  getImportedName,
  getImportLocalName,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isStringLiteral,
  repoRelativeFilename,
  unwrapExpression,
} from "./utils.ts";
import type { AstNode } from "./utils.ts";

const RULE = "one-notice-per-write";
const WEB_SOURCE = "apps/web/src";
const NOTIFIER_MODULE = "lib/errors/user-toast.ts";
/** What the notifier's owner exports to put a failure on the screen. */
export const NOTIFIERS: ReadonlySet<string> = new Set([
  "fieldIssueOrToast",
  "notifyAuthClientError",
  "notifyUserError",
  "notifyUserProblem",
]);
const SENDS: ReadonlySet<string> = new Set(["mutate", "mutateAsync"]);
const SCOPE_TYPES: ReadonlySet<string> = new Set([
  ...FUNCTION_NODE_TYPES,
  "BlockStatement",
  "CatchClause",
  "ForInStatement",
  "ForOfStatement",
  "ForStatement",
  "Program",
]);

/** A name's meaning: what it stands for, as far as the module says. */
type Binding =
  | { type: "value"; node: AstNode }
  | { type: "member"; of: AstNode; name: string }
  | { type: "import"; source: string; imported: string }
  /** A parameter, or the member of one that its pattern takes out. */
  | { type: "typed"; annotation: AstNode; member: string | null }
  | { type: "opaque" };

type Module = {
  file: string;
  nodes: readonly AstNode[];
  parents: ReadonlyMap<AstNode, AstNode>;
  scopes: ReadonlyMap<AstNode, ReadonlyMap<string, Binding>>;
  types: ReadonlyMap<string, AstNode>;
  exports: ReadonlyMap<string, Binding>;
};

/** An expression together with the module whose names it uses. */
type Located = { module: Module; node: AstNode };

const list = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];

const children = (node: AstNode): AstNode[] =>
  Object.entries(node).flatMap(([key, value]) =>
    key === "parent" ? [] : [value, ...list(value)].filter(isAstNode),
  );

const bindPattern = (
  pattern: unknown,
  init: AstNode | null,
  bind: (name: string, binding: Binding) => void,
): void => {
  if (!isAstNode(pattern)) {
    return;
  }
  if (isIdentifier(pattern)) {
    bind(
      pattern.name,
      init === null ? { type: "opaque" } : { type: "value", node: init },
    );
    return;
  }
  if (pattern.type === "ObjectPattern") {
    for (const property of list(pattern.properties)) {
      if (!isAstNode(property)) {
        continue;
      }
      const name = getPropertyName(property.key);
      if (init !== null && name !== null && isIdentifier(property.value)) {
        bind(property.value.name, { type: "member", of: init, name });
      } else {
        bindPattern(property.value ?? property.argument, null, bind);
      }
    }
    return;
  }
  for (const part of children(pattern)) {
    bindPattern(part, null, bind);
  }
};

const bindParameter = (
  parameter: AstNode,
  bind: (name: string, binding: Binding) => void,
): void => {
  const pattern =
    parameter.type === "AssignmentPattern" && isAstNode(parameter.left)
      ? parameter.left
      : parameter;
  const annotation = isAstNode(pattern.typeAnnotation)
    ? pattern.typeAnnotation.typeAnnotation
    : null;
  if (!isAstNode(annotation)) {
    bindPattern(pattern, null, bind);
    return;
  }
  if (isIdentifier(pattern)) {
    bind(pattern.name, { type: "typed", annotation, member: null });
    return;
  }
  bindPattern(pattern, null, bind);
  for (const property of list(pattern.properties)) {
    const member = isAstNode(property) ? getPropertyName(property.key) : null;
    if (
      isAstNode(property) &&
      member !== null &&
      isIdentifier(property.value)
    ) {
      bind(property.value.name, { type: "typed", annotation, member });
    }
  }
};

const readModule = (file: string, text: string): Module => {
  const parsed = parseSync(file, text, { range: true });
  const { program } = parsed;
  if (parsed.errors.length > 0 || !isAstNode(program)) {
    return panic(`Unable to parse ${file}`);
  }
  const nodes: AstNode[] = [];
  const parents = new Map<AstNode, AstNode>();
  const scopes = new Map<AstNode, Map<string, Binding>>();
  const types = new Map<string, AstNode>();
  const exported = new Map<string, Binding>();
  const visit = (node: AstNode, scope: AstNode): void => {
    nodes.push(node);
    const inner = SCOPE_TYPES.has(node.type) ? node : scope;
    const bindIn = (owner: AstNode) => (name: string, binding: Binding) => {
      const names = scopes.get(owner) ?? new Map<string, Binding>();
      names.set(name, binding);
      scopes.set(owner, names);
    };
    if (node.type === "VariableDeclarator") {
      bindPattern(node.id, unwrapExpression(node.init), bindIn(scope));
    }
    if (node.type === "FunctionDeclaration" && isIdentifier(node.id)) {
      bindIn(scope)(node.id.name, { type: "value", node });
    }
    if (FUNCTION_NODE_TYPES.has(node.type)) {
      for (const parameter of list(node.params)) {
        if (isAstNode(parameter)) {
          bindParameter(parameter, bindIn(node));
        }
      }
    }
    if (
      node.type === "TSTypeAliasDeclaration" &&
      isIdentifier(node.id) &&
      isAstNode(node.typeAnnotation)
    ) {
      types.set(node.id.name, node.typeAnnotation);
    }
    if (node.type === "CatchClause") {
      bindPattern(node.param, null, bindIn(node));
    }
    if (node.type === "ImportDeclaration" && isStringLiteral(node.source)) {
      for (const specifier of list(node.specifiers)) {
        const local = getImportLocalName(specifier);
        const imported = getImportedName(specifier);
        if (local !== null && imported !== null) {
          bindIn(scope)(local, {
            type: "import",
            source: node.source.value,
            imported,
          });
        }
      }
    }
    for (const child of children(node)) {
      parents.set(child, node);
      visit(child, inner);
    }
  };
  visit(program, program);
  const top = scopes.get(program) ?? new Map<string, Binding>();
  for (const statement of list(program.body)) {
    if (!isAstNode(statement) || statement.type !== "ExportNamedDeclaration") {
      continue;
    }
    const { declaration } = statement;
    if (isAstNode(declaration)) {
      const ids =
        declaration.type === "VariableDeclaration"
          ? list(declaration.declarations).map((item) =>
              isAstNode(item) ? item.id : null,
            )
          : [declaration.id];
      for (const id of ids) {
        const binding = isIdentifier(id) ? top.get(id.name) : undefined;
        if (isIdentifier(id) && binding !== undefined) {
          exported.set(id.name, binding);
        }
      }
    }
    for (const specifier of list(statement.specifiers)) {
      if (!isAstNode(specifier)) {
        continue;
      }
      const local = getPropertyName(specifier.local);
      const name = getPropertyName(specifier.exported);
      if (local === null || name === null) {
        continue;
      }
      const binding: Binding | undefined = isStringLiteral(statement.source)
        ? { type: "import", source: statement.source.value, imported: local }
        : top.get(local);
      if (binding !== undefined) {
        exported.set(name, binding);
      }
    }
  }
  return { file, nodes, parents, scopes, types, exports: exported };
};

const importedModules = new Map<string, Module>();

/** The source an import names, in the linted file's own checkout. */
const importedModule = (source: string, from: string): Module | null => {
  const root = from.lastIndexOf(`${WEB_SOURCE}/`);
  let base: string;
  if (source.startsWith("@/") && root !== -1) {
    base = path.join(from.slice(0, root), WEB_SOURCE, source.slice(2));
  } else if (source.startsWith(".")) {
    base = path.resolve(path.dirname(from), source);
  } else {
    return null;
  }
  const file = [base, `${base}.ts`, `${base}.tsx`].find(
    (candidate) =>
      /\.tsx?$/u.test(candidate) &&
      existsSync(candidate) &&
      statSync(candidate).isFile(),
  );
  if (file === undefined) {
    return null;
  }
  const known = importedModules.get(file);
  if (known !== undefined) {
    return known;
  }
  const read = readModule(file, readFileSync(file, "utf-8"));
  importedModules.set(file, read);
  return read;
};

const lookUp = ({ module, node }: Located, name: string): Binding => {
  for (
    let scope: AstNode | undefined = node;
    scope !== undefined;
    scope = module.parents.get(scope)
  ) {
    const binding = module.scopes.get(scope)?.get(name);
    if (binding !== undefined) {
      return binding;
    }
  }
  return { type: "opaque" };
};

/** Follows names and imports to the expression or function they stand for. */
const resolve = (from: Located, depth = 0): Located | null => {
  const node = unwrapExpression(from.node);
  if (node === null || depth > 8) {
    return null;
  }
  if (!isIdentifier(node)) {
    return { module: from.module, node };
  }
  let { module } = from;
  let binding = lookUp({ module, node }, node.name);
  for (let hops = 0; binding.type === "import" && hops < 8; hops += 1) {
    const next = importedModule(binding.source, module.file);
    const target = next?.exports.get(binding.imported);
    if (next === null || target === undefined) {
      return null;
    }
    module = next;
    binding = target;
  }
  return binding.type === "value"
    ? resolve({ module, node: binding.node }, depth + 1)
    : null;
};

const isNotifier = ({ module, node }: Located): boolean => {
  if (!isIdentifier(node)) {
    return false;
  }
  const binding = lookUp({ module, node }, node.name);
  if (binding.type !== "import" || !NOTIFIERS.has(binding.imported)) {
    return false;
  }
  const owner = path.join(WEB_SOURCE, NOTIFIER_MODULE);
  return (
    binding.source === "@/lib/errors/user-toast" ||
    path
      .resolve(path.dirname(module.file), `${binding.source}.ts`)
      .endsWith(owner)
  );
};

/** Whether running this code can put a failure notice on the screen. */
const notifies = (
  { module, node }: Located,
  seen = new Set<AstNode>(),
): boolean => {
  if (seen.has(node)) {
    return false;
  }
  seen.add(node);
  return everyNode(node).some((call) => {
    if (call.type !== "CallExpression" || !isAstNode(call.callee)) {
      return false;
    }
    const callee = { module, node: call.callee };
    if (isNotifier(callee)) {
      return true;
    }
    const target = isIdentifier(call.callee) ? resolve(callee) : null;
    return (
      target !== null &&
      FUNCTION_NODE_TYPES.has(target.node.type) &&
      notifies(target, seen)
    );
  });
};

const property = (object: AstNode, name: string): AstNode | null => {
  for (const item of list(object.properties)) {
    if (
      isAstNode(item) &&
      item.type === "Property" &&
      getPropertyName(item.key) === name
    ) {
      return isAstNode(item.value) ? item : null;
    }
  }
  return null;
};

const handlerNotifies = (
  { module, node }: Located,
  handler: string,
): AstNode | null => {
  const item = property(node, handler);
  if (item === null || !isAstNode(item.value)) {
    return null;
  }
  const target = resolve({ module, node: item.value });
  return target !== null &&
    FUNCTION_NODE_TYPES.has(target.node.type) &&
    notifies(target)
    ? item
    : null;
};

const TEST_TYPES: ReadonlySet<string> = new Set([
  "ConditionalExpression",
  "IfStatement",
]);

/**
 * Whether a hook's handler decides by one of the hook's own parameters. Then
 * the caller chose who reports the failure, and its notice is the only one.
 */
const callerChoosesReporter = ({ module, node }: Located): boolean =>
  everyNode(node).some(
    (branch) =>
      TEST_TYPES.has(branch.type) &&
      everyNode(branch.test).some((name) => {
        if (!isIdentifier(name)) {
          return false;
        }
        let scope: AstNode | undefined = module.parents.get(node);
        while (scope !== undefined) {
          if (
            FUNCTION_NODE_TYPES.has(scope.type) &&
            module.scopes.get(scope)?.has(name.name) === true &&
            lookUp({ module, node: name }, name.name) ===
              module.scopes.get(scope)?.get(name.name)
          ) {
            return true;
          }
          scope = module.parents.get(scope);
        }
        return false;
      }),
  );

/** What a function hands back, as far as its own body says. */
const returned = ({ module, node }: Located): Located[] => {
  const { body } = node;
  if (!isAstNode(body)) {
    return [];
  }
  if (body.type !== "BlockStatement") {
    return [{ module, node: body }];
  }
  const own = (inner: AstNode): AstNode[] =>
    FUNCTION_NODE_TYPES.has(inner.type)
      ? []
      : [inner, ...children(inner).flatMap(own)];
  return own(body).flatMap((statement) =>
    statement.type === "ReturnStatement" && isAstNode(statement.argument)
      ? [{ module, node: statement.argument }]
      : [],
  );
};

/** Types that hand on the value of their first argument, or a part of it. */
const TRANSPARENT_TYPES: ReadonlySet<string> = new Set([
  "Omit",
  "Pick",
  "Readonly",
  "ReturnType",
]);

/** The hook whose result a type describes, `ReturnType<typeof useSave>`. */
const hookOfType = (
  module: Module,
  type: unknown,
  member: string | null,
  depth = 0,
): AstNode | null => {
  if (!isAstNode(type) || depth > 8) {
    return null;
  }
  if (type.type === "TSTypeQuery") {
    return member === null && isIdentifier(type.exprName)
      ? type.exprName
      : null;
  }
  if (type.type === "TSTypeLiteral") {
    const item = list(type.members).find(
      (candidate) =>
        isAstNode(candidate) && getPropertyName(candidate.key) === member,
    );
    return isAstNode(item) && isAstNode(item.typeAnnotation)
      ? hookOfType(module, item.typeAnnotation.typeAnnotation, null, depth + 1)
      : null;
  }
  if (type.type !== "TSTypeReference" || !isIdentifier(type.typeName)) {
    return null;
  }
  const { name } = type.typeName;
  if (TRANSPARENT_TYPES.has(name)) {
    const [first] = isAstNode(type.typeArguments)
      ? list(type.typeArguments.params)
      : [];
    return hookOfType(module, first, member, depth + 1);
  }
  return hookOfType(module, module.types.get(name), member, depth + 1);
};

const hookReports = (hook: Located | null, depth: number): boolean =>
  hook !== null &&
  FUNCTION_NODE_TYPES.has(hook.node.type) &&
  returned(hook).some((value) => reportsItself(value, depth + 1));

/** What `actions.save` can be, where `actions` is an object or a hook's result. */
const membersOf = (from: Located, name: string): Located[] => {
  const made = resolve(from);
  let objects: (Located | null)[] = [made];
  if (made?.node.type === "CallExpression" && isAstNode(made.node.callee)) {
    const hook = resolve({ module: made.module, node: made.node.callee });
    objects =
      hook !== null && FUNCTION_NODE_TYPES.has(hook.node.type)
        ? returned(hook).map((value) => resolve(value))
        : [];
  }
  return objects.flatMap((object) => {
    const item = object === null ? null : property(object.node, name);
    return object !== null && item !== null && isAstNode(item.value)
      ? [{ module: object.module, node: item.value }]
      : [];
  });
};

/** Whether the mutation this expression makes reports its own failure. */
const reportsItself = (from: Located, depth = 0): boolean => {
  if (
    from.node.type === "MemberExpression" &&
    from.node.computed !== true &&
    isAstNode(from.node.object) &&
    depth <= 8
  ) {
    const { module } = from;
    const { object } = from.node;
    const name = getPropertyName(from.node.property);
    if (name === null) {
      return false;
    }
    const binding = isIdentifier(object)
      ? lookUp({ module, node: object }, object.name)
      : null;
    if (binding?.type === "typed" && binding.member === null) {
      const hook = hookOfType(module, binding.annotation, name);
      return (
        hook !== null && hookReports(resolve({ module, node: hook }), depth)
      );
    }
    return membersOf({ module, node: object }, name).some((value) =>
      reportsItself(value, depth + 1),
    );
  }
  if (isIdentifier(from.node)) {
    const binding = lookUp(from, from.node.name);
    if (binding.type === "typed") {
      const { module } = from;
      const hook = hookOfType(module, binding.annotation, binding.member);
      return (
        hook !== null && hookReports(resolve({ module, node: hook }), depth)
      );
    }
  }
  const made = resolve(from);
  if (made === null || depth > 8) {
    return false;
  }
  if (made.node.type === "ObjectExpression") {
    const handler = handlerNotifies(made, "onError");
    return (
      (handler !== null &&
        !callerChoosesReporter({ module: made.module, node: handler })) ||
      list(made.node.properties).some(
        (item) =>
          isAstNode(item) &&
          item.type === "SpreadElement" &&
          isAstNode(item.argument) &&
          reportsItself(
            { module: made.module, node: item.argument },
            depth + 1,
          ),
      )
    );
  }
  if (made.node.type !== "CallExpression" || !isAstNode(made.node.callee)) {
    return false;
  }
  const { module } = made;
  if (
    list(made.node.arguments).some(
      (argument) =>
        isAstNode(argument) &&
        reportsItself({ module, node: argument }, depth + 1),
    )
  ) {
    return true;
  }
  return hookReports(resolve({ module, node: made.node.callee }), depth);
};

type Send = { how: string; mutation: AstNode };

/** The mutation a `x.mutate(...)` or destructured `mutate(...)` call sends. */
const sendOf = ({ module, node }: Located): Send | null => {
  const callee = unwrapExpression(node.callee);
  if (callee?.type === "MemberExpression") {
    const how = getPropertyName(callee.property);
    return how !== null && SENDS.has(how) && isAstNode(callee.object)
      ? { how, mutation: callee.object }
      : null;
  }
  if (!isIdentifier(callee)) {
    return null;
  }
  const binding = lookUp({ module, node: callee }, callee.name);
  return binding.type === "member" && SENDS.has(binding.name)
    ? { how: binding.name, mutation: binding.of }
    : null;
};

/** The notice for `result.error` of a write whose outcome was kept. */
const noticeOfOutcome = (
  { module, node }: Located,
  name: string,
): AstNode | null => {
  const outcome = lookUp({ module, node }, name);
  return (
    module.nodes.find((call) => {
      const error = unwrapExpression(list(call.arguments).at(0));
      return (
        call.type === "CallExpression" &&
        isAstNode(call.callee) &&
        isNotifier({ module, node: call.callee }) &&
        error?.type === "MemberExpression" &&
        getPropertyName(error.property) === "error" &&
        isIdentifier(error.object) &&
        error.object.name === name &&
        lookUp({ module, node: error }, name) === outcome
      );
    }) ?? null
  );
};

/** Where the caller of an awaited write reports the same failure again. */
const noticeAround = ({ module, node }: Located): AstNode | null => {
  let crossed = false;
  let child = node;
  for (
    let parent = module.parents.get(node);
    parent !== undefined;
    child = parent, parent = module.parents.get(parent)
  ) {
    if (
      parent.type === "Property" &&
      getPropertyName(parent.key) === "mutationFn"
    ) {
      const options = module.parents.get(parent);
      return options === undefined
        ? null
        : handlerNotifies({ module, node: options }, "onError");
    }
    if (
      !crossed &&
      parent.type === "TryStatement" &&
      parent.block === child &&
      isAstNode(parent.handler) &&
      notifies({ module, node: parent.handler })
    ) {
      return parent.handler;
    }
    if (
      !crossed &&
      parent.type === "MemberExpression" &&
      getPropertyName(parent.property) === "catch"
    ) {
      const chained = module.parents.get(parent);
      const handler = list(chained?.arguments).at(0);
      const target = isAstNode(handler)
        ? resolve({ module, node: handler })
        : null;
      return target !== null && notifies(target) ? target.node : null;
    }
    if (parent.type === "VariableDeclarator" && isIdentifier(parent.id)) {
      return FUNCTION_NODE_TYPES.has(child.type)
        ? null
        : noticeOfOutcome({ module, node: parent }, parent.id.name);
    }
    crossed ||= FUNCTION_NODE_TYPES.has(parent.type);
  }
  return null;
};

/** The second notices a file adds to writes that report themselves. */
export const secondNotices = (file: string, text: string): AstNode[] => {
  const module = readModule(file, text);
  const found = new Set<AstNode>();
  for (const node of module.nodes) {
    const send =
      node.type === "CallExpression" ? sendOf({ module, node }) : null;
    if (send === null) {
      continue;
    }
    const options = list(node.arguments).at(1);
    const target = isAstNode(options)
      ? resolve({ module, node: options })
      : null;
    const second =
      (target === null ? null : handlerNotifies(target, "onError")) ??
      (send.how === "mutateAsync" ? noticeAround({ module, node }) : null);
    if (second !== null && reportsItself({ module, node: send.mutation })) {
      found.add(second);
    }
  }
  return [...found];
};

export default {
  meta: { name: "one-notice-per-write" },
  rules: {
    "one-notice-per-write": {
      meta: {
        type: "problem",
        messages: {
          second:
            "The write behind this mutation already reports its failure, so this shows a second notice. Remove it; if the words matter, say them where the write is sent.",
        },
      },
      createOnce(context) {
        return {
          "Program:exit"() {
            const { text } = context.sourceCode;
            if (!text.includes("mutate")) {
              return;
            }
            // A caller may notify through a helper of another module, so only
            // files that send nothing are passed over.
            for (const { range } of secondNotices(
              filenameForContext(context),
              text,
            )) {
              const start = context.sourceCode.getLocFromIndex(range[0]);
              if (
                guardEnforcesLine({
                  file: repoRelativeFilename(context),
                  guard: RULE,
                  line: start.line,
                })
              ) {
                context.report({
                  loc: {
                    start,
                    end: context.sourceCode.getLocFromIndex(range[1]),
                  },
                  messageId: "second",
                });
              }
            }
          },
        };
      },
    },
  },
} satisfies Plugin;

// Manual memoization in files the React Compiler compiles.
//
// The compiler caches values and callbacks itself. Explicit memoization
// is redundant unless another consumer requires a stable identity. A directive
// either forces a cache scope the compiler withheld or skips the function.
// The rule is enabled only for files with no compiler bailout: a function the
// compiler skips keeps its manual memoization, and `scripts/rc-bailouts.ts`
// guards those (its baseline lists them and the config exempts their files).
//
// Flagged:
//   useMemo(() => rows.filter(isOpen), [rows])        named import from react
//   memoize(() => build(), [])                        aliased import
//   React.useCallback(() => save(id), [id])           namespace or default import
//   "use memo";  "use no memo";  "use no forget";     function or module directive
//
// Accepted:
//   const open = rows.filter(isOpen);                 the compiler caches it
//   const save = useLatestCallback(() => persist());  one identity across renders
//   const send = useCallback(...); useExternalSyncEffect(..., [send]);
//   const focus = useCallback(...); useImperativeHandle(..., ..., [focus]);
//   useMemo(...) where `useMemo` is a local function, not React's
import type { ESTree, Plugin } from "@oxlint/plugins";

import {
  directValueImport,
  isIdentifierReference,
  memberPropertyName,
  NAMESPACE_IMPORT,
  resolveImport,
  TRANSPARENT_WRAPPERS,
  unwrapExpression,
} from "./utils.ts";

const MEMO_HOOKS: ReadonlySet<string> = new Set(["useCallback", "useMemo"]);
// "use no memo" and "use no forget" skip a function the compiler would bail
// on, which hides the bailout from the coverage guard as much as "use memo".
const MEMO_DIRECTIVES: ReadonlySet<string> = new Set([
  "use memo",
  "use no memo",
  "use no forget",
]);
const SYNC_EFFECTS = new Set(["useExternalSyncEffect", "useLayoutSyncEffect"]);

const outsideWrappers = (node: ESTree.Node) => {
  let current = node;
  while (current.parent && TRANSPARENT_WRAPPERS.has(current.parent.type)) {
    current = current.parent;
  }
  return current;
};

export default {
  meta: { name: "no-manual-memo" },
  rules: {
    "no-manual-memo": {
      meta: {
        type: "suggestion",
        messages: {
          memoHook:
            "Drop {{name}}: the React Compiler memoizes this file. Write the plain value or function; use useLatestCallback only where a handler must keep one identity across renders. A direct dependency of a sync effect or imperative handle may keep its memo. For a library identity contract or a hook that needs the call to stay compiled, explain the requirement in the suppression reason.",
          memoDirective:
            'Drop "use memo": restructure so the compiler caches this on its own, for example move plain uses of a value before the hook call that splits its scope, or inline the helper.',
          optOutDirective:
            'Drop "{{directive}}": fix the code the compiler cannot prove safe instead of skipping it.',
        },
      },
      createOnce(context) {
        const memoHookName = (callee: unknown): string | null => {
          const expression = unwrapExpression(callee);
          if (expression?.type === "MemberExpression") {
            const name = memberPropertyName(expression);
            if (name === null || !MEMO_HOOKS.has(name)) {
              return null;
            }
            const base = resolveImport(context, expression.object);
            return base?.moduleId === "react" &&
              (base.imported === NAMESPACE_IMPORT ||
                base.imported === "default")
              ? name
              : null;
          }
          if (!isIdentifierReference(expression)) {
            return null;
          }
          const resolved = resolveImport(context, expression);
          return resolved?.moduleId === "react" &&
            MEMO_HOOKS.has(resolved.imported)
            ? resolved.imported
            : null;
        };
        const directHook = (callee: ESTree.Expression) => {
          const expression = unwrapExpression(callee);
          if (expression?.type !== "MemberExpression") {
            return directValueImport(context, expression);
          }
          const base = directValueImport(
            context,
            unwrapExpression(expression.object),
          );
          if (
            base === null ||
            (base.imported !== NAMESPACE_IMPORT &&
              !(base.source === "react" && base.imported === "default"))
          ) {
            return null;
          }
          const imported = memberPropertyName(expression);
          return imported === null ? null : { source: base.source, imported };
        };
        // exhaustive-deps cannot see the compiler's cache. Only the exact
        // binding listed directly by an effect or imperative handle qualifies.
        const isIdentityDependency = (node: ESTree.CallExpression): boolean => {
          const initializer = outsideWrappers(node);
          const declaration = initializer.parent;
          if (
            declaration?.type !== "VariableDeclarator" ||
            declaration.init !== initializer ||
            declaration.id.type !== "Identifier" ||
            declaration.parent.type !== "VariableDeclaration" ||
            declaration.parent.kind !== "const"
          ) {
            return false;
          }
          const variable = context.sourceCode
            .getDeclaredVariables(declaration)
            .at(0);
          return (
            variable?.references.some(({ identifier }) => {
              const array = outsideWrappers(identifier).parent;
              if (array?.type !== "ArrayExpression") {
                return false;
              }
              const deps = outsideWrappers(array);
              const call = deps.parent;
              if (call?.type !== "CallExpression") {
                return false;
              }
              const hook = directHook(call.callee);
              return (
                (hook?.source === "@stll/ui/effects" &&
                  SYNC_EFFECTS.has(hook.imported) &&
                  call.arguments.at(1) === deps) ||
                (hook?.source === "react" &&
                  hook.imported === "useImperativeHandle" &&
                  call.arguments.at(2) === deps)
              );
            }) ?? false
          );
        };
        return {
          ExpressionStatement(node) {
            const { directive } = node;
            if (
              typeof directive !== "string" ||
              !MEMO_DIRECTIVES.has(directive)
            ) {
              return;
            }
            if (directive === "use memo") {
              context.report({ node, messageId: "memoDirective" });
              return;
            }
            context.report({
              node,
              messageId: "optOutDirective",
              data: { directive },
            });
          },
          CallExpression(node) {
            const name = memoHookName(node.callee);
            if (name !== null && !isIdentityDependency(node)) {
              context.report({
                node: node.callee,
                messageId: "memoHook",
                data: { name },
              });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;

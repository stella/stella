// Web parts load behind LazyPart so each caller names its own fallback.
// Reject React.lazy calls (including named aliases and namespace members).
// Runtime indirection and re-exports outside this module are not resolved.
import type { Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  invokedCallee,
  isAstNode,
  isFileIn,
  isIdentifier,
  memberPropertyName,
  resolveImportedExpressionForEnforcement,
  resolveVariable,
} from "./utils.ts";

export default {
  meta: { name: "require-lazy-part" },
  rules: {
    "require-lazy-part": {
      meta: {
        type: "problem",
        messages: {
          bare: "Load this part through LazyPart with a local fallback. Suspense handles pending loads only.",
        },
      },
      createOnce(context) {
        return {
          before() {
            return (
              !isFileIn(context, [
                "apps/web/src/components/lazy-part.tsx",
                "apps/web/src/components/dev-root.tsx",
              ]) &&
              !filenameForContext(context).includes("/apps/web/src/routes/dev/")
            );
          },
          CallExpression(node) {
            if (!isAstNode(node)) {
              return;
            }
            const callee = invokedCallee(node);
            if (!callee) {
              return;
            }
            const binding = resolveImportedExpressionForEnforcement(
              context,
              callee,
            );
            if (binding?.source !== "react" || binding.imported !== "lazy") {
              if (
                callee.type !== "MemberExpression" ||
                memberPropertyName(callee) !== "lazy"
              ) {
                return;
              }
              const owner = resolveImportedExpressionForEnforcement(
                context,
                callee.object,
              );
              if (owner?.source !== "react" || owner.imported !== "default") {
                return;
              }
            }
            // The dev harness and auth shortcuts ship only in development.
            const parent = node.parent;
            if (
              parent.type === "ConditionalExpression" &&
              parent.consequent === node
            ) {
              const test = parent.test;
              const definition =
                test.type === "Identifier"
                  ? resolveVariable(context, test)?.defs[0]
                  : undefined;
              const condition =
                definition?.type === "Variable" &&
                definition.parent?.type === "VariableDeclaration" &&
                definition.parent.kind === "const" &&
                definition.node.type === "VariableDeclarator"
                  ? definition.node.init
                  : test;
              if (
                condition &&
                context.sourceCode.getText(condition) === "import.meta.env.DEV"
              ) {
                return;
              }
            }
            // The signal and tool-detail inspector registrations stay covered:
            // a restored signal needs its member pane, a tool needs its route.
            // Both use inspectorViewPart so a failed tab still has Back.
            // This member frame owns the page itself. Catching here would
            // replace the page, so leave frame startup to the router.
            // The optional auth pickers have a quiet CatchBoundary here so
            // sign-in never depends on the signed-in frame's recovery code.
            if (
              isFileIn(context, ["apps/web/src/routes/-app-frame-host.tsx"]) &&
              parent.type === "VariableDeclarator" &&
              (isIdentifier(parent.id, "LazyProtectedAppFrame") ||
                isIdentifier(parent.id, "AuthFramePickers"))
            ) {
              return;
            }
            const file = filenameForContext(context);
            const start = context.sourceCode.getLocFromIndex(
              node.range[0],
            ).line;
            const end = context.sourceCode.getLocFromIndex(node.range[1]).line;
            for (let line = start; line <= end; line += 1) {
              if (
                guardEnforcesLine({ guard: "require-lazy-part", file, line })
              ) {
                context.report({ node, messageId: "bare" });
                return;
              }
            }
          },
        };
      },
    },
  },
} satisfies Plugin;

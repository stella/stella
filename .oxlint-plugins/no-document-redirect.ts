// No `redirect({ reloadDocument: true })`.
//
// The router settles such a navigation as soon as it asked the browser for the
// next document, while the route it came from stays pending. React then retries
// the route again and again until the next document arrives. An address that
// differs from the one on screen only by its fragment loads no document at all.
//
// Flagged: a `redirect(...)` or `router.redirect(...)` call whose options set
// `reloadDocument`.
// Allowed: `await openDocument(href)`, which never settles; a redirect inside
// the document.
import type { Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  getPropertyName,
  isIdentifier,
  memberPropertyName,
} from "./utils.ts";

const isRedirect = (callee) =>
  isIdentifier(callee, "redirect") ||
  (callee.type === "MemberExpression" &&
    memberPropertyName(callee) === "redirect");

export default {
  meta: { name: "no-document-redirect" },
  rules: {
    "no-document-redirect": {
      meta: {
        type: "problem",
        messages: {
          documentRedirect:
            "The page renders again and again until the next document arrives. Await `openDocument(href)` from `@/lib/account/document-load` instead.",
        },
        schema: [],
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            const options = node.arguments.at(0);
            if (
              !isRedirect(node.callee) ||
              options?.type !== "ObjectExpression"
            ) {
              return;
            }
            const reload = options.properties.find(
              (property) =>
                property.type === "Property" &&
                getPropertyName(property.key) === "reloadDocument",
            );
            if (
              reload !== undefined &&
              guardEnforcesLine({
                guard: "no-document-redirect",
                file: filenameForContext(context),
                line: context.sourceCode.getLocFromIndex(reload.range[0]).line,
              })
            ) {
              context.report({ node: reload, messageId: "documentRedirect" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;

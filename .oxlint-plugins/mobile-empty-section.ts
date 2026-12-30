// An empty section takes one line; only an empty page takes a page's room.
//
// EmptyCard is made for a screen with nothing else on it, so it is tall and
// grows. Under a heading, among other sections, it pushes the ones that do
// have something off the screen. EmptySection is the one-line form.
//
// Flagged:
//   <><ListGroupHeader>Tasks</ListGroupHeader><EmptyCard title={t("none")} /></>;
//
// Accepted:
//   <><ListGroupHeader>Tasks</ListGroupHeader><EmptySection title={t("none")} /></>;
//   <EmptyCard title={t("none")} />;   (the page has nothing else)
import type { Plugin } from "@oxlint/plugins";

import { everyNode, FUNCTION_NODE_TYPES, isAstNode, jsxName } from "./utils.ts";

const drawsHeading = (node: unknown): boolean =>
  isAstNode(node) &&
  node.type === "JSXOpeningElement" &&
  jsxName(node.name) === "ListGroupHeader";

export default {
  meta: { name: "mobile-empty-section" },
  rules: {
    "mobile-empty-section": {
      meta: {
        type: "problem",
        docs: { description: "An empty section takes one line" },
        messages: {
          pageInSection:
            "EmptyCard takes a page's room. Under a section's heading use EmptySection from @/components/empty-state-screen.",
        },
        schema: [],
      },
      createOnce(context) {
        return {
          JSXOpeningElement(node) {
            if (jsxName(node.name) !== "EmptyCard") {
              return;
            }
            let owner: unknown = node.parent;
            while (isAstNode(owner) && !FUNCTION_NODE_TYPES.has(owner.type)) {
              owner = owner.parent;
            }
            if (isAstNode(owner) && everyNode(owner).some(drawsHeading)) {
              context.report({ messageId: "pageInSection", node });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;

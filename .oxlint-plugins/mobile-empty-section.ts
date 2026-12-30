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
//   if (none) { return <EmptyCard />; } return <><ListGroupHeader />…</>;
import type { Context, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  everyNode,
  filenameForContext,
  FUNCTION_NODE_TYPES,
  isAstNode,
  jsxName,
} from "./utils.ts";

const drawsHeading = (node: unknown): boolean =>
  isAstNode(node) &&
  node.type === "JSXOpeningElement" &&
  jsxName(node.name) === "ListGroupHeader";

const RULE_NAME = "mobile-empty-section";

// First week: only lines this change touched
// (scripts/guard-rollouts/mobile-empty-section.json).
const enforced = (context: Context, { range }: { range: [number, number] }) =>
  guardEnforcesLine({
    guard: RULE_NAME,
    file: filenameForContext(context),
    line: context.sourceCode.getLocFromIndex(range[0]).line,
  });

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
            // What one `return` draws is on the screen together.
            let owner: unknown = node.parent;
            while (
              isAstNode(owner) &&
              owner.type !== "ReturnStatement" &&
              !FUNCTION_NODE_TYPES.has(owner.type)
            ) {
              owner = owner.parent;
            }
            if (
              isAstNode(owner) &&
              everyNode(owner).some(drawsHeading) &&
              enforced(context, node)
            ) {
              context.report({ messageId: "pageInSection", node });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;

// A file's name is drawn by FileName, which knows where it may break.
//
// "Cedar_Cloud_Lease_2025.pdf" has no space, so a phone cuts it at whichever
// letter reaches the edge: "….p" and "df" on the next line. FileName lets it
// break after `_` and `-`, so the extension stays whole.
//
// Flagged:
//   <Text>{fileName}</Text>;
//   <Text numberOfLines={2}>{file.fileName}</Text>;
//
// Accepted:
//   <FileName name={file.fileName} />;
//   <Text selectable>{fileName}</Text>;   (copying gives the plain name)
import type { Context, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import { filenameForContext, isAstNode, jsxName } from "./utils.ts";

const isFileName = (node: unknown): boolean => {
  if (!isAstNode(node)) {
    return false;
  }
  if (node.type === "MemberExpression") {
    return isFileName(node.property);
  }
  if (node.type === "ChainExpression") {
    return isFileName(node.expression);
  }
  return node.type === "Identifier" && node.name === "fileName";
};

const RULE_NAME = "mobile-file-name-owner";

// First week: only lines this change touched
// (scripts/guard-rollouts/mobile-file-name-owner.json).
const enforced = (context: Context, { range }: { range: [number, number] }) =>
  guardEnforcesLine({
    guard: RULE_NAME,
    file: filenameForContext(context),
    line: context.sourceCode.getLocFromIndex(range[0]).line,
  });

export default {
  meta: { name: "mobile-file-name-owner" },
  rules: {
    "mobile-file-name-owner": {
      meta: {
        type: "problem",
        docs: { description: "A file's name is drawn by FileName" },
        messages: {
          bareName:
            "A bare file name breaks inside its extension on a phone. Draw it with FileName from @/components/file-name.",
        },
        schema: [],
      },
      createOnce(context) {
        return {
          JSXElement(node) {
            const { attributes, name } = node.openingElement;
            const selectable = attributes.some(
              (attribute) =>
                attribute.type === "JSXAttribute" &&
                jsxName(attribute.name) === "selectable",
            );
            if (jsxName(name) !== "Text" || selectable) {
              return;
            }
            for (const child of node.children) {
              if (
                child.type === "JSXExpressionContainer" &&
                isFileName(child.expression) &&
                enforced(context, child)
              ) {
                context.report({ messageId: "bareName", node: child });
              }
            }
          },
        };
      },
    },
  },
} satisfies Plugin;

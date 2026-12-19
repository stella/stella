// parser-output-unchanged: HTML loads through @stll/html, which reproduces cheerio.load output; parsed content is unchanged.
import { isTag, isText } from "@stll/html/nodes";

import { chargeAsProbe, loadHtml } from "./column-tree";
import { createTextBudget, type TextBudget } from "./outcome";

const STRUCTURAL_TAGS = new Set([
  "div",
  "article",
  "section",
  "main",
  "body",
  "html",
  "pre",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "table",
]);

/**
 * Prose outside structural roots keeps the plain column's literal markup. A
 * text whose tree the budget cannot hold is HTML, for its parser to refuse.
 */
export const plainTextStructureOf = (
  text: string,
  budget: TextBudget = createTextBudget(),
): "plain" | "html" => {
  if (!text.includes("<")) {
    return "plain";
  }
  const tree = loadHtml({ budget, html: text, isDocument: false });
  if (tree.status === "over-limit") {
    return "html";
  }
  chargeAsProbe(budget, tree.nodes);
  let hasStructuralRoot = false;
  for (const node of tree.$.root().contents().toArray()) {
    if (isText(node)) {
      if (node.data.trim() !== "") {
        return "plain";
      }
      continue;
    }
    if (!isTag(node)) {
      continue;
    }
    if (!STRUCTURAL_TAGS.has(node.name.toLowerCase())) {
      return "plain";
    }
    hasStructuralRoot = true;
  }
  return hasStructuralRoot ? "html" : "plain";
};

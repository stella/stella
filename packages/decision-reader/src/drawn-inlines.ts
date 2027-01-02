import type { Inline } from "@stll/legal-ast/inline";

/**
 * The inlines of drawn words, for a copy: the raised and lowered runs are kept
 * through whatever wraps them, so `flattenInlineText` can tell them apart.
 * Offsets for saved annotations are measured on the untouched DOM instead.
 */
export const drawnInlines = (root: Element): Inline[] => {
  const inlines: Inline[] = [];
  const visit = (parent: Element): void => {
    for (const node of parent.childNodes) {
      if (node instanceof Text) {
        inlines.push({ type: "text", text: node.data });
      } else if (node instanceof Element) {
        switch (node.tagName) {
          case "SUP":
            inlines.push({
              type: "superscript",
              children: drawnInlines(node),
              ...(node instanceof HTMLElement &&
              node.dataset["scriptRole"] === "note-mark"
                ? { role: "note-mark" as const }
                : {}),
            });
            break;
          case "A":
            inlines.push({
              type: "link",
              href: node.getAttribute("href") ?? "",
              children: drawnInlines(node),
            });
            break;
          case "SUB":
            inlines.push({
              type: "subscript",
              children: drawnInlines(node),
            });
            break;
          case "BR":
            inlines.push({ type: "line-break" });
            break;
          default:
            visit(node);
        }
      }
    }
  };
  visit(root);
  return inlines;
};

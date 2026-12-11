import type { Element } from "@stll/html/nodes";
import { hasInlineChildren, type Inline } from "@stll/legal-ast/document-ast";
import { rewriteInlineWhitespace } from "@stll/legal-ast/inline-line";

import { inlineStyleValue } from "./inline-style";

const VERBATIM_ELEMENTS = new Set([
  "pre",
  "listing",
  "plaintext",
  "xmp",
  "textarea",
  "table",
  "tr",
  "td",
  "th",
  "caption",
]);

/** These source elements carry spacing as content. */
export const preservesInlineLayoutSpaces = (element: Element): boolean =>
  VERBATIM_ELEMENTS.has(element.tagName) ||
  (inlineStyleValue(element, (property, value) => {
    if (property !== "white-space") {
      return undefined;
    }
    switch (value) {
      case "pre":
      case "pre-wrap":
      case "break-spaces":
        return { value: true };
      case "normal":
      case "nowrap":
      case "initial":
      case "pre-line":
        return { value: false };
      default:
        return undefined;
    }
  })?.value ??
    false);

const withoutEmptyWrappers = (inlines: readonly Inline[]): Inline[] =>
  inlines.flatMap((inline): Inline[] => {
    if (!hasInlineChildren(inline)) {
      return [inline];
    }
    const children = withoutEmptyWrappers(inline.children);
    return children.length === 0 ? [] : [{ ...inline, children }];
  });

/** Collapse prose layout spaces after the source's layout has been read. */
export const collapseInlineLayoutSpaces = (
  inlines: readonly Inline[],
): Inline[] => {
  const state = { changed: false };
  const collapsed = rewriteInlineWhitespace(inlines, (text) => {
    const normalized = text.replaceAll(/ {2,}/gu, " ");
    if (normalized !== text) {
      state.changed = true;
    }
    return normalized;
  });
  return state.changed ? withoutEmptyWrappers(collapsed) : collapsed;
};

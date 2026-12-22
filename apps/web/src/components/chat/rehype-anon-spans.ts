import type { Element, ElementContent, Root, RootContent, Text } from "hast";

import { normalizeUnicode } from "@stll/text-normalize";

import type { ChatAnonRestoration } from "@/components/chat/chat-ui-tools-types";

/**
 * AST-level highlighter for round-tripped anonymization values.
 * Walks the parsed HAST tree, finds occurrences of each `original`
 * string inside *text* nodes only, and replaces them with a
 * `<stll-anon ph="…">` element so the chat renderer can paint a
 * tooltip-bearing underline.
 *
 * Skipping by parent tag (`a`, `button`, `pre`, `script`,
 * `style`) means the highlight never lands inside links, buttons,
 * or fenced code blocks. Inline `<code>` is fair game.
 */

// Skip interactive containers (the anon pill is tooltip-capable)
// plus block-level code (`pre` wraps fenced code blocks) and
// non-prose containers.
const SKIP_PARENT_TAGS: ReadonlySet<string> = new Set([
  "a",
  "button",
  "pre",
  "script",
  "style",
]);

const REGEX_SPECIALS = /[\\^$.*+?()[\]{}|]/gu;

const escapeRegex = (value: string) => value.replaceAll(REGEX_SPECIALS, "\\$&");

const isElement = (node: ElementContent | RootContent): node is Element =>
  node.type === "element";

const isText = (node: ElementContent | RootContent): node is Text =>
  node.type === "text";

/** Every original in `pairs`, longest first so a prefix never shadows. */
const restoredValues = (pairs: readonly ChatAnonRestoration[]) => {
  const sorted = pairs.toSorted(
    (a, b) => b.original.length - a.original.length,
  );
  return {
    lookup: new Map(sorted.map((pair) => [pair.original, pair.placeholder])),
    pattern: new RegExp(
      sorted.map((pair) => escapeRegex(pair.original)).join("|"),
      "gu",
    ),
  };
};

const restoredLinkTexts = new WeakMap<Text, readonly ElementContent[]>();
const treeRestorations = new WeakMap<Root, readonly ChatAnonRestoration[]>();

/**
 * Link text with its restored values marked, or undefined where it holds
 * none. A link holds no pill, so the marking is kept beside the text node
 * instead of replacing it.
 */
export const restoredLinkText = (
  text: Text,
): readonly ElementContent[] | undefined => restoredLinkTexts.get(text);

/** The values `rehypeAnonSpans` was given to mark in `tree`. */
export const restorationsIn = (tree: Root): readonly ChatAnonRestoration[] =>
  treeRestorations.get(tree) ?? [];

const lettersAndDigits = (value: string): string =>
  normalizeUnicode(value, "NFKC").replaceAll(/[^\p{L}\p{N}]+/gu, "");
const withoutSpace = (value: string): string => value.replaceAll(/\s+/gu, "");

/**
 * What Markdown may take out of a value or break it at: a line (a paragraph,
 * a list item and its number), a table cell, a tag, a link, an escape, an
 * entity. Such a value can stand in the answer in pieces, each in a block of
 * its own.
 */
const BREAKS_IN_MARKDOWN =
  /[\r\n\v\f\u0085\u2028\u2029|<\]\\$]|&#?\w+;|^\s*\p{Nd}+[.)]\s/u;
const INTRAWORD_MARKUP = /[*_~`]+/gu;

/** The letters and digits that give a withheld value away in `text`. */
const tellingPartsOf = (value: string): readonly string[] => {
  const whole = lettersAndDigits(value);
  if (!BREAKS_IN_MARKDOWN.test(value)) {
    return [whole];
  }
  // No piece says it is one, so every word of the value counts.
  return [value, value.replaceAll(INTRAWORD_MARKUP, "")].flatMap((written) =>
    normalizeUnicode(written, "NFKC")
      .split(/[^\p{L}\p{M}\p{N}]+/u)
      .map(lettersAndDigits)
      .filter((part) => part !== ""),
  );
};

/**
 * Whether `text` still carries a value the chat withheld from its model, or
 * may carry a piece of one.
 *
 * Text meant for a model is built from placeholders, so this finds what the
 * marking missed: a value broken over markup or over blocks, or spaced
 * differently. It reads letters and digits only and errs towards finding one.
 */
export const carriesRestoredValue = (
  text: string,
  pairs: readonly ChatAnonRestoration[],
): boolean => {
  if (pairs.length === 0) {
    return false;
  }
  const prose = text.split(
    new RegExp(
      pairs.map(({ placeholder }) => escapeRegex(placeholder)).join("|"),
      "u",
    ),
  );
  const read = prose.map(lettersAndDigits);
  return pairs.some(({ original }) => {
    if (lettersAndDigits(original) === "") {
      const mark = withoutSpace(original);
      return (
        mark !== "" && prose.some((part) => withoutSpace(part).includes(mark))
      );
    }
    return tellingPartsOf(original).some((part) =>
      read.some((stretch) => stretch.includes(part)),
    );
  });
};

/**
 * Pass `pairs` as the unified options (i.e. use the
 * `[rehypeAnonSpans, pairs]` form) so Streamdown's processor cache
 * keys on `JSON.stringify(pairs)` and two MessageResponse
 * instances with different pair sets get their own processor.
 *
 * `function` declaration with a stable name is required: the
 * cache key uses `plugin.name`, so an anonymous arrow factory
 * collides across all callers.
 */
export function rehypeAnonSpans(
  this: unknown,
  pairs: readonly ChatAnonRestoration[],
) {
  if (pairs.length === 0) {
    return (tree: Root) => tree;
  }

  const { lookup, pattern } = restoredValues(pairs);

  const splitTextNode = (text: Text): ElementContent[] => {
    const value = text.value;
    const result: ElementContent[] = [];
    let lastEnd = 0;
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(value)) !== null) {
      if (match.index > lastEnd) {
        result.push({ type: "text", value: value.slice(lastEnd, match.index) });
      }
      const original = match[0];
      const placeholder = lookup.get(original);
      if (placeholder !== undefined) {
        result.push({
          type: "element",
          tagName: "stll-anon",
          properties: { ph: placeholder },
          children: [{ type: "text", value: original }],
        });
      } else {
        result.push({ type: "text", value: original });
      }
      lastEnd = match.index + original.length;
    }
    if (result.length === 0) {
      return [text];
    }
    if (lastEnd < value.length) {
      result.push({ type: "text", value: value.slice(lastEnd) });
    }
    return result;
  };

  const markLinkText = (parent: Element) => {
    for (const child of parent.children) {
      if (isText(child)) {
        const restored = splitTextNode(child);
        if (restored.some(isElement)) {
          restoredLinkTexts.set(child, restored);
        }
      } else if (isElement(child)) {
        markLinkText(child);
      }
    }
  };

  const walkChild = (child: Element) => {
    if (child.tagName === "a") {
      markLinkText(child);
    } else if (!SKIP_PARENT_TAGS.has(child.tagName)) {
      walkElement(child);
    }
  };

  const walkElement = (parent: Element) => {
    const next: ElementContent[] = [];
    for (const child of parent.children) {
      if (isText(child)) {
        for (const replacement of splitTextNode(child)) {
          next.push(replacement);
        }
        continue;
      }
      if (isElement(child)) {
        walkChild(child);
        next.push(child);
        continue;
      }
      // Comment / Doctype etc. — pass through unchanged.
      next.push(child);
    }
    parent.children = next;
  };

  const walkRoot = (root: Root) => {
    const next: RootContent[] = [];
    for (const child of root.children) {
      if (isText(child)) {
        for (const replacement of splitTextNode(child)) {
          next.push(replacement);
        }
        continue;
      }
      if (isElement(child)) {
        walkChild(child);
      }
      next.push(child);
    }
    root.children = next;
  };

  return (tree: Root) => {
    walkRoot(tree);
    treeRestorations.set(tree, pairs);
    return tree;
  };
}

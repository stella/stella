import { Result } from "better-result";
import type { Element, Root, RootContent } from "hast";
import { defaultRehypePlugins } from "streamdown";
import type { PluggableList } from "unified";

import { rehypeCodeFirstLine } from "@/components/chat/rehype-code-first-line";
import { rehypeMarkdownSourceOffsets } from "@/components/chat/rehype-markdown-source-offsets";

/**
 * The namespace answer ids live in. It matches the prefix remark-rehype gives
 * footnote ids and the clobber prefix Streamdown's sanitizer gives every id,
 * so the ids Streamdown generates are already inside it.
 */
export const ANSWER_ID_PREFIX = "user-content-";

const DOUBLE_ANSWER_ID_PREFIX = `${ANSWER_ID_PREFIX}${ANSWER_ID_PREFIX}`;

const ID_PROPERTIES: readonly string[] = ["id", "name"];
const ID_REFERENCE_PROPERTIES: readonly string[] = [
  "ariaDescribedBy",
  "ariaLabelledBy",
];

/**
 * The sanitizer prefixes ids remark-rehype already prefixed (footnotes), so a
 * doubled prefix collapses to one before scoping.
 */
const scoped = (value: string): string => {
  if (value.startsWith(DOUBLE_ANSWER_ID_PREFIX)) {
    return value.slice(ANSWER_ID_PREFIX.length);
  }
  return value.startsWith(ANSWER_ID_PREFIX)
    ? value
    : `${ANSWER_ID_PREFIX}${value}`;
};

/** The declared answer id a reference names, written raw or unscoped. */
const declaredTarget = (
  declared: ReadonlySet<string>,
  reference: string,
): string | undefined => {
  if (declared.has(reference)) {
    return reference;
  }
  const target = scoped(reference);
  return declared.has(target) ? target : undefined;
};

const elementsOf = (tree: Root): Element[] => {
  const found: Element[] = [];
  const visit = (nodes: readonly RootContent[]) => {
    for (const node of nodes) {
      if (node.type === "element") {
        found.push(node);
        visit(node.children);
      }
    }
  };
  visit(tree.children);
  return found;
};

/**
 * How much of the answer a tree holds: all of it, or one block of an answer
 * that Streamdown still renders block by block.
 */
export type AnswerTreeExtent = "answer" | "block";

/**
 * Raw HTML in an answer can name elements (`<h2 id="root">`, `<a name="x">`).
 * Unscoped, those names collide with the page's own ids and become
 * `window.<name>` globals. Run after sanitization: every id and name moves into
 * the answer namespace, and the in-page references that pointed at them (a
 * `#fragment` link, an ARIA id reference) move with them, so footnotes and
 * anchors keep resolving. Fragments that name no element in the tree, such as
 * the app's `#folio:` citation links, are left as they are.
 *
 * Streamdown finds the ids of an answer in its text, where an id in a code
 * block, a comment or a removed tag reads like a declared one, and moves the
 * links to it. Only a tree of the whole answer shows that such a target does
 * not exist, so there the link gets the fragment it was written with.
 *
 * A `function` declaration keeps a stable plugin name for Streamdown's
 * processor cache.
 */
export function rehypeScopeAnswerIds(extent: AnswerTreeExtent) {
  return (tree: Root) => {
    const elements = elementsOf(tree);
    const declared = new Set<string>();
    for (const element of elements) {
      for (const property of ID_PROPERTIES) {
        const value = element.properties[property];
        if (typeof value === "string" && value !== "") {
          const id = scoped(value);
          declared.add(id);
          element.properties[property] = id;
        }
      }
    }
    for (const element of elements) {
      const href = element.properties.href;
      if (typeof href === "string" && href.startsWith("#")) {
        const raw = href.slice(1);
        // A malformed escape cannot name a declared answer id, so it stays raw.
        const fragment = Result.try(() => decodeURIComponent(raw)).unwrapOr(
          raw,
        );
        const target = declaredTarget(declared, fragment);
        if (target !== undefined) {
          if (target !== fragment) {
            element.properties.href = `#${encodeURIComponent(target)}`;
          }
        } else if (extent === "answer" && raw.startsWith(ANSWER_ID_PREFIX)) {
          element.properties.href = `#${raw.slice(ANSWER_ID_PREFIX.length)}`;
        }
      }
      for (const property of ID_REFERENCE_PROPERTIES) {
        const value = element.properties[property];
        if (Array.isArray(value)) {
          element.properties[property] = value.map((token) =>
            typeof token === "string"
              ? (declaredTarget(declared, token) ?? token)
              : token,
          );
        }
      }
    }
  };
}

/**
 * The code block step the raw HTML parser needs, Streamdown's raw HTML,
 * sanitize, fragment rewrite and harden chain, then answer id scoping. Every
 * answer renderer starts its rehype plugins with this list. Streamdown moves a
 * `#fragment` link only when an answer element declares that id, looked up
 * across the whole answer while blocks stream in (it substitutes that lookup
 * for its own plugin, so the list keeps it), and leaves the app's `#stella-…=`
 * and `#folio:` links alone. Answer id scoping then moves `name` anchors and
 * ARIA references.
 */
export const answerBaseRehypePlugins = (
  extent: AnswerTreeExtent,
  sourceOffsets = false,
): PluggableList => [
  rehypeCodeFirstLine,
  // Hardening rebuilds nodes without positions. Stamp only sanitized text
  // while source positions still exist, then harden the entire result.
  ...Object.entries(defaultRehypePlugins).flatMap(([name, plugin]) =>
    sourceOffsets && name === "sanitize"
      ? [plugin, rehypeMarkdownSourceOffsets]
      : [plugin],
  ),
  [rehypeScopeAnswerIds, extent],
];

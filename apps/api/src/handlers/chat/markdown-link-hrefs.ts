import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { pushEach } from "@stll/collections";

/**
 * The href of every link the renderer draws in `markdown`, in document order:
 * inline links and reference links that resolve to a definition. Uses the
 * renderer's CommonMark/GFM grammar, so text that only looks like a link (in
 * a code span, or with broken brackets) is not one.
 */
export const markdownLinkHrefs = (markdown: string): string[] => {
  const tree = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  const definitions = new Map<string, string>();
  const nodes = tree.children.toReversed();
  for (let node = nodes.pop(); node !== undefined; node = nodes.pop()) {
    if (node.type === "definition" && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
    if ("children" in node) {
      pushEach(nodes, node.children.toReversed());
    }
  }

  const hrefs: string[] = [];
  pushEach(nodes, tree.children.toReversed());
  for (let node = nodes.pop(); node !== undefined; node = nodes.pop()) {
    let href: string | undefined;
    if (node.type === "link") {
      href = node.url;
    } else if (node.type === "linkReference") {
      href = definitions.get(node.identifier);
    }
    if (href !== undefined) {
      hrefs.push(href);
    }
    if ("children" in node) {
      pushEach(nodes, node.children.toReversed());
    }
  }
  return hrefs;
};

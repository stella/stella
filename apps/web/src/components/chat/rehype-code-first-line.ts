import type { Root, RootContent } from "hast";

const LINE_FEED = "\n";

/**
 * An HTML parser takes the line feed that follows `<pre>` for formatting and
 * drops it, so a Markdown code block that opens with an empty line would lose
 * that line when the raw HTML step parses the tree. This gives the parser a
 * line feed of its own to drop.
 *
 * Run before the raw HTML step: until then the only `pre` elements are the code
 * blocks Markdown made, and a `<pre>` written as HTML is still raw text, so it
 * keeps its HTML meaning.
 *
 * A `function` declaration keeps a stable plugin name for Streamdown's
 * processor cache.
 */
export function rehypeCodeFirstLine() {
  return (tree: Root) => {
    const visit = (nodes: readonly RootContent[]) => {
      for (const node of nodes) {
        if (node.type !== "element") {
          continue;
        }
        if (node.tagName !== "pre") {
          visit(node.children);
          continue;
        }
        const code = node.children.at(0);
        const text = code?.type === "element" ? code.children.at(0) : undefined;
        if (text?.type === "text" && text.value.startsWith(LINE_FEED)) {
          text.value = `${LINE_FEED}${text.value}`;
        }
      }
    };
    visit(tree.children);
  };
}

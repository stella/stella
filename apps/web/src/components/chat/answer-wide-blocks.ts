import type { Element, Root } from "hast";

import { cn } from "@stll/ui/utils";

/**
 * Where an answer's tables, diagrams and code blocks sit: in the reading
 * column with its text, or each framed to grow into the pane beside the
 * column when it is wider than the text.
 */
export type AnswerBlockMeasure = "column" | "wide";

// A table, and a fenced block (code or a Mermaid diagram): the blocks whose
// content has a width of its own instead of wrapping to the column.
const WIDE_BLOCK_TAGS: ReadonlySet<string> = new Set(["table", "pre"]);

const FRAME_PROPERTY = "dataAnswerWideBlock";

/**
 * Frames each wide block at the top of an answer in a box of its own
 * (`data-answer-wide-block`), which `WIDE_ANSWER_BLOCKS_CLASS_NAME` lays out.
 * Only blocks at the top are framed: a table in a list item or a quotation
 * belongs to that text and stays in its measure. A streamed answer parses each
 * block on its own and a settled one parses once; either way the blocks at the
 * top are the root's children.
 *
 * Streamdown renders a fenced block's `pre` as a plain `div` that keeps the
 * element's properties (and carries the block's fade-in) around the code
 * block or diagram, so that `div` is the fence's frame: marking the `pre`
 * keeps the block its frame's only child. A table renders through its own
 * component, so it is wrapped in a frame `div`.
 *
 * A `function` declaration keeps a stable plugin name for Streamdown's
 * processor cache.
 */
export function rehypeWideAnswerBlocks() {
  return (tree: Root) => {
    tree.children = tree.children.map((node) => {
      if (node.type !== "element" || !WIDE_BLOCK_TAGS.has(node.tagName)) {
        return node;
      }
      if (node.tagName === "pre") {
        return {
          ...node,
          properties: { ...node.properties, [FRAME_PROPERTY]: "" },
        } satisfies Element;
      }
      return {
        type: "element",
        tagName: "div",
        properties: { [FRAME_PROPERTY]: "" },
        children: [node],
      } satisfies Element;
    });
  };
}

/**
 * The frames' layout, on the answer's root. A frame is as wide as the text;
 * its block hugs its content between that width and the wide measure the
 * thread sets (`--chat-wide-block-measure`, `chat-reading-column.ts`), and is
 * centred on the text, reaching equally into both margins in either
 * direction. Centring is flex layout rather than a translate, which would
 * land an odd-width block on a half pixel and blur its borders. Where no
 * measure is set, the block stays at the text's width.
 */
export const WIDE_ANSWER_BLOCKS_CLASS_NAME = cn(
  // The frame takes the block's margin: a flex box keeps its child's margins
  // inside, so they would stop collapsing into the gap between blocks.
  // `:where` keeps this below the answer's first- and last-block trim.
  "[&_:where([data-answer-wide-block])]:my-4",
  "[&_[data-answer-wide-block]]:flex [&_[data-answer-wide-block]]:justify-center",
  "[&_[data-answer-wide-block]>*]:my-0 [&_[data-answer-wide-block]>*]:flex-none",
  "[&_[data-answer-wide-block]>*]:w-max [&_[data-answer-wide-block]>*]:min-w-full",
  "[&_[data-answer-wide-block]>*]:max-w-[var(--chat-wide-block-measure,100%)]",
  // A table shown as its chart: the chart scales to any width and would hug
  // its caption instead, so it reads at the text's width.
  "[&_[data-answer-wide-block]>[data-slot=answer-table][data-alternate-view]]:w-full",
  // A code block skips rendering while off screen, and then measures as a
  // placeholder: it would hug that, and widen only once scrolled into view.
  "[&_[data-answer-wide-block]>[data-streamdown=code-block]]:[content-visibility:visible]",
);

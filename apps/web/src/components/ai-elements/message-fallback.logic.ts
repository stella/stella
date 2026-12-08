import { panic } from "better-result";
import { fromMarkdown } from "mdast-util-from-markdown";

import { isReferenceHref } from "@stll/api-contract/chat-reference-href";

import {
  tiptapHtmlText,
  userMessageFallbackText,
} from "@/components/chat/chat-thread-messages.logic";

type MarkdownRoot = ReturnType<typeof fromMarkdown>;
type MarkdownNode = MarkdownRoot | MarkdownRoot["children"][number];

/** A piece of the fallback: plain text, or a link the chip renderer draws. */
export type MessageFallbackSegment =
  | { type: "text"; text: string }
  | { type: "reference"; href: string; label: string; key: string };

/** What the text puts between two blocks, and between two lines of one. */
export type MessageFallbackSeparators = { block: string; line: string };

const LINE_BREAK_SEPARATORS: MessageFallbackSeparators = {
  block: "\n\n",
  line: "\n",
};
const CELL_SEPARATOR = " ";

type Collector = {
  separators: MessageFallbackSeparators;
  segments: MessageFallbackSegment[];
  /** How often each href has been seen, for a key stable across renders. */
  hrefCounts: Map<string, number>;
};

const pushText = ({ segments }: Collector, text: string) => {
  if (text === "") {
    return;
  }
  const last = segments.at(-1);
  if (last?.type === "text") {
    last.text += text;
    return;
  }
  segments.push({ type: "text", text });
};

const collectChildren = (
  collector: Collector,
  children: readonly MarkdownNode[],
  separator: string,
  collectChild = collect,
) => {
  for (const [index, child] of children.entries()) {
    if (index > 0) {
      pushText(collector, separator);
    }
    collectChild(collector, child);
  }
};

/**
 * A block-level child. An HTML block reads like a whole TipTap message, edges
 * trimmed, so the block separator alone spaces it; inline HTML is a single
 * tag whose whitespace (a `<br>`'s line break) is its text.
 */
const collectBlock = (collector: Collector, node: MarkdownNode): void => {
  if (node.type === "html") {
    pushText(collector, userMessageFallbackText(node.value));
    return;
  }
  collect(collector, node);
};

const plainText = (
  children: readonly MarkdownNode[],
  separators: MessageFallbackSeparators,
): string => {
  const collector: Collector = {
    separators,
    segments: [],
    hrefCounts: new Map(),
  };
  collectChildren(collector, children, "");
  return collector.segments
    .map((segment) => (segment.type === "text" ? segment.text : segment.label))
    .join("");
};

const collect = (collector: Collector, node: MarkdownNode): void => {
  switch (node.type) {
    case "root":
    case "blockquote":
    case "footnoteDefinition":
      collectChildren(
        collector,
        node.children,
        collector.separators.block,
        collectBlock,
      );
      return;
    case "list":
    case "listItem":
      collectChildren(
        collector,
        node.children,
        collector.separators.line,
        collectBlock,
      );
      return;
    case "table":
      collectChildren(collector, node.children, collector.separators.line);
      return;
    case "tableRow":
      collectChildren(collector, node.children, CELL_SEPARATOR);
      return;
    case "paragraph":
    case "heading":
    case "emphasis":
    case "strong":
    case "delete":
    case "linkReference":
    case "tableCell":
      collectChildren(collector, node.children, "");
      return;
    case "link": {
      if (!isReferenceHref(node.url)) {
        collectChildren(collector, node.children, "");
        return;
      }
      const seen = collector.hrefCounts.get(node.url) ?? 0;
      collector.hrefCounts.set(node.url, seen + 1);
      collector.segments.push({
        type: "reference",
        href: node.url,
        label: plainText(node.children, collector.separators),
        key: `${node.url}#${seen}`,
      });
      return;
    }
    case "text":
    case "inlineCode":
    case "code":
      pushText(collector, node.value);
      return;
    case "html":
      pushText(collector, tiptapHtmlText(node.value));
      return;
    case "break":
      pushText(collector, collector.separators.line);
      return;
    case "image":
    case "imageReference":
      pushText(collector, node.alt ?? "");
      return;
    case "definition":
    case "footnoteReference":
    case "thematicBreak":
    case "yaml":
      return;
    default:
      node satisfies never;
      return panic(`Unhandled Markdown node: ${String(node)}`);
  }
};

/**
 * What a message shows while the full Markdown renderer loads: the text the
 * renderer will show, read with the CommonMark grammar it builds on, never
 * the source. Links the renderer draws as reference chips stay references
 * here so the chip does not flash in as an href; every other construct gives
 * its text (escapes resolved, destinations and delimiters dropped). GFM is
 * left out: it adds to every cold visit's bundle, and its constructs (tables,
 * strikethrough) never carry a reference. Blocks and lines are set apart by
 * line breaks unless `separators` names other text; a paragraph's own soft
 * line breaks stay as written.
 */
export const messageFallbackSegments = (
  markdown: string,
  separators = LINE_BREAK_SEPARATORS,
): MessageFallbackSegment[] => {
  const collector: Collector = {
    separators,
    segments: [],
    hrefCounts: new Map(),
  };
  collect(collector, fromMarkdown(markdown));
  return collector.segments;
};

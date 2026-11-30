import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { isReferenceHref } from "@stll/api-contract/chat-reference-href";

import { userMessageFallbackText } from "@/components/chat/chat-thread-messages.logic";

type MarkdownRoot = ReturnType<typeof fromMarkdown>;
type MarkdownNode = MarkdownRoot | MarkdownRoot["children"][number];

/** A piece of the fallback: plain text, or a link the chip renderer draws. */
export type MessageFallbackSegment =
  | { type: "text"; text: string }
  | { type: "reference"; href: string; label: string };

const BLOCK_SEPARATOR = "\n\n";
const LINE_SEPARATOR = "\n";

const nodeText = (node: MarkdownNode): string => {
  switch (node.type) {
    case "definition":
    case "footnoteReference":
    case "thematicBreak":
    case "yaml":
      return "";
    case "break":
      return LINE_SEPARATOR;
    case "html":
      return userMessageFallbackText(node.value);
    case "image":
    case "imageReference":
      return node.alt ?? "";
    default:
      break;
  }
  if ("children" in node) {
    return node.children.map(nodeText).join("");
  }
  return "value" in node && typeof node.value === "string" ? node.value : "";
};

const separatorAfter = (node: MarkdownNode): string => {
  switch (node.type) {
    case "list":
    case "listItem":
    case "tableRow":
      return LINE_SEPARATOR;
    case "tableCell":
      return " ";
    default:
      return BLOCK_SEPARATOR;
  }
};

const isPhrasing = (node: MarkdownNode): boolean => {
  switch (node.type) {
    case "break":
    case "delete":
    case "emphasis":
    case "footnoteReference":
    case "html":
    case "image":
    case "imageReference":
    case "inlineCode":
    case "link":
    case "linkReference":
    case "strong":
    case "text":
      return true;
    default:
      return false;
  }
};

const pushText = (segments: MessageFallbackSegment[], text: string) => {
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

const collectSegments = (
  node: MarkdownNode,
  segments: MessageFallbackSegment[],
): void => {
  if (node.type === "link" && isReferenceHref(node.url)) {
    segments.push({
      type: "reference",
      href: node.url,
      label: node.children.map(nodeText).join(""),
    });
    return;
  }
  if (!("children" in node) || node.type === "link") {
    pushText(segments, nodeText(node));
    return;
  }
  const children: readonly MarkdownNode[] = node.children;
  for (const [index, child] of children.entries()) {
    const next = children.at(index + 1);
    collectSegments(child, segments);
    if (next !== undefined && !isPhrasing(child) && !isPhrasing(next)) {
      pushText(segments, separatorAfter(child));
    }
  }
};

/**
 * What a message shows while the full Markdown renderer loads: the text the
 * renderer will show, read with the same CommonMark/GFM grammar, never the
 * source. Links the renderer draws as reference chips stay references here
 * so the chip does not flash in as an href; every other construct gives its
 * text (escapes resolved, destinations and delimiters dropped).
 */
export const messageFallbackSegments = (
  markdown: string,
): MessageFallbackSegment[] => {
  const segments: MessageFallbackSegment[] = [];
  collectSegments(
    fromMarkdown(markdown, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    }),
    segments,
  );
  return segments;
};

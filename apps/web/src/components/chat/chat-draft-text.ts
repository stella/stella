import type { JSONContent } from "@tiptap/core";
import * as v from "valibot";

import { normalizeOptionalArray } from "@/lib/arrays";

/** `text` as a composer paragraph's content: its line breaks stay breaks. */
export const chatDraftTextContent = (text: string): JSONContent[] =>
  text
    .split(/\r\n?|\n/u)
    .flatMap((line, index): JSONContent[] => [
      ...(index === 0 ? [] : [{ type: "hardBreak" }]),
      ...(line === "" ? [] : [{ type: "text", text: line }]),
    ]);

const pastedTextNodeAttrsSchema = v.object({
  text: v.string(),
});

const pastedTextAttachmentsDocAttrsSchema = v.object({
  pastedTextAttachments: v.array(v.object({ text: v.string() })),
});

const inlineTextOfDraftNode = (node: JSONContent): string => {
  if (node.type === "text") {
    return node.text ?? "";
  }
  if (node.type === "hardBreak") {
    return "\n";
  }
  if (node.type === "mention") {
    return "";
  }
  if (node.type === "pastedText") {
    const parsed = v.safeParse(pastedTextNodeAttrsSchema, node.attrs);
    return parsed.success ? parsed.output.text : "";
  }
  return normalizeOptionalArray(node.content)
    .map(inlineTextOfDraftNode)
    .join("");
};

const pastedTextAttachmentsOfDoc = (doc: JSONContent): string[] => {
  const parsed = v.safeParse(pastedTextAttachmentsDocAttrsSchema, doc.attrs);
  if (!parsed.success) {
    return [];
  }
  return parsed.output.pastedTextAttachments
    .map(({ text }) => text)
    .filter((text) => text.trim().length > 0);
};

/**
 * Plain text the user typed or pasted into a composer draft (`JSONContent`),
 * omitting mention chips so revoked-share references are not carried over.
 */
export const chatDraftDocPlainText = (doc: JSONContent): string => {
  const blocks = normalizeOptionalArray(doc.content);
  const body =
    blocks.length === 0
      ? inlineTextOfDraftNode(doc).trim()
      : blocks.map(inlineTextOfDraftNode).join("\n").trim();
  const pasted = pastedTextAttachmentsOfDoc(doc);
  if (pasted.length === 0) {
    return body;
  }
  return [body, ...pasted]
    .filter((part) => part.length > 0)
    .join("\n")
    .trim();
};

/** Marks whose text reads the same without them. */
const PLAIN_MARKS: ReadonlySet<string> = new Set([
  "B",
  "CODE",
  "EM",
  "I",
  "S",
  "STRONG",
  "U",
]);

const plainTextOfNode = (node: Node): string | null => {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? "";
  }
  if (!(node instanceof Element)) {
    return null;
  }
  if (node.tagName === "BR") {
    return "\n";
  }
  return PLAIN_MARKS.has(node.tagName) ? plainTextOfNodes(node) : null;
};

const plainTextOfNodes = (parent: Node): string | null => {
  let text = "";
  for (const child of parent.childNodes) {
    const childText = plainTextOfNode(child);
    if (childText === null) {
      return null;
    }
    text += childText;
  }
  return text;
};

/**
 * The words of a composer message, or `null` when it holds more than words (a
 * mention, a skill, a list): that part would be lost in plain text.
 */
export const plainTextOfChatHtml = (html: string): string | null => {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  const paragraphs: string[] = [];
  for (const node of body.childNodes) {
    const text =
      node instanceof Element && node.tagName === "P"
        ? plainTextOfNodes(node)
        : plainTextOfNode(node);
    if (text === null) {
      return null;
    }
    paragraphs.push(text);
  }
  const words = paragraphs.join("\n").trim();
  return words === "" ? null : words;
};

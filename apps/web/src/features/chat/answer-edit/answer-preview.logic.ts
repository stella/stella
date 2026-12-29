import type { ElementContent, Root } from "hast";
import { detectTextDirection } from "streamdown/core";

import { diffWords } from "@stll/ui/review-word-diff";

import type { AnswerEditAnchor, AnswerEditProposal } from "./answer-edit-api";
import { descendants, parseMarkdown } from "./markdown-format.logic";

const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

// Only cut at top-level prose. Keep list markers, code fences and any
// inline marks that cross a sentence boundary paired with their contents.
const contextRange = (source: string, start: number, end: number) => {
  const { children } = parseMarkdown(source);
  const blocks = children.filter(
    ({ position }) =>
      (position?.end.offset ?? 0) > start &&
      (position?.start.offset ?? 0) < end,
  );
  const first = blocks.at(0);
  let left = first?.position?.start.offset ?? 0;
  let right = blocks.at(-1)?.position?.end.offset ?? source.length;
  if (
    !first ||
    start < left ||
    end > right ||
    children.some(
      (node) =>
        node.type === "definition" || node.type === "footnoteDefinition",
    )
  ) {
    return { left: 0, right: source.length };
  }
  if (blocks.length === 1 && first.type === "paragraph") {
    const safe = (at: number) =>
      first.children.some(
        ({ position, type }) =>
          position?.start.offset === at ||
          (type === "text" &&
            (position?.start.offset ?? 0) < at &&
            (position?.end.offset ?? 0) >= at),
      );
    const base = left;
    // Hide closing emphasis marks from the sentence breaker without
    // moving any of the offsets in the original Markdown.
    const prose = source
      .slice(left, right)
      .replace(/([.!?؟。！？])([*_]+)(?=\s)/gu, (match: string) =>
        match.slice(0, 1).padEnd(match.length),
      );
    for (const { index } of sentences.segment(prose)) {
      const at = base + index;
      if (!safe(at)) {
        continue;
      }
      if (at <= start) {
        left = at;
      }
      if (at >= end) {
        right = at;
        break;
      }
    }
  }
  return { left, right };
};

// The revision addresses the concatenation of text parts. Expand only
// the visible excerpt. The original anchor and the proposal stay intact.
export const answerPreviewContext = (
  anchor: AnswerEditAnchor,
  proposal: AnswerEditProposal,
) => {
  const { replacement } = proposal;
  const fallback = { original: anchor.selectedSource, replacement };
  let offset = anchor.start;
  for (const part of proposal.content.data) {
    if (
      typeof part !== "object" ||
      part === null ||
      !("type" in part) ||
      part.type !== "text" ||
      !("content" in part) ||
      typeof part.content !== "string"
    ) {
      continue;
    }
    const next = part.content;
    if (offset >= next.length) {
      offset -= next.length;
      continue;
    }
    if (!next.startsWith(replacement, offset)) {
      return fallback;
    }
    const previous =
      next.slice(0, offset) +
      anchor.selectedSource +
      next.slice(offset + replacement.length);
    // A proposal can cover a whole answer even when only one word changed.
    let start = offset;
    let oldEnd = offset + anchor.selectedSource.length;
    let newEnd = offset + replacement.length;
    while (
      start < oldEnd &&
      start < newEnd &&
      previous[start] === next[start]
    ) {
      start += 1;
    }
    while (
      oldEnd > start &&
      newEnd > start &&
      previous[oldEnd - 1] === next[newEnd - 1]
    ) {
      oldEnd -= 1;
      newEnd -= 1;
    }
    const oldRange = contextRange(previous, start, oldEnd);
    const newRange = contextRange(next, start, newEnd);
    const left = Math.min(oldRange.left, newRange.left);
    const trim = Math.min(
      previous.length - oldRange.right,
      next.length - newRange.right,
    );
    return {
      original: previous.slice(left, previous.length - trim),
      replacement: next.slice(left, next.length - trim),
    };
  }
  return fallback;
};

const describe = (source: string) => {
  const nodes = descendants(parseMarkdown(source));
  const values = nodes.filter(
    (n) => n.type === "text" || n.type === "inlineCode",
  );
  return {
    values,
    text: nodes
      .map((n) => {
        if (n.type === "text" || n.type === "inlineCode") {
          return n.value;
        }
        return n.type === "paragraph" ||
          n.type === "heading" ||
          n.type === "listItem"
          ? "\n"
          : "";
      })
      .join(""),
    links: nodes.flatMap((n) => (n.type === "link" ? [n.url] : [])),
    linkSpans: nodes.flatMap((n) => (n.type === "link" ? [n.position] : [])),
    simple: nodes.every(
      (n) =>
        n.type === "root" ||
        n.type === "paragraph" ||
        n.type === "text" ||
        n.type === "list" ||
        n.type === "listItem" ||
        n.type === "heading" ||
        n.type === "strong" ||
        n.type === "emphasis" ||
        n.type === "link" ||
        n.type === "inlineCode",
    ),
    marks: nodes.flatMap((n) =>
      n.type === "strong" || n.type === "emphasis" ? [n.type] : [],
    ),
  };
};

const tracked = (tagName: string, value: string): ElementContent => ({
  type: "element",
  tagName,
  properties: {},
  children: [{ type: "text", value }],
});

const changes = (before: string, after: string) => {
  const nodes: ElementContent[] = [];
  let removed = "";
  let added = "";
  const flush = () => {
    if (removed) {
      nodes.push(tracked("del", removed));
    }
    if (removed && added) {
      nodes.push({ type: "text", value: " " });
    }
    if (added) {
      nodes.push(tracked("ins", added));
    }
    removed = "";
    added = "";
  };
  for (const { type, token } of diffWords(before, after)) {
    if (type === "delete") {
      removed += token;
    } else if (type === "insert") {
      added += token;
    } else {
      flush();
      nodes.push({ type: "text", value: token });
    }
  }
  flush();
  return nodes;
};

// For one edited text node, insert the review marks after Markdown has
// been parsed and sanitised. The old wording is always a plain text node.
const inlineReview = (before: string, after: string) => () => (tree: Root) => {
  const visit = (
    node: Root | Extract<ElementContent, { type: "element" }>,
  ): boolean => {
    for (const [index, child] of node.children.entries()) {
      if (child.type === "element" && visit(child)) {
        return true;
      }
      if (child.type === "text" && child.value === after) {
        node.children = [
          ...node.children.slice(0, index),
          ...changes(before, after),
          ...node.children.slice(index + 1),
        ];
        return true;
      }
    }
    return false;
  };
  if (!visit(tree)) {
    // When the renderer splits a leaf, keep the old wording visible above
    // the rendered replacement. Never inject old Markdown as HTML.
    tree.children.unshift(tracked("del", before));
  }
};

export const answerPreview = (original: string, replacement: string) => {
  const before = describe(original);
  const after = describe(replacement);
  if (!before.simple || !after.simple) {
    return { kind: "blocks" as const };
  }
  if (before.text && before.text === after.text) {
    return {
      kind: "format" as const,
      before: {
        marks: before.marks,
        links: before.links.filter((url, i) => url !== after.links.at(i)),
      },
      after: {
        marks: after.marks,
        links: after.links.filter((url, i) => url !== before.links.at(i)),
      },
    };
  }
  for (const [index, node] of after.values.entries()) {
    const old = before.values.at(index);
    if (!old || node.type !== old.type || node.value === old.value) {
      continue;
    }
    const start = node.position?.start.offset;
    const previous = old.position?.start.offset;
    // A citation owns its whole label. Mark both rendered links rather than
    // passing a mixed label to its reference or hostname resolver.
    if (
      start !== undefined &&
      !after.linkSpans.some(
        (span) =>
          (span?.start.offset ?? 0) <= start && (span?.end.offset ?? 0) > start,
      ) &&
      previous === start &&
      detectTextDirection(old.value) === detectTextDirection(node.value) &&
      after.values.filter((n) => n.value === node.value).length === 1 &&
      original.slice(0, start) === replacement.slice(0, start) &&
      original.slice(old.position?.end.offset) ===
        replacement.slice(node.position?.end.offset)
    ) {
      return {
        kind: "inline" as const,
        plugin: inlineReview(old.value, node.value),
      };
    }
  }
  return { kind: "blocks" as const };
};

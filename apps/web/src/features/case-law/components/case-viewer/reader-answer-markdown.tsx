import type { ReactNode } from "react";

import type { Element, ElementContent, Root } from "hast";

import type {
  ReaderAnswerCitation,
  ReaderAnswerMessage,
} from "@stll/api-contract/reader-answers";
import { detectChatLinks } from "@stll/chat/link-detection";

import { MessageResponse } from "@/components/ai-elements/message";
import { messageFallbackSegments } from "@/components/ai-elements/message-fallback.logic";
import type { MessageFallbackSeparators } from "@/components/ai-elements/message-fallback.logic";
import type { MessageResponseProps } from "@/components/ai-elements/message-response";
import {
  CITATION_LEAD_IN_PROPERTY,
  CITATION_SITE_PROPERTY,
} from "@/components/chat/rehype-citation-lead-in";
import { LEAD_IN_MAX_LENGTH } from "@/components/references/citation-lead-in.logic";
import { inlineDecisionCitationPresentation } from "@/components/references/decision-citation-chip.logic";

const citationMarker = ({ decisionId, paragraphId }: ReaderAnswerCitation) =>
  `[[${decisionId}#${paragraphId}]]`;

const SKIP_TAGS: readonly string[] = [
  "code",
  "pre",
  "a",
  "button",
  "script",
  "style",
];

/**
 * The prose a marker follows, which the citation draws in its place: when it
 * ends with the case ("NSS 1 Afs 106/2012 [[…]]"), that number becomes the
 * link instead of being followed by a second one (`citingTextEndsWithCase`).
 * Only the tail of the run is taken, from a word boundary and after anything
 * the chat's link pass makes a link (`detectChatLinks`, its own detector), so
 * that text stays in the tree where the pass reads it.
 */
const citingTextSplit = (before: string) => {
  const window = Math.max(0, before.length - LEAD_IN_MAX_LENGTH);
  const boundary = window === 0 ? 0 : before.slice(window).search(/\s/u);
  let start = boundary === -1 ? before.length : window + boundary;
  for (const link of detectChatLinks(before)) {
    start = Math.max(start, link.end);
  }
  return { prose: before.slice(0, start), citingText: before.slice(start) };
};

/**
 * Whether a marker's citing text ends with the cited case's number, so the
 * number itself is the citation. Only closing punctuation may stand between
 * them: a number named earlier in the run ("as held in 1 Afs 106/2012. The
 * court later narrowed this [[…]]") stays prose and the link stays at the
 * marker, since a pinpoint or a later clause cannot be told apart from the
 * next sentence without reading the language.
 */
export const citingTextEndsWithCase = (
  citingText: string,
  caseNumber: string,
): boolean => {
  const presentation = inlineDecisionCitationPresentation(
    citingText,
    caseNumber,
  );
  return (
    presentation.kind === "chip-replaces-text" &&
    /^[\s,;:.)]*$/u.test(presentation.after)
  );
};

// The site property carries the words the citation draws, which
// `rehypeCitationLeadIn` reads as part of the sentence. The punctuation that
// closes on the citation is the site's own text, still in the sentence for
// the lead-in pass, and drawn bound to the chip (`CitationClosing`).
const citationElement = (
  index: number,
  citingText = "",
  closing = "",
): Element => ({
  type: "element",
  tagName: "span",
  properties: {
    dataReaderCitation: index,
    [CITATION_SITE_PROPERTY]: citingText,
  },
  children: closing === "" ? [] : [{ type: "text", value: closing }],
});

/**
 * Punctuation that closes on what comes before it: a full stop, a comma, a
 * closing bracket or quote. A chip is an atomic box, after which a browser
 * may break the line even before a full stop, so the chip takes it along.
 * Initial quotes count too: Czech and German close a quote with the mark that
 * opens one in English ("„viz [5]“."), as `CLOSES_WITH_PUNCTUATION` reads it.
 */
const LEADING_CLOSING_PUNCTUATION = /^(?:[\p{Pe}\p{Pf}\p{Pi}"']|[.,;:!?…])+/u;

/** The prose around one citation, as the answer wrote it. */
export type ReaderAnswerCitationProse = {
  /** Words before `citingText` in the same sentence (`rehypeCitationLeadIn`). */
  leadIn: string;
  /** The words right before the marker, which the citation draws. */
  citingText: string;
};

const NO_CITATION_PROSE: ReaderAnswerCitationProse = {
  leadIn: "",
  citingText: "",
};

const propertyText = (value: unknown): string =>
  typeof value === "string" ? value : "";

/** Runs after the shared chat sanitizer, against only the server-verified citations. */
const rehypeReaderAnswerCitations =
  (citations: readonly ReaderAnswerCitation[]) => (tree: Root) => {
    const used = new Set<number>();
    const byMarker = new Map(
      citations.map((citation, index) => [citationMarker(citation), index]),
    );
    const replaceText = (value: string): ElementContent[] => {
      const result: ElementContent[] = [];
      let cursor = 0;
      for (const match of value.matchAll(/\[\[[^[\]\n]+\]\]/gu)) {
        const index = byMarker.get(match[0]);
        if (index === undefined) {
          continue;
        }
        const { prose, citingText } = citingTextSplit(
          value.slice(cursor, match.index),
        );
        if (prose !== "") {
          result.push({ type: "text", value: prose });
        }
        const end = match.index + match[0].length;
        const closing =
          LEADING_CLOSING_PUNCTUATION.exec(value.slice(end))?.[0] ?? "";
        result.push(citationElement(index, citingText, closing));
        used.add(index);
        cursor = end + closing.length;
      }
      if (cursor < value.length) {
        result.push({ type: "text", value: value.slice(cursor) });
      }
      return result;
    };
    const walk = (element: Element): void => {
      if (SKIP_TAGS.includes(element.tagName)) {
        return;
      }
      element.children = element.children.flatMap((child) => {
        if (child.type === "text") {
          return replaceText(child.value);
        }
        if (child.type === "element") {
          walk(child);
        }
        return [child];
      });
    };
    for (const child of tree.children) {
      if (child.type === "element") {
        walk(child);
      }
    }
    const remaining = citations.flatMap((_, index) =>
      used.has(index) ? [] : [citationElement(index)],
    );
    if (remaining.length > 0) {
      tree.children.push({
        type: "element",
        tagName: "div",
        properties: {
          className: [
            "flex",
            "flex-wrap",
            "items-center",
            "gap-x-2",
            "gap-y-1",
          ],
        },
        children: remaining,
      });
    }
  };

// Deltas carry internal markers before the terminal payload verifies citations.
// Hide only UUID-shaped reader syntax; ordinary wiki-style text stays literal.
const hidePendingReaderMarkers = (value: string): string =>
  value
    .replaceAll(
      /\[{1,2}[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}#[^\]\n]+\]\]/giu,
      "",
    )
    .replace(/\[{1,2}[\da-f]{8}[\da-f-]*(?:#[^\]\n]*)?\]?$/iu, "");

const rehypePendingReaderCitations = () => (tree: Root) => {
  const walk = (element: Element): void => {
    if (element.tagName !== "a" && SKIP_TAGS.includes(element.tagName)) {
      return;
    }
    for (const [index, child] of element.children.entries()) {
      if (child.type === "text") {
        child.value = hidePendingReaderMarkers(child.value);
      } else if (child.type === "element") {
        // Streamdown repairs an unfinished [[UUID#paragraph into an anchor
        // whose label loses the opening brackets; recognize that repair too.
        const label = child.children
          .flatMap((part) => (part.type === "text" ? [part.value] : []))
          .join("");
        if (
          child.tagName === "a" &&
          /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}#/iu.test(
            label,
          )
        ) {
          child.tagName = "span";
          child.properties = {};
          child.children = [];
          const previous = element.children.at(index - 1);
          if (index > 0 && previous?.type === "text") {
            previous.value = previous.value.replace(/\[$/u, "");
          }
        } else {
          walk(child);
        }
      }
    }
    // Incomplete Markdown may normalize a trailing reader token into a link.
    // Once its internal label is hidden, retain no empty interactive link.
    if (
      element.tagName === "a" &&
      element.children.every(
        (child) => child.type === "text" && child.value === "",
      )
    ) {
      element.tagName = "span";
      element.properties = {};
    }
  };
  for (const child of tree.children) {
    if (child.type === "element") {
      walk(child);
    }
  }
};

const PENDING_READER_MARKDOWN_OPTIONS = {
  rehypePlugins: [rehypePendingReaderCitations],
} satisfies MessageResponseProps;

type ReaderAnswerMarkdownOptions = {
  citations: readonly ReaderAnswerCitation[];
  /**
   * Draws a citation and, before it, the `prose.citingText` it took over;
   * after it, `closing`, the punctuation that closes on it, kept on the
   * chip's line (`CitationClosing`).
   */
  renderCitation: (
    citation: ReaderAnswerCitation,
    prose: ReaderAnswerCitationProse,
    closing: ReactNode,
  ) => ReactNode;
};

/** Shares chat's Markdown and safety pipeline; only reader citation syntax is added. */
export const readerAnswerMarkdownOptions = ({
  citations,
  renderCitation,
}: ReaderAnswerMarkdownOptions) => {
  // Verified citations arrive with the terminal payload. Until then, preserve
  // chat's incremental block parsing with one stable marker-hiding plugin.
  if (citations.length === 0) {
    return PENDING_READER_MARKDOWN_OPTIONS;
  }
  return {
    // Inline and fallback chips share one usage scope in the completed answer.
    mode: "static",
    rehypePlugins: [[rehypeReaderAnswerCitations, citations]],
    components: {
      span: ({ node, children, ...props }) => {
        const index = node?.properties["dataReaderCitation"];
        const citation =
          typeof index === "number" ? citations.at(index) : undefined;
        return citation === undefined ? (
          <span {...props}>{children}</span>
        ) : (
          <>
            {renderCitation(
              citation,
              {
                leadIn: propertyText(
                  node?.properties[CITATION_LEAD_IN_PROPERTY],
                ),
                citingText: propertyText(
                  node?.properties[CITATION_SITE_PROPERTY],
                ),
              },
              children,
            )}
          </>
        );
      },
    },
  } satisfies MessageResponseProps;
};

type ReaderAnswerSource = {
  content: string;
  citations: readonly ReaderAnswerCitation[];
};

// A private-use character no answer contains, standing in for a marker
// until the space before it is dropped with it.
const DROPPED_MARKER = String.fromCodePoint(0xe0_00);

/**
 * `text` without the spaces and tabs it ends with: a marker takes the space
 * before it along wherever the answer drops it or draws a link in its place.
 */
export const withoutTrailingBlanks = (text: string) => {
  let end = text.length;
  while (end > 0 && (text[end - 1] === " " || text[end - 1] === "\t")) {
    end -= 1;
  }
  return text.slice(0, end);
};

/** The answer's Markdown without its citation markers, verified or not. */
const readerAnswerFallbackSource = ({
  content,
  citations,
}: ReaderAnswerSource): string => {
  let fallback = content;
  for (const citation of citations) {
    fallback = fallback.replaceAll(
      citationMarker(citation),
      () => DROPPED_MARKER,
    );
  }
  // A dropped marker takes the space before it along, so "uvedl [[…]], že"
  // reads "uvedl, že"; every other space stays as the answer wrote it.
  const parts = hidePendingReaderMarkers(fallback).split(DROPPED_MARKER);
  return parts
    .map((part, index) =>
      index < parts.length - 1 ? withoutTrailingBlanks(part) : part,
    )
    .join("");
};

// Unicode's paragraph and line separators mark where the answer's blocks and
// lines end, apart from the soft line breaks inside a paragraph.
const PREVIEW_BLOCK_END = String.fromCodePoint(0x20_29);
const PREVIEW_LINE_END = String.fromCodePoint(0x20_28);
const PREVIEW_SEPARATORS: MessageFallbackSeparators = {
  block: PREVIEW_BLOCK_END,
  line: PREVIEW_LINE_END,
};

/**
 * Text that closes with punctuation or an ellipsis, before any closing quote
 * or bracket. Initial quotes count as closers too: Czech and German close a
 * quote with the mark that opens one in English ("„Nelze.“").
 */
const CLOSES_WITH_PUNCTUATION =
  /[\p{Terminal_Punctuation}…][\p{Pe}\p{Pf}\p{Pi}"']*$/u;

/**
 * The answer's words as one line of plain text, for a preview of it: what
 * the renderer shows, read with the same grammar, so no Markdown delimiter
 * ("**") and no citation marker reaches the line. A block or line that ends
 * without punctuation (a heading, a list item) is set off from the next by a
 * middle dot, so it does not run into the sentence after it.
 */
export const readerAnswerPreviewText = (
  message: ReaderAnswerSource,
): string => {
  const parts = messageFallbackSegments(
    readerAnswerFallbackSource(message),
    PREVIEW_SEPARATORS,
  )
    .map((segment) => (segment.type === "text" ? segment.text : segment.label))
    .join("")
    .split(PREVIEW_BLOCK_END)
    .flatMap((block) => block.split(PREVIEW_LINE_END))
    .map((part) => part.replaceAll(/\s+/gu, " ").trim())
    .filter((part) => part !== "");
  let line = "";
  for (const part of parts) {
    if (line === "") {
      line = part;
    } else if (CLOSES_WITH_PUNCTUATION.test(line)) {
      line = `${line} ${part}`;
    } else {
      line = `${line} · ${part}`;
    }
  }
  return line;
};

/**
 * What copying an answer gives: the words the card shows, block by block,
 * read with the same grammar as the preview. The markers stay in the
 * Markdown while it is read, as the card's parser sees them, so emphasis
 * beside a marker reads as it does on the card. Each verified citation then
 * replaces its citing words (`prose.citingText`, split as the card splits
 * them) with what `citationText` gives; a marker not yet verified draws
 * nothing and takes the space before it along. Other bracketed text stays.
 */
export const readerAnswerCopyText = (
  { content, citations }: ReaderAnswerSource,
  citationText: (
    citation: ReaderAnswerCitation,
    prose: ReaderAnswerCitationProse,
  ) => string,
): string => {
  const byMarker = new Map(
    citations.map((citation) => [citationMarker(citation), citation]),
  );
  const text = messageFallbackSegments(content)
    .map((segment) => (segment.type === "text" ? segment.text : segment.label))
    .join("");
  let copied = "";
  // The same text with each citation's own words in place of what it drew:
  // the words the card's lead-in pass reads (`rehypeCitationLeadIn`).
  let words = "";
  let cursor = 0;
  // Where the text the last citation drew ends: a citation's own words are
  // read from there, or from its line's start, as the card reads its text
  // node (emphasis on the line splits the card's node, never the words).
  let cited = 0;
  for (const match of text.matchAll(/\[\[[^[\]\n]+\]\]/gu)) {
    const before = text.slice(cursor, match.index);
    const written = `${copied}${before}`;
    const citation = byMarker.get(match[0]);
    if (citation !== undefined) {
      const start = Math.max(cited, written.lastIndexOf("\n") + 1);
      const { prose, citingText } = citingTextSplit(written.slice(start));
      // Since the last citation both texts hold the same characters, so the
      // citing text ends the line's words too; the lead-in is what precedes
      // it, an earlier citation's words included.
      words = `${words}${before}`;
      const line = words.slice(words.lastIndexOf("\n") + 1);
      const leadIn = line
        .slice(0, line.length - citingText.length)
        .slice(-LEAD_IN_MAX_LENGTH);
      copied = `${written.slice(0, start)}${prose}${citationText(citation, {
        leadIn,
        citingText,
      })}`;
      cited = copied.length;
    } else if (hidePendingReaderMarkers(match[0]) === "") {
      copied = `${copied}${withoutTrailingBlanks(before)}`;
      words = `${words}${withoutTrailingBlanks(before)}`;
    } else {
      copied = `${written}${match[0]}`;
      words = `${words}${before}${match[0]}`;
    }
    cursor = match.index + match[0].length;
  }
  return hidePendingReaderMarkers(`${copied}${text.slice(cursor)}`).trim();
};

type ReaderAnswerMarkdownProps = ReaderAnswerMarkdownOptions & {
  content: string;
  status: ReaderAnswerMessage["status"];
};

export const ReaderAnswerMarkdown = ({
  content,
  status,
  citations,
  renderCitation,
}: ReaderAnswerMarkdownProps) => {
  const options = readerAnswerMarkdownOptions({
    citations: citations.filter((citation) =>
      content.includes(citationMarker(citation)),
    ),
    renderCitation,
  });
  const fallback = readerAnswerFallbackSource({ content, citations });
  return (
    <>
      <MessageResponse
        {...options}
        className="h-auto min-w-0 wrap-break-word"
        isAnimating={status === "streaming"}
        fallbackSource={fallback}
      >
        {content}
      </MessageResponse>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {citations
          .filter((citation) => !content.includes(citationMarker(citation)))
          .map((citation) => (
            <span key={citationMarker(citation)}>
              {renderCitation(citation, NO_CITATION_PROSE, null)}
            </span>
          ))}
      </div>
    </>
  );
};

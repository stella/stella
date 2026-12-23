import { panic, Result, TaggedError } from "better-result";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import * as v from "valibot";

import { LIBRARY_MARKDOWN_MAX_NESTING } from "@stll/api-contract/library-markdown";
import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sanitizeUrl } from "@stll/case-law-parsers/sanitize-url";
import { visibleHtmlText } from "@stll/case-law-parsers/visible-html-text";
import { pushEach } from "@stll/collections";
import {
  type Block,
  blockSchema,
  type Inline,
  plainTextOf,
  type TableCell,
  tableCellPieceId,
} from "@stll/legal-ast/document-ast";
import { normalizeInlineLine } from "@stll/legal-ast/inline-line";
import { decodeDeclared } from "@stll/mojibake/declared-charset";

import { arrayOrEmpty } from "@/api/lib/array";

import {
  bookDescriptionSchema,
  type BookReference,
  openFrontMatter,
} from "./book-front-matter";
import { loadEpubHtml } from "./epub-navigation";
import { parseLawAddress } from "./law-address";
import { OPENING_TEXT_MAX_CHARS } from "./opening-text-length";

/**
 * A book in Markdown: its text as blocks, its notes, and every link to the law
 * its author stated, with the place in the text the link covers. Runs in the
 * extraction worker, whose timeout and memory bound hostile input.
 */

export class MarkdownBookError extends TaggedError("MarkdownBookError")<{
  message: string;
  cause?: unknown;
}> {}

/** What the author wrote as the target of a link to the law. */
const statedTargetSchema = v.variant("type", [
  v.strictObject({ type: v.literal("address"), address: v.string() }),
  v.strictObject({
    type: v.literal("reference"),
    key: v.string(),
    /** The listed source's address, or null where the list gives none. */
    address: v.nullable(v.string()),
    locator: v.nullable(v.string()),
  }),
  v.strictObject({ type: v.literal("unlisted_reference"), key: v.string() }),
]);

const textSpanSchema = v.strictObject({
  /** The block the text stands in; a table's cells are its pieces. */
  blockId: v.string(),
  blockAnchorId: v.string(),
  startOffset: v.number(),
  endOffset: v.number(),
});
export type MarkdownTextSpan = v.InferOutput<typeof textSpanSchema>;

const statedLinkSchema = v.strictObject({
  ...textSpanSchema.entries,
  /** The line of the source file. */
  line: v.number(),
  text: v.string(),
  target: statedTargetSchema,
});
export type StatedLink = v.InferOutput<typeof statedLinkSchema>;

export const markdownBookSchema = v.strictObject({
  description: bookDescriptionSchema,
  /**
   * The first words of the source text, without the front matter and without
   * text set as code, whose citations are examples.
   */
  openingText: v.string(),
  blocks: v.array(blockSchema),
  notes: v.array(
    v.strictObject({
      noteId: v.string(),
      label: v.string(),
      blocks: v.array(blockSchema),
      /** The notes this note's own text refers to. */
      noteIds: v.array(v.string()),
    }),
  ),
  /** For each block that refers to notes, which ones. */
  noteIdsByBlock: v.array(v.tuple([v.string(), v.array(v.string())])),
  links: v.array(statedLinkSchema),
  /** Text set as code, where a printed citation is an example and no link. */
  codeSpans: v.array(textSpanSchema),
  /** Notes that nothing in the text refers to. */
  unusedNotes: v.number(),
});
export type MarkdownBook = v.InferOutput<typeof markdownBookSchema>;

/**
 * The parser's time grows faster than the text it is given at once, so a book
 * is read in pieces of about this size.
 */
const PIECE_LENGTH = 16 * 1024;

type Piece = {
  text: string;
  /** Lines of the file before the piece. */
  linesBefore: number;
};

const FENCE = /^ {0,3}(?<mark>`{3,}|~{3,})/u;
/** HTML that may run over blank lines, with what ends it. */
const RUNNING_HTML = [
  [/^ {0,3}<!--/u, /-->/u],
  [/^ {0,3}<\?/u, /\?>/u],
  [/^ {0,3}<!\[CDATA\[/u, /\]\]>/u],
  [
    /^ {0,3}<(?:script|pre|style|textarea)(?:[\s>]|$)/iu,
    /<\/(?:script|pre|style|textarea)>/iu,
  ],
] as const;

/** Follows the constructs in which a blank line does not end a block. */
const createRunningConstruct = () => {
  let fence: string | null = null;
  let htmlEnd: RegExp | null = null;
  return {
    /** Reads one line; true while the line is inside such a construct. */
    read: (line: string): boolean => {
      if (htmlEnd !== null) {
        if (htmlEnd.test(line)) {
          htmlEnd = null;
        }
        return true;
      }
      const opening = FENCE.exec(line);
      const mark = opening?.groups?.["mark"];
      const info = opening === null ? undefined : line.slice(opening[0].length);
      if (fence !== null) {
        if (mark?.startsWith(fence) === true && info?.trim() === "") {
          fence = null;
        }
        return true;
      }
      if (
        mark !== undefined &&
        !(mark.startsWith("`") && info?.includes("`"))
      ) {
        fence = mark;
        return true;
      }
      const html = RUNNING_HTML.find(([start]) => start.test(line));
      if (html !== undefined && !html[1].test(line)) {
        htmlEnd = html[1];
        return true;
      }
      return false;
    },
  };
};

/**
 * Cuts text only where a new block begins: at a line that starts at the margin
 * after a blank one, outside code and running HTML.
 */
const piecesOf = (body: string, linesBefore: number): Piece[] => {
  const pieces: Piece[] = [];
  const running = createRunningConstruct();
  let start = 0;
  let startLine = linesBefore;
  let offset = 0;
  let line = linesBefore;
  let afterBlank = false;
  for (const text of body.split("\n")) {
    const isInside = running.read(text);
    const isBlank = text.trim() === "";
    if (
      afterBlank &&
      offset - start >= PIECE_LENGTH &&
      !isBlank &&
      !/^\s/u.test(text)
    ) {
      pieces.push({ text: body.slice(start, offset), linesBefore: startLine });
      start = offset;
      startLine = line;
    }
    afterBlank = isBlank && !isInside;
    offset += text.length + 1;
    line += 1;
  }
  pieces.push({ text: body.slice(start), linesBefore: startLine });
  return pieces;
};

const DEFINITION_LABEL = /^ {0,3}\[(?<label>\^?[^[\]\\]+)\]:/u;
const BRACKETED = /\[(?<label>\^?[^[\]\\]+)\]/gu;

/** How Markdown compares the labels of references and definitions. */
const labelKey = (label: string): string =>
  label.replace(/\s+/gu, " ").trim().toLowerCase().toUpperCase();

/**
 * A reference is one only beside its definition, which may stand in another
 * piece. Each piece is given stand-ins for those it needs; what they lead to
 * is read from the definitions themselves.
 */
const withDefinitions = (pieces: readonly Piece[]): string[] => {
  const labels = new Map<string, string>();
  for (const { text } of pieces) {
    for (const line of text.split("\n")) {
      const label = DEFINITION_LABEL.exec(line)?.groups?.["label"];
      if (label !== undefined) {
        labels.set(labelKey(label), label);
      }
    }
  }
  return pieces.map(({ text }) => {
    const needed = new Set<string>();
    for (const { groups } of text.matchAll(BRACKETED)) {
      const label = labels.get(labelKey(groups?.["label"] ?? ""));
      if (label !== undefined) {
        needed.add(label);
      }
    }
    return needed.size === 0
      ? text
      : `${text}\n\n${[...needed].map((label) => `[${label}]: x`).join("\n\n")}\n`;
  });
};

/** The nodes of a parsed file, as the parser types them. */
type RootContent = ReturnType<typeof fromMarkdown>["children"][number];
type NodeOf<Type extends RootContent["type"]> = Extract<
  RootContent,
  { type: Type }
>;
type Definition = NodeOf<"definition">;
type FootnoteDefinition = NodeOf<"footnoteDefinition">;
type PhrasingContent = NodeOf<"paragraph">["children"][number];
type MarkdownTableCell = NodeOf<"tableCell">;

type Node = { node: RootContent; linesBefore: number };

type Definitions = {
  /** Addresses by label; the first definition of a label counts. */
  links: ReadonlyMap<string, Definition>;
  notes: ReadonlyMap<string, FootnoteDefinition & { linesBefore: number }>;
};

/** The text of a piece without what is set as code, headings aside. */
const withoutCode = (text: string, children: readonly RootContent[]) => {
  let kept = "";
  let from = 0;
  // The stack is explicit: how deep the text nests is not known here yet.
  const open: RootContent[] = children.toReversed();
  for (let node = open.pop(); node !== undefined; node = open.pop()) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type === "code" || node.type === "inlineCode") {
      if (start !== undefined && end !== undefined && start < text.length) {
        kept += text.slice(from, start);
        from = end;
      }
    } else if (node.type !== "heading" && "children" in node) {
      pushEach(open, node.children.toReversed());
    }
  }
  return kept + text.slice(from);
};

type ParsedBody = {
  nodes: Node[];
  definitions: Definitions;
  openingText: string;
};

const parseBody = (pieces: readonly Piece[]): ParsedBody => {
  let openingText = "";
  const nodes: Node[] = [];
  const links = new Map<string, Definition>();
  const notes = new Map<string, FootnoteDefinition & { linesBefore: number }>();
  const texts = withDefinitions(pieces);
  for (const [index, { text, linesBefore }] of pieces.entries()) {
    const { children } = fromMarkdown(
      texts[index] ?? panic("A piece of the book has no text"),
      { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] },
    );
    if (openingText.length < OPENING_TEXT_MAX_CHARS) {
      openingText += withoutCode(text, children);
    }
    for (const node of children) {
      const start = node.position?.start.offset;
      if (start === undefined || start >= text.length) {
        continue;
      }
      if (node.type === "footnoteDefinition") {
        const key = labelKey(node.identifier);
        if (!notes.has(key)) {
          notes.set(key, { ...node, linesBefore });
        }
      } else if (node.type === "definition") {
        const key = labelKey(node.identifier);
        if (!links.has(key)) {
          links.set(key, node);
        }
      } else {
        nodes.push({ node, linesBefore });
      }
    }
  }
  return {
    nodes,
    definitions: { links, notes },
    openingText: openingText.slice(0, OPENING_TEXT_MAX_CHARS),
  };
};

/** `[@key, § 13; see @other]`: the citation form Zotero and Pandoc write. */
const CITED_ITEMS = /\[(?<items>[^[\]]+)\]/gu;
const KEY =
  /^(?:\{(?<braced>[^{}]+)\}|(?<key>[\p{L}\p{N}_](?:[\p{L}\p{N}_]|[:.#$%&\-+?<>~/](?=[\p{L}\p{N}_]))*))/u;

type CitedItem = {
  /** Where the key's `@` stands among the items. */
  at: number;
  before: string;
  key: string;
  locator: string | null;
  source: string;
};

/** What follows a key: a place in its source, or null where it is no key. */
const locatorAfter = (rest: string): { locator: string | null } | null => {
  const words = rest.trim();
  if (words.startsWith(",")) {
    return { locator: words.slice(1).trim() || null };
  }
  return rest === "" || /^\s/u.test(rest) ? { locator: words || null } : null;
};

/** `viz @key, § 13`; a mail address has no space before its `@`. */
const citedItemOf = (source: string): Omit<CitedItem, "at"> | null => {
  const at = source.indexOf("@");
  if (at === -1) {
    return null;
  }
  // A minus asks citation tools to leave the author out.
  const before = source.slice(0, at).replace(/-$/u, "");
  const found = KEY.exec(source.slice(at + 1));
  if (found === null || (before !== "" && !/\s$/u.test(before))) {
    return null;
  }
  const after = locatorAfter(source.slice(at + 1 + found[0].length));
  const key = found.groups?.["braced"] ?? found.groups?.["key"];
  return after === null || key === undefined
    ? null
    : { before, key, locator: after.locator, source };
};

const citedItemsOf = (items: string): CitedItem[] | null => {
  const cited: CitedItem[] = [];
  let start = 0;
  for (const source of items.split(";")) {
    const item = citedItemOf(source.trim());
    if (item === null) {
      return null;
    }
    cited.push({ ...item, at: start + source.indexOf("@") });
    start += source.length + 1;
  }
  return cited;
};

type LineSpan = { start: number; end: number };
type LineLink = LineSpan & {
  line: number;
  target: StatedLink["target"];
};

type LineReader = {
  definitions: Definitions;
  references: ReadonlyMap<string, BookReference>;
  readerOrigins: ReadonlySet<string>;
  /** The printed number of a note, given to it where it is first cited. */
  noteLabel: (key: string) => string;
};

type ReadLine = {
  inlines: Inline[];
  plainText: string;
  links: LineLink[];
  codeSpans: LineSpan[];
  noteIds: string[];
};

/** Words of the book's own that are no Markdown, such as those of raw HTML. */
type LineContent = PhrasingContent | { type: "literal"; value: string };

const markdownNoteId = (key: string): string => `fn:${key}`;

const isLawAddress = (
  address: string,
  readerOrigins: ReadonlySet<string>,
): boolean => {
  const scheme = /^(?<scheme>[a-z][a-z0-9+.-]*):/iu
    .exec(address.trim())
    ?.groups?.["scheme"]?.toLowerCase();
  return (
    scheme === "ecli" ||
    ((scheme === "http" || scheme === "https") &&
      parseLawAddress(address, readerOrigins).type !== "web")
  );
};

/** One text where a link or a citation left several side by side. */
const joinTexts = (inlines: readonly Inline[]): Inline[] => {
  const joined: Inline[] = [];
  for (const inline of inlines) {
    const last = joined.at(-1);
    if (inline.type === "text" && last?.type === "text") {
      joined[joined.length - 1] = {
        type: "text",
        text: last.text + inline.text,
      };
    } else {
      joined.push(inline);
    }
  }
  return joined;
};

type ReadLineOptions = {
  content: readonly LineContent[];
  linesBefore: number;
  /** The line of its piece the text begins on. */
  firstLine: number;
  reader: LineReader;
};

/** Reads one line of text: a paragraph, a heading or a table cell. */
const readLine = ({
  content,
  linesBefore,
  firstLine,
  reader: { definitions, references, readerOrigins, noteLabel },
}: ReadLineOptions): Result<ReadLine, MarkdownBookError> => {
  const links: LineLink[] = [];
  const codeSpans: LineSpan[] = [];
  // Text the parser itself makes, such as a bare address, has no position:
  // it follows what stands before it.
  let sourceLine = firstLine;
  const noteIds: string[] = [];
  let length = 0;
  let deepest = 0;

  const text = (value: string): Inline[] => {
    length += value.length;
    return value === "" ? [] : [{ type: "text", text: value }];
  };

  /** What a cited key points at in the law; null for a book or an article. */
  const referenceTarget = (
    { key, locator }: Pick<CitedItem, "key" | "locator">,
    reference: BookReference | undefined,
  ): StatedLink["target"] | null => {
    if (reference === undefined) {
      return { type: "unlisted_reference", key };
    }
    const { address, kind } = reference;
    return kind === "law" ||
      (address !== null && isLawAddress(address, readerOrigins))
      ? { type: "reference", key, address, locator }
      : null;
  };

  const citedText = (source: string): Inline[] => {
    const value = source.replaceAll("\n", " ");
    const lineAt = createLineCounter(source, linesBefore + sourceLine);
    const inlines: Inline[] = [];
    let rest = 0;
    for (const match of value.matchAll(CITED_ITEMS)) {
      const items = citedItemsOf(match.groups?.["items"] ?? "");
      if (items === null) {
        continue;
      }
      pushEach(inlines, text(value.slice(rest, match.index)));
      rest = match.index + match[0].length;
      const isListed = items.every(({ key }) => references.has(key));
      pushEach(inlines, text(isListed ? "(" : "["));
      for (const [index, item] of items.entries()) {
        const { at, before, key, locator, source: cited } = item;
        const reference = references.get(key);
        if (index > 0) {
          pushEach(inlines, text("; "));
        }
        if (reference !== undefined) {
          pushEach(inlines, text(before));
        }
        const start = length;
        pushEach(
          inlines,
          text(
            reference === undefined
              ? cited
              : [reference.title, locator].filter(Boolean).join(", "),
          ),
        );
        const target = referenceTarget({ key, locator }, reference);
        if (target !== null) {
          links.push({
            start,
            end: length,
            line: lineAt(match.index + 1 + at),
            target,
          });
        }
      }
      pushEach(inlines, text(isListed ? ")" : "]"));
    }
    sourceLine = lineAt(source.length) - linesBefore;
    return [...inlines, ...text(value.slice(rest))];
  };

  const linked = (
    address: string,
    node: Extract<PhrasingContent, { type: "link" | "linkReference" }>,
    depth: number,
  ): Inline[] => {
    const start = length;
    const line = linesBefore + sourceLine;
    const inside = links.length;
    const children = walk(node.children, depth + 1);
    // A link without a text of its own shows where it leads.
    const shown =
      plainTextOf(children).trim() === ""
        ? [...children, ...text(address)]
        : children;
    if (isLawAddress(address, readerOrigins)) {
      // The link covers whatever its own words cite.
      links.length = inside;
      links.push({
        start,
        end: length,
        line,
        target: { type: "address", address },
      });
      return shown;
    }
    const href = sanitizeUrl(address);
    return href === undefined
      ? shown
      : [{ type: "link", href, children: shown }];
  };

  const walk = (nodes: readonly LineContent[], depth: number): Inline[] => {
    deepest = Math.max(deepest, depth);
    if (depth > LIBRARY_MARKDOWN_MAX_NESTING) {
      return [];
    }
    const inlines = nodes.flatMap((node): Inline[] => {
      if (node.type === "literal") {
        return text(node.value);
      }
      sourceLine = node.position?.start.line ?? sourceLine;
      switch (node.type) {
        case "text":
          return citedText(node.value);
        case "inlineCode":
          codeSpans.push({ start: length, end: length + node.value.length });
          return text(node.value);
        case "break":
          length += 1;
          return [{ type: "line-break" }];
        case "strong":
          return [{ type: "bold", children: walk(node.children, depth + 1) }];
        case "emphasis":
          return [{ type: "italic", children: walk(node.children, depth + 1) }];
        case "delete":
          return walk(node.children, depth + 1);
        case "image":
        case "imageReference":
          return text(node.alt ?? "");
        case "html":
          if (/^<br\b/iu.test(node.value)) {
            length += 1;
            return [{ type: "line-break" }];
          }
          return [];
        case "link":
          return linked(node.url, node, depth);
        case "linkReference": {
          const definition = definitions.links.get(labelKey(node.identifier));
          if (definition !== undefined) {
            return linked(definition.url, node, depth);
          }
          return [
            ...text("["),
            ...walk(node.children, depth + 1),
            ...text("]"),
          ];
        }
        case "footnoteReference": {
          const key = labelKey(node.identifier);
          if (!definitions.notes.has(key)) {
            return text(`[^${node.label ?? node.identifier}]`);
          }
          noteIds.push(markdownNoteId(key));
          return [
            { type: "superscript", children: text(`[${noteLabel(key)}]`) },
          ];
        }
        default:
          node satisfies never;
          return panic("Unhandled Markdown text");
      }
    });
    return joinTexts(inlines);
  };

  const inlines = walk(content, 0);
  if (deepest > LIBRARY_MARKDOWN_MAX_NESTING) {
    return Result.err(tooDeep());
  }
  const line = normalizeInlineLine(inlines);
  const trimmed = plainTextOf(inlines).indexOf(line.plainText);
  const shown = <Span extends LineSpan>(span: Span): Span => ({
    ...span,
    start: Math.max(0, span.start - trimmed),
    end: Math.min(line.plainText.length, span.end - trimmed),
  });
  return Result.ok({
    inlines: line.inlines,
    plainText: line.plainText,
    noteIds,
    links: links.map(shown),
    codeSpans: codeSpans.map(shown),
  });
};

/** The line of each place in a text, asked for in the text's order. */
const createLineCounter = (source: string, firstLine: number) => {
  let line = firstLine;
  let counted = 0;
  return (offset: number): number => {
    for (; counted < offset; counted += 1) {
      line += source[counted] === "\n" ? 1 : 0;
    }
    return line;
  };
};

const tooDeep = () =>
  new MarkdownBookError({
    message: "The file nests lists, quotes or formatting too deeply",
  });

const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/gu;

/** The words of raw HTML; its markup is never kept. */
const htmlText = (html: string): string => {
  const loaded = loadEpubHtml(html.replaceAll(HTML_COMMENT, ""));
  return loaded.isErr() ? "" : visibleHtmlText(loaded.value.root()).trim();
};

/** The deepest list a paragraph can say it stands in. */
const LIST_DEPTHS = [1, 2, 3, 4] as const;
const listDepthOf = (depth: number) =>
  LIST_DEPTHS[Math.min(depth, LIST_DEPTHS.length) - 1];

const codeLines = (code: string): PhrasingContent[] =>
  code
    .split("\n")
    .flatMap((value, index): PhrasingContent[] => [
      ...(index === 0 ? [] : [{ type: "break" } as const]),
      { type: "inlineCode", value },
    ]);

/** Keeps where the links and the code of each line stand in its block. */
const createPlacedSpans = () => {
  const links: StatedLink[] = [];
  const codeSpans: MarkdownTextSpan[] = [];
  const placeSpans = (
    line: ReadLine,
    at: Pick<MarkdownTextSpan, "blockId" | "blockAnchorId">,
  ) => {
    for (const { start, end, ...link } of line.links) {
      links.push({
        ...at,
        startOffset: start,
        endOffset: end,
        text: line.plainText.slice(start, end),
        ...link,
      });
    }
    for (const { start, end } of line.codeSpans) {
      codeSpans.push({ ...at, startOffset: start, endOffset: end });
    }
  };
  return { links, codeSpans, placeSpans };
};

const createBookReader = (
  definitions: Definitions,
  references: ReadonlyMap<string, BookReference>,
  readerOrigins: ReadonlySet<string>,
) => {
  const { links, codeSpans, placeSpans } = createPlacedSpans();
  const noteLabels = new Map<string, string>();
  const reader: LineReader = {
    definitions,
    references,
    readerOrigins,
    noteLabel: (key) => {
      const label = noteLabels.get(key) ?? String(noteLabels.size + 1);
      noteLabels.set(key, label);
      return label;
    },
  };
  let blockCount = 0;

  type Line = {
    children: readonly LineContent[];
    position?: Node["node"]["position"];
  };

  type Context = {
    linesBefore: number;
    blocks: Block[];
    onNotes: (blockId: string, noteIds: readonly string[]) => void;
    depth: number;
    listDepth: number;
    /** What the next paragraph opens with: its list item's mark. */
    mark: string;
  };

  const nextId = () => {
    blockCount += 1;
    return `b-${String(blockCount)}`;
  };

  const addLine = (
    { children: content, position }: Line,
    context: Context,
    level: 1 | 2 | 3 | 4 | 5 | 6 | null,
  ): Result<void, MarkdownBookError> =>
    Result.gen(function* () {
      const mark: LineContent[] =
        context.mark === "" ? [] : [{ type: "literal", value: context.mark }];
      context.mark = "";
      const line = yield* readLine({
        content: [...mark, ...content],
        linesBefore: context.linesBefore,
        firstLine: position?.start.line ?? 1,
        reader,
      });
      if (line.plainText === "") {
        return Result.ok();
      }
      const id = nextId();
      const { inlines, plainText } = line;
      const listDepth =
        context.listDepth === 0 ? undefined : listDepthOf(context.listDepth);
      context.blocks.push(
        level === null
          ? {
              id,
              anchorId: id,
              type: "paragraph",
              inlines,
              plainText,
              ...(listDepth === undefined ? {} : { listDepth }),
            }
          : { id, anchorId: id, type: "heading", level, inlines, plainText },
      );
      context.onNotes(id, line.noteIds);
      placeSpans(line, { blockId: id, blockAnchorId: id });
      return Result.ok();
    });

  const addTable = (
    rows: readonly { children: MarkdownTableCell[] }[],
    context: Context,
  ): Result<void, MarkdownBookError> =>
    Result.gen(function* () {
      const id = nextId();
      const cells: TableCell[][] = [];
      for (const [rowIndex, row] of rows.entries()) {
        const read: TableCell[] = [];
        for (const [columnIndex, cell] of row.children.entries()) {
          const line = yield* readLine({
            content: cell.children,
            linesBefore: context.linesBefore,
            firstLine: cell.position?.start.line ?? 1,
            reader,
          });
          read.push({
            inlines: line.inlines,
            plainText: line.plainText,
            ...(rowIndex === 0 ? { header: true as const } : {}),
          });
          context.onNotes(id, line.noteIds);
          const blockAnchorId = tableCellPieceId({
            blockId: id,
            columnIndex,
            rowIndex,
          });
          placeSpans(line, { blockId: id, blockAnchorId });
        }
        cells.push(read);
      }
      context.blocks.push({
        id,
        anchorId: id,
        type: "table",
        rows: cells,
        plainText: cells
          .map((row) => row.map(({ plainText }) => plainText).join("\t"))
          .join("\n"),
      });
      return Result.ok();
    });

  const addNode = (
    node: RootContent,
    context: Context,
  ): Result<void, MarkdownBookError> =>
    Result.gen(function* () {
      if (context.depth > LIBRARY_MARKDOWN_MAX_NESTING) {
        return Result.err(tooDeep());
      }
      const addAll = (nodes: readonly RootContent[], inner: Context) =>
        Result.gen(function* () {
          for (const child of nodes) {
            yield* addNode(child, inner);
          }
          return Result.ok();
        });
      switch (node.type) {
        case "heading":
          return addLine(node, context, node.depth);
        case "paragraph":
          return addLine(node, context, null);
        case "blockquote":
          return addAll(node.children, {
            ...context,
            depth: context.depth + 1,
          });
        case "list": {
          for (const [index, item] of node.children.entries()) {
            const number =
              node.ordered === true
                ? `${String((node.start ?? 1) + index)}. `
                : "• ";
            yield* addAll(item.children, {
              ...context,
              depth: context.depth + 1,
              listDepth: context.listDepth + 1,
              mark: number,
            });
          }
          return Result.ok();
        }
        case "table":
          return addTable(node.children, context);
        case "code":
          return addLine({ children: codeLines(node.value) }, context, null);
        case "html":
          return addLine(
            { children: [{ type: "literal", value: htmlText(node.value) }] },
            context,
            null,
          );
        // A definition inside a quote or a list: its own piece reads it.
        case "definition":
        case "footnoteDefinition":
        case "thematicBreak":
        case "yaml":
          return Result.ok();
        case "listItem":
        case "tableRow":
        case "tableCell":
        case "text":
        case "inlineCode":
        case "break":
        case "strong":
        case "emphasis":
        case "delete":
        case "image":
        case "imageReference":
        case "link":
        case "linkReference":
        case "footnoteReference":
          return panic("Markdown text stands outside a block");
        default:
          node satisfies never;
          return panic("Unhandled Markdown block");
      }
    });

  return { addNode, links, codeSpans, noteLabels };
};

/** A Markdown file as its reader needs it: decoded, with `\n` line ends. */
export const decodeMarkdown = (
  bytes: Uint8Array,
): Result<string, MarkdownBookError> => {
  const { text } = decodeDeclared(bytes, {
    contentType: MARKDOWN_MIME_TYPE,
  });
  return text.includes("\0")
    ? Result.err(new MarkdownBookError({ message: "The file is not text" }))
    : Result.ok(text.replace(/\r\n?/gu, "\n"));
};

/** Reads the whole text of a book. */
export const readMarkdownBook = (
  bytes: Uint8Array,
  /** The origins stella's own reader is served from. */
  readerOrigins: ReadonlySet<string>,
): Result<MarkdownBook, MarkdownBookError> =>
  Result.gen(function* () {
    const source = yield* decodeMarkdown(bytes);
    const { description, references, body, linesBefore } = openFrontMatter(
      source,
      readerOrigins,
    );
    const { nodes, definitions, openingText } = parseBody(
      piecesOf(body, linesBefore),
    );
    const { addNode, links, codeSpans, noteLabels } = createBookReader(
      definitions,
      references,
      readerOrigins,
    );
    const blocks: Block[] = [];
    const noteIdsByBlock = new Map<string, string[]>();
    for (const { node, linesBefore: before } of nodes) {
      yield* addNode(node, {
        linesBefore: before,
        blocks,
        depth: 0,
        listDepth: 0,
        mark: "",
        onNotes: (blockId, noteIds) => {
          if (noteIds.length > 0) {
            noteIdsByBlock.set(blockId, [
              ...arrayOrEmpty(noteIdsByBlock.get(blockId)),
              ...noteIds,
            ]);
          }
        },
      });
    }
    if (blocks.length === 0) {
      return Result.err(
        new MarkdownBookError({
          message: "The Markdown file has no readable text",
        }),
      );
    }
    const notes: MarkdownBook["notes"] = [];
    // A note's own text may cite further notes, which join the end of the map.
    for (const [key, label] of noteLabels) {
      const definition =
        definitions.notes.get(key) ?? panic("A cited note has no text");
      const noteBlocks: Block[] = [];
      const noteIds: string[] = [];
      for (const child of definition.children) {
        yield* addNode(child, {
          linesBefore: definition.linesBefore,
          blocks: noteBlocks,
          depth: 0,
          listDepth: 0,
          mark: "",
          onNotes: (_, cited) => pushEach(noteIds, cited),
        });
      }
      notes.push({
        noteId: markdownNoteId(key),
        label,
        blocks: noteBlocks,
        noteIds,
      });
    }
    return Result.ok({
      description,
      openingText,
      blocks,
      notes,
      noteIdsByBlock: [...noteIdsByBlock],
      links,
      codeSpans,
      unusedNotes: definitions.notes.size - noteLabels.size,
    });
  });

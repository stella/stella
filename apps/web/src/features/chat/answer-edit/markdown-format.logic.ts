import { panic } from "better-result";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { CompileContext } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import {
  CHAT_MESSAGE_EDIT_FORMAT,
  CHAT_MESSAGE_EDIT_STYLES,
  CHAT_MESSAGE_EDIT_TYPE,
  CHAT_MESSAGE_EDIT_URL_MAX_LENGTH,
  CHAT_MESSAGE_LINK_INTENT,
} from "@stll/api-contract/chat-message-revisions";
import type { ChatMessageAcceptedEdit } from "@stll/api-contract/chat-message-revisions";
import { maxOf, minOf, pushEach } from "@stll/collections";

import { markdownTextLeaves } from "@/components/chat/markdown-selection.logic";

type FormatEdit = Extract<
  ChatMessageAcceptedEdit,
  { type: typeof CHAT_MESSAGE_EDIT_TYPE.format }
>;
// Distribute before omitting: edits sharing "link" still have separate intents.
export type AnswerFormatAction = FormatEdit extends infer Edit
  ? Edit extends FormatEdit
    ? Omit<Edit, "type" | "start" | "end">
    : never
  : never;
type MarkAction = Extract<
  AnswerFormatAction,
  {
    format:
      | typeof CHAT_MESSAGE_EDIT_FORMAT.bold
      | typeof CHAT_MESSAGE_EDIT_FORMAT.italic;
  }
>;
type LinkAction = Extract<
  AnswerFormatAction,
  { format: typeof CHAT_MESSAGE_EDIT_FORMAT.link }
>;
type StyleAction = Extract<
  AnswerFormatAction,
  { format: typeof CHAT_MESSAGE_EDIT_FORMAT.style }
>;
type AnswerFormatKind =
  (typeof CHAT_MESSAGE_EDIT_FORMAT)[keyof typeof CHAT_MESSAGE_EDIT_FORMAT];
type AnswerTextStyle = (typeof CHAT_MESSAGE_EDIT_STYLES)[number];

export const parseMarkdown = (source: string) =>
  fromMarkdown(source, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
type MarkdownNode = Parameters<CompileContext["enter"]>[0];

export const descendants = (root: MarkdownNode) => {
  const nodes: MarkdownNode[] = [];
  const pending = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    nodes.push(node);
    if ("children" in node) {
      pushEach(pending, node.children.toReversed());
    }
  }
  return nodes;
};

type SourceSpan = { start: number; end: number };
const sourceSpan = (node: MarkdownNode): SourceSpan | undefined => {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? undefined : { start, end };
};
const contentSpan = (node: MarkdownNode): SourceSpan | undefined => {
  if (!("children" in node)) {
    return undefined;
  }
  const start = node.children.at(0)?.position?.start.offset;
  const end = node.children.at(-1)?.position?.end.offset;
  return start === undefined || end === undefined ? undefined : { start, end };
};
const contains = (outer: SourceSpan, inner: SourceSpan) =>
  inner.start >= outer.start && inner.end <= outer.end;
const overlaps = (left: SourceSpan, right: SourceSpan) =>
  left.start < right.end && left.end > right.start;

type TextLeaf = ReturnType<typeof markdownTextLeaves>[number];

const visibleNodeSpan = (node: MarkdownNode, leaves: readonly TextLeaf[]) => {
  const span = sourceSpan(node);
  if (!span) {
    return undefined;
  }
  const contained = leaves.filter(
    (leaf) => leaf.sourceStart >= span.start && leaf.sourceEnd <= span.end,
  );
  const start = contained.at(0)?.offsets.at(0);
  const end = contained.at(-1)?.offsets.at(-1);
  return start === undefined || end === undefined ? undefined : { start, end };
};

export type AnswerFormatUnsupportedReason =
  | "ambiguous"
  | "no-text"
  | "several-blocks"
  | "unsupported-block"
  | "invalid-url"
  | "meaning-changed"
  | "autolink-label";
const unsupported = (reason: AnswerFormatUnsupportedReason) =>
  ({ status: "unsupported", reason }) as const;

const WHITESPACE = /\s/u;
const isWhitespace = (value: string) => WHITESPACE.test(value);

/** Rendering-relevant inline marks. A link mark carries its destination so
 * moving or retargeting a link is visible to the comparison. */
const INLINE_MARK = {
  strong: "strong",
  emphasis: "emphasis",
  delete: "delete",
} as const;
type InlineMark = (typeof INLINE_MARK)[keyof typeof INLINE_MARK];
const linkMark = (url: string) => `link:${url}`;

/** Where a rendered character comes from: prose text takes inline marks,
 * atoms (code, HTML, image alt text) cannot, breaks are layout. */
type CharOrigin = "text" | "atom" | "break";
type FormattedChar = {
  value: string;
  /** Source offsets of the character; a node's whole span when the decoded
   * text cannot be mapped character by character. */
  start: number;
  end: number;
  origin: CharOrigin;
  marks: ReadonlySet<string>;
};

/** A position no selection contains: parser-created nodes without offsets. */
const UNPOSITIONED: SourceSpan = { start: -1, end: -1 };

type LeafIndex = ReadonlyMap<number, TextLeaf>;

const textOffsets = (
  node: Extract<MarkdownNode, { type: "text" }>,
  leaves: LeafIndex,
) => {
  const span = sourceSpan(node);
  if (span === undefined) {
    return undefined;
  }
  const leaf = leaves.get(span.start);
  return leaf !== undefined &&
    leaf.sourceEnd === span.end &&
    leaf.text === node.value
    ? leaf.offsets
    : undefined;
};

/** The source a reader can select in an atom: inline code's content between
 * its backticks, otherwise the whole node. */
const atomSpan = (node: MarkdownNode, leaves: LeafIndex): SourceSpan => {
  const span = sourceSpan(node);
  if (span === undefined) {
    return UNPOSITIONED;
  }
  if (node.type !== "inlineCode") {
    return span;
  }
  const leaf = leaves.get(span.start);
  const start = leaf?.offsets.at(0);
  const end = leaf?.offsets.at(-1);
  return leaf?.text === node.value && start !== undefined && end !== undefined
    ? { start, end }
    : span;
};

const existingLinkUrl = (node: MarkdownNode, nodes: MarkdownNode[]) => {
  if (node.type === "link") {
    return node.url;
  }
  if (node.type !== "linkReference") {
    return undefined;
  }
  const definition = nodes.find(
    (candidate) =>
      candidate.type === "definition" &&
      candidate.identifier === node.identifier,
  );
  return definition?.type === "definition" ? definition.url : undefined;
};

/** Every rendered character in document order with the inline marks it is
 * shown with. Both sides of a proposal are compared on this projection. */
const formattedChars = (
  tree: MarkdownNode,
  nodes: MarkdownNode[],
  leaves: LeafIndex,
) => {
  const chars: FormattedChar[] = [];
  const pushValue = ({
    value,
    node,
    origin,
    marks,
  }: {
    value: string;
    node: MarkdownNode;
    origin: CharOrigin;
    marks: ReadonlySet<string>;
  }) => {
    const span = atomSpan(node, leaves);
    for (let index = 0; index < value.length; index += 1) {
      chars.push({ value: value.charAt(index), ...span, origin, marks });
    }
  };
  const walk = (node: MarkdownNode, marks: ReadonlySet<string>) => {
    switch (node.type) {
      case "text": {
        const offsets = textOffsets(node, leaves);
        if (offsets === undefined) {
          pushValue({ value: node.value, node, origin: "text", marks });
          return;
        }
        for (let index = 0; index < node.value.length; index += 1) {
          chars.push({
            value: node.value.charAt(index),
            start: offsets.at(index) ?? panic("Text leaf offset missing"),
            end: offsets.at(index + 1) ?? panic("Text leaf offset missing"),
            origin: "text",
            marks,
          });
        }
        return;
      }
      case "inlineCode":
      case "code":
      case "html":
        pushValue({ value: node.value, node, origin: "atom", marks });
        return;
      case "image":
      case "imageReference":
        pushValue({ value: node.alt ?? "", node, origin: "atom", marks });
        return;
      case "break":
        pushValue({ value: "\n", node, origin: "break", marks });
        return;
      case "strong":
      case "emphasis":
      case "delete": {
        const nested = new Set(marks).add(INLINE_MARK[node.type]);
        for (const child of node.children) {
          walk(child, nested);
        }
        return;
      }
      case "link":
      case "linkReference": {
        const nested = new Set(marks).add(
          linkMark(existingLinkUrl(node, nodes) ?? ""),
        );
        for (const child of node.children) {
          walk(child, nested);
        }
        return;
      }
      case "blockquote":
      case "footnoteDefinition":
      case "heading":
      case "list":
      case "listItem":
      case "paragraph":
      case "root":
      case "table":
      case "tableCell":
      case "tableRow":
        for (const child of node.children) {
          walk(child, marks);
        }
        return;
      case "definition":
      case "footnoteReference":
      case "thematicBreak":
      case "yaml":
        return;
      default:
        node satisfies never;
        panic("Unhandled Markdown text node");
    }
  };
  walk(tree, new Set());
  return chars;
};

const decodedText = (chars: readonly FormattedChar[]) =>
  chars.map((char) => char.value).join("");

// Phrasing children may change during inline formatting; their enclosing block
// tree must remain intact, including blocks nested in lists or block quotes.
const blockStructure = (node: MarkdownNode): string => {
  if (
    node.type === "paragraph" ||
    node.type === "heading" ||
    node.type === "tableCell"
  ) {
    return node.type;
  }
  return "children" in node
    ? `${node.type}(${node.children.map(blockStructure).join(",")})`
    : node.type;
};

// Every container and atomic node outside the edited span must retain its
// kind, bounds and semantic attributes. Offsets inside the span collapse to
// its start on both sides, so containers crossing the span compare too.
const outsideFormatNodes = (nodes: MarkdownNode[], span: SourceSpan) =>
  nodes.flatMap((node) => {
    const position = sourceSpan(node);
    if (!position || node.type === "text" || contains(span, position)) {
      return [];
    }
    const project = (offset: number) =>
      Math.min(offset, span.start) + Math.max(0, offset - span.end);
    return [
      {
        type: node.type,
        start: project(position.start),
        end: project(position.end),
        ...("url" in node ? { url: node.url } : {}),
        ...("identifier" in node ? { identifier: node.identifier } : {}),
        ...("depth" in node ? { depth: node.depth } : {}),
        ...("ordered" in node
          ? { ordered: node.ordered, listStart: node.start }
          : {}),
        ...("checked" in node ? { checked: node.checked } : {}),
        ...("align" in node ? { align: node.align } : {}),
      },
    ];
  });

const sameMarks = ({
  expected,
  actual,
  loose,
}: {
  expected: ReadonlySet<string>;
  actual: ReadonlySet<string>;
  loose: string | undefined;
}) => {
  const comparable = (marks: ReadonlySet<string>) =>
    [...marks].filter((mark) => mark !== loose).toSorted();
  return (
    JSON.stringify(comparable(expected)) === JSON.stringify(comparable(actual))
  );
};

type FormatContext = {
  source: string;
  selection: SourceSpan;
  tree: ReturnType<typeof parseMarkdown>;
  nodes: MarkdownNode[];
  leaves: readonly TextLeaf[];
  leafIndex: LeafIndex;
  chars: FormattedChar[];
};

type ProposalOptions = {
  context: FormatContext;
  span: SourceSpan;
  replacement: string;
  action: AnswerFormatAction;
  /** The marks each original character must render with afterwards. */
  expectedMarks: (char: FormattedChar) => ReadonlySet<string>;
  /** A mark whitespace may gain or lose: delimiters cannot sit next to it. */
  looseWhitespaceMark?: InlineMark;
  links: { replaced?: MarkdownNode; added?: string };
};

/** The oracle for every format: the candidate must render the same text in the
 * same blocks, keep every link, and show exactly the expected marks. */
const proposal = ({
  context: { source, tree, nodes, chars },
  span,
  replacement,
  action,
  expectedMarks,
  looseWhitespaceMark,
  links,
}: ProposalOptions) => {
  const candidate =
    source.slice(0, span.start) + replacement + source.slice(span.end);
  const candidateTree = parseMarkdown(candidate);
  // GFM creates links from decoded text. Compare destinations with
  // multiplicity so formatting cannot silently add or replace a link.
  const expectedLinks = nodes.flatMap((node) => {
    const url =
      node === links.replaced ? undefined : existingLinkUrl(node, nodes);
    return url === undefined ? [] : [url];
  });
  if (links.added !== undefined) {
    expectedLinks.push(links.added);
  }
  const candidateNodes = descendants(candidateTree);
  const actualLinks = candidateNodes.flatMap((node) => {
    const url = existingLinkUrl(node, candidateNodes);
    return url === undefined ? [] : [url];
  });
  if (
    JSON.stringify(expectedLinks.toSorted()) !==
    JSON.stringify(actualLinks.toSorted())
  ) {
    return unsupported(
      action.format === CHAT_MESSAGE_EDIT_FORMAT.link &&
        action.intent === CHAT_MESSAGE_LINK_INTENT.remove
        ? "autolink-label"
        : "meaning-changed",
    );
  }
  if (replacement === source.slice(span.start, span.end)) {
    return { status: "unchanged" as const };
  }
  if (
    JSON.stringify(outsideFormatNodes(nodes, span)) !==
    JSON.stringify(
      outsideFormatNodes(candidateNodes, {
        start: span.start,
        end: span.start + replacement.length,
      }),
    )
  ) {
    return unsupported("ambiguous");
  }
  // Check the full document: inline text nodes can merge across the edited
  // span, and removing syntax can expose new block or inline markers.
  const candidateChars = formattedChars(
    candidateTree,
    candidateNodes,
    new Map(),
  );
  if (
    decodedText(chars) !== decodedText(candidateChars) ||
    (action.format !== CHAT_MESSAGE_EDIT_FORMAT.style &&
      blockStructure(tree) !== blockStructure(candidateTree))
  ) {
    return unsupported("meaning-changed");
  }
  const marksMatch = chars.every((char, index) => {
    const actual = candidateChars.at(index);
    return (
      actual !== undefined &&
      sameMarks({
        expected: expectedMarks(char),
        actual: actual.marks,
        loose:
          char.origin === "break" || isWhitespace(char.value)
            ? looseWhitespaceMark
            : undefined,
      })
    );
  });
  if (!marksMatch) {
    return unsupported("meaning-changed");
  }
  return {
    status: "proposal" as const,
    start: span.start,
    end: span.end,
    selectedSource: source.slice(span.start, span.end),
    replacement,
    edit: {
      type: CHAT_MESSAGE_EDIT_TYPE.format,
      ...span,
      ...action,
    } satisfies FormatEdit,
  };
};

const validLinkUrl = (value: string) => {
  if (
    value.length > CHAT_MESSAGE_EDIT_URL_MAX_LENGTH ||
    /[\r\n\t]/u.test(value) ||
    !/^https?:\/\//u.test(value) ||
    !URL.canParse(value)
  ) {
    return undefined;
  }
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return undefined;
  }
  const serialized = parsed.href.replace(/[<>\s]/gu, (character) =>
    encodeURIComponent(character),
  );
  return serialized.length <= CHAT_MESSAGE_EDIT_URL_MAX_LENGTH
    ? serialized
    : undefined;
};

const isLinkNode = (node: MarkdownNode) =>
  node.type === "link" || node.type === "linkReference";

/** The link whose label holds the whole selection. */
const enclosingLink = ({ nodes, leaves, selection }: FormatContext) =>
  nodes.find((node) => {
    const visible = isLinkNode(node)
      ? visibleNodeSpan(node, leaves)
      : undefined;
    return visible !== undefined && contains(visible, selection);
  });

export const selectedMarkdownLinkUrl = ({
  source,
  start,
  end,
}: SourceSpan & { source: string }) => {
  const context = formatContext({ source, start, end });
  if (context.status === "unsupported") {
    return undefined;
  }
  const link = enclosingLink(context.context);
  return link ? existingLinkUrl(link, context.context.nodes) : undefined;
};

const selectedChars = ({ chars, selection }: FormatContext) =>
  chars.filter((char) => contains(selection, char));

/** Blocks whose children are prose a reader selects and formats. */
const isTextBlock = (node: MarkdownNode) =>
  node.type === "paragraph" ||
  node.type === "heading" ||
  node.type === "tableCell";

const formatBlock = (context: FormatContext, action: StyleAction) => {
  const { source, selection, tree } = context;
  const touched = tree.children.filter((node) => {
    const position = sourceSpan(node);
    return position !== undefined && overlaps(position, selection);
  });
  const firstBlock = touched.at(0);
  const lastBlock = touched.at(-1);
  const first = firstBlock && sourceSpan(firstBlock);
  const last = lastBlock && sourceSpan(lastBlock);
  if (first === undefined || last === undefined) {
    return unsupported("ambiguous");
  }
  const contents: string[] = [];
  for (const block of touched) {
    if (
      block.type === "list" &&
      block.children.some(
        (item) =>
          item.children.length !== 1 ||
          (item.checked !== null && item.checked !== undefined),
      )
    ) {
      return unsupported("unsupported-block");
    }
    const blocks =
      block.type === "list"
        ? block.children.flatMap((item) => item.children)
        : [block];
    for (const node of blocks) {
      const content =
        node.type === "paragraph" || node.type === "heading"
          ? contentSpan(node)
          : undefined;
      if (content === undefined) {
        return unsupported("unsupported-block");
      }
      const text = source.slice(content.start, content.end);
      if (/[\r\n]/u.test(text)) {
        return unsupported("unsupported-block");
      }
      contents.push(text);
    }
  }
  const style = action.style;
  let replacement: string;
  switch (style) {
    case "paragraph":
      replacement = contents.join("\n\n");
      break;
    case "ordered-list":
      replacement = contents
        .map((text, index) => `${index + 1}. ${text}`)
        .join("\n");
      break;
    case "unordered-list":
      replacement = contents.map((text) => `- ${text}`).join("\n");
      break;
    case "heading-1":
    case "heading-2":
    case "heading-3":
    case "heading-4":
    case "heading-5":
    case "heading-6":
      replacement = contents
        .map((text) => {
          // An unescaped final hash could become an ATX closing marker.
          const content = text.replace(/(^|[^\\])((?:\\\\)*)#$/u, "$1$2\\#");
          return `${"#".repeat(Number(style.slice(-1)))} ${content}`;
        })
        .join("\n\n");
      break;
    default:
      style satisfies never;
      return panic(`Unhandled format style: ${String(style)}`);
  }
  return proposal({
    context,
    span: { start: first.start, end: last.end },
    replacement,
    action,
    expectedMarks: (char) => char.marks,
    links: {},
  });
};

const MARK_DELIMITERS = {
  strong: ["**", "__"],
  emphasis: ["*", "_"],
} as const;
const MARK_NODE = {
  [CHAT_MESSAGE_EDIT_FORMAT.bold]: "strong",
  [CHAT_MESSAGE_EDIT_FORMAT.italic]: "emphasis",
} as const satisfies Record<MarkAction["format"], InlineMark>;

/** How a stretch of source takes part in the requested mark: it must end up
 * marked, unmarked, either (whitespace), or it mixes both and is split. */
type Piece =
  | { state: "target" | "plain" | "neutral"; start: number; end: number }
  | {
      state: "mixed";
      start: number;
      end: number;
      node: MarkdownNode;
      insideMark: boolean;
    };

/** Splice edits at the same offset apply closers first, then other text,
 * then openers, so a run ending where the next begins stays balanced. */
const EDIT_RANK = { close: 0, splice: 1, open: 2 } as const;
type SourceEdit = SourceSpan & {
  text: string;
  rank: (typeof EDIT_RANK)[keyof typeof EDIT_RANK];
};

const applyEdits = (source: string, edits: readonly SourceEdit[]) => {
  const ordered = edits.toSorted(
    (left, right) => left.start - right.start || left.rank - right.rank,
  );
  let cursor = 0;
  let output = "";
  for (const edit of ordered) {
    if (edit.start < cursor) {
      return panic("Format edits overlap");
    }
    output += source.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  return output + source.slice(cursor);
};

type MarkIntent = "add" | "remove";

/** Same-kind marks touching the selection, transitively: they are unwrapped
 * and re-wrapped so the result has one run where they met. */
const touchingMarks = (
  nodes: readonly MarkdownNode[],
  kind: InlineMark,
  selection: SourceSpan,
) => {
  const unwrapped = new Set<MarkdownNode>();
  let region = selection;
  for (let changed = true; changed;) {
    changed = false;
    for (const node of nodes) {
      const position = sourceSpan(node);
      if (
        node.type === kind &&
        position !== undefined &&
        !unwrapped.has(node) &&
        position.start <= region.end &&
        position.end >= region.start
      ) {
        unwrapped.add(node);
        region = {
          start: Math.min(region.start, position.start),
          end: Math.max(region.end, position.end),
        };
        changed = true;
      }
    }
  }
  return { unwrapped, region };
};

type MarkRunsOptions = {
  context: FormatContext;
  kind: InlineMark;
  intent: MarkIntent;
  unwrapped: ReadonlySet<MarkdownNode>;
  region: SourceSpan;
};

/** The maximal source runs, per block, that must carry the mark afterwards. */
const markRuns = ({
  context,
  kind,
  intent,
  unwrapped,
  region,
}: MarkRunsOptions) => {
  const { leafIndex, nodes, selection } = context;
  const targetState = (marked: boolean) => (marked ? "target" : "plain");
  // Nodes the runs cannot be placed around; any one makes the format
  // unavailable rather than guessed.
  const inexpressible: MarkdownNode[] = [];
  const collectPieces = (
    children: readonly MarkdownNode[],
    insideMark: boolean,
  ): Piece[] =>
    children.flatMap((child): Piece[] => {
      const position = sourceSpan(child);
      if (position === undefined) {
        inexpressible.push(child);
        return [];
      }
      const selected = contains(selection, atomSpan(child, leafIndex));
      switch (child.type) {
        case "text": {
          const offsets = textOffsets(child, leafIndex);
          if (offsets === undefined) {
            if (!selected && overlaps(selection, position)) {
              inexpressible.push(child);
            }
            return [
              {
                ...position,
                state: /\S/u.test(child.value)
                  ? targetState(selected ? intent === "add" : insideMark)
                  : "neutral",
              },
            ];
          }
          return Array.from({ length: child.value.length }, (_, index) => {
            const start = offsets.at(index) ?? panic("Text offset missing");
            const end = offsets.at(index + 1) ?? panic("Text offset missing");
            return {
              start,
              end,
              state: isWhitespace(child.value.charAt(index))
                ? "neutral"
                : targetState(
                    contains(selection, { start, end })
                      ? intent === "add"
                      : insideMark,
                  ),
            };
          });
        }
        case "break":
          return [{ ...position, state: "neutral" }];
        case "inlineCode":
        case "html":
        case "image":
        case "imageReference":
        case "footnoteReference":
          // Atoms cannot take a new mark, but lose it with their selection.
          return [
            {
              ...position,
              state: targetState(
                selected && intent === "remove" ? false : insideMark,
              ),
            },
          ];
        case "strong":
        case "emphasis":
        case "delete":
        case "link":
        case "linkReference": {
          if (child.type === kind) {
            return unwrapped.has(child)
              ? collectPieces(child.children, true)
              : [{ ...position, state: "plain" }];
          }
          const states = new Set(
            collectPieces(child.children, insideMark).map(
              (piece) => piece.state,
            ),
          );
          if (
            states.has("mixed") ||
            (states.has("target") && states.has("plain"))
          ) {
            return [{ ...position, state: "mixed", node: child, insideMark }];
          }
          return [
            { ...position, state: states.has("target") ? "target" : "plain" },
          ];
        }
        case "blockquote":
        case "code":
        case "definition":
        case "footnoteDefinition":
        case "heading":
        case "list":
        case "listItem":
        case "paragraph":
        case "root":
        case "table":
        case "tableCell":
        case "tableRow":
        case "thematicBreak":
        case "yaml":
          inexpressible.push(child);
          return [];
        default:
          child satisfies never;
          return panic("Unhandled phrasing node");
      }
    });
  const runsIn = (
    children: readonly MarkdownNode[],
    insideMark: boolean,
  ): SourceSpan[] => {
    const runs: SourceSpan[] = [];
    let current: SourceSpan | undefined;
    for (const piece of collectPieces(children, insideMark)) {
      switch (piece.state) {
        case "target":
          current = { start: current?.start ?? piece.start, end: piece.end };
          break;
        case "neutral":
          break;
        case "plain":
          if (current) {
            runs.push(current);
          }
          current = undefined;
          break;
        case "mixed":
          if (current) {
            runs.push(current);
          }
          current = undefined;
          if ("children" in piece.node) {
            pushEach(runs, runsIn(piece.node.children, piece.insideMark));
          }
          break;
        default:
          piece satisfies never;
          return panic("Unhandled format piece");
      }
    }
    if (current) {
      runs.push(current);
    }
    return runs;
  };
  const runs = nodes.flatMap((node) => {
    const position = sourceSpan(node);
    return isTextBlock(node) &&
      "children" in node &&
      position !== undefined &&
      overlaps(position, region)
      ? runsIn(node.children, false)
      : [];
  });
  return inexpressible.length === 0
    ? { status: "expressible" as const, runs }
    : unsupported("ambiguous");
};

/**
 * Word-processor toggle: when every selected character of prose already has
 * the mark it is removed, otherwise the whole selection gains it. Existing
 * marks of the same kind touching the selection are unwrapped and re-wrapped
 * as maximal runs, so marks merge instead of nesting or crossing. Runs split
 * at blocks, at other inline containers only partly selected, and at code.
 */
const formatMark = (context: FormatContext, action: MarkAction) => {
  const { source, selection, nodes } = context;
  const kind = MARK_NODE[action.format];
  const markable = selectedChars(context).filter(
    (char) => char.origin === "text" && !isWhitespace(char.value),
  );
  if (markable.length === 0) {
    return unsupported("no-text");
  }
  const intent: MarkIntent = markable.every((char) => char.marks.has(kind))
    ? "remove"
    : "add";
  const { unwrapped, region } = touchingMarks(nodes, kind, selection);
  const planned = markRuns({ context, kind, intent, unwrapped, region });
  if (planned.status === "unsupported") {
    return planned;
  }
  const { runs } = planned;
  const unwrapEdits: SourceEdit[] = [];
  for (const node of unwrapped) {
    const position = sourceSpan(node);
    const content = contentSpan(node);
    if (position === undefined || content === undefined) {
      return unsupported("ambiguous");
    }
    unwrapEdits.push(
      {
        start: position.start,
        end: content.start,
        text: "",
        rank: EDIT_RANK.splice,
      },
      {
        start: content.end,
        end: position.end,
        text: "",
        rank: EDIT_RANK.splice,
      },
    );
  }
  const offsets = [
    selection.start,
    selection.end,
    ...unwrapEdits.flatMap((edit) => [edit.start, edit.end]),
    ...runs.flatMap((run) => [run.start, run.end]),
  ];
  const span = { start: minOf(offsets), end: maxOf(offsets) };
  const expectedMarks = (char: FormattedChar) => {
    if (!contains(selection, char) || char.origin === "break") {
      return char.marks;
    }
    const marked =
      char.origin === "text"
        ? intent === "add"
        : intent === "add" && char.marks.has(kind);
    const marks = new Set(char.marks);
    if (marked) {
      marks.add(kind);
    } else {
      marks.delete(kind);
    }
    return marks;
  };
  let outcome: ReturnType<typeof proposal> = unsupported("ambiguous");
  for (const delimiter of MARK_DELIMITERS[kind]) {
    const candidate = applyEdits(source, [
      ...unwrapEdits,
      ...runs.flatMap((run): SourceEdit[] => [
        {
          start: run.start,
          end: run.start,
          text: delimiter,
          rank: EDIT_RANK.open,
        },
        {
          start: run.end,
          end: run.end,
          text: delimiter,
          rank: EDIT_RANK.close,
        },
      ]),
    ]);
    outcome = proposal({
      context,
      span,
      replacement: candidate.slice(
        span.start,
        span.end + candidate.length - source.length,
      ),
      action,
      expectedMarks,
      looseWhitespaceMark: kind,
      links: {},
    });
    if (outcome.status === "proposal") {
      return outcome;
    }
  }
  return outcome.status === "unchanged" ? unsupported("ambiguous") : outcome;
};

const formatExistingLink = (
  context: FormatContext,
  link: MarkdownNode,
  action: LinkAction,
) => {
  const { source, nodes } = context;
  const position = sourceSpan(link);
  const label = contentSpan(link);
  if (position === undefined || label === undefined) {
    return unsupported("ambiguous");
  }
  const previousUrl = existingLinkUrl(link, nodes);
  const insideLink = (char: FormattedChar) => contains(position, char);
  const withoutLink = (char: FormattedChar) => {
    const marks = new Set(char.marks);
    marks.delete(linkMark(previousUrl ?? ""));
    return marks;
  };
  const labelSource = source.slice(label.start, label.end);
  if (action.intent === CHAT_MESSAGE_LINK_INTENT.remove) {
    return proposal({
      context,
      span: position,
      replacement: labelSource,
      action,
      expectedMarks: (char) =>
        insideLink(char) ? withoutLink(char) : char.marks,
      links: { replaced: link },
    });
  }
  const url = validLinkUrl(action.url);
  if (!url) {
    return unsupported("invalid-url");
  }
  if (previousUrl !== undefined && validLinkUrl(previousUrl) === url) {
    return { status: "unchanged" as const };
  }
  return proposal({
    context,
    span: position,
    replacement: `[${labelSource}](<${url}>)`,
    action: {
      format: CHAT_MESSAGE_EDIT_FORMAT.link,
      intent: CHAT_MESSAGE_LINK_INTENT.set,
      url,
    },
    expectedMarks: (char) =>
      insideLink(char) ? withoutLink(char).add(linkMark(url)) : char.marks,
    links: { replaced: link, added: url },
  });
};

/**
 * A link wraps prose within one block. Marks crossing either end of the
 * label close before the bracket and reopen after it, so the rendered marks
 * stay where they were.
 */
const formatLink = (context: FormatContext, action: LinkAction) => {
  const { source, nodes } = context;
  const existing = enclosingLink(context);
  if (existing) {
    return formatExistingLink(context, existing, action);
  }
  if (action.intent === CHAT_MESSAGE_LINK_INTENT.remove) {
    return unsupported("ambiguous");
  }
  const url = validLinkUrl(action.url);
  if (!url) {
    return unsupported("invalid-url");
  }
  const chosen = selectedChars(context);
  const first = chosen.at(0);
  const last = chosen.at(-1);
  if (first === undefined || last === undefined) {
    return unsupported("no-text");
  }
  let label = { start: first.start, end: last.end };
  const block = nodes.find((node) => {
    const position = sourceSpan(node);
    return (
      isTextBlock(node) && position !== undefined && contains(position, label)
    );
  });
  if (block === undefined) {
    return unsupported("several-blocks");
  }
  const inline = descendants(block);
  // Selected code content takes its backticks into the label.
  for (const node of inline) {
    const position = sourceSpan(node);
    if (
      node.type === "inlineCode" &&
      position !== undefined &&
      contains(label, atomSpan(node, context.leafIndex))
    ) {
      label = {
        start: Math.min(label.start, position.start),
        end: Math.max(label.end, position.end),
      };
    }
  }
  if (
    inline.some((node) => {
      const position = sourceSpan(node);
      if (position === undefined || !overlaps(position, label)) {
        return false;
      }
      return (
        isLinkNode(node) ||
        node.type === "html" ||
        (node.type === "inlineCode" && !contains(label, position))
      );
    })
  ) {
    return unsupported("ambiguous");
  }
  const marks = inline.flatMap((node) => {
    const position = sourceSpan(node);
    const content = contentSpan(node);
    return (node.type === "strong" ||
      node.type === "emphasis" ||
      node.type === "delete") &&
      position !== undefined &&
      content !== undefined
      ? [{ ...position, content }]
      : [];
  });
  // A mark whose content lies wholly in the label moves inside it whole.
  for (let changed = true; changed;) {
    changed = false;
    for (const mark of marks) {
      if (
        mark.content.start === label.start &&
        mark.content.end <= label.end &&
        mark.start < label.start
      ) {
        label = { start: mark.start, end: label.end };
        changed = true;
      }
      if (
        mark.content.end === label.end &&
        mark.content.start >= label.start &&
        mark.end > label.end
      ) {
        label = { start: label.start, end: mark.end };
        changed = true;
      }
    }
  }
  const innermostFirst = (
    left: (typeof marks)[number],
    right: (typeof marks)[number],
  ) => right.start - left.start;
  const crossingStart = marks
    .filter(
      (mark) =>
        mark.start < label.start &&
        mark.end > label.start &&
        mark.end <= label.end,
    )
    .toSorted(innermostFirst);
  const crossingEnd = marks
    .filter(
      (mark) =>
        mark.start >= label.start &&
        mark.start < label.end &&
        mark.end > label.end,
    )
    .toSorted(innermostFirst);
  const opening = (mark: (typeof marks)[number]) =>
    source.slice(mark.start, mark.content.start);
  const closing = (mark: (typeof marks)[number]) =>
    source.slice(mark.content.end, mark.end);
  const replacement = [
    ...crossingStart.map(closing),
    "[",
    ...crossingStart.toReversed().map(opening),
    source.slice(label.start, label.end),
    ...crossingEnd.map(closing),
    `](<${url}>)`,
    ...crossingEnd.toReversed().map(opening),
  ].join("");
  return proposal({
    context,
    span: label,
    replacement,
    action: {
      format: CHAT_MESSAGE_EDIT_FORMAT.link,
      intent: CHAT_MESSAGE_LINK_INTENT.set,
      url,
    },
    expectedMarks: (char) =>
      contains(label, char)
        ? new Set(char.marks).add(linkMark(url))
        : char.marks,
    links: { added: url },
  });
};

type FormatContextOptions = SourceSpan & { source: string };

const formatContext = ({ source, start, end }: FormatContextOptions) => {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= end ||
    end > source.length ||
    !source.slice(start, end).trim()
  ) {
    return unsupported("ambiguous");
  }
  const tree = parseMarkdown(source);
  const nodes = descendants(tree);
  const leaves = markdownTextLeaves(source);
  const leafIndex: LeafIndex = new Map(
    leaves.map((leaf) => [leaf.sourceStart, leaf]),
  );
  return {
    status: "ready" as const,
    context: {
      source,
      selection: { start, end },
      tree,
      nodes,
      leaves,
      leafIndex,
      chars: formattedChars(tree, nodes, leafIndex),
    } satisfies FormatContext,
  };
};

const formatWithContext = (
  context: FormatContext,
  action: AnswerFormatAction,
) => {
  switch (action.format) {
    case CHAT_MESSAGE_EDIT_FORMAT.style:
      return formatBlock(context, action);
    case CHAT_MESSAGE_EDIT_FORMAT.bold:
    case CHAT_MESSAGE_EDIT_FORMAT.italic:
      return formatMark(context, action);
    case CHAT_MESSAGE_EDIT_FORMAT.link:
      return formatLink(context, action);
    default:
      action satisfies never;
      return panic(`Unhandled format action: ${String(action)}`);
  }
};

type FormatAnswerSpanOptions = FormatContextOptions & {
  action: AnswerFormatAction;
};

export const formatAnswerSpan = ({
  action,
  ...span
}: FormatAnswerSpanOptions) => {
  const prepared = formatContext(span);
  return prepared.status === "unsupported"
    ? prepared
    : formatWithContext(prepared.context, action);
};

export type AnswerFormatAvailability =
  | { status: "available" }
  | { status: "unavailable"; reason: AnswerFormatUnsupportedReason };
type FormatOutcome = ReturnType<typeof formatWithContext>;

const AVAILABLE = { status: "available" } as const;

/** A destination only to ask whether the selection can carry a link: the
 * address the reader types changes nothing about where it can go. */
const LINK_PROBE_URL = "https://example.com/";

const styleAvailability = (context: FormatContext, style: AnswerTextStyle) =>
  availabilityOf([
    formatWithContext(context, {
      format: CHAT_MESSAGE_EDIT_FORMAT.style,
      style,
    }),
  ]);

/** Available when any outcome is a proposal; "unchanged" offers nothing. */
const availabilityOf = (
  outcomes: readonly FormatOutcome[],
): AnswerFormatAvailability => {
  if (outcomes.some((outcome) => outcome.status === "proposal")) {
    return AVAILABLE;
  }
  for (const outcome of outcomes) {
    if (outcome.status === "unsupported") {
      return { status: "unavailable", reason: outcome.reason };
    }
  }
  return { status: "unavailable", reason: "ambiguous" };
};

/**
 * Which formats the selection can take, decided by producing each proposal.
 * Callers offer exactly these, so an offered format never refuses later.
 */
export const answerFormatAvailability = (
  span: FormatContextOptions,
): Record<AnswerFormatKind, AnswerFormatAvailability> => {
  const prepared = formatContext(span);
  if (prepared.status === "unsupported") {
    const unavailable = {
      status: "unavailable",
      reason: prepared.reason,
    } as const;
    return {
      bold: unavailable,
      italic: unavailable,
      link: unavailable,
      style: unavailable,
    };
  }
  const { context } = prepared;
  const linkProbe = formatWithContext(context, {
    format: CHAT_MESSAGE_EDIT_FORMAT.link,
    intent: CHAT_MESSAGE_LINK_INTENT.set,
    url: LINK_PROBE_URL,
  });
  // Stop at the first style that applies; the menu asks per style.
  const styleOutcomes: FormatOutcome[] = [];
  for (const style of CHAT_MESSAGE_EDIT_STYLES) {
    const outcome = formatWithContext(context, {
      format: CHAT_MESSAGE_EDIT_FORMAT.style,
      style,
    });
    styleOutcomes.push(outcome);
    if (outcome.status === "proposal") {
      break;
    }
  }
  return {
    bold: availabilityOf([
      formatWithContext(context, { format: CHAT_MESSAGE_EDIT_FORMAT.bold }),
    ]),
    italic: availabilityOf([
      formatWithContext(context, { format: CHAT_MESSAGE_EDIT_FORMAT.italic }),
    ]),
    // The probe address can match the link's own, which proposes nothing
    // yet still means a different address can be set.
    link:
      linkProbe.status === "unchanged"
        ? AVAILABLE
        : availabilityOf([
            linkProbe,
            formatWithContext(context, {
              format: CHAT_MESSAGE_EDIT_FORMAT.link,
              intent: CHAT_MESSAGE_LINK_INTENT.remove,
            }),
          ]),
    style: availabilityOf(styleOutcomes),
  };
};

/** Per-style availability for the text style menu, from the same proposals. */
export const answerStyleAvailability = (
  span: FormatContextOptions,
): Record<AnswerTextStyle, AnswerFormatAvailability> => {
  const prepared = formatContext(span);
  const availability = (style: AnswerTextStyle): AnswerFormatAvailability =>
    prepared.status === "unsupported"
      ? { status: "unavailable", reason: prepared.reason }
      : styleAvailability(prepared.context, style);
  return {
    paragraph: availability("paragraph"),
    "heading-1": availability("heading-1"),
    "heading-2": availability("heading-2"),
    "heading-3": availability("heading-3"),
    "heading-4": availability("heading-4"),
    "heading-5": availability("heading-5"),
    "heading-6": availability("heading-6"),
    "ordered-list": availability("ordered-list"),
    "unordered-list": availability("unordered-list"),
  };
};

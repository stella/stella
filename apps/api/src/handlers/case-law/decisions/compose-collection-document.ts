import { panic, Result, TaggedError } from "better-result";

import { COLLECTION_CONTEXT_REPRESENTATION } from "@stll/api-contract/case-law-body-source";
import type {
  CollectionContextLayout,
  DecisionBodySource,
} from "@stll/api-contract/case-law-body-source";
import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";
import { declareFingerprintFields } from "@stll/errors";
import type {
  Block,
  DecisionMetadata,
  Inline,
  ParagraphBlock,
} from "@stll/legal-ast/document-ast";
import {
  hasInlineChildren,
  hasReadableAst,
  plainTextOf,
  withUniqueBlockIdentities,
} from "@stll/legal-ast/document-ast";
import {
  mapInlineText,
  normalizeInlineLine,
  rewriteInlineWhitespace,
} from "@stll/legal-ast/inline-line";
import { sectionsFromAst } from "@stll/legal-ast/sections-from-ast";
import { sha256Hex } from "@stll/sha256/bun";

import type { CollectionDocumentPartRead } from "@/api/lib/legal-search/collection-document-part-read";
import type { CorpusPayload } from "@/api/lib/legal-search/corpus-content-hash";
import { storedPayloadCarriesDocument } from "@/api/lib/legal-search/decision-body-state";
import { sortDeep } from "@/api/lib/sort-deep";

type CollectionSource = Extract<
  DecisionBodySource,
  { textSource: "collection" }
>["source"];

export type CollectionPublication = {
  source: CollectionSource;
  sourceDocumentId: string | null;
  sourceUrl: string;
  retrievedAt: string | null;
  documentPart: CollectionDocumentPartRead;
};

type SectionPublication = CollectionPublication & {
  documentPart: Extract<CollectionDocumentPartRead, { extent: "section" }>;
};
type CompletePublication = CollectionPublication & {
  documentPart: Extract<CollectionDocumentPartRead, { extent: "complete" }>;
};
type UnclassifiedPublication = CollectionPublication & {
  documentPart: Extract<CollectionDocumentPartRead, { extent: "unclassified" }>;
};

export type CollectionDocumentPlan =
  | { extent: "complete"; publications: readonly [CompletePublication] }
  | {
      extent: "section";
      publications: readonly [SectionPublication, ...SectionPublication[]];
    }
  | {
      extent: "unclassified";
      publications: readonly [UnclassifiedPublication];
    };

const completePublication = (
  publication: CollectionPublication,
): publication is CompletePublication =>
  publication.documentPart.extent === "complete";
const sectionPublication = (
  publication: CollectionPublication,
): publication is SectionPublication =>
  publication.documentPart.extent === "section";
const unclassifiedPublication = (
  publication: CollectionPublication,
): publication is UnclassifiedPublication =>
  publication.documentPart.extent === "unclassified";

const publicationKey = ({
  source,
  sourceDocumentId,
  sourceUrl,
}: CollectionPublication) =>
  JSON.stringify([
    source.id,
    sourceDocumentId,
    sourceDocumentId === null ? sourceUrl : null,
  ]);

/** Select before object reads: an explicit whole edition needs no partial payloads. */
export const planCollectionDocument = (
  publications: readonly CollectionPublication[],
): CollectionDocumentPlan | null => {
  const ordered = publications.toSorted((left, right) =>
    compareCodeUnit(publicationKey(left), publicationKey(right)),
  );
  const complete = ordered.find(completePublication);
  if (complete !== undefined) {
    return { extent: "complete", publications: [complete] };
  }
  const sections = ordered.filter(sectionPublication);
  const firstSection = sections.at(0);
  if (firstSection !== undefined) {
    const [first, ...rest] = sections
      .filter(
        ({ source, documentPart }) =>
          source.id === firstSection.source.id &&
          documentPart.collectionLabel ===
            firstSection.documentPart.collectionLabel,
      )
      .toSorted(
        (left, right) =>
          left.documentPart.sectionNumber - right.documentPart.sectionNumber ||
          compareCodeUnit(publicationKey(left), publicationKey(right)),
      );
    if (first === undefined) {
      return panic("Lost the selected collection section group");
    }
    return { extent: "section", publications: [first, ...rest] };
  }
  const unclassified = ordered.find(unclassifiedPublication);
  return unclassified === undefined
    ? null
    : { extent: "unclassified", publications: [unclassified] };
};

export class CollectionDocumentCompositionError extends TaggedError(
  "CollectionDocumentCompositionError",
)<{
  message: string;
  reason:
    | "missing-publication"
    | "duplicate-publication"
    | "invalid-section"
    | "common-context-conflict"
    | "section-conflict"
    | "empty-complete"
    | "document-kind";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export type LoadedCollectionPublication = {
  publication: CollectionPublication;
  payload: CorpusPayload;
};

type CollectionDecisionIdentity = Pick<
  DecisionMetadata,
  "caseNumber" | "ecli" | "court" | "decisionDate" | "decisionType"
>;

type ComposedCollectionDocument = {
  plan: CollectionDocumentPlan;
  payload: CorpusPayload;
  contextLayouts: readonly (CollectionContextLayout & {
    publication: CollectionPublication;
  })[];
};

type ComposeCollectionDocumentOptions = {
  decisionId: string;
  identity: CollectionDecisionIdentity;
  publications: readonly LoadedCollectionPublication[];
};

// Block identities are local to a post; every other semantic field must agree.
const commonBlockKey = ({ id: _id, anchorId: _anchorId, ...content }: Block) =>
  JSON.stringify(sortDeep(content));

const mergeTextRuns = (nodes: readonly Inline[]): Inline[] => {
  const merged: Inline[] = [];
  for (const node of nodes) {
    const previous = merged.at(-1);
    if (
      node.type === "text" &&
      previous?.type === "text" &&
      node.anonymized === previous.anonymized
    ) {
      previous.text += node.text;
    } else {
      merged.push(
        hasInlineChildren(node)
          ? { ...node, children: mergeTextRuns(node.children) }
          : { ...node },
      );
    }
  }
  return merged;
};

const LIST_ITEM_START = /^(?:\d+[.)]|[a-zA-Z][.)]|[IVXLCDM]+[.)]|[•‣▪])\s/u;
const BARE_LIST_MARKER = /^(?:\d+[.)]|[a-zA-Z][.)]|[IVXLCDM]+[.)]|[•‣▪])$/u;
const RESTARTED_NUMBERED_ITEM = /^1[.)]\s/u;
const BARE_RESTARTED_NUMBERED_ITEM = /^1[.)]$/u;
const CONTENTS_START = /^OBSAH(?:\s|$)/u;
const INLINE_CONTENTS_START = /^OBSAH\s+I\./iu;
const ROMAN_CHAPTER_LINE = /^i{1,3}\s+\p{L}/u;
const ROMAN_DOT_CHAPTER_LINE = /^[IVXLCDM]+\.\s+\p{L}/iu;
const BARE_ROMAN_MARKER = /^[IVX]+\.?$/iu;
const COLLECTION_REASONS_HEADING_RE = /^z\s+(?:odůvodnění|odôvodnenia)\s*:?$/iu;
const CZ_NS_SBIRKA_OWN_HOST = "nsoud.cz";

const chapterKey = (value: string): string =>
  value
    .replaceAll(".", "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLocaleLowerCase("cs");

/** Printed markers retain item boundaries even when an edition wraps beside one. */
const listWrappingKey = (text: string): string => {
  const lines = text.split("\n").map((line) => line.trim());
  return lines.filter((line) => LIST_ITEM_START.test(line)).length >= 2 &&
    lines.every((line) => line !== "")
    ? lines.join(" ")
    : text;
};

const commonContextKey = (block: Block): string => {
  if (
    block.type !== "paragraph" ||
    (block.role !== undefined && block.role !== "apparatus")
  ) {
    return commonBlockKey(block);
  }
  const inlines = mergeTextRuns(
    rewriteInlineWhitespace(
      mapInlineText(block.inlines, (text) => text.replace(/\s+/gu, " ")),
      listWrappingKey,
    ),
  );
  return commonBlockKey({ ...block, inlines, plainText: plainTextOf(inlines) });
};

const sameInlineWrapper = (
  left: Extract<Inline, { children: readonly Inline[] }>,
  right: Extract<Inline, { children: readonly Inline[] }>,
): boolean => {
  if (left.type !== right.type) {
    return false;
  }
  switch (left.type) {
    case "bold":
    case "italic":
    case "subscript":
    case "superscript":
    case "underline":
      return true;
    case "link":
      return right.type === "link" && left.href === right.href;
    case "citation":
    case "gap":
      return false;
  }
};

const mergeAdjacentInlines = (nodes: readonly Inline[]): Inline[] => {
  const merged: Inline[] = [];
  for (const node of nodes) {
    const normalized: Inline = hasInlineChildren(node)
      ? { ...node, children: mergeAdjacentInlines(node.children) }
      : { ...node };
    const previous = merged.at(-1);
    if (
      normalized.type === "text" &&
      previous?.type === "text" &&
      normalized.anonymized === previous.anonymized
    ) {
      previous.text += normalized.text;
    } else if (
      previous !== undefined &&
      hasInlineChildren(previous) &&
      hasInlineChildren(normalized) &&
      sameInlineWrapper(previous, normalized)
    ) {
      merged[merged.length - 1] = {
        ...previous,
        children: mergeAdjacentInlines([
          ...previous.children,
          ...normalized.children,
        ]),
      };
    } else {
      merged.push(normalized);
    }
  }
  return merged;
};

const splitInlineLines = (inlines: readonly Inline[]): Inline[][] => {
  const lines: Inline[][] = [[]];
  const pushToCurrent = (node: Inline): void => {
    const current = lines.at(-1);
    if (current !== undefined) {
      current.push(node);
    }
  };
  const walk = (
    nodes: readonly Inline[],
    wrap: (inner: Inline[]) => Inline[],
  ): void => {
    for (const node of nodes) {
      if (node.type === "line-break") {
        lines.push([]);
        continue;
      }
      if (hasInlineChildren(node)) {
        walk(node.children, (inner) => wrap([{ ...node, children: inner }]));
        continue;
      }
      for (const wrapped of wrap([{ ...node }])) {
        pushToCurrent(wrapped);
      }
    }
  };
  walk(inlines, (inner) => inner);
  return lines.map((line) => mergeAdjacentInlines(line));
};

const normalizeLineInlines = (
  raw: readonly Inline[],
): { inlines: Inline[]; plainText: string } => {
  const collapsed = mapInlineText(raw, (text) => text.replace(/\s+/gu, " "));
  const normalized = normalizeInlineLine(collapsed);
  const inlines = mergeAdjacentInlines(normalized.inlines);
  return { inlines, plainText: plainTextOf(inlines) };
};

const appendInlineWithSpace = (
  target: Inline[],
  addition: readonly Inline[],
): void => {
  const last = target.at(-1);
  const first = addition.at(0);
  if (
    last !== undefined &&
    first !== undefined &&
    hasInlineChildren(last) &&
    hasInlineChildren(first) &&
    sameInlineWrapper(last, first)
  ) {
    const mergedChildren = [...last.children];
    appendInlineWithSpace(mergedChildren, first.children);
    target[target.length - 1] = { ...last, children: mergedChildren };
    pushEach(target, addition.slice(1));
    return;
  }
  target.push({ type: "text", text: " " });
  pushEach(target, addition);
};

const joinLineRunInlines = (
  lines: readonly (readonly Inline[])[],
): Inline[] => {
  const [first, ...rest] = lines;
  if (first === undefined) {
    return [];
  }
  const joined: Inline[] = [...first];
  for (const line of rest) {
    appendInlineWithSpace(joined, line);
  }
  return normalizeLineInlines(joined).inlines;
};

type ContextLineUnit =
  | {
      readonly kind: "line";
      readonly role: ParagraphBlock["role"];
      readonly inlines: readonly Inline[];
      readonly plainText: string;
    }
  | {
      readonly kind: "reasons-heading";
      readonly inlines: readonly Inline[];
      readonly plainText: string;
    }
  | {
      readonly kind: "exact-block";
      readonly block: Block;
    };

const pushSplitLineUnits = (
  target: ContextLineUnit[],
  rawInlines: readonly Inline[],
  role: ParagraphBlock["role"],
): void => {
  for (const part of splitInlineLines(rawInlines)) {
    const { inlines, plainText } = normalizeLineInlines(part);
    if (plainText === "") {
      continue;
    }
    if (COLLECTION_REASONS_HEADING_RE.test(plainText)) {
      target.push({ kind: "reasons-heading", inlines, plainText });
    } else {
      target.push({ kind: "line", role, inlines, plainText });
    }
  }
};

/**
 * Expand blocks into exact line-aligned units so pre-split (v6) and split (v7)
 * editions of the same shared HTML match without loosening a single word or
 * formatting mark:
 * - body/apparatus paragraphs split on `<br>` line-breaks (re-attaching a
 *   stripped paragraph number prefix so v6 `1. ...` matches v7 `{ number: 1 }`);
 * - standalone `Z odůvodnění:` / `Z odôvodnenia:` lines align with their v7
 *   section heading;
 * - table cells align in reading order with v6 per-cell paragraphs;
 * - quoted, list-depth, annotated, and all other blocks remain strict.
 */
const expandContextLines = (blocks: readonly Block[]): ContextLineUnit[] => {
  const units: ContextLineUnit[] = [];
  for (const block of blocks) {
    if (
      block.type === "paragraph" &&
      (block.role === undefined || block.role === "apparatus") &&
      block.listDepth === undefined &&
      block.note === undefined
    ) {
      const sourceInlines: readonly Inline[] =
        block.number === undefined
          ? block.inlines
          : [
              { type: "text", text: `${String(block.number)}. ` },
              ...block.inlines,
            ];
      pushSplitLineUnits(units, sourceInlines, block.role);
      continue;
    }
    if (
      block.type === "heading" &&
      block.level === 1 &&
      block.role === "section-heading" &&
      COLLECTION_REASONS_HEADING_RE.test(block.plainText.trim())
    ) {
      const { inlines, plainText } = normalizeLineInlines(block.inlines);
      units.push({ kind: "reasons-heading", inlines, plainText });
      continue;
    }
    if (block.type === "table") {
      for (const row of block.rows) {
        for (const cell of row) {
          pushSplitLineUnits(units, cell.inlines, undefined);
        }
      }
      continue;
    }
    units.push({ kind: "exact-block", block });
  }
  return units;
};

const repeatsContentsChapterLine = (
  lines: readonly ContextLineUnit[],
  index: number,
  role: ParagraphBlock["role"],
  soFarChapterKey: string,
): boolean => {
  const current = lines[index];
  if (current?.kind !== "line" || current.role !== role) {
    return false;
  }
  const single = chapterKey(current.plainText);
  if (
    ROMAN_CHAPTER_LINE.test(single) &&
    soFarChapterKey.includes(` ${single} `)
  ) {
    return true;
  }
  if (!BARE_ROMAN_MARKER.test(current.plainText.trim())) {
    return false;
  }
  const next = lines[index + 1];
  if (next?.kind !== "line" || next.role !== role) {
    return false;
  }
  const paired = chapterKey(`${current.plainText} ${next.plainText}`);
  return (
    ROMAN_CHAPTER_LINE.test(paired) && soFarChapterKey.includes(` ${paired} `)
  );
};

const isChapterHeadingLine = (
  text: string,
  obsahChapterKey: string,
): boolean => {
  const trimmed = text.trim();
  if (!ROMAN_DOT_CHAPTER_LINE.test(trimmed)) {
    return false;
  }
  const key = chapterKey(trimmed);
  return obsahChapterKey !== ""
    ? obsahChapterKey.includes(` ${key} `)
    : ROMAN_CHAPTER_LINE.test(key);
};

const isPrintedListItem = (text: string, obsahChapterKey: string): boolean => {
  const trimmed = text.trim();
  return (
    LIST_ITEM_START.test(trimmed) &&
    !isChapterHeadingLine(trimmed, obsahChapterKey)
  );
};

const isBarePrintedListMarker = (
  lines: readonly ContextLineUnit[],
  index: number,
  role: ParagraphBlock["role"],
  obsahChapterKey: string,
): boolean => {
  const unit = lines[index];
  if (unit?.kind !== "line" || unit.role !== role) {
    return false;
  }
  const trimmed = unit.plainText.trim();
  if (!BARE_LIST_MARKER.test(trimmed)) {
    return false;
  }
  const next = lines[index + 1];
  if (next?.kind !== "line" || next.role !== role) {
    return false;
  }
  return !isChapterHeadingLine(`${trimmed} ${next.plainText}`, obsahChapterKey);
};

const countListItems = (
  lines: readonly ContextLineUnit[],
  from: number,
  to: number,
  predicate: (text: string) => boolean,
): number => {
  let count = 0;
  for (let index = from; index < to; index += 1) {
    const unit = lines[index];
    if (unit?.kind === "line" && predicate(unit.plainText)) {
      count += 1;
    }
  }
  return count;
};

const joinPlainLines = (
  base: string,
  lines: readonly ContextLineUnit[],
  from: number,
  to: number,
): string => {
  let result = base;
  for (let index = from; index < to; index += 1) {
    const unit = lines[index];
    if (unit?.kind === "line") {
      result = result === "" ? unit.plainText : `${result}\n${unit.plainText}`;
    }
  }
  return result;
};

const extractObsahChapterKey = (blocks: readonly Block[]): string => {
  const lines = expandContextLines(blocks);
  for (let start = 0; start < lines.length; start += 1) {
    const first = lines[start];
    if (
      first?.kind !== "line" ||
      !CONTENTS_START.test(first.plainText.trimStart())
    ) {
      continue;
    }
    const startsInline = INLINE_CONTENTS_START.test(
      first.plainText.trimStart(),
    );
    let soFar = first.plainText;
    let listLines = 0;
    for (let index = start + 1; index < lines.length; index += 1) {
      const unit = lines[index];
      if (unit?.kind !== "line" || unit.role !== first.role) {
        break;
      }
      if (
        (listLines >= 2 || startsInline) &&
        repeatsContentsChapterLine(
          lines,
          index,
          first.role,
          ` ${chapterKey(soFar)} `,
        )
      ) {
        return ` ${chapterKey(soFar)} `;
      }
      soFar = `${soFar}\n${unit.plainText}`;
      if (LIST_ITEM_START.test(unit.plainText.trim())) {
        listLines += 1;
      }
    }
    if (listLines >= 2 || startsInline) {
      return ` ${chapterKey(soFar)} `;
    }
  }
  return "";
};

type ForeignHrefPredicate = (href: string) => boolean;

const foreignHrefPredicateOf = (
  publication: Pick<CollectionPublication, "source" | "sourceUrl">,
): ForeignHrefPredicate => {
  const ownHost =
    publication.source.adapterKey === "cz-ns-sbirka"
      ? CZ_NS_SBIRKA_OWN_HOST
      : Result.try(() =>
          new URL(publication.sourceUrl).hostname.toLowerCase(),
        ).unwrapOr(null);
  return (rawHref: string): boolean => {
    const trimmed = rawHref.trim();
    if (
      trimmed.startsWith("#") ||
      (trimmed.startsWith("/") && !trimmed.startsWith("//"))
    ) {
      return false;
    }
    const parsed = Result.try(() => new URL(trimmed));
    if (Result.isError(parsed)) {
      return true;
    }
    if (
      parsed.value.protocol !== "http:" &&
      parsed.value.protocol !== "https:"
    ) {
      return true;
    }
    if (ownHost === null) {
      return false;
    }
    const host = parsed.value.hostname.toLowerCase();
    return host !== ownHost && !host.endsWith(`.${ownHost}`);
  };
};

const inlinesKey = (inlines: readonly Inline[]): string =>
  JSON.stringify(sortDeep(inlines));

const stripForeignLinkInlines = (
  inlines: readonly Inline[],
  isForeign: ForeignHrefPredicate,
): Inline[] =>
  mergeAdjacentInlines(
    inlines.flatMap((inline): Inline[] => {
      if (inline.type === "link") {
        const children = stripForeignLinkInlines(inline.children, isForeign);
        return isForeign(inline.href) ? children : [{ ...inline, children }];
      }
      return hasInlineChildren(inline)
        ? [
            {
              ...inline,
              children: stripForeignLinkInlines(inline.children, isForeign),
            },
          ]
        : [inline];
    }),
  );

const hasForeignLinkInlines = (
  inlines: readonly Inline[],
  isForeign: ForeignHrefPredicate,
): boolean =>
  inlines.some((inline) => {
    if (inline.type === "link" && isForeign(inline.href)) {
      return true;
    }
    return hasInlineChildren(inline)
      ? hasForeignLinkInlines(inline.children, isForeign)
      : false;
  });

const hasForeignLinksInBlocks = (
  blocks: readonly Block[],
  isForeign: ForeignHrefPredicate,
): boolean =>
  blocks.some((block) => {
    if (block.type === "table") {
      return block.rows.some((row) =>
        row.some((cell) => hasForeignLinkInlines(cell.inlines, isForeign)),
      );
    }
    return "inlines" in block && Array.isArray(block.inlines)
      ? hasForeignLinkInlines(block.inlines, isForeign)
      : false;
  });

const sameLineInlines = (
  left: readonly Inline[],
  right: readonly Inline[],
  leftForeign: ForeignHrefPredicate,
  rightForeign: ForeignHrefPredicate,
): boolean => {
  const leftKey = inlinesKey(left);
  const rightKey = inlinesKey(right);
  if (leftKey === rightKey) {
    return true;
  }
  return (
    inlinesKey(stripForeignLinkInlines(left, leftForeign)) === rightKey ||
    leftKey === inlinesKey(stripForeignLinkInlines(right, rightForeign))
  );
};

const sameNonLineContextUnit = (
  left: ContextLineUnit,
  right: ContextLineUnit,
  leftForeign: ForeignHrefPredicate,
  rightForeign: ForeignHrefPredicate,
): boolean => {
  if (left.kind === "exact-block" || right.kind === "exact-block") {
    if (left.kind !== "exact-block" || right.kind !== "exact-block") {
      return false;
    }
    if (commonBlockKey(left.block) === commonBlockKey(right.block)) {
      return true;
    }
    return (
      left.block.type === "heading" &&
      right.block.type === "heading" &&
      left.block.level === right.block.level &&
      left.block.role === right.block.role &&
      sameLineInlines(
        normalizeLineInlines(left.block.inlines).inlines,
        normalizeLineInlines(right.block.inlines).inlines,
        leftForeign,
        rightForeign,
      )
    );
  }
  if (left.kind === "reasons-heading" || right.kind === "reasons-heading") {
    return (
      left.kind === "reasons-heading" &&
      right.kind === "reasons-heading" &&
      sameLineInlines(left.inlines, right.inlines, leftForeign, rightForeign)
    );
  }
  return false;
};

type AlignedSpan = {
  readonly endL: number;
  readonly endR: number;
};

type ContextLinePair = {
  readonly leftLines: readonly ContextLineUnit[];
  readonly rightLines: readonly ContextLineUnit[];
  readonly role: ParagraphBlock["role"];
  readonly leftForeign: ForeignHrefPredicate;
  readonly rightForeign: ForeignHrefPredicate;
};

type LineStart = {
  readonly startL: number;
  readonly startR: number;
};

type AppendGuards = {
  readonly canAppendLeft: (index: number, soFarText: string) => boolean;
  readonly canAppendRight: (index: number, soFarText: string) => boolean;
};

/**
 * Extend the shorter of two same-role line runs only along exact word
 * boundaries (`startsWith(shorter + " ")`) until both sides carry the exact
 * same text and inline marks (modulo one-sided foreign link stripping).
 */
const extendToEqualInlines = (
  pair: ContextLinePair,
  { startL, startR }: LineStart,
  { canAppendLeft, canAppendRight }: AppendGuards,
): AlignedSpan | null => {
  const { leftLines, rightLines, role, leftForeign, rightForeign } = pair;
  const firstL = leftLines[startL];
  const firstR = rightLines[startR];
  if (
    firstL?.kind !== "line" ||
    firstR?.kind !== "line" ||
    firstL.role !== role ||
    firstR.role !== role
  ) {
    return null;
  }
  const accL: (readonly Inline[])[] = [firstL.inlines];
  const accR: (readonly Inline[])[] = [firstR.inlines];
  let textL = firstL.plainText;
  let textR = firstR.plainText;
  let endL = startL + 1;
  let endR = startR + 1;
  for (;;) {
    if (textL === textR) {
      const joinedL =
        accL.length === 1 ? firstL.inlines : joinLineRunInlines(accL);
      const joinedR =
        accR.length === 1 ? firstR.inlines : joinLineRunInlines(accR);
      return sameLineInlines(joinedL, joinedR, leftForeign, rightForeign)
        ? { endL, endR }
        : null;
    }
    if (textL.length < textR.length) {
      if (!textR.startsWith(`${textL} `) || endL >= leftLines.length) {
        return null;
      }
      const next = leftLines[endL];
      if (
        next?.kind !== "line" ||
        next.role !== role ||
        !canAppendLeft(endL, textL)
      ) {
        return null;
      }
      accL.push(next.inlines);
      textL = `${textL} ${next.plainText}`;
      endL += 1;
    } else if (textR.length < textL.length) {
      if (!textL.startsWith(`${textR} `) || endR >= rightLines.length) {
        return null;
      }
      const next = rightLines[endR];
      if (
        next?.kind !== "line" ||
        next.role !== role ||
        !canAppendRight(endR, textR)
      ) {
        return null;
      }
      accR.push(next.inlines);
      textR = `${textR} ${next.plainText}`;
      endR += 1;
    } else {
      return null;
    }
  }
};

type FollowingListCheck = {
  readonly from: number;
  readonly role: ParagraphBlock["role"];
  readonly predicate: (text: string) => boolean;
  readonly stopAt: (index: number) => boolean;
};

const hasFollowingListItemInRole = (
  lines: readonly ContextLineUnit[],
  { from, role, predicate, stopAt }: FollowingListCheck,
): boolean => {
  for (let index = from; index < lines.length; index += 1) {
    const unit = lines[index];
    if (unit?.kind !== "line" || unit.role !== role || stopAt(index)) {
      return false;
    }
    if (predicate(unit.plainText)) {
      return !RESTARTED_NUMBERED_ITEM.test(unit.plainText.trim());
    }
  }
  return false;
};

type ObsahState = {
  l: number;
  r: number;
  soFarL: string;
  soFarR: string;
  listItemsL: number;
  listItemsR: number;
  hadWrap: boolean;
  readonly startsInline: boolean;
};

const isObsahListLine = (text: string): boolean =>
  LIST_ITEM_START.test(text.trim());

const obsahHitsRepeatedChapter = (
  lines: readonly ContextLineUnit[],
  index: number,
  role: ParagraphBlock["role"],
  ctx: {
    readonly soFar: string;
    readonly items: number;
    readonly startsInline: boolean;
  },
): boolean =>
  (ctx.items >= 2 || ctx.startsInline) &&
  repeatsContentsChapterLine(lines, index, role, ` ${chapterKey(ctx.soFar)} `);

const extendObsahSpan = (
  pair: ContextLinePair,
  state: ObsahState,
): AlignedSpan | null =>
  extendToEqualInlines(
    pair,
    { startL: state.l, startR: state.r },
    {
      canAppendLeft: (idx, cur) =>
        !obsahHitsRepeatedChapter(pair.leftLines, idx, pair.role, {
          soFar: state.soFarL === "" ? cur : `${state.soFarL}\n${cur}`,
          items:
            state.listItemsL +
            countListItems(pair.leftLines, state.l, idx, isObsahListLine),
          startsInline: state.startsInline,
        }),
      canAppendRight: (idx, cur) =>
        !obsahHitsRepeatedChapter(pair.rightLines, idx, pair.role, {
          soFar: state.soFarR === "" ? cur : `${state.soFarR}\n${cur}`,
          items:
            state.listItemsR +
            countListItems(pair.rightLines, state.r, idx, isObsahListLine),
          startsInline: state.startsInline,
        }),
    },
  );

const recordObsahSpan = (
  pair: ContextLinePair,
  state: ObsahState,
  span: AlignedSpan,
): void => {
  state.soFarL = joinPlainLines(
    state.soFarL,
    pair.leftLines,
    state.l,
    span.endL,
  );
  state.soFarR = joinPlainLines(
    state.soFarR,
    pair.rightLines,
    state.r,
    span.endR,
  );
  state.listItemsL += countListItems(
    pair.leftLines,
    state.l,
    span.endL,
    isObsahListLine,
  );
  state.listItemsR += countListItems(
    pair.rightLines,
    state.r,
    span.endR,
    isObsahListLine,
  );
  if (span.endL - state.l > 1 || span.endR - state.r > 1) {
    state.hadWrap = true;
  }
  state.l = span.endL;
  state.r = span.endR;
};

type RegionStepOutcome = "continue" | "break" | "fail";

const advanceObsahNonListStep = (
  pair: ContextLinePair,
  state: ObsahState,
  uL: Extract<ContextLineUnit, { kind: "line" }>,
  uR: Extract<ContextLineUnit, { kind: "line" }>,
): RegionStepOutcome => {
  const { leftLines, rightLines, role, leftForeign, rightForeign } = pair;
  const stopLeft = (idx: number) =>
    obsahHitsRepeatedChapter(leftLines, idx, role, {
      soFar: state.soFarL,
      items: state.listItemsL,
      startsInline: state.startsInline,
    });
  const stopRight = (idx: number) =>
    obsahHitsRepeatedChapter(rightLines, idx, role, {
      soFar: state.soFarR,
      items: state.listItemsR,
      startsInline: state.startsInline,
    });
  if (sameLineInlines(uL.inlines, uR.inlines, leftForeign, rightForeign)) {
    const continues =
      hasFollowingListItemInRole(leftLines, {
        from: state.l + 1,
        role,
        predicate: isObsahListLine,
        stopAt: stopLeft,
      }) &&
      hasFollowingListItemInRole(rightLines, {
        from: state.r + 1,
        role,
        predicate: isObsahListLine,
        stopAt: stopRight,
      });
    if (!continues) {
      return "break";
    }
    recordObsahSpan(pair, state, { endL: state.l + 1, endR: state.r + 1 });
    return "continue";
  }
  const span = extendObsahSpan(pair, state);
  if (span === null) {
    return "break";
  }
  const spanItemsL = countListItems(
    leftLines,
    state.l,
    span.endL,
    isObsahListLine,
  );
  const spanItemsR = countListItems(
    rightLines,
    state.r,
    span.endR,
    isObsahListLine,
  );
  const continues =
    spanItemsL > 0 ||
    spanItemsR > 0 ||
    (hasFollowingListItemInRole(leftLines, {
      from: span.endL,
      role,
      predicate: isObsahListLine,
      stopAt: stopLeft,
    }) &&
      hasFollowingListItemInRole(rightLines, {
        from: span.endR,
        role,
        predicate: isObsahListLine,
        stopAt: stopRight,
      }));
  if (!continues) {
    return "break";
  }
  recordObsahSpan(pair, state, span);
  state.hadWrap = true;
  return "continue";
};

const advanceObsahStep = (
  pair: ContextLinePair,
  state: ObsahState,
): RegionStepOutcome => {
  const { leftLines, rightLines, role, leftForeign, rightForeign } = pair;
  const uL = leftLines[state.l];
  const uR = rightLines[state.r];
  if (
    uL?.kind !== "line" ||
    uR?.kind !== "line" ||
    uL.role !== role ||
    uR.role !== role
  ) {
    return "break";
  }
  if (
    obsahHitsRepeatedChapter(leftLines, state.l, role, {
      soFar: state.soFarL,
      items: state.listItemsL,
      startsInline: state.startsInline,
    }) ||
    obsahHitsRepeatedChapter(rightLines, state.r, role, {
      soFar: state.soFarR,
      items: state.listItemsR,
      startsInline: state.startsInline,
    })
  ) {
    return "break";
  }
  if (isObsahListLine(uL.plainText) || isObsahListLine(uR.plainText)) {
    const span = extendObsahSpan(pair, state);
    if (span === null) {
      return "fail";
    }
    recordObsahSpan(pair, state, span);
    return "continue";
  }
  if (
    BARE_LIST_MARKER.test(uL.plainText.trim()) &&
    BARE_LIST_MARKER.test(uR.plainText.trim()) &&
    sameLineInlines(uL.inlines, uR.inlines, leftForeign, rightForeign)
  ) {
    recordObsahSpan(pair, state, { endL: state.l + 1, endR: state.r + 1 });
    const bodySpan = extendObsahSpan(pair, state);
    if (bodySpan === null) {
      return "fail";
    }
    recordObsahSpan(pair, state, bodySpan);
    return "continue";
  }
  return advanceObsahNonListStep(pair, state, uL, uR);
};

const matchObsahRegion = (
  pair: ContextLinePair,
  { startL, startR }: LineStart,
): (AlignedSpan & { readonly chapterKey: string }) | null => {
  const firstL = pair.leftLines[startL];
  const firstR = pair.rightLines[startR];
  if (firstL?.kind !== "line" || firstR?.kind !== "line") {
    return null;
  }
  const state: ObsahState = {
    l: startL,
    r: startR,
    soFarL: "",
    soFarR: "",
    listItemsL: 0,
    listItemsR: 0,
    hadWrap: false,
    startsInline:
      INLINE_CONTENTS_START.test(firstL.plainText.trimStart()) ||
      INLINE_CONTENTS_START.test(firstR.plainText.trimStart()),
  };
  const opening = extendObsahSpan(pair, state);
  if (opening === null) {
    return null;
  }
  recordObsahSpan(pair, state, opening);

  while (state.l < pair.leftLines.length && state.r < pair.rightLines.length) {
    const outcome = advanceObsahStep(pair, state);
    if (outcome === "fail") {
      return null;
    }
    if (outcome === "break") {
      break;
    }
  }
  if (
    state.l <= startL ||
    state.r <= startR ||
    (state.hadWrap &&
      Math.max(state.listItemsL, state.listItemsR) < 2 &&
      !state.startsInline)
  ) {
    return null;
  }
  return {
    endL: state.l,
    endR: state.r,
    chapterKey: ` ${chapterKey(state.soFarL)} `,
  };
};

type PrintedListState = {
  l: number;
  r: number;
  listItemsL: number;
  listItemsR: number;
  hadWrap: boolean;
  prevWasNonList: boolean;
};

type PrintedListConfig = {
  readonly obsahChapterKey: string;
  readonly isItem: (text: string) => boolean;
  readonly stopChapterLeft: (idx: number) => boolean;
  readonly stopChapterRight: (idx: number) => boolean;
  readonly guards: AppendGuards;
};

const printedListConfigOf = (
  pair: ContextLinePair,
  obsahChapterKey: string,
): PrintedListConfig => {
  const stopChapterLeft = (idx: number) => {
    const unit = pair.leftLines[idx];
    return (
      unit?.kind !== "line" ||
      isChapterHeadingLine(unit.plainText, obsahChapterKey)
    );
  };
  const stopChapterRight = (idx: number) => {
    const unit = pair.rightLines[idx];
    return (
      unit?.kind !== "line" ||
      isChapterHeadingLine(unit.plainText, obsahChapterKey)
    );
  };
  return {
    obsahChapterKey,
    isItem: (text: string) => isPrintedListItem(text, obsahChapterKey),
    stopChapterLeft,
    stopChapterRight,
    guards: {
      canAppendLeft: (idx) => !stopChapterLeft(idx),
      canAppendRight: (idx) => !stopChapterRight(idx),
    },
  };
};

const advancePrintedListNonListStep = (
  pair: ContextLinePair,
  state: PrintedListState,
  cfg: PrintedListConfig,
  units: {
    readonly uL: Extract<ContextLineUnit, { kind: "line" }>;
    readonly uR: Extract<ContextLineUnit, { kind: "line" }>;
  },
): RegionStepOutcome => {
  const { leftLines, rightLines, role, leftForeign, rightForeign } = pair;
  if (
    sameLineInlines(
      units.uL.inlines,
      units.uR.inlines,
      leftForeign,
      rightForeign,
    )
  ) {
    const continues =
      hasFollowingListItemInRole(leftLines, {
        from: state.l + 1,
        role,
        predicate: cfg.isItem,
        stopAt: cfg.stopChapterLeft,
      }) &&
      hasFollowingListItemInRole(rightLines, {
        from: state.r + 1,
        role,
        predicate: cfg.isItem,
        stopAt: cfg.stopChapterRight,
      });
    if (!continues) {
      return "break";
    }
    state.l += 1;
    state.r += 1;
    state.prevWasNonList = true;
    return "continue";
  }
  const span = extendToEqualInlines(
    pair,
    { startL: state.l, startR: state.r },
    cfg.guards,
  );
  if (span === null) {
    return "break";
  }
  const spanItemsL = countListItems(leftLines, state.l, span.endL, cfg.isItem);
  const spanItemsR = countListItems(rightLines, state.r, span.endR, cfg.isItem);
  const continues =
    spanItemsL > 0 ||
    spanItemsR > 0 ||
    (hasFollowingListItemInRole(leftLines, {
      from: span.endL,
      role,
      predicate: cfg.isItem,
      stopAt: cfg.stopChapterLeft,
    }) &&
      hasFollowingListItemInRole(rightLines, {
        from: span.endR,
        role,
        predicate: cfg.isItem,
        stopAt: cfg.stopChapterRight,
      }));
  if (!continues) {
    return "break";
  }
  state.listItemsL += spanItemsL;
  state.listItemsR += spanItemsR;
  state.hadWrap = true;
  state.l = span.endL;
  state.r = span.endR;
  state.prevWasNonList = spanItemsL === 0 && spanItemsR === 0;
  return "continue";
};

const advancePrintedListStep = (
  pair: ContextLinePair,
  state: PrintedListState,
  cfg: PrintedListConfig,
): RegionStepOutcome => {
  const { leftLines, rightLines, role, leftForeign, rightForeign } = pair;
  const uL = leftLines[state.l];
  const uR = rightLines[state.r];
  if (
    uL?.kind !== "line" ||
    uR?.kind !== "line" ||
    uL.role !== role ||
    uR.role !== role ||
    isChapterHeadingLine(uL.plainText, cfg.obsahChapterKey) ||
    isChapterHeadingLine(uR.plainText, cfg.obsahChapterKey)
  ) {
    return "break";
  }
  if (cfg.isItem(uL.plainText) || cfg.isItem(uR.plainText)) {
    if (
      state.prevWasNonList &&
      (RESTARTED_NUMBERED_ITEM.test(uL.plainText.trim()) ||
        RESTARTED_NUMBERED_ITEM.test(uR.plainText.trim()))
    ) {
      return "break";
    }
    const span = extendToEqualInlines(
      pair,
      { startL: state.l, startR: state.r },
      cfg.guards,
    );
    if (span === null) {
      return "fail";
    }
    state.listItemsL += countListItems(
      leftLines,
      state.l,
      span.endL,
      cfg.isItem,
    );
    state.listItemsR += countListItems(
      rightLines,
      state.r,
      span.endR,
      cfg.isItem,
    );
    if (span.endL - state.l > 1 || span.endR - state.r > 1) {
      state.hadWrap = true;
    }
    state.l = span.endL;
    state.r = span.endR;
    state.prevWasNonList = false;
    return "continue";
  }
  if (
    isBarePrintedListMarker(leftLines, state.l, role, cfg.obsahChapterKey) &&
    isBarePrintedListMarker(rightLines, state.r, role, cfg.obsahChapterKey) &&
    sameLineInlines(uL.inlines, uR.inlines, leftForeign, rightForeign)
  ) {
    if (
      state.prevWasNonList &&
      (BARE_RESTARTED_NUMBERED_ITEM.test(uL.plainText.trim()) ||
        BARE_RESTARTED_NUMBERED_ITEM.test(uR.plainText.trim()))
    ) {
      return "break";
    }
    const bodySpan = extendToEqualInlines(
      pair,
      { startL: state.l + 1, startR: state.r + 1 },
      cfg.guards,
    );
    if (bodySpan === null) {
      return "fail";
    }
    state.listItemsL += countListItems(
      leftLines,
      state.l + 1,
      bodySpan.endL,
      cfg.isItem,
    );
    state.listItemsR += countListItems(
      rightLines,
      state.r + 1,
      bodySpan.endR,
      cfg.isItem,
    );
    if (
      bodySpan.endL - (state.l + 1) > 1 ||
      bodySpan.endR - (state.r + 1) > 1
    ) {
      state.hadWrap = true;
    }
    state.l = bodySpan.endL;
    state.r = bodySpan.endR;
    state.prevWasNonList = false;
    return "continue";
  }
  return advancePrintedListNonListStep(pair, state, cfg, { uL, uR });
};

const matchPrintedListRegion = (
  pair: ContextLinePair,
  { startL, startR }: LineStart,
  obsahChapterKey: string,
): AlignedSpan | null => {
  const cfg = printedListConfigOf(pair, obsahChapterKey);
  const state: PrintedListState = {
    l: startL,
    r: startR,
    listItemsL: 0,
    listItemsR: 0,
    hadWrap: false,
    prevWasNonList: false,
  };
  while (state.l < pair.leftLines.length && state.r < pair.rightLines.length) {
    const outcome = advancePrintedListStep(pair, state, cfg);
    if (outcome === "fail") {
      return null;
    }
    if (outcome === "break") {
      break;
    }
  }
  if (
    state.l <= startL ||
    state.r <= startR ||
    (state.hadWrap && Math.max(state.listItemsL, state.listItemsR) < 2)
  ) {
    return null;
  }
  return { endL: state.l, endR: state.r };
};

const matchIntroListSpan = (
  pair: ContextLinePair,
  start: LineStart,
  obsahChapterKey: string,
): AlignedSpan | null => {
  const cfg = printedListConfigOf(pair, obsahChapterKey);
  const span = extendToEqualInlines(pair, start, cfg.guards);
  if (span === null) {
    return null;
  }
  const items = Math.max(
    countListItems(pair.leftLines, start.startL, span.endL, cfg.isItem),
    countListItems(pair.rightLines, start.startR, span.endR, cfg.isItem),
  );
  return items >= 2 ? span : null;
};

type ContextBlockCompare = {
  readonly left: readonly Block[];
  readonly right: readonly Block[];
  readonly leftForeign: ForeignHrefPredicate;
  readonly rightForeign: ForeignHrefPredicate;
  readonly initialObsahChapterKey?: string;
};

const sameContextBlocks = ({
  left,
  right,
  leftForeign,
  rightForeign,
  initialObsahChapterKey = "",
}: ContextBlockCompare): boolean => {
  // Preserve the exact pre-existing comparison so no previously composable pair regresses.
  if (sameBlocks(left, right, commonContextKey)) {
    return true;
  }
  const leftLines = expandContextLines(left);
  const rightLines = expandContextLines(right);
  let i = 0;
  let j = 0;
  let obsahChapterKey = initialObsahChapterKey;

  while (i < leftLines.length && j < rightLines.length) {
    const leftUnit = leftLines[i];
    const rightUnit = rightLines[j];
    if (leftUnit === undefined || rightUnit === undefined) {
      return false;
    }
    if (leftUnit.kind !== "line" || rightUnit.kind !== "line") {
      if (
        !sameNonLineContextUnit(leftUnit, rightUnit, leftForeign, rightForeign)
      ) {
        return false;
      }
      i += 1;
      j += 1;
      continue;
    }
    if (leftUnit.role !== rightUnit.role) {
      return false;
    }
    const pair: ContextLinePair = {
      leftLines,
      rightLines,
      role: leftUnit.role,
      leftForeign,
      rightForeign,
    };
    if (
      CONTENTS_START.test(leftUnit.plainText.trimStart()) &&
      CONTENTS_START.test(rightUnit.plainText.trimStart())
    ) {
      const matched = matchObsahRegion(pair, { startL: i, startR: j });
      if (matched !== null && matched.endL > i && matched.endR > j) {
        obsahChapterKey =
          obsahChapterKey === ""
            ? matched.chapterKey
            : `${obsahChapterKey}${matched.chapterKey}`;
        i = matched.endL;
        j = matched.endR;
        continue;
      }
    }
    if (
      isPrintedListItem(leftUnit.plainText, obsahChapterKey) ||
      isPrintedListItem(rightUnit.plainText, obsahChapterKey) ||
      isBarePrintedListMarker(leftLines, i, leftUnit.role, obsahChapterKey) ||
      isBarePrintedListMarker(rightLines, j, rightUnit.role, obsahChapterKey)
    ) {
      const matched = matchPrintedListRegion(
        pair,
        { startL: i, startR: j },
        obsahChapterKey,
      );
      if (matched !== null && matched.endL > i && matched.endR > j) {
        i = matched.endL;
        j = matched.endR;
        continue;
      }
    }
    if (
      sameLineInlines(
        leftUnit.inlines,
        rightUnit.inlines,
        leftForeign,
        rightForeign,
      )
    ) {
      i += 1;
      j += 1;
      continue;
    }
    // Single-line intro + list beside multi-line intro + list (accepted only
    // when the matched span itself carries at least two printed list items).
    const introListSpan = matchIntroListSpan(
      pair,
      { startL: i, startR: j },
      obsahChapterKey,
    );
    if (
      introListSpan !== null &&
      introListSpan.endL > i &&
      introListSpan.endR > j
    ) {
      i = introListSpan.endL;
      j = introListSpan.endR;
      continue;
    }
    return false;
  }

  return i === leftLines.length && j === rightLines.length;
};

const sameBlocks = (
  left: readonly Block[],
  right: readonly Block[],
  keyOf = commonBlockKey,
) =>
  left.length === right.length &&
  left.every((block, index) => {
    const other = right.at(index);
    return other !== undefined && keyOf(block) === keyOf(other);
  });

type SectionFragmentContext = {
  readonly isForeignHref: ForeignHrefPredicate;
  readonly prefix: readonly Block[];
  readonly suffix: readonly Block[];
};

const allFragmentsShareContext = (
  first: SectionFragmentContext,
  fragments: readonly SectionFragmentContext[],
): boolean => {
  const firstLinkedPrefix = fragments.find(({ prefix, isForeignHref }) =>
    hasForeignLinksInBlocks(prefix, isForeignHref),
  );
  const firstLinkedSuffix = fragments.find(({ suffix, isForeignHref }) =>
    hasForeignLinksInBlocks(suffix, isForeignHref),
  );
  const suffixObsahChapterKey = extractObsahChapterKey(first.prefix);
  return fragments.every(
    ({ prefix, suffix, isForeignHref }) =>
      sameContextBlocks({
        left: first.prefix,
        right: prefix,
        leftForeign: first.isForeignHref,
        rightForeign: isForeignHref,
      }) &&
      sameContextBlocks({
        left: first.suffix,
        right: suffix,
        leftForeign: first.isForeignHref,
        rightForeign: isForeignHref,
        initialObsahChapterKey: suffixObsahChapterKey,
      }) &&
      (firstLinkedPrefix === undefined ||
        !hasForeignLinksInBlocks(prefix, isForeignHref) ||
        sameContextBlocks({
          left: firstLinkedPrefix.prefix,
          right: prefix,
          leftForeign: firstLinkedPrefix.isForeignHref,
          rightForeign: isForeignHref,
        })) &&
      (firstLinkedSuffix === undefined ||
        !hasForeignLinksInBlocks(suffix, isForeignHref) ||
        sameContextBlocks({
          left: firstLinkedSuffix.suffix,
          right: suffix,
          leftForeign: firstLinkedSuffix.isForeignHref,
          rightForeign: isForeignHref,
          initialObsahChapterKey: suffixObsahChapterKey,
        })),
  );
};

/** Parts are retained snapshots, never publisher calls or inferred missing sections. */
export const composeCollectionDocument = ({
  decisionId,
  identity,
  publications,
}: ComposeCollectionDocumentOptions): Result<
  ComposedCollectionDocument,
  CollectionDocumentCompositionError
> => {
  const byKey = new Map<string, (typeof publications)[number]>();
  for (const loaded of publications) {
    byKey.set(publicationKey(loaded.publication), loaded);
  }
  if (byKey.size !== publications.length) {
    return Result.err(
      new CollectionDocumentCompositionError({
        message: "A collection publication was supplied more than once",
        reason: "duplicate-publication",
      }),
    );
  }
  const plan = planCollectionDocument(
    publications.map(({ publication }) => publication),
  );
  if (plan === null) {
    return Result.err(
      new CollectionDocumentCompositionError({
        message: "No collection publication was supplied",
        reason: "missing-publication",
      }),
    );
  }
  const loadedOf = (publication: CollectionPublication) =>
    byKey.get(publicationKey(publication)) ??
    panic("Lost a selected collection payload");
  switch (plan.extent) {
    case "complete": {
      const { payload } = loadedOf(plan.publications[0]);
      return storedPayloadCarriesDocument(payload)
        ? Result.ok({ plan, payload, contextLayouts: [] })
        : Result.err(
            new CollectionDocumentCompositionError({
              message: "An explicit complete edition has no retained body",
              reason: "empty-complete",
            }),
          );
    }
    case "unclassified":
      return Result.ok({
        plan,
        payload: loadedOf(plan.publications[0]).payload,
        contextLayouts: [],
      });
    case "section": {
      const fragments = [];
      for (const publication of plan.publications) {
        const { payload } = loadedOf(publication);
        const { firstBlock, afterLastBlock } = publication.documentPart;
        if (
          !hasReadableAst(payload.ast) ||
          firstBlock >= afterLastBlock ||
          afterLastBlock > payload.ast.blocks.length
        ) {
          return Result.err(
            new CollectionDocumentCompositionError({
              message:
                "Collection offsets do not select retained document blocks",
              reason: "invalid-section",
            }),
          );
        }
        if (payload.ast.metadata.type === "guidance") {
          return Result.err(
            new CollectionDocumentCompositionError({
              message:
                "A collection section does not contain decision metadata",
              reason: "document-kind",
            }),
          );
        }
        fragments.push({
          publication,
          isForeignHref: foreignHrefPredicateOf(publication),
          statutes: payload.ast.metadata.statutes,
          prefix: payload.ast.blocks.slice(0, firstBlock),
          section: payload.ast.blocks.slice(firstBlock, afterLastBlock),
          suffix: payload.ast.blocks.slice(afterLastBlock),
        });
      }
      const first = fragments.at(0) ?? panic("Selected no collection sections");
      if (!allFragmentsShareContext(first, fragments)) {
        return Result.err(
          new CollectionDocumentCompositionError({
            message:
              "Collection parts disagree about their shared document context",
            reason: "common-context-conflict",
          }),
        );
      }
      const sections = new Map<number, readonly Block[]>();
      for (const { publication, section } of fragments) {
        const ordinal = publication.documentPart.sectionNumber;
        const previous = sections.get(ordinal);
        if (previous !== undefined && !sameBlocks(previous, section)) {
          return Result.err(
            new CollectionDocumentCompositionError({
              message: "Collection posts disagree about one printed section",
              reason: "section-conflict",
            }),
          );
        }
        sections.set(ordinal, section);
      }
      const blocks = withUniqueBlockIdentities([
        ...first.prefix,
        ...[...sections.values()].flat(),
        ...first.suffix,
      ]);
      const layouts = fragments.map(({ publication, prefix, suffix }) => ({
        publication,
        sha256: sha256Hex(
          JSON.stringify([
            prefix.map(commonBlockKey),
            suffix.map(commonBlockKey),
          ]),
        ),
      }));
      const displayed = (
        layouts.at(0) ?? panic("Lost the displayed collection context")
      ).sha256;
      const contextLayouts =
        new Set(layouts.map(({ sha256 }) => sha256)).size === 1
          ? []
          : layouts.map(({ publication, sha256 }) => ({
              publication,
              sha256,
              representation:
                sha256 === displayed
                  ? COLLECTION_CONTEXT_REPRESENTATION.DISPLAYED
                  : COLLECTION_CONTEXT_REPRESENTATION.ALTERNATE_WRAPPING,
            }));
      return Result.ok({
        plan,
        contextLayouts,
        payload: {
          text: blocks.map(({ plainText }) => plainText).join("\n\n"),
          sections: sectionsFromAst(blocks),
          ast: {
            version: 1,
            source: {
              system: "collection-document-composition",
              documentId: decisionId,
              webUrl: "",
              printUrl: "",
            },
            metadata: {
              caseNumber: identity.caseNumber,
              ecli: identity.ecli,
              court: identity.court,
              decisionDate: identity.decisionDate,
              decisionType: identity.decisionType,
              keywords: [
                ...new Set(
                  plan.publications.flatMap(
                    ({ documentPart }) => documentPart.keywords,
                  ),
                ),
              ],
              statutes: [
                ...new Set(fragments.flatMap(({ statutes }) => statutes)),
              ],
            },
            blocks,
          },
        },
      });
    }
    default:
      plan satisfies never;
      return panic("Unhandled collection document plan");
  }
};

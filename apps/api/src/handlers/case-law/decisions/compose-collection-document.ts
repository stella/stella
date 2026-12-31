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
const NON_ROMAN_LIST_ITEM_START = /^(?:\d+[.)]|[a-z][.)]|[•‣▪])\s/u;
const RESTARTED_NUMBERED_ITEM = /^1[.)]\s/u;
const CONTENTS_START = /^OBSAH(?:\s|$)/u;
const INLINE_CONTENTS_START = /^OBSAH\s+I\./iu;
const ROMAN_CHAPTER_LINE = /^i{1,3}\s+\p{L}/u;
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

type ContextUnit =
  | {
      readonly kind: "line" | "wrapped-run";
      readonly role: ParagraphBlock["role"];
      readonly inlines: readonly Inline[];
    }
  | {
      readonly kind: "reasons-heading";
      readonly inlines: readonly Inline[];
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

const contentsLineRunEnd = (
  lines: readonly ContextLineUnit[],
  start: number,
  role: ParagraphBlock["role"],
  startsInlineObsah: boolean,
): number => {
  let soFar = "";
  let listLines = 0;
  let lastItemEnd = start;
  for (let index = start; index < lines.length; index += 1) {
    const unit = lines[index];
    if (unit?.kind !== "line" || unit.role !== role) {
      break;
    }
    if (
      index > start &&
      (listLines >= 2 || startsInlineObsah) &&
      repeatsContentsChapterLine(lines, index, role, ` ${chapterKey(soFar)} `)
    ) {
      return index;
    }
    soFar = soFar === "" ? unit.plainText : `${soFar}\n${unit.plainText}`;
    if (LIST_ITEM_START.test(unit.plainText.trim())) {
      listLines += 1;
      lastItemEnd = index + 1;
    }
  }
  return listLines >= 2 && lastItemEnd > start ? lastItemEnd : start + 1;
};

const printedListLineRunEnd = (
  lines: readonly ContextLineUnit[],
  start: number,
  role: ParagraphBlock["role"],
): number => {
  let listLines = 0;
  let lastItemEnd = start;
  let nonListStreak = 0;
  for (let index = start; index < lines.length; index += 1) {
    const unit = lines[index];
    if (unit?.kind !== "line" || unit.role !== role) {
      break;
    }
    const trimmed = unit.plainText.trim();
    if (index > start && ROMAN_CHAPTER_LINE.test(chapterKey(trimmed))) {
      break;
    }
    if (NON_ROMAN_LIST_ITEM_START.test(trimmed)) {
      if (nonListStreak > 0 && RESTARTED_NUMBERED_ITEM.test(trimmed)) {
        break;
      }
      listLines += 1;
      lastItemEnd = index + 1;
      nonListStreak = 0;
    } else {
      nonListStreak += 1;
    }
  }
  return listLines >= 2 && lastItemEnd > start ? lastItemEnd : start + 1;
};

/**
 * Group contents lists (`OBSAH`) and printed lists across line wraps while
 * keeping every other line boundary strict.
 */
const groupContextUnits = (blocks: readonly Block[]): ContextUnit[] => {
  const lines = expandContextLines(blocks);
  const units: ContextUnit[] = [];
  for (let index = 0; index < lines.length;) {
    const unit = lines[index];
    if (unit === undefined) {
      break;
    }
    if (unit.kind !== "line") {
      units.push(unit);
      index += 1;
      continue;
    }
    const trimmed = unit.plainText.trimStart();
    if (CONTENTS_START.test(trimmed)) {
      const startsInlineObsah = INLINE_CONTENTS_START.test(trimmed);
      const end = contentsLineRunEnd(
        lines,
        index,
        unit.role,
        startsInlineObsah,
      );
      if (end > index + 1 || startsInlineObsah) {
        const runInlines = lines
          .slice(index, end)
          .flatMap((entry) => (entry.kind === "line" ? [entry.inlines] : []));
        units.push({
          kind: "wrapped-run",
          role: unit.role,
          inlines: joinLineRunInlines(runInlines),
        });
        index = end;
        continue;
      }
    } else if (NON_ROMAN_LIST_ITEM_START.test(trimmed)) {
      const end = printedListLineRunEnd(lines, index, unit.role);
      if (end > index + 1) {
        const runInlines = lines
          .slice(index, end)
          .flatMap((entry) => (entry.kind === "line" ? [entry.inlines] : []));
        units.push({
          kind: "wrapped-run",
          role: unit.role,
          inlines: joinLineRunInlines(runInlines),
        });
        index = end;
        continue;
      }
    }
    units.push({ kind: "line", role: unit.role, inlines: unit.inlines });
    index += 1;
  }
  return units;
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

const sameContextUnit = (
  left: ContextUnit,
  right: ContextUnit,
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
  return (
    left.role === right.role &&
    sameLineInlines(left.inlines, right.inlines, leftForeign, rightForeign)
  );
};

const sameContextBlocks = (
  left: readonly Block[],
  right: readonly Block[],
  leftForeign: ForeignHrefPredicate,
  rightForeign: ForeignHrefPredicate,
): boolean => {
  // Preserve the exact pre-existing comparison so no previously composable pair regresses.
  if (sameBlocks(left, right, commonContextKey)) {
    return true;
  }
  const leftUnits = groupContextUnits(left);
  const rightUnits = groupContextUnits(right);
  return (
    leftUnits.length === rightUnits.length &&
    leftUnits.every((unit, index) => {
      const other = rightUnits.at(index);
      return (
        other !== undefined &&
        sameContextUnit(unit, other, leftForeign, rightForeign)
      );
    })
  );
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
  return fragments.every(
    ({ prefix, suffix, isForeignHref }) =>
      sameContextBlocks(
        first.prefix,
        prefix,
        first.isForeignHref,
        isForeignHref,
      ) &&
      sameContextBlocks(
        first.suffix,
        suffix,
        first.isForeignHref,
        isForeignHref,
      ) &&
      (firstLinkedPrefix === undefined ||
        !hasForeignLinksInBlocks(prefix, isForeignHref) ||
        sameContextBlocks(
          firstLinkedPrefix.prefix,
          prefix,
          firstLinkedPrefix.isForeignHref,
          isForeignHref,
        )) &&
      (firstLinkedSuffix === undefined ||
        !hasForeignLinksInBlocks(suffix, isForeignHref) ||
        sameContextBlocks(
          firstLinkedSuffix.suffix,
          suffix,
          firstLinkedSuffix.isForeignHref,
          isForeignHref,
        )),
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

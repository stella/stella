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
const CONTENTS_START = /^OBSAH(?:\s|$)/u;
const ROMAN_CHAPTER_LINE = /^i{1,3}\s+\p{L}/u;
const BARE_ROMAN_MARKER = /^[IVX]+\.?$/iu;

const chapterKey = (value: string): string =>
  value
    .replaceAll(".", "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLocaleLowerCase("cs");

const isMergeableContextParagraph = (
  block: Block | undefined,
): block is ParagraphBlock =>
  block !== undefined &&
  block.type === "paragraph" &&
  (block.role === undefined || block.role === "apparatus") &&
  block.listDepth === undefined &&
  block.number === undefined &&
  block.note === undefined;

const countListLines = (text: string, pattern: RegExp): number =>
  text.split("\n").filter((line) => pattern.test(line.trim())).length;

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
): boolean =>
  left.type === right.type &&
  (left.type !== "link" || (right.type === "link" && left.href === right.href));

const appendInlineRun = (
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
    appendInlineRun(mergedChildren, first.children);
    target[target.length - 1] = { ...last, children: mergedChildren };
    pushEach(target, addition.slice(1));
    return;
  }
  target.push({ type: "line-break" });
  pushEach(target, addition);
};

const canonicalRunKey = (run: readonly ParagraphBlock[]): string => {
  const [first, ...rest] = run;
  if (first === undefined) {
    return panic("Expected a non-empty context paragraph run");
  }
  const joined: Inline[] = [...first.inlines];
  for (const block of rest) {
    appendInlineRun(joined, block.inlines);
  }
  const inlines = mergeTextRuns(
    rewriteInlineWhitespace(
      mapInlineText(joined, (text) => text.replace(/\s+/gu, " ")),
      (text) => text.replace(/\s+/gu, " ").trim(),
    ),
  );
  return commonBlockKey({ ...first, inlines, plainText: plainTextOf(inlines) });
};

const repeatsContentsChapter = (
  blocks: readonly Block[],
  index: number,
  role: ParagraphBlock["role"],
  soFarChapterKey: string,
): boolean => {
  const block = blocks[index];
  if (!isMergeableContextParagraph(block) || block.role !== role) {
    return false;
  }
  const single = chapterKey(block.plainText);
  if (
    ROMAN_CHAPTER_LINE.test(single) &&
    soFarChapterKey.includes(` ${single} `)
  ) {
    return true;
  }
  if (!BARE_ROMAN_MARKER.test(block.plainText.trim())) {
    return false;
  }
  const next = blocks[index + 1];
  if (!isMergeableContextParagraph(next) || next.role !== role) {
    return false;
  }
  const paired = chapterKey(`${block.plainText} ${next.plainText}`);
  return (
    ROMAN_CHAPTER_LINE.test(paired) && soFarChapterKey.includes(` ${paired} `)
  );
};

const contentsRunEnd = (
  blocks: readonly Block[],
  start: number,
  role: ParagraphBlock["role"],
): number => {
  let soFar = "";
  let listLines = 0;
  let lastItemEnd = start;
  for (let index = start; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!isMergeableContextParagraph(block) || block.role !== role) {
      break;
    }
    if (
      index > start &&
      listLines >= 2 &&
      repeatsContentsChapter(blocks, index, role, ` ${chapterKey(soFar)} `)
    ) {
      return index;
    }
    soFar = soFar === "" ? block.plainText : `${soFar}\n${block.plainText}`;
    const items = countListLines(block.plainText, LIST_ITEM_START);
    listLines += items;
    if (items > 0) {
      lastItemEnd = index + 1;
    }
  }
  return listLines >= 2 && lastItemEnd > start ? lastItemEnd : start + 1;
};

const printedListRunEnd = (
  blocks: readonly Block[],
  start: number,
  role: ParagraphBlock["role"],
): number => {
  let listLines = 0;
  let lastItemEnd = start;
  for (let index = start; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!isMergeableContextParagraph(block) || block.role !== role) {
      break;
    }
    const items = countListLines(block.plainText, NON_ROMAN_LIST_ITEM_START);
    listLines += items;
    if (items > 0) {
      lastItemEnd = index + 1;
    }
  }
  return listLines >= 2 && lastItemEnd > start ? lastItemEnd : start + 1;
};

/**
 * Shared context compares contents lists and printed lists by their words and
 * inline marks regardless of how lines were cut into blocks, while keeping all
 * other blocks strict.
 */
const commonContextKeys = (blocks: readonly Block[]): string[] => {
  const keys: string[] = [];
  for (let index = 0; index < blocks.length;) {
    const block = blocks[index];
    if (block === undefined) {
      break;
    }
    if (!isMergeableContextParagraph(block)) {
      keys.push(commonBlockKey(block));
      index += 1;
      continue;
    }
    const trimmed = block.plainText.trimStart();
    if (CONTENTS_START.test(trimmed)) {
      const end = contentsRunEnd(blocks, index, block.role);
      const run = blocks.slice(index, end).filter(isMergeableContextParagraph);
      if (
        run.length > 1 ||
        countListLines(block.plainText, LIST_ITEM_START) >= 2
      ) {
        keys.push(canonicalRunKey(run));
        index = end;
        continue;
      }
    } else if (NON_ROMAN_LIST_ITEM_START.test(trimmed)) {
      const end = printedListRunEnd(blocks, index, block.role);
      if (end > index + 1) {
        keys.push(
          canonicalRunKey(
            blocks.slice(index, end).filter(isMergeableContextParagraph),
          ),
        );
        index = end;
        continue;
      }
    }
    keys.push(commonContextKey(block));
    index += 1;
  }
  return keys;
};

const sameContextBlocks = (
  left: readonly Block[],
  right: readonly Block[],
): boolean => {
  const leftKeys = commonContextKeys(left);
  const rightKeys = commonContextKeys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys.at(index))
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
          statutes: payload.ast.metadata.statutes,
          prefix: payload.ast.blocks.slice(0, firstBlock),
          section: payload.ast.blocks.slice(firstBlock, afterLastBlock),
          suffix: payload.ast.blocks.slice(afterLastBlock),
        });
      }
      const first = fragments.at(0) ?? panic("Selected no collection sections");
      if (
        fragments.some(
          ({ prefix, suffix }) =>
            !sameContextBlocks(first.prefix, prefix) ||
            !sameContextBlocks(first.suffix, suffix),
        )
      ) {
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

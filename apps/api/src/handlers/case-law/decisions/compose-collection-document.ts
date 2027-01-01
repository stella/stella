import { panic, Result, TaggedError } from "better-result";

import { COLLECTION_CONTEXT_REPRESENTATION } from "@stll/api-contract/case-law-body-source";
import type {
  CollectionContextLayout,
  DecisionBodySource,
} from "@stll/api-contract/case-law-body-source";
import { compareCodeUnit } from "@stll/collation";
import { declareFingerprintFields } from "@stll/errors";
import type {
  Block,
  DecisionMetadata,
  Inline,
  InlineLink,
} from "@stll/legal-ast/document-ast";
import {
  hasInlineChildren,
  hasReadableAst,
  plainTextOf,
  withUniqueBlockIdentities,
} from "@stll/legal-ast/document-ast";
import { sectionsFromAst } from "@stll/legal-ast/sections-from-ast";
import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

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
  parserVersion?: number | null | undefined;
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

// Block identities are local to a post; used to fingerprint displayed vs alternate layouts.
const commonBlockKey = ({ id: _id, anchorId: _anchorId, ...content }: Block) =>
  JSON.stringify(sortDeep(content));

const RAISED_DIGITS = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const PLAIN_DIGITS = "0123456789";
const UNICODE_RAISED_AFTER_DIGIT_RE =
  /(?<=\d)([⁰¹²³⁴⁵⁶⁷⁸⁹]+)(?![⁰¹²³⁴⁵⁶⁷⁸⁹⁾])/gu;
const TYPED_RAISED_AFTER_DIGIT_RE = /(?<=\d)\^(\d+)(?![\d⁾])/gu;
const FOOTNOTE_CALL_TEXT_RE =
  /^\s*(?:\d{1,4}|[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,4}|\[\d{1,4}\]|\d{1,4}[)⁾]|[⁰¹²³⁴⁵⁶⁷⁸⁹]{1,4}⁾|[*†‡§]+)\s*$/u;

const plainRaisedDigits = (digits: string): string =>
  digits.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/gu, (ch) =>
    PLAIN_DIGITS.charAt(RAISED_DIGITS.indexOf(ch)),
  );

const containsSuperscript = (nodes: readonly Inline[]): boolean =>
  nodes.some(
    (node) =>
      node.type === "superscript" ||
      (hasInlineChildren(node) && containsSuperscript(node.children)),
  );

/** In-document footnote call links keep a token boundary from adjacent numbers. */
const isFootnoteCallLink = (inline: InlineLink): boolean =>
  inline.href.startsWith("#") &&
  (containsSuperscript(inline.children) ||
    FOOTNOTE_CALL_TEXT_RE.test(plainTextOf(inline.children)));

type WordToken =
  | {
      readonly kind: "word";
      /** Printed characters with any raised numeric index folded to plain digits. */
      readonly plain: string;
      /** Canonical raised form (`10^2`) when explicitly raised after a digit, else null. */
      readonly raised: string | null;
    }
  | {
      readonly kind: "paragraph-number";
      readonly digits: string;
    }
  | {
      readonly kind: "image";
      readonly src: string;
    };

type WordPiece = { readonly text: string; readonly superscript: boolean };

const finalizeWord = (pieces: readonly WordPiece[]): WordToken => {
  let tagged = "";
  let inNumericSuperscript = false;
  for (let i = 0; i < pieces.length; i += 1) {
    const piece = pieces[i];
    if (piece === undefined) {
      continue;
    }
    const next = pieces[i + 1];
    const followedByRaisedParen = next?.text.startsWith("⁾") === true;
    if (
      piece.superscript &&
      /^\d+$/u.test(piece.text) &&
      /\d$/u.test(tagged) &&
      !followedByRaisedParen
    ) {
      tagged += inNumericSuperscript ? piece.text : `^${piece.text}`;
      inNumericSuperscript = true;
    } else {
      inNumericSuperscript = false;
      tagged += piece.text;
    }
  }
  const canonical = tagged.replace(
    UNICODE_RAISED_AFTER_DIGIT_RE,
    (_match, raised: string) => `^${plainRaisedDigits(raised)}`,
  );
  const plain = canonical.replace(TYPED_RAISED_AFTER_DIGIT_RE, "$1");
  return {
    kind: "word",
    plain,
    raised: plain === canonical ? null : canonical,
  };
};

const pushInlineTokens = (
  inlines: readonly Inline[],
  out: WordToken[],
): void => {
  const pieces: WordPiece[] = [];
  const flush = (): void => {
    if (pieces.length === 0) {
      return;
    }
    out.push(finalizeWord(pieces));
    pieces.length = 0;
  };
  const walk = (nodes: readonly Inline[], superscript: boolean): void => {
    for (const node of nodes) {
      if (node.type === "text") {
        if (node.kind === "image") {
          flush();
          out.push({ kind: "word", plain: node.text, raised: null });
        } else {
          for (const part of node.text.split(/(\s+)/u)) {
            if (part === "") {
              continue;
            }
            if (/^\s+$/u.test(part)) {
              flush();
            } else {
              pieces.push({ text: part, superscript });
            }
          }
        }
        continue;
      }
      if (node.type === "line-break") {
        flush();
        continue;
      }
      if (node.type === "page-anchor") {
        continue;
      }
      if (node.type === "gap") {
        flush();
        walk(node.children, false);
        flush();
        continue;
      }
      if (node.type === "link" && isFootnoteCallLink(node)) {
        flush();
        walk(node.children, false);
        flush();
        continue;
      }
      walk(node.children, node.type === "superscript" ? true : superscript);
    }
  };
  walk(inlines, false);
  flush();
};

/**
 * Extract only printed words, numbers and signs in reading order.
 * Spaces, inline marks and block borders separate tokens without becoming
 * tokens themselves; table cell borders and footnote markers never glue
 * adjacent numbers together.
 */
const extractWordStream = (blocks: readonly Block[]): WordToken[] => {
  const out: WordToken[] = [];
  let activeNoteId: string | undefined;
  for (const block of blocks) {
    const note =
      block.type === "paragraph" || block.type === "table"
        ? block.note
        : undefined;
    if (note?.type === "footnote") {
      if (note.noteId === undefined || note.noteId !== activeNoteId) {
        pushInlineTokens([{ type: "text", text: note.label }], out);
      }
      activeNoteId = note.noteId;
    } else {
      activeNoteId = undefined;
    }
    switch (block.type) {
      case "heading":
        pushInlineTokens(block.inlines, out);
        break;
      case "paragraph":
        if (block.number !== undefined) {
          out.push({ kind: "paragraph-number", digits: String(block.number) });
        }
        pushInlineTokens(block.inlines, out);
        break;
      case "table":
        for (const row of block.rows) {
          for (const cell of row) {
            pushInlineTokens(cell.inlines, out);
          }
        }
        break;
      case "image":
        out.push({ kind: "image", src: block.src });
        pushInlineTokens([{ type: "text", text: block.plainText }], out);
        break;
      default:
        block satisfies never;
        return panic("Unhandled document block type");
    }
  }
  return out;
};

const matchesPrintedParagraphMarker = (
  plain: string,
  digits: string,
): boolean =>
  plain === `${digits}.` || plain === `${digits})` || plain === `[${digits}]`;

/**
 * Order-independent, linear word-stream equality across all posts in a group.
 * Plain tokens must match verbatim; a structured paragraph number matches
 * `${n}.`, `${n})`, or `[${n}]` (while differing plain markers never match each
 * other); raised numeric indices (`10^2`) match unraised digits (`102`) while
 * two competing raised forms (`10^2` vs `1^02`) conflict.
 */
const sameWordStreams = (
  streams: readonly (readonly WordToken[])[],
): boolean => {
  const first = streams[0];
  if (first === undefined || streams.length <= 1) {
    return true;
  }
  const { length } = first;
  if (streams.some((stream) => stream.length !== length)) {
    return false;
  }
  for (let i = 0; i < length; i += 1) {
    let wordPlain: string | undefined;
    let wordRaised: string | undefined;
    let paraNumber: string | undefined;
    let imageSrc: string | undefined;
    for (const stream of streams) {
      const token = stream[i];
      if (token === undefined) {
        return false;
      }
      if (token.kind === "image") {
        if (
          wordPlain !== undefined ||
          paraNumber !== undefined ||
          (imageSrc !== undefined && imageSrc !== token.src)
        ) {
          return false;
        }
        imageSrc = token.src;
        continue;
      }
      if (imageSrc !== undefined) {
        return false;
      }
      if (token.kind === "paragraph-number") {
        if (paraNumber !== undefined && paraNumber !== token.digits) {
          return false;
        }
        paraNumber = token.digits;
      } else {
        if (
          (wordPlain !== undefined && wordPlain !== token.plain) ||
          (token.raised !== null &&
            wordRaised !== undefined &&
            wordRaised !== token.raised)
        ) {
          return false;
        }
        wordPlain = token.plain;
        if (token.raised !== null) {
          wordRaised = token.raised;
        }
      }
      if (
        paraNumber !== undefined &&
        wordPlain !== undefined &&
        (wordRaised !== undefined ||
          !matchesPrintedParagraphMarker(wordPlain, paraNumber))
      ) {
        return false;
      }
    }
  }
  return true;
};

const retrievedAtMs = (retrievedAt: string | null): number =>
  retrievedAt === null
    ? Number.NEGATIVE_INFINITY
    : Result.try(
        () => Temporal.Instant.from(retrievedAt).epochMilliseconds,
      ).unwrapOr(Number.NEGATIVE_INFINITY);

/** Higher parser version, then newer reading timestamp; 0 on tie (canonical plan order breaks ties). */
const compareReadingFreshness = (
  left: CollectionPublication,
  right: CollectionPublication,
): number => {
  const leftVersion = left.parserVersion ?? -1;
  const rightVersion = right.parserVersion ?? -1;
  if (leftVersion !== rightVersion) {
    return leftVersion - rightVersion;
  }
  const leftMs = retrievedAtMs(left.retrievedAt);
  const rightMs = retrievedAtMs(right.retrievedAt);
  if (leftMs === rightMs) {
    return 0;
  }
  return leftMs > rightMs ? 1 : -1;
};

const pickNewest = <T extends { publication: CollectionPublication }>(
  items: readonly T[],
): T => {
  let best = items[0] ?? panic("Expected at least one collection fragment");
  for (let i = 1; i < items.length; i += 1) {
    const candidate = items[i];
    if (
      candidate !== undefined &&
      compareReadingFreshness(candidate.publication, best.publication) > 0
    ) {
      best = candidate;
    }
  }
  return best;
};

type SectionFragment = {
  readonly loaded: LoadedCollectionPublication;
  readonly publication: SectionPublication;
  readonly statutes: readonly string[];
  readonly prefix: readonly Block[];
  readonly section: readonly Block[];
  readonly suffix: readonly Block[];
  readonly prefixWords: readonly WordToken[];
  readonly sectionWords: readonly WordToken[];
  readonly suffixWords: readonly WordToken[];
};

const buildSectionFragments = (
  plan: Extract<CollectionDocumentPlan, { extent: "section" }>,
  loadedOf: (publication: CollectionPublication) => LoadedCollectionPublication,
): Result<SectionFragment[], CollectionDocumentCompositionError> => {
  const fragments: SectionFragment[] = [];
  for (const publication of plan.publications) {
    const loaded = loadedOf(publication);
    const { payload } = loaded;
    const { firstBlock, afterLastBlock } = publication.documentPart;
    if (
      !hasReadableAst(payload.ast) ||
      firstBlock >= afterLastBlock ||
      afterLastBlock > payload.ast.blocks.length
    ) {
      return Result.err(
        new CollectionDocumentCompositionError({
          message: "Collection offsets do not select retained document blocks",
          reason: "invalid-section",
        }),
      );
    }
    if (payload.ast.metadata.type === "guidance") {
      return Result.err(
        new CollectionDocumentCompositionError({
          message: "A collection section does not contain decision metadata",
          reason: "document-kind",
        }),
      );
    }
    const prefix = payload.ast.blocks.slice(0, firstBlock);
    const section = payload.ast.blocks.slice(firstBlock, afterLastBlock);
    const suffix = payload.ast.blocks.slice(afterLastBlock);
    fragments.push({
      loaded,
      publication,
      statutes: payload.ast.metadata.statutes,
      prefix,
      section,
      suffix,
      prefixWords: extractWordStream(prefix),
      sectionWords: extractWordStream(section),
      suffixWords: extractWordStream(suffix),
    });
  }
  return Result.ok(fragments);
};

const groupByOrdinal = (
  fragments: readonly SectionFragment[],
): Map<number, SectionFragment[]> => {
  const byOrdinal = new Map<number, SectionFragment[]>();
  for (const fragment of fragments) {
    const ordinal = fragment.publication.documentPart.sectionNumber;
    const list = byOrdinal.get(ordinal);
    if (list === undefined) {
      byOrdinal.set(ordinal, [fragment]);
    } else {
      list.push(fragment);
    }
  }
  return byOrdinal;
};

const pickLargestCoherentGroup = (
  items: readonly SectionFragment[],
  compatible: (
    group: readonly SectionFragment[],
    item: SectionFragment,
  ) => boolean,
): SectionFragment[] => {
  const groups: SectionFragment[][] = [];
  for (const item of items) {
    const target = groups.find((group) => compatible(group, item));
    if (target !== undefined) {
      target.push(item);
    } else {
      groups.push([item]);
    }
  }
  const earliestMsOf = (group: readonly SectionFragment[]): number => {
    let earliest = Number.POSITIVE_INFINITY;
    for (const fragment of group) {
      const ms = retrievedAtMs(fragment.publication.retrievedAt);
      if (ms < earliest) {
        earliest = ms;
      }
    }
    return earliest;
  };
  let best = groups[0] ?? panic("Expected at least one section group");
  let bestEarliest = earliestMsOf(best);
  for (let i = 1; i < groups.length; i += 1) {
    const candidate = groups[i];
    if (candidate === undefined) {
      continue;
    }
    const candidateEarliest = earliestMsOf(candidate);
    if (
      candidate.length > best.length ||
      (candidate.length === best.length && candidateEarliest < bestEarliest)
    ) {
      best = candidate;
      bestEarliest = candidateEarliest;
    }
  }
  return best;
};

/**
 * When retained section posts disagree on printed words, pick the largest
 * coherent subset (breaking ties by earliest already-served reading, then
 * canonical plan order) so readers keep a readable decision while the caller
 * logs the named conflict and retains omitted posts as related provenance.
 */
export const selectCoherentSectionPublications = (
  publications: readonly LoadedCollectionPublication[],
): {
  coherent: LoadedCollectionPublication[];
  omitted: LoadedCollectionPublication[];
} | null => {
  const byKey = new Map(
    publications.map((loaded) => [publicationKey(loaded.publication), loaded]),
  );
  const plan = planCollectionDocument(
    publications.map(({ publication }) => publication),
  );
  if (plan?.extent !== "section") {
    return null;
  }
  const built = buildSectionFragments(
    plan,
    (publication) =>
      byKey.get(publicationKey(publication)) ??
      panic("Lost a selected collection payload"),
  );
  if (Result.isError(built)) {
    return null;
  }
  const fragments = built.value;
  const bestContextGroup = pickLargestCoherentGroup(
    fragments,
    (group, item) =>
      sameWordStreams([...group.map((g) => g.prefixWords), item.prefixWords]) &&
      sameWordStreams([...group.map((g) => g.suffixWords), item.suffixWords]),
  );
  const kept = new Set<string>();
  for (const ordinalGroup of groupByOrdinal(bestContextGroup).values()) {
    const selected = sameWordStreams(ordinalGroup.map((f) => f.sectionWords))
      ? ordinalGroup
      : pickLargestCoherentGroup(ordinalGroup, (group, item) =>
          sameWordStreams([
            ...group.map((g) => g.sectionWords),
            item.sectionWords,
          ]),
        );
    for (const fragment of selected) {
      kept.add(publicationKey(fragment.publication));
    }
  }
  const coherent = fragments
    .filter((f) => kept.has(publicationKey(f.publication)))
    .map((f) => f.loaded);
  const omitted = fragments
    .filter((f) => !kept.has(publicationKey(f.publication)))
    .map((f) => f.loaded);
  return coherent.length > 0 ? { coherent, omitted } : null;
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
      const built = buildSectionFragments(plan, loadedOf);
      if (Result.isError(built)) {
        return built;
      }
      const fragments = built.value;
      if (
        !sameWordStreams(fragments.map(({ prefixWords }) => prefixWords)) ||
        !sameWordStreams(fragments.map(({ suffixWords }) => suffixWords))
      ) {
        return Result.err(
          new CollectionDocumentCompositionError({
            message:
              "Collection parts disagree about their shared document context",
            reason: "common-context-conflict",
          }),
        );
      }
      const orderedSections: (readonly Block[])[] = [];
      for (const group of groupByOrdinal(fragments).values()) {
        if (
          group.length > 1 &&
          !sameWordStreams(group.map(({ sectionWords }) => sectionWords))
        ) {
          return Result.err(
            new CollectionDocumentCompositionError({
              message: "Collection posts disagree about one printed section",
              reason: "section-conflict",
            }),
          );
        }
        orderedSections.push(pickNewest(group).section);
      }
      const newestContext = pickNewest(fragments);
      const blocks = withUniqueBlockIdentities([
        ...newestContext.prefix,
        ...orderedSections.flat(),
        ...newestContext.suffix,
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
      const displayedKey = publicationKey(newestContext.publication);
      const displayed = (
        layouts.find(
          ({ publication }) => publicationKey(publication) === displayedKey,
        ) ?? panic("Lost the displayed collection context")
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

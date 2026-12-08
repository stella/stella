import { panic } from "better-result";

import type { ProvisionPlacementFailure } from "@stll/api-contract/provision-placement";
import type { Block } from "@stll/legal-ast/document-ast";
import { projectionPieces } from "@stll/legal-ast/projection-digest";
import type { ProvisionReference } from "@stll/legal-ast/provision-reference";
import { dropOverlappingSpans } from "@stll/legal-ast/text-spans";
import {
  EU_PROVISION_ARTICLE_LABELS,
  EU_PROVISION_PARAGRAPH_LABELS,
  EU_PROVISION_POINT_LABELS,
  formatInstrumentProvisionReference,
  instrumentIdentityKey,
  instrumentProvisionCitationDetails,
  type InstrumentProvisionCitationResult,
  type InstrumentProvisionSource,
  instrumentProvisionSource,
  readInstrumentProvisionPaths,
} from "@stll/legal-atlas/eu-provision-citations";
import { escapeRegExp } from "@stll/text-normalize";

import {
  compareDigits,
  isDigits,
  LETTER_LABEL_SOURCE,
  listContinuationItems,
  type ListReference,
  listReference,
  SUBSECTION_LABEL_SOURCE,
} from "./provision-list-items";

/** A printing that continues below the row's own depth names a deeper provision. */
const deeperSubdivision = ({
  subsection,
  letter,
}: Pick<ProvisionReference, "subsection" | "letter">): RegExp => {
  if (letter !== null) {
    // Nothing is printed below a letter.
    return /(?!)/u;
  }
  // A label counts only as a label word with its number or letter
  // ("odst. 2", "písm. e)").
  const subsectionPart = String.raw`${SUBSECTION_LABEL_SOURCE}\s*\d`;
  const letterPart = String.raw`${LETTER_LABEL_SOURCE}\s*(?:ch|[a-z])\)`;
  const parts =
    subsection === null ? `${subsectionPart}|${letterPart}` : letterPart;
  return new RegExp(String.raw`^\s*(?:${parts})`, "iu");
};

type ProvisionOccurrenceContext = {
  ordinal: number;
  count: number;
  /** Patterns from all stored rows, including rows without available targets. */
  competingPatterns: readonly string[];
  /** Which printing of a repeated sentence the row was read from, over all stored rows. */
  printing: { index: number; count: number };
  /**
   * Another stored row has the same offset (a list stored at its head), so
   * where this row renders says nothing about where its offset points.
   */
  sharedOffset: boolean;
};

/**
 * A provision reference to locate: the sentence the extractor read it from
 * and the reference itself. `id` keys the rendered anchor.
 */
export type ProvisionAnchorSource<T = unknown> = {
  /** Exact rendered span when a local parser located this occurrence. */
  exactSpan?: { blockId: string; end: number; start: number } | undefined;
  id: string;
  reference: Pick<
    ProvisionReference,
    "letter" | "section" | "sectionSuffix" | "subsection" | "unit"
  >;
  sentenceText: string;
  /** Global source offset; distinguishes repeated references in one sentence. */
  spanStart: number;
  /** Computed from every stored row, including unresolved targets. */
  occurrence?: ProvisionOccurrenceContext | undefined;
  target: T;
};

export type ProvisionAnchorSpan<T = unknown> = {
  end: number;
  source: ProvisionAnchorSource<T>;
  start: number;
};

/**
 * The stored sentence has no reliable offsets into rendered text. Match its
 * complete context with publisher whitespace differences before locating the
 * reference; an eight-word prefix cannot distinguish repeated openings.
 */
const sentencePattern = (sentenceText: string): RegExp | null => {
  // A period may or may not be followed by a space in either text
  // ("1.Žalobce" against "1. Žalobce"), so it tolerates one.
  const tokenSource = (token: string): string =>
    escapeRegExp(token).replaceAll("\\.", "\\.\\s*");
  const lines = sentenceText
    .trim()
    .split(/\n/u)
    .map((line) => line.trim().split(/\s+/u).filter(Boolean))
    .filter((tokens) => tokens.length > 0);
  if (lines.length === 0) {
    return null;
  }
  // The extracted text prints a court's paragraph number at the start of
  // its line ("14. Úřad považuje"); a document that keeps the number as
  // structure (`Paragraph.number`) renders the line without it. Either form
  // places, so a line-leading ordinal is optional. Each ordinal line adds
  // two groups, in line order: the number when the text printed it, and an
  // empty group where the line's own text begins (see `sentenceOrdinals`).
  const source = lines
    .map(([first = "", ...rest]) => {
      const ordinal = PARAGRAPH_ORDINAL.exec(first);
      if (ordinal === null) {
        return [first, ...rest].map(tokenSource).join("\\s*");
      }
      // "14. Úřad" and "14.Úřad" both put the line's text after the number.
      const words = [ordinal[2] ?? "", ...rest].filter(Boolean);
      // The printed number is whole: "14." must not end "214.".
      return `(?:(?<!\\p{N})(${ordinal[1] ?? ""})\\.)?\\s*()${words.map(tokenSource).join("\\s*")}`;
    })
    .join("\\s*");
  return new RegExp(source, "u");
};

/** A paragraph ordinal opening a line, with or without a space after it. */
const PARAGRAPH_ORDINAL = /^(\d{1,4})\.(.*)$/su;

/**
 * The paragraph ordinals that open lines of the stored sentence, as their
 * digits without leading zeros (compared with `String(Paragraph.number)`).
 */
const sentenceOrdinals = (sentenceText: string): string[] =>
  sentenceText.split(/\n/u).flatMap((line) => {
    const first = line.trim().split(/\s+/u).at(0) ?? "";
    const ordinal = PARAGRAPH_ORDINAL.exec(first)?.[1];
    return ordinal === undefined ? [] : [ordinal.replace(/^0+(?=\d)/u, "")];
  });

const REFERENCE_PATTERN_FLAGS = "giu";
// A label must not run into a longer word ("odstavec"), but a label closed
// by its period may touch what follows ("§120 odst.1 písm.a)").
const labelSource = (labels: readonly { pattern: string }[]): string =>
  labels
    .map(({ pattern }) => String.raw`(?:${pattern})(?:(?<=\.)|(?!\p{L}))`)
    .join("|");

const EU_ARTICLE_LABEL_SOURCE = labelSource(EU_PROVISION_ARTICLE_LABELS);
const EU_PARAGRAPH_LABEL_SOURCE = labelSource(EU_PROVISION_PARAGRAPH_LABELS);
const EU_POINT_LABEL_SOURCE = labelSource(EU_PROVISION_POINT_LABELS);

/**
 * The reference as the decision prints it: the sign or the article word, the
 * number with its inserted-provision letter, then each named
 * subdivision the stored reference carries. `§ 90` also
 * matches "§ 90 odst. 5" when the row states no subsection; a row that does
 * state one extends the match over it when the text agrees.
 *
 * The subdivision word is abbreviated in most judgments and spelled out in
 * some ("§ 273 odstavec 1 tr. zákoníku"), which is the same reference; the
 * Czech and Slovak inflections of the spelled-out word follow the stem.
 */
const referencePattern = ({
  letter,
  section,
  sectionSuffix,
  subsection,
  unit,
}: ProvisionAnchorSource["reference"]): RegExp => {
  const number = `${String(section)}${sectionSuffix === null ? "" : escapeRegExp(sectionSuffix)}`;
  const head =
    unit === "article"
      ? String.raw`(?:(?<!\p{L})(?:(?:${EU_ARTICLE_LABEL_SOURCE})|člán(?:ek|ok|ku|kem|kom|ky|ků|kov|kům|cích|koch))\s*${number}(?![\p{N}\p{L}])|${number}\.\s*cikk)`
      : String.raw`§\s*${number}(?![\p{N}\p{L}])`;
  const parts = [head];
  if (subsection !== null) {
    const paragraph = escapeRegExp(subsection);
    parts.push(
      String.raw`(?:\s*(?:(?:(?:${EU_PARAGRAPH_LABEL_SOURCE})|odstav\p{Ll}*|odsek\p{Ll}*)\s*${paragraph}(?![\p{N}\p{L}])|\(${paragraph}\)(?:\s*bekezd(?:és)?)?))`,
    );
  }
  if (letter !== null) {
    const point = escapeRegExp(letter);
    parts.push(
      String.raw`(?:\s*(?:(?:(?:${EU_POINT_LABEL_SOURCE})|písmeno)\s*${point}(?:\)|(?![\p{L}\p{N}]))|\(${point}\)|${point}\)\s*pont))`,
    );
  }
  return new RegExp(parts.join(""), REFERENCE_PATTERN_FLAGS);
};

type OccurrenceSource = Pick<
  ProvisionAnchorSource,
  "id" | "reference" | "sentenceText" | "spanStart"
>;

/**
 * The same sentence printed more than once (a provision quoted twice) is
 * stored once per printing, each reference at its own document offset.
 * References of one printing lie within one sentence length of each other;
 * a larger gap starts the next printing. When the stored printings and the
 * rendered ones agree in number, they pair in document order.
 */
const sentencePrintings = (
  provisions: readonly Pick<
    OccurrenceSource,
    "id" | "sentenceText" | "spanStart"
  >[],
): Map<string, { index: number; count: number }> => {
  const startsBySentence = new Map<string, number[]>();
  for (const { sentenceText, spanStart } of provisions) {
    const starts = startsBySentence.get(sentenceText);
    if (starts === undefined) {
      startsBySentence.set(sentenceText, [spanStart]);
    } else {
      starts.push(spanStart);
    }
  }
  const printingByStart = new Map<string, { index: number; count: number }>();
  for (const [sentenceText, starts] of startsBySentence) {
    const sorted = [...new Set(starts)].toSorted((left, right) => left - right);
    const indices: number[] = [];
    let count = 0;
    for (const [position, start] of sorted.entries()) {
      const previous = sorted[position - 1];
      if (previous === undefined || start - previous > sentenceText.length) {
        count += 1;
      }
      indices.push(count - 1);
    }
    for (const [position, start] of sorted.entries()) {
      printingByStart.set(JSON.stringify([sentenceText, start]), {
        index: indices[position] ?? 0,
        count,
      });
    }
  }
  return new Map(
    provisions.map((source) => [
      source.id,
      printingByStart.get(
        JSON.stringify([source.sentenceText, source.spanStart]),
      ) ?? panic("Missing stored sentence printing"),
    ]),
  );
};

/** Count every stored occurrence before unavailable targets are filtered. */
export const provisionOccurrenceContexts = (
  provisions: readonly OccurrenceSource[],
) => {
  const groups = new Map<string, OccurrenceSource[]>();
  const patternsBySentence = new Map<string, Set<string>>();
  const printings = sentencePrintings(provisions);
  for (const source of [...provisions].toSorted(
    (left, right) => left.spanStart - right.spanStart,
  )) {
    const pattern = referencePattern(source.reference).source;
    const patterns = patternsBySentence.get(source.sentenceText);
    if (patterns === undefined) {
      patternsBySentence.set(source.sentenceText, new Set([pattern]));
    } else {
      patterns.add(pattern);
    }
    // Occurrences count within one printing of the sentence.
    const key = JSON.stringify([
      source.sentenceText,
      pattern,
      printings.get(source.id)?.index,
    ]);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [source]);
    } else {
      group.push(source);
    }
  }
  const rowsAtOffset = new Map<number, number>();
  for (const { spanStart } of provisions) {
    rowsAtOffset.set(spanStart, (rowsAtOffset.get(spanStart) ?? 0) + 1);
  }
  const contexts = new Map<string, ProvisionOccurrenceContext>();
  for (const group of groups.values()) {
    const offsets = [...new Set(group.map(({ spanStart }) => spanStart))];
    for (const source of group) {
      contexts.set(source.id, {
        ordinal: offsets.indexOf(source.spanStart),
        count: offsets.length,
        competingPatterns: [
          ...(patternsBySentence.get(source.sentenceText) ??
            panic("Missing stored provision sentence patterns")),
        ],
        printing:
          printings.get(source.id) ?? panic("Missing stored sentence printing"),
        sharedOffset: (rowsAtOffset.get(source.spanStart) ?? 0) > 1,
      });
    }
  }
  return contexts;
};

type ProvisionAnchorPlacements<T> = {
  anchorsByPieceId: Record<string, ProvisionAnchorSpan<T>[]>;
  failures: ProvisionPlacementFailure[];
  /**
   * Rows inside a printed range ("§ 219 odst. 1 písm. a) až e)" stores
   * b), c) and d) at the span of a)), listed with the row placed at the
   * range's opening item. They get no anchor of their own and are never
   * silently dropped (see `placeRemainingRows`).
   */
  merged: { id: string; into: string }[];
};

const printedOccurrenceKey = ({
  sentenceText,
  spanStart,
}: Pick<ProvisionAnchorSource, "sentenceText" | "spanStart">): string =>
  JSON.stringify([sentenceText, spanStart]);

/** Finds the one rendered printing of a stored sentence, or says why not. */
const sentenceLocator = ({
  blocks,
  joined,
  texts,
}: {
  blocks: readonly Block[];
  joined: string;
  texts: readonly { pieceId: string; text: string; start: number }[];
}) => {
  const numberByPiece = new Map(
    blocks.flatMap((block) =>
      block.type === "paragraph" && block.number !== undefined
        ? [[block.id, String(block.number)] as const]
        : [],
    ),
  );
  // A stored sentence's paragraph ordinals are optional in the pattern but
  // never ignored: a match places only when it carries every one, printed
  // in its text or as its paragraphs' numbers. "14. Dle § 60 …" therefore
  // cannot land on "87. Dle § 60 …", nor "1. ledna …" on "2. ledna …".
  const byOrdinals = (
    matches: readonly RegExpExecArray[],
    ordinals: readonly string[],
  ): RegExpExecArray[] =>
    matches.filter((match) =>
      ordinals.every((ordinal, index) => {
        if (match[2 * index + 1] !== undefined) {
          return true;
        }
        // Not printed: the line must open the paragraph numbered so.
        const lineStart = match.indices?.[2 * index + 2]?.[0];
        return (
          lineStart !== undefined &&
          texts.some(
            ({ pieceId, start, text }) =>
              numberByPiece.get(pieceId) === ordinal &&
              start <= lineStart &&
              lineStart < start + text.length &&
              text.slice(0, lineStart - start).trim() === "",
          )
        );
      }),
    );
  return (
    sentenceText: string,
    printing: ProvisionOccurrenceContext["printing"],
  ):
    | { type: "located"; sentence: RegExpExecArray }
    | {
        type: "failed";
        reason: "sentence-unlocatable" | "ambiguous-placement";
      } => {
    const pattern = sentencePattern(sentenceText);
    if (pattern === null) {
      return { type: "failed", reason: "sentence-unlocatable" };
    }
    const sentences = byOrdinals(
      [...joined.matchAll(new RegExp(pattern.source, "dgu"))],
      sentenceOrdinals(sentenceText),
    );
    // Printings pair only when the stored and rendered counts agree; one
    // rendered printing of a sentence stored twice could be either.
    if (
      sentences.length > 0 &&
      (sentences.length > 1 || printing.count > 1) &&
      printing.count !== sentences.length
    ) {
      return { type: "failed", reason: "ambiguous-placement" };
    }
    const sentence = sentences.at(sentences.length > 1 ? printing.index : 0);
    return sentence === undefined
      ? {
          type: "failed",
          reason:
            sentences.length === 0
              ? "sentence-unlocatable"
              : "ambiguous-placement",
        }
      : { type: "located", sentence };
  };
};

type PieceText = { pieceId: string; text: string; start: number; end: number };
type UnlocatedRow<T> = {
  source: ProvisionAnchorSource<T>;
  reason: "reference-unlocatable" | "ambiguous-placement";
};
type DeferredRow<T> = {
  source: ProvisionAnchorSource<T>;
  /**
   * Every printing of the row's reference in its sentence, in joined-text
   * offsets. A printing that goes on to a deeper provision is not `own`: it
   * is never taken, but it still competes for the stored offset.
   */
  candidates: { start: number; end: number; own: boolean }[];
};
type PlacedAnchor<T> = { pieceId: string; span: ProvisionAnchorSpan<T> };

const addHit = <T>(
  hitsByPiece: Map<string, ProvisionAnchorSpan<T>[]>,
  pieceId: string,
  span: ProvisionAnchorSpan<T>,
) => {
  const hits = hitsByPiece.get(pieceId);
  if (hits === undefined) {
    hitsByPiece.set(pieceId, [span]);
  } else {
    hits.push(span);
  }
};

/**
 * How far, in characters, a row's printing may sit from where its stored
 * offset predicts, and how far every other printing must be. A placed row
 * predicts: its rendered position plus the difference of stored offsets.
 * Measured on the uniquely placed rows of 121 decisions:
 * - from the nearest placed row (1,869 rows), the prediction misses by 0 at
 *   the median, 26 at p99 and 73 at most, so another printing must be 96 or
 *   more away;
 * - when the placed rows before and after agree within 8 (1,271 rows), the
 *   worse of the two misses by 23 at p99 and 31 at most, so 48 suffices.
 */
const OFFSET_REACH = 24;
const OFFSET_MARGIN = 96;
const OFFSET_AGREEMENT = 8;
const OFFSET_AGREED_MARGIN = 48;

/** The predicted positions of a stored offset, and the margin they allow. */
const offsetPredictions = (
  placed: readonly { stored: number; rendered: number }[],
  spanStart: number,
): { predicted: number[]; margin: number } | undefined => {
  const predict = ({
    stored,
    rendered,
  }: {
    stored: number;
    rendered: number;
  }) => rendered + spanStart - stored;
  const others = placed.filter(({ stored }) => stored !== spanStart);
  const before = others
    .filter(({ stored }) => stored < spanStart)
    .toSorted((left, right) => right.stored - left.stored)
    .at(0);
  const after = others
    .filter(({ stored }) => stored > spanStart)
    .toSorted((left, right) => left.stored - right.stored)
    .at(0);
  if (before !== undefined && after !== undefined) {
    const both = [predict(before), predict(after)];
    if (Math.abs((both[0] ?? 0) - (both[1] ?? 0)) <= OFFSET_AGREEMENT) {
      return { predicted: both, margin: OFFSET_AGREED_MARGIN };
    }
  }
  const nearest = [before, after]
    .filter((candidate) => candidate !== undefined)
    .toSorted(
      (left, right) =>
        Math.abs(left.stored - spanStart) - Math.abs(right.stored - spanStart),
    )
    .at(0);
  return nearest === undefined
    ? undefined
    : { predicted: [predict(nearest)], margin: OFFSET_MARGIN };
};

/**
 * A row whose reference its sentence prints more often than rows are
 * stored ("§ 11 odst. 1 písm. d)" printed twice, stored once) takes the
 * printing its stored offset points at, when exactly one is that close.
 */
const placeByOffset = <T>({
  deferred,
  hitsByPiece,
  texts,
  unlocated,
  calibrates,
}: {
  deferred: readonly DeferredRow<T>[];
  hitsByPiece: Map<string, ProvisionAnchorSpan<T>[]>;
  texts: readonly PieceText[];
  unlocated: UnlocatedRow<T>[];
  /** Whether a placed row's rendered position tracks its own offset. */
  calibrates: (source: ProvisionAnchorSource<T>) => boolean;
}) => {
  const startOf = new Map(texts.map(({ pieceId, start }) => [pieceId, start]));
  const placed = [...hitsByPiece].flatMap(([pieceId, spans]) =>
    spans
      .filter(({ source }) => calibrates(source))
      .map(({ source, start }) => ({
        stored: source.spanStart,
        rendered: (startOf.get(pieceId) ?? 0) + start,
      })),
  );
  for (const { source, candidates } of deferred) {
    // A row stored at a list head's offset is not printed there; the list
    // pass (`placeRemainingRows`) reads it from the list instead.
    if (!calibrates(source)) {
      unlocated.push({ source, reason: "ambiguous-placement" });
      continue;
    }
    const prediction = offsetPredictions(placed, source.spanStart);
    // A candidate is as far as the farther prediction puts it.
    const [best, next] = candidates
      .map((candidate) => ({
        candidate,
        distance:
          prediction === undefined
            ? Number.POSITIVE_INFINITY
            : Math.max(
                ...prediction.predicted.map((predicted) =>
                  Math.abs(candidate.start - predicted),
                ),
              ),
      }))
      .toSorted((left, right) => left.distance - right.distance);
    const piece =
      best === undefined
        ? undefined
        : texts.find(
            ({ start, end }) =>
              start <= best.candidate.start && best.candidate.end <= end,
          );
    // The nearest printing must be the row's own depth; a deeper one nearer
    // to the offset is what the row was read from, so none is taken.
    if (
      prediction === undefined ||
      best === undefined ||
      !best.candidate.own ||
      piece === undefined ||
      best.distance > OFFSET_REACH ||
      (next !== undefined && next.distance < prediction.margin)
    ) {
      unlocated.push({ source, reason: "ambiguous-placement" });
      continue;
    }
    addHit(hitsByPiece, piece.pieceId, {
      source,
      start: best.candidate.start - piece.start,
      end: best.candidate.end - piece.start,
    });
  }
};

/**
 * Whether `row` lies strictly inside the printed range from `opening` to
 * `closing`, at the level both ends name: letters of one subsection
 * ("písm. a) až e)"), subsections of one section ("ods. 1 až 4"), or
 * sections ("§ 26 až 29").
 */
const SINGLE_LETTER = /^[a-z]$/u;

const insideRange = (
  opening: ListReference,
  closing: ListReference,
  row: ListReference,
): boolean => {
  const sameSection =
    opening.section === closing.section &&
    opening.sectionSuffix === closing.sectionSuffix &&
    row.section === opening.section &&
    row.sectionSuffix === opening.sectionSuffix;
  if (opening.letter !== null && closing.letter !== null) {
    // Only single letters order by the alphabet; "ch" follows "h" in Czech
    // statutes, so a letter of any other form is never inside a range.
    return (
      sameSection &&
      opening.subsection === closing.subsection &&
      row.subsection === opening.subsection &&
      [opening.letter, closing.letter, row.letter].every(
        (letter) => letter !== null && SINGLE_LETTER.test(letter),
      ) &&
      row.letter !== null &&
      opening.letter < row.letter &&
      row.letter < closing.letter
    );
  }
  // A range ends at the level it opens at.
  if (
    opening.letter !== null ||
    closing.letter !== null ||
    row.letter !== null
  ) {
    return false;
  }
  if (opening.subsection !== null && closing.subsection !== null) {
    return (
      sameSection &&
      isDigits(opening.subsection) &&
      isDigits(closing.subsection) &&
      isDigits(row.subsection) &&
      compareDigits(opening.subsection, row.subsection) < 0 &&
      compareDigits(row.subsection, closing.subsection) < 0
    );
  }
  return (
    opening.subsection === null &&
    closing.subsection === null &&
    row.subsection === null &&
    row.sectionSuffix === null &&
    compareDigits(opening.section, row.section) < 0 &&
    compareDigits(row.section, closing.section) < 0
  );
};

const sameListReference = (
  row: ProvisionAnchorSource["reference"],
  item: ListReference,
): boolean =>
  String(row.section) === item.section &&
  row.sectionSuffix === item.sectionSuffix &&
  row.subsection === item.subsection &&
  row.letter === item.letter;

/**
 * Rows the passes before could not place, stored at the span of a placed
 * list head:
 * - an item the list prints without its sign ("§ 45 a 46", "§ 49 odst. 4
 *   a 5", "písm. g) a k)") anchors on that item's own words;
 * - a row strictly inside a printed range ("§ 26 až 29" stores 27 and 28,
 *   "písm. a) až e)" stores b) to d)) merges into the row placed at the
 *   range's opening item (see `merged`).
 * Anything else is a reported failure, never merged into a neighbour.
 */
const placeRemainingRows = <T>({
  anchorByOccurrence,
  anchorsByPieceId,
  failures,
  texts,
  unlocated,
}: {
  anchorByOccurrence: ReadonlyMap<string, PlacedAnchor<T>>;
  anchorsByPieceId: Map<string, ProvisionAnchorSpan<T>[]>;
  failures: ProvisionPlacementFailure[];
  texts: readonly PieceText[];
  unlocated: readonly UnlocatedRow<T>[];
}): { id: string; into: string }[] => {
  const merged: { id: string; into: string }[] = [];
  const byOccurrence = Map.groupBy(unlocated, ({ source }) =>
    printedOccurrenceKey(source),
  );
  for (const [key, rows] of byOccurrence) {
    const owner = anchorByOccurrence.get(key);
    if (owner === undefined) {
      for (const { source, reason } of rows) {
        failures.push({ id: source.id, reason });
      }
      continue;
    }
    const pieceText =
      texts.find(({ pieceId }) => pieceId === owner.pieceId)?.text ?? "";
    const head = listReference(owner.span.source.reference);
    const parsed = listContinuationItems(pieceText, owner.span.end, head);
    // A list of articles ends where an item prints a section sign
    // ("čl. 6 a § 7"): the sign names another unit.
    const signedAt = parsed.findIndex(({ signed }) => signed);
    const items =
      owner.span.source.reference.unit === "section" || signedAt === -1
        ? parsed
        : parsed.slice(0, signedAt);
    const kept = anchorsByPieceId.get(owner.pieceId) ?? [];
    // The source placed at each item, or at the head, for range merges.
    const itemOwners: (ProvisionAnchorSource<T> | undefined)[] = [];
    const pending = [...rows];
    for (const item of items) {
      const placedHere = kept.find(
        ({ start, end }) => start <= item.start && item.end <= end,
      );
      const index = pending.findIndex(
        ({ source }) =>
          source.reference.unit === owner.span.source.reference.unit &&
          sameListReference(source.reference, item),
      );
      const row = pending[index];
      if (placedHere !== undefined || row === undefined) {
        itemOwners.push(placedHere?.source);
        continue;
      }
      if (kept.some(({ start, end }) => start < item.end && item.start < end)) {
        itemOwners.push(undefined);
        continue;
      }
      pending.splice(index, 1);
      const span = { source: row.source, start: item.start, end: item.end };
      kept.push(span);
      itemOwners.push(row.source);
    }
    kept.sort((left, right) => left.start - right.start);
    for (const { source, reason } of pending) {
      const into = items.flatMap((item, index) => {
        const opening = index === 0 ? head : items[index - 1];
        const opener = index === 0 ? owner.span.source : itemOwners[index - 1];
        return item.range &&
          opening !== undefined &&
          opener !== undefined &&
          source.reference.unit === owner.span.source.reference.unit &&
          insideRange(opening, item, listReference(source.reference))
          ? [opener]
          : [];
      })[0];
      if (into === undefined) {
        failures.push({ id: source.id, reason });
      } else {
        merged.push({ id: source.id, into: into.id });
      }
    }
  }
  return merged;
};

/** Exact sentence context may cross pieces; competing occurrences remain explicit. */
export const locateProvisionAnchors = <T>({
  blocks,
  provisions,
}: {
  blocks: readonly Block[];
  provisions: readonly ProvisionAnchorSource<T>[];
}): ProvisionAnchorPlacements<T> => {
  const pieces = projectionPieces({ blocks: [...blocks] });
  const texts: { pieceId: string; text: string; start: number; end: number }[] =
    [];
  let offset = 0;
  for (const { pieceId, text } of pieces) {
    texts.push({ pieceId, text, start: offset, end: offset + text.length });
    offset += text.length + 1;
  }
  const joined = texts.map(({ text }) => text).join("\n");
  const locateSentence = sentenceLocator({ blocks, joined, texts });
  const failures: ProvisionPlacementFailure[] = [];
  const hitsByPiece = new Map<string, ProvisionAnchorSpan<T>[]>();
  const contexts = provisionOccurrenceContexts(provisions);
  // Rows not placed by their own sentence and reference; the passes after
  // the loop may still place or merge them (see `placeRemainingRows`).
  const unlocated: UnlocatedRow<T>[] = [];
  // Rows whose reference the sentence prints more or fewer times than rows
  // are stored, with every printing as a candidate.
  const deferred: DeferredRow<T>[] = [];
  for (const source of provisions) {
    let pieceId: string;
    let start: number;
    let end: number;
    if (source.exactSpan !== undefined) {
      const piece = texts.find(
        (candidate) => candidate.pieceId === source.exactSpan?.blockId,
      );
      if (
        piece === undefined ||
        source.exactSpan.start < 0 ||
        source.exactSpan.end <= source.exactSpan.start ||
        source.exactSpan.end > piece.text.length
      ) {
        failures.push({ id: source.id, reason: "span-out-of-bounds" });
        continue;
      }
      pieceId = piece.pieceId;
      start = source.exactSpan.start;
      end = source.exactSpan.end;
    } else {
      const occurrence =
        source.occurrence ??
        contexts.get(source.id) ??
        panic("Missing provision occurrence context");
      const located = locateSentence(source.sentenceText, occurrence.printing);
      if (located.type === "failed") {
        failures.push({ id: source.id, reason: located.reason });
        continue;
      }
      const { sentence } = located;
      const reference = referencePattern(source.reference);
      const competingMatches = occurrence.competingPatterns.flatMap(
        (competingPattern) =>
          competingPattern === reference.source
            ? []
            : [
                ...sentence[0].matchAll(
                  new RegExp(competingPattern, REFERENCE_PATTERN_FLAGS),
                ),
              ],
      );
      // A subsection or letter stored in the same sentence owns its longer
      // span; a section-only pattern must not count that span a second time.
      // Every printing of the row's words, including the longer ones another
      // stored row owns: offset recovery still weighs those (see `own`).
      const printings = [
        ...sentence[0].matchAll(
          new RegExp(reference.source, REFERENCE_PATTERN_FLAGS),
        ),
      ];
      const occurrences = printings.filter(
        (match) =>
          !competingMatches.some(
            (competing) =>
              competing.index === match.index &&
              competing[0].length > match[0].length,
          ),
      );
      if (occurrences.length === 0) {
        unlocated.push({ source, reason: "reference-unlocatable" });
        continue;
      }
      // More printings than rows: a printing that goes on to a deeper
      // subdivision ("§ 56 odst. 1 písm. e)" for a § 56 odst. 1 row) is
      // another provision; when the rest match the stored count, they pair.
      const ownDepth =
        occurrences.length > occurrence.count
          ? occurrences.filter(
              (match) =>
                !deeperSubdivision(source.reference).test(
                  sentence[0].slice(match.index + match[0].length),
                ),
            )
          : occurrences;
      const ownMatch =
        ownDepth.length === occurrence.count
          ? ownDepth.at(occurrence.ordinal)
          : undefined;
      if (ownMatch !== undefined && ownDepth !== occurrences) {
        const globalStart = sentence.index + ownMatch.index;
        const piece = texts.find(
          (candidate) =>
            candidate.start <= globalStart &&
            globalStart + ownMatch[0].length <= candidate.end,
        );
        if (piece !== undefined) {
          addHit(hitsByPiece, piece.pieceId, {
            source,
            start: globalStart - piece.start,
            end: globalStart - piece.start + ownMatch[0].length,
          });
          continue;
        }
      }
      // Fewer printings than rows: one of them is unprinted here, and the
      // printings left may belong to other rows, so none is taken. A
      // printing of a deeper provision is never a candidate.
      if (ownDepth.length < occurrence.count) {
        unlocated.push({ source, reason: "ambiguous-placement" });
        continue;
      }
      if (occurrences.length > occurrence.count) {
        deferred.push({
          source,
          candidates: printings.map((match) => ({
            start: sentence.index + match.index,
            end: sentence.index + match.index + match[0].length,
            own: ownDepth.includes(match),
          })),
        });
        continue;
      }
      const match = occurrences.at(occurrence.ordinal);
      if (match === undefined) {
        failures.push({ id: source.id, reason: "ambiguous-placement" });
        continue;
      }
      const globalStart = sentence.index + match.index;
      const globalEnd = globalStart + match[0].length;
      const piece = texts.find(
        (candidate) =>
          candidate.start <= globalStart && globalEnd <= candidate.end,
      );
      if (piece === undefined) {
        failures.push({ id: source.id, reason: "span-out-of-bounds" });
        continue;
      }
      pieceId = piece.pieceId;
      start = globalStart - piece.start;
      end = globalEnd - piece.start;
    }
    addHit(hitsByPiece, pieceId, { end, source, start });
  }
  placeByOffset({
    deferred,
    hitsByPiece,
    texts,
    unlocated,
    calibrates: (source) =>
      (source.occurrence ?? contexts.get(source.id))?.sharedOffset === false,
  });
  const anchorsByPieceId = new Map<string, ProvisionAnchorSpan<T>[]>();
  const anchorByOccurrence = new Map<string, PlacedAnchor<T>>();
  for (const [pieceId, spans] of hitsByPiece) {
    const kept = dropOverlappingSpans(spans);
    const keptSources = new Set(kept.map(({ source }) => source));
    for (const { source } of spans) {
      if (!keptSources.has(source)) {
        failures.push({ id: source.id, reason: "span-overlap" });
      }
    }
    for (const span of kept) {
      const key = printedOccurrenceKey(span.source);
      if (!anchorByOccurrence.has(key)) {
        anchorByOccurrence.set(key, { pieceId, span });
      }
    }
    anchorsByPieceId.set(pieceId, kept);
  }
  const merged = placeRemainingRows({
    anchorByOccurrence,
    anchorsByPieceId,
    failures,
    texts,
    unlocated,
  });
  return {
    anchorsByPieceId: Object.fromEntries(anchorsByPieceId),
    failures,
    merged,
  };
};

export type InstrumentProvisionAnchorSource = {
  id: string;
  citation: InstrumentProvisionCitationResult;
  /** The identity, path, and offsets derive from `pieceText`, the original whole projection piece. */
  occurrence: {
    pieceId: string;
    pieceText: string;
    /** The boundaries of `citation.provisionSpan` within `pieceText`. */
    start: number;
    end: number;
    text: string;
  };
};
export type InstrumentProvisionAnchorTarget = InstrumentProvisionAnchorSource &
  InstrumentProvisionSource & {
    label: string;
  };
export type InstrumentProvisionAnchorSpan = {
  start: number;
  end: number;
  /** All atomic targets on these words; a renderer must not select the first. */
  targets: InstrumentProvisionAnchorTarget[];
};

type InstrumentPlacementGroup = {
  pieceId: string;
  span: InstrumentProvisionAnchorSpan;
  expected: string[];
  sourceIndices: number[];
};

const completeInstrumentGroup = (group: InstrumentPlacementGroup): boolean => {
  const labels = group.span.targets.map(({ label }) => label);
  return (
    group.expected.length === labels.length &&
    group.expected.every(
      (label) => labels.filter((value) => value === label).length === 1,
    ) &&
    new Set(
      group.span.targets.map(({ citation }) =>
        instrumentIdentityKey(
          instrumentProvisionCitationDetails(citation).identity,
        ),
      ),
    ).size === 1
  );
};

const instrumentExpansionIndices = (
  group: InstrumentPlacementGroup,
):
  | { type: "none" }
  | { type: "invalid" }
  | { type: "expanded"; indices: number[] } => {
  if (
    !group.span.targets.some(
      ({ citation }) =>
        "provenance" in citation &&
        citation.provenance.type === "expanded-list",
    )
  ) {
    return { type: "none" };
  }
  let shared: number[] | undefined;
  let key: string | undefined;
  for (const { citation } of group.span.targets) {
    if (
      !("provenance" in citation) ||
      citation.provenance.type !== "expanded-list"
    ) {
      return { type: "invalid" };
    }
    const indices = citation.provenance.legacyIndices;
    if (
      indices.length === 0 ||
      indices.length > 32 ||
      new Set(indices).size !== indices.length
    ) {
      return { type: "invalid" };
    }
    const current = JSON.stringify(indices);
    if (key !== undefined && key !== current) {
      return { type: "invalid" };
    }
    key = current;
    shared = indices;
  }
  return shared === undefined
    ? { type: "invalid" }
    : { type: "expanded", indices: shared };
};

const instrumentOccurrenceMatchesCitation = ({
  citation: { provisionSpan },
  occurrence: { start, end },
}: InstrumentProvisionAnchorSource): boolean =>
  start === provisionSpan.start && end === provisionSpan.end;

/** A complete, marked expansion may replace its indexed baseline only for placement. */
const expandedInstrumentSources = (
  groups: readonly InstrumentPlacementGroup[],
  sources: readonly InstrumentProvisionAnchorSource[],
): { covered: Set<number>; refused: Set<InstrumentPlacementGroup> } => {
  const covered = new Set<number>();
  const refused = new Set<InstrumentPlacementGroup>();
  for (const group of groups) {
    if (!completeInstrumentGroup(group)) {
      continue;
    }
    const expansion = instrumentExpansionIndices(group);
    if (expansion.type === "none") {
      continue;
    }
    if (expansion.type === "invalid") {
      refused.add(group);
      continue;
    }
    const indices = expansion.indices;
    let marked = true;
    const first = group.span.targets.at(0);
    if (first === undefined) {
      panic("A complete instrument group lost its first target");
    }
    const identity = instrumentIdentityKey(
      instrumentProvisionCitationDetails(first.citation).identity,
    );
    for (const index of indices) {
      const source = sources.at(index);
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        source === undefined ||
        "identity" in source.citation ||
        !instrumentOccurrenceMatchesCitation(source) ||
        source.occurrence.pieceId !== group.pieceId ||
        source.occurrence.pieceText !== first.occurrence.pieceText ||
        source.occurrence.start < group.span.start ||
        source.occurrence.end > group.span.end
      ) {
        marked = false;
        break;
      }
      if (
        source.citation.instrumentSpan.start !==
          first.citation.instrumentSpan.start ||
        source.citation.instrumentSpan.end !== first.citation.instrumentSpan.end
      ) {
        marked = false;
        break;
      }
      const details = instrumentProvisionCitationDetails(source.citation);
      if (
        instrumentIdentityKey(details.identity) !== identity ||
        !group.expected.includes(
          formatInstrumentProvisionReference(details.reference),
        )
      ) {
        marked = false;
        break;
      }
    }
    if (marked) {
      for (const index of indices) {
        covered.add(index);
      }
    } else {
      refused.add(group);
    }
  }
  return { covered, refused };
};

const overlappingInstrumentGroups = (
  groups: readonly InstrumentPlacementGroup[],
): Set<InstrumentPlacementGroup> => {
  const overlaps = new Set<InstrumentPlacementGroup>();
  const byPiece = new Map<string, InstrumentPlacementGroup[]>();
  for (const group of groups) {
    const bucket = byPiece.get(group.pieceId);
    if (bucket === undefined) {
      byPiece.set(group.pieceId, [group]);
    } else {
      bucket.push(group);
    }
  }
  for (const bucket of byPiece.values()) {
    const ordered = bucket.toSorted(
      (a, b) => a.span.start - b.span.start || b.span.end - a.span.end,
    );
    let first: InstrumentPlacementGroup | undefined;
    let end = 0;
    for (const group of ordered) {
      if (first === undefined || group.span.start >= end) {
        first = group;
        end = group.span.end;
      } else {
        overlaps.add(first);
        overlaps.add(group);
        end = Math.max(end, group.span.end);
      }
    }
  }
  return overlaps;
};

/**
 * Rich paths use their verified printed occurrence, not the flat article
 * matcher. Lists form one placement with all targets. Missing list members,
 * partial overlaps, changed text and split projection pieces refuse placement.
 */
export const locateInstrumentProvisionAnchors = ({
  blocks,
  provisions,
}: {
  blocks: readonly Block[];
  provisions: readonly InstrumentProvisionAnchorSource[];
}): {
  anchorsByPieceId: Record<string, InstrumentProvisionAnchorSpan[]>;
  failures: ProvisionPlacementFailure[];
} => {
  const pieces = new Map(
    projectionPieces({ blocks: [...blocks] }).map(({ pieceId, text }) => [
      pieceId,
      text,
    ]),
  );
  const failures: ProvisionPlacementFailure[] = [];
  const groups = new Map<string, InstrumentPlacementGroup>();
  for (const [sourceIndex, source] of provisions.entries()) {
    const { pieceId, pieceText, start, end, text } = source.occurrence;
    const piece = pieces.get(pieceId);
    if (
      piece === undefined ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end <= start ||
      end > piece.length
    ) {
      failures.push({ id: source.id, reason: "span-out-of-bounds" });
      continue;
    }
    if (
      !instrumentOccurrenceMatchesCitation(source) ||
      piece !== pieceText ||
      piece.slice(start, end) !== text
    ) {
      failures.push({ id: source.id, reason: "reference-unlocatable" });
      continue;
    }
    const reading = readInstrumentProvisionPaths(text);
    const citation = instrumentProvisionCitationDetails(source.citation);
    const label = formatInstrumentProvisionReference(citation.reference);
    if (
      reading.status !== "resolved" ||
      !reading.references.some(
        (reference) => formatInstrumentProvisionReference(reference) === label,
      )
    ) {
      failures.push({ id: source.id, reason: "reference-unlocatable" });
      continue;
    }
    const target = {
      ...source,
      label,
      ...instrumentProvisionSource(citation.identity, citation.reference),
    };
    const key = JSON.stringify([pieceId, start, end]);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, {
        pieceId,
        span: { start, end, targets: [target] },
        expected: reading.references.map(formatInstrumentProvisionReference),
        sourceIndices: [sourceIndex],
      });
    } else {
      group.span.targets.push(target);
      group.sourceIndices.push(sourceIndex);
    }
  }
  const allGroups = [...groups.values()];
  const { covered, refused } = expandedInstrumentSources(allGroups, provisions);
  const candidates = allGroups.filter(
    (group) => !group.sourceIndices.every((index) => covered.has(index)),
  );
  const overlaps = overlappingInstrumentGroups(candidates);
  const placements = new Map<string, InstrumentProvisionAnchorSpan[]>();
  for (const group of candidates) {
    const complete = completeInstrumentGroup(group) && !refused.has(group);
    const overlap = overlaps.has(group);
    if (!complete || overlap) {
      for (const target of group.span.targets) {
        failures.push({
          id: target.id,
          reason: overlap ? "span-overlap" : "ambiguous-placement",
        });
      }
      continue;
    }
    const existing = placements.get(group.pieceId);
    if (existing === undefined) {
      placements.set(group.pieceId, [group.span]);
    } else {
      existing.push(group.span);
    }
  }
  return { anchorsByPieceId: Object.fromEntries(placements), failures };
};

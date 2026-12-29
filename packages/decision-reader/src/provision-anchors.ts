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
  type ProvisionListItem,
  SUBSECTION_LABEL_SOURCE,
} from "./provision-list-items";

type ProvisionOccurrenceContext = {
  /** Which printing of a repeated sentence the row was read from, over all stored rows. */
  printing: { index: number; count: number };
  /** Whether another stored row of the sentence has the same offset (a list stored at its head). */
  sharedOffset: boolean;
  /**
   * Where in the stored sentence the row's citation starts, or null when
   * the stored offsets do not pin it (see `sentenceStarts`).
   */
  position: number | null;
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
  /**
   * Global source offset where the stored citation ends. A list is read
   * only up to it; without it the list is read to its last item.
   */
  spanEnd?: number | undefined;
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
 * Where the rendered text may print whitespace the stored sentence lacks.
 *
 * - `between-words`: between words and after a period ("1.Žalobce" against
 *   "1. Žalobce").
 * - `inside-words`: inside a word too, since rows stored while letter-spacing
 *   repair welded one-letter words read "av" for the printed "a v". Digits
 *   stay together, so "11" is never "1 1".
 */
type SentenceWhitespace = "between-words" | "inside-words";

/**
 * The stored sentence has no reliable offsets into rendered text. Match its
 * complete context with publisher whitespace differences before locating the
 * reference; an eight-word prefix cannot distinguish repeated openings.
 */
const sentencePattern = (
  sentenceText: string,
  whitespace: SentenceWhitespace,
): RegExp | null => {
  const tokenSource = (token: string): string =>
    whitespace === "between-words"
      ? escapeRegExp(token).replaceAll("\\.", "\\.\\s*")
      : token
          .split(/(?<!\p{N})(?!\p{M})|(?!\p{N}|\p{M})/u)
          .map(escapeRegExp)
          .join("\\s*");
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

/**
 * Where the stored sentence's character at `position` is in its rendered
 * printing. Both print the same characters but for whitespace and the
 * line-leading paragraph numbers a rendering may omit, so it is found by
 * counting the other characters before it. Null when that character is
 * whitespace or an omitted number.
 */
const renderedIndex = (
  sentenceText: string,
  sentence: RegExpExecArray,
  position: number,
): number | null => {
  const omitted: { start: number; end: number }[] = [];
  let lineStart = 0;
  let ordinalLine = 0;
  for (const line of sentenceText.split("\n")) {
    const first = line.trim().split(/\s+/u).at(0) ?? "";
    const ordinal = PARAGRAPH_ORDINAL.exec(first);
    if (ordinal !== null) {
      // Each ordinal line's number is the pattern's group 2i + 1.
      if (sentence[2 * ordinalLine + 1] === undefined) {
        const start = lineStart + line.indexOf(first);
        omitted.push({ start, end: start + (ordinal[1] ?? "").length + 1 });
      }
      ordinalLine += 1;
    }
    lineStart += line.length + 1;
  }
  const isOmitted = (index: number) =>
    omitted.some(({ start, end }) => start <= index && index < end);
  if (
    position >= sentenceText.length ||
    /\s/u.test(sentenceText.charAt(position)) ||
    isOmitted(position)
  ) {
    return null;
  }
  let before = 0;
  for (let index = 0; index < position; index += 1) {
    if (!/\s/u.test(sentenceText.charAt(index)) && !isOmitted(index)) {
      before += 1;
    }
  }
  const rendered = sentence[0];
  for (let index = 0; index < rendered.length; index += 1) {
    if (/\s/u.test(rendered.charAt(index))) {
      continue;
    }
    if (before === 0) {
      return index;
    }
    before -= 1;
  }
  return null;
};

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
      : String.raw`§+\s*${number}(?![\p{N}\p{L}])`;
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

// A comma may stand before a deeper label ("§ 56 odst. 1, písm. e)").
const ANY_SUBSECTION = new RegExp(
  String.raw`\s*,?\s*(?:(?:(?:${EU_PARAGRAPH_LABEL_SOURCE})|${SUBSECTION_LABEL_SOURCE}|odstav\p{Ll}*|odsek\p{Ll}*)\s*\d|\(\d+[a-z]?\))`,
  "iuy",
);
const ANY_LETTER = new RegExp(
  String.raw`\s*,?\s*(?:(?:(?:${EU_POINT_LABEL_SOURCE})|${LETTER_LABEL_SOURCE}|písmen\p{Ll}*)\s*\p{L}|\(\p{L}{1,2}\))`,
  "iuy",
);

/**
 * Whether the printing of a reference ending at `end` reads on to a deeper
 * subdivision than the reference names ("§ 56" of "§ 56 odst. 1", "odst. 1"
 * of "odst. 1 písm. e)"): those words are another provision's.
 */
const readsDeeper = (
  text: string,
  end: number,
  { subsection, letter }: ProvisionAnchorSource["reference"],
): boolean => {
  const reads = (pattern: RegExp) => {
    pattern.lastIndex = end;
    return pattern.test(text);
  };
  if (subsection === null && letter === null) {
    return reads(ANY_SUBSECTION) || reads(ANY_LETTER);
  }
  return letter === null && reads(ANY_LETTER);
};

// Where a stored row may start. The extractor starts a citation only at a
// section or article term (the profiles' section terms: "§", "§§", "čl.",
// "článek" and its forms), never at a bare subdivision label; each such
// term owns the text up to the next one.
const SIGN = new RegExp(
  String.raw`§+|(?<!\p{L})(?:(?:${EU_ARTICLE_LABEL_SOURCE})|člán\p{Ll}*)|(?<![\p{N}\p{L}])\d+\.\s*cikk`,
  "giu",
);

type Designation = Pick<
  ProvisionAnchorSource["reference"],
  "section" | "sectionSuffix"
>;

/**
 * A section's full designation as printed: its number and its letter suffix,
 * attached or apart ("§ 50a", "§ 50 a"). A number without a suffix is never
 * followed by a lone letter ("50a" is § 50a, not § 50); a conjunction after
 * it ("§ 50 a 51") is not attached, so it still reads as § 50.
 */
const designationSource = ({ section, sectionSuffix }: Designation) =>
  sectionSuffix === null
    ? String.raw`0*${String(section)}(?!\p{N})(?!\p{L}(?!\p{L}))`
    : String.raw`0*${String(section)}\s*${escapeRegExp(sectionSuffix)}(?!\p{L})`;

// A Roman numeral ("čl. II", "čl. ii") may be stored in any form, so it is
// kept.
const ROMAN_VALUE = /\s*[ivxlcdm]+(?!\p{L})/iuy;
const CIKK_NUMBER = /^\d+/u;

/** Whether the section or article term `sign` prints a Roman numeral. */
const printsRoman = (text: string, sign: RegExpExecArray): boolean => {
  ROMAN_VALUE.lastIndex = sign.index + sign[0].length;
  return ROMAN_VALUE.test(text);
};

/**
 * Every place in `text` where a group of rows stored at one offset may have
 * been read: a section or article term whose first printed value is the full
 * designation of one of the rows' sections, or a Roman numeral. The
 * extractor reads a citation's first section right after its term, and every
 * row of the citation is stored at that term, so the citation's first row
 * always names it. Nothing else (subsections, letters, later list items,
 * ranges) is used to rule a start out.
 */
const possibleStarts = (
  text: string,
  designations: readonly Designation[],
): number[] => {
  const first = designations.map(
    (designation) =>
      new RegExp(String.raw`\s*${designationSource(designation)}`, "iuy"),
  );
  return [...text.matchAll(SIGN)]
    .filter((match) => {
      const cikk = CIKK_NUMBER.exec(match[0]);
      if (cikk !== null) {
        const printed = cikk[0].replace(/^0+(?=\d)/u, "");
        return designations.some(({ section }) => printed === String(section));
      }
      const end = match.index + match[0].length;
      return (
        printsRoman(text, match) ||
        first.some((pattern) => {
          pattern.lastIndex = end;
          return pattern.test(text);
        })
      );
    })
    .map((match) => match.index);
};

/**
 * Whether a citation stored as ending at `end` of `text` could have been read
 * there: the extractor ends a citation on a printed character with no word
 * running on after it. An end past the stored sentence (a sentence cut
 * before the act's name ends) rules nothing out.
 */
const endsOnToken = (text: string, end: number): boolean =>
  end > text.length ||
  (end > 0 &&
    !/\s/u.test(text[end - 1] ?? "") &&
    !/[\p{L}\p{N}]/u.test(text[end] ?? ""));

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

/**
 * Where each stored sentence printing starts in the source text. The stored
 * sentence is that source text, and every row's offset is in the same
 * coordinates, so a row's citation starts at its offset minus the sentence
 * start. Each stored offset admits the starts at which one of its rows'
 * section or article printing would begin there; the sentence start is the
 * one value every offset of the printing admits. None, or more than one, and
 * the printing has no start: its rows are never placed by guessing.
 */
const sentenceStarts = (
  provisions: readonly OccurrenceSource[],
  printings: ReadonlyMap<string, { index: number; count: number }>,
): Map<string, number> => {
  const byPrinting = Map.groupBy(provisions, (source) =>
    JSON.stringify([source.sentenceText, printings.get(source.id)?.index]),
  );
  const starts = new Map<string, number>();
  for (const [key, rows] of byPrinting) {
    const sentenceText = rows[0]?.sentenceText ?? "";
    const admittedByOffset = [
      ...Map.groupBy(rows, ({ spanStart }) => spanStart),
    ].map(
      ([offset, atOffset]) =>
        new Set(
          possibleStarts(
            sentenceText,
            atOffset.map(({ reference }) => reference),
          ).map((index) => offset - index),
        ),
    );
    const [first = new Set<number>(), ...rest] = admittedByOffset;
    const common = [...first].filter((start) =>
      rest.every((admitted) => admitted.has(start)),
    );
    const [start, ...others] = common;
    if (start !== undefined && others.length === 0) {
      starts.set(key, start);
    }
  }
  return starts;
};

/** Contexts from every stored row, before unavailable targets are filtered. */
export const provisionOccurrenceContexts = (
  provisions: readonly OccurrenceSource[],
) => {
  const printings = sentencePrintings(provisions);
  const starts = sentenceStarts(provisions, printings);
  const rowsAtOffset = Map.groupBy(provisions, ({ sentenceText, spanStart }) =>
    JSON.stringify([sentenceText, spanStart]),
  );
  return new Map<string, ProvisionOccurrenceContext>(
    provisions.map((source) => {
      const printing =
        printings.get(source.id) ?? panic("Missing stored sentence printing");
      const start = starts.get(
        JSON.stringify([source.sentenceText, printing.index]),
      );
      return [
        source.id,
        {
          printing,
          sharedOffset:
            (rowsAtOffset.get(
              JSON.stringify([source.sentenceText, source.spanStart]),
            )?.length ?? 0) > 1,
          position: start === undefined ? null : source.spanStart - start,
        },
      ];
    }),
  );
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
  const findPieceContainingOffset = (
    pieces: readonly { pieceId: string; text: string; start: number }[],
    offset: number,
  ) => {
    let lo = 0;
    let hi = pieces.length - 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = pieces[mid];
      if (candidate === undefined) {
        return undefined;
      }
      if (offset < candidate.start) {
        hi = mid - 1;
      } else if (offset >= candidate.start + candidate.text.length) {
        lo = mid + 1;
      } else {
        return candidate;
      }
    }
    return undefined;
  };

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
        if (lineStart === undefined) {
          return false;
        }
        const piece = findPieceContainingOffset(texts, lineStart);
        return (
          piece !== undefined &&
          numberByPiece.get(piece.pieceId) === ordinal &&
          piece.text.slice(0, lineStart - piece.start).trim() === ""
        );
      }),
    );
  const matchesOf = (
    sentenceText: string,
    whitespace: SentenceWhitespace,
  ): readonly RegExpExecArray[] | null => {
    const pattern = sentencePattern(sentenceText, whitespace);
    return pattern === null
      ? null
      : byOrdinals(
          [...joined.matchAll(new RegExp(pattern.source, "dgu"))],
          sentenceOrdinals(sentenceText),
        );
  };
  const matchesBySentence = new Map<
    string,
    {
      matches: readonly RegExpExecArray[] | null;
      whitespace: SentenceWhitespace;
    }
  >();
  return (
    sentenceText: string,
    printing: ProvisionOccurrenceContext["printing"],
  ):
    | {
        type: "located";
        sentence: RegExpExecArray;
        whitespace: SentenceWhitespace;
      }
    | {
        type: "failed";
        reason: "sentence-unlocatable" | "ambiguous-placement";
      } => {
    let cached = matchesBySentence.get(sentenceText);
    if (cached === undefined) {
      let whitespace: SentenceWhitespace = "between-words";
      let matches = matchesOf(sentenceText, whitespace);
      // Only a sentence printed nowhere as stored: the wider match could add
      // a second paragraph and leave a sure placement ambiguous.
      if (matches?.length === 0) {
        whitespace = "inside-words";
        matches = matchesOf(sentenceText, whitespace);
      }
      cached = { matches, whitespace };
      matchesBySentence.set(sentenceText, cached);
    }
    const { matches: sentences, whitespace } = cached;
    if (sentences === null) {
      return { type: "failed", reason: "sentence-unlocatable" };
    }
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
      : { type: "located", sentence, whitespace };
  };
};

type PieceText = { pieceId: string; text: string; start: number; end: number };
type UnlocatedRow<T> = {
  source: ProvisionAnchorSource<T>;
  reason: "reference-unlocatable" | "ambiguous-placement";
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

/**
 * Whether a printed range may hold `row`: `insideRange`, or a range whose
 * values do not order ("a) až ch)", "odst. 1 až 3a", § 56a between § 55 and
 * § 57) at the row's level under the same parent. Used only to keep a row
 * off later items; a merge still needs `insideRange`.
 */
const mayBeInsideRange = (
  opening: ListReference,
  closing: ListReference,
  row: ListReference,
): boolean => {
  if (insideRange(opening, closing, row)) {
    return true;
  }
  const section =
    opening.section === closing.section &&
    opening.sectionSuffix === closing.sectionSuffix &&
    row.section === opening.section &&
    row.sectionSuffix === opening.sectionSuffix;
  if (opening.letter !== null && closing.letter !== null) {
    return (
      section &&
      opening.subsection === closing.subsection &&
      row.subsection === opening.subsection &&
      row.letter !== null &&
      ![opening.letter, closing.letter, row.letter].every((letter) =>
        SINGLE_LETTER.test(letter),
      )
    );
  }
  if (opening.subsection !== null && closing.subsection !== null) {
    return (
      section &&
      row.letter === null &&
      row.subsection !== null &&
      ![opening.subsection, closing.subsection, row.subsection].every(isDigits)
    );
  }
  return (
    opening.subsection === null &&
    closing.subsection === null &&
    row.subsection === null &&
    row.letter === null &&
    compareDigits(opening.section, row.section) <= 0 &&
    compareDigits(row.section, closing.section) <= 0 &&
    (row.sectionSuffix !== null ||
      opening.sectionSuffix !== null ||
      closing.sectionSuffix !== null)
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

/** The items of the list a printing of `reference` heads, from `end`. */
const listItemsAfter = (
  text: string,
  end: number,
  reference: ProvisionAnchorSource["reference"],
): ProvisionListItem[] => {
  const parsed = listContinuationItems(text, end, listReference(reference));
  // A list of articles ends where an item prints a section sign
  // ("čl. 6 a § 7"): the sign names another unit.
  const signedAt = parsed.findIndex(({ signed }) => signed);
  return reference.unit === "section" || signedAt === -1
    ? parsed
    : parsed.slice(0, signedAt);
};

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
  listEnds,
  texts,
  unlocated,
}: {
  anchorByOccurrence: ReadonlyMap<string, PlacedAnchor<T>>;
  anchorsByPieceId: Map<string, ProvisionAnchorSpan<T>[]>;
  failures: ProvisionPlacementFailure[];
  listEnds: ReadonlyMap<ProvisionAnchorSource<T>, number | null | undefined>;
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
    const kept = anchorsByPieceId.get(owner.pieceId) ?? [];
    // The list ends at an item another stored citation is anchored at: the
    // words from there on are that citation's.
    const read = listItemsAfter(
      pieceText,
      owner.span.end,
      owner.span.source.reference,
    );
    // It also ends where its stored citation ends: words after it belong to
    // another citation, stored or not ("§ 207 odst. 1 a 3 písm. b) a § 207
    // odst. 1 písm. b) zákona B").
    const listEnd = listEnds.get(owner.span.source);
    const foreign = read.findIndex(
      (item) =>
        listEnd === null ||
        (listEnd !== undefined && item.end > listEnd) ||
        kept.some(
          ({ source, start, end }) =>
            start < item.end &&
            item.start < end &&
            printedOccurrenceKey(source) !== key,
        ),
    );
    const items = foreign === -1 ? read : read.slice(0, foreign);
    // The source placed at each item, or at the head, for range merges.
    const itemOwners: (ProvisionAnchorSource<T> | undefined)[] = [];
    const pending = [...rows];
    // A row a range printed before an item may hold is never the later
    // item's ("§ 45" of "§ 44 až 46 a § 45 zákona B").
    const inEarlierRange = (
      itemIndex: number,
      reference: ProvisionAnchorSource["reference"],
    ) =>
      items
        .slice(0, itemIndex)
        .some(
          (earlier, index) =>
            earlier.range &&
            mayBeInsideRange(
              index === 0 ? head : (items[index - 1] ?? head),
              earlier,
              listReference(reference),
            ),
        );
    for (const [itemIndex, item] of items.entries()) {
      const placedHere = kept.find(
        ({ start, end }) => start <= item.start && item.end <= end,
      );
      const index = pending.findIndex(
        ({ source }) =>
          source.reference.unit === owner.span.source.reference.unit &&
          sameListReference(source.reference, item) &&
          !inEarlierRange(itemIndex, source.reference),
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
type OpenRow<T> = {
  source: ProvisionAnchorSource<T>;
  sentence: RegExpExecArray;
  sharedOffset: boolean;
};

/**
 * Places `source` where its citation starts, at `position` of its stored
 * sentence, when its reference is printed exactly there.
 */
const findTextPieceByOffset = (
  texts: readonly {
    pieceId: string;
    text: string;
    start: number;
    end: number;
  }[],
  offset: number,
) => {
  let lo = 0;
  let hi = texts.length - 1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = texts[mid];
    if (candidate === undefined) {
      return undefined;
    }
    if (offset < candidate.start) {
      hi = mid - 1;
    } else if (offset > candidate.end) {
      lo = mid + 1;
    } else {
      return candidate;
    }
  }
  return undefined;
};

const placeAtPosition = <T>({
  position,
  sentence,
  sharedOffset,
  source,
  texts,
}: {
  position: number;
  sentence: RegExpExecArray;
  sharedOffset: boolean;
  source: ProvisionAnchorSource<T>;
  texts: readonly PieceText[];
}):
  | {
      type: "placed";
      pieceId: string;
      start: number;
      end: number;
      listEnd: number | null | undefined;
    }
  | { type: "unlocated" }
  | { type: "out-of-bounds" } => {
  const at = renderedIndex(source.sentenceText, sentence, position);
  const reference = new RegExp(
    referencePattern(source.reference).source,
    "iuy",
  );
  reference.lastIndex = at ?? 0;
  const match = at === null ? null : reference.exec(sentence[0]);
  // The row's own words are not printed at its position: it is a list
  // item stored at the list's head ("46" in "§ 45 a 46", "§ 56" in
  // "§ 56 odst. 1 a § 56"), which the list pass reads from the head's
  // anchor. A row alone at its offset was read from that printing, so a
  // deeper one there is still its own ("§ 12 odst. 3 písm a)").
  if (
    match === null ||
    (sharedOffset &&
      readsDeeper(sentence[0], match.index + match[0].length, source.reference))
  ) {
    return { type: "unlocated" };
  }
  const globalStart = sentence.index + match.index;
  const globalEnd = globalStart + match[0].length;
  const candidatePiece = findTextPieceByOffset(texts, globalStart);
  const piece =
    candidatePiece !== undefined && globalEnd <= candidatePiece.end
      ? candidatePiece
      : undefined;
  if (piece === undefined) {
    return { type: "out-of-bounds" };
  }
  // Where the stored citation ends in the piece: its last character that
  // maps like its start, never past the sentence ("… zákona č. 500/2004 Sb."
  // stored in a sentence cut at "500/2004"). Null when none maps (no list
  // is read then).
  const spanLength =
    source.spanEnd === undefined
      ? undefined
      : source.spanEnd - source.spanStart;
  let last: number | null = null;
  if (spanLength !== undefined) {
    for (
      let index =
        Math.min(position + spanLength, source.sentenceText.length) - 1;
      index > position && last === null;
      index -= 1
    ) {
      last = renderedIndex(source.sentenceText, sentence, index);
    }
  }
  let listEnd: number | null | undefined;
  if (spanLength !== undefined) {
    listEnd = last === null ? null : sentence.index + last + 1 - piece.start;
  }
  return {
    type: "placed",
    pieceId: piece.pieceId,
    start: globalStart - piece.start,
    end: globalEnd - piece.start,
    listEnd,
  };
};

type RepairedSentence = {
  /** Rendered start offset within its piece. */
  start: number;
  /** Rendered end offset within its piece. */
  end: number;
  /**
   * Offset shift before `start` (`startGap`) and after `end` (`endGap`), or
   * null when the sentence's stored start cannot be derived (it still blocks
   * witnesses across it without voting).
   */
  shift: { startGap: number; endGap: number } | null;
};

/**
 * Computes the before-start and after-end offset shifts of a whitespace-repaired
 * sentence from one pinned row's stored position, or null when the sentence's
 * stored boundaries cannot be mapped.
 */
const repairedSentenceShift = ({
  pieceStart,
  position,
  sentence,
  sentenceText,
  spanStart,
}: {
  pieceStart: number;
  position: number | null;
  sentence: RegExpExecArray;
  sentenceText: string;
  spanStart: number;
}): { startGap: number; endGap: number } | null => {
  if (position === null) {
    return null;
  }
  const storedSentenceStart = spanStart - position;
  let firstStored: number | null = null;
  let firstPrinted: number | null = null;
  for (let index = 0; index < sentenceText.length; index += 1) {
    const mapped = renderedIndex(sentenceText, sentence, index);
    if (mapped !== null) {
      firstStored = index;
      firstPrinted = mapped;
      break;
    }
  }
  let lastStored: number | null = null;
  let lastPrinted: number | null = null;
  for (let index = sentenceText.length - 1; index >= 0; index -= 1) {
    const mapped = renderedIndex(sentenceText, sentence, index);
    if (mapped !== null) {
      lastStored = index;
      lastPrinted = mapped;
      break;
    }
  }
  if (
    firstStored === null ||
    firstPrinted === null ||
    lastStored === null ||
    lastPrinted === null
  ) {
    return null;
  }
  return {
    startGap:
      sentence.index +
      firstPrinted -
      pieceStart -
      (storedSentenceStart + firstStored),
    endGap:
      sentence.index +
      lastPrinted -
      pieceStart -
      (storedSentenceStart + lastStored),
  };
};

/**
 * A row whose sentence leaves its start open (one stored offset, its section
 * printed at two terms) may still be pinned by its paragraph: stored offsets
 * and rendered text share their spacing within a paragraph, so a row of
 * another sentence of the same piece, placed by its own sentence's unique
 * start, puts this row's citation at its own position plus the stored gap.
 * Every such row of the piece must give the same position, to the character,
 * and one of the row's possible starts must sit exactly there; otherwise the
 * row stays reported. A possible start whose stored end would fall inside a
 * word of the sentence is not one. A piece with no such row leaves the start
 * to the stored end: the one possible start left, or none. Rows placed here
 * never pin others.
 *
 * A sentence found only by inside-word whitespace repair changes offsets only
 * inside itself: it speaks for rows before it with its start gap and for rows
 * after it with its end gap, and partitions witnesses across itself (a repaired
 * sentence whose stored start cannot be derived blocks without voting).
 */
const placeByParagraph = <T>({
  failures,
  hitsByPiece,
  listEnds,
  open,
  pinned,
  provisions,
  repairedByPiece,
  texts,
  unlocated,
}: {
  failures: ProvisionPlacementFailure[];
  hitsByPiece: Map<string, ProvisionAnchorSpan<T>[]>;
  listEnds: Map<ProvisionAnchorSource<T>, number | null | undefined>;
  open: readonly OpenRow<T>[];
  pinned: ReadonlySet<ProvisionAnchorSource<T>>;
  provisions: readonly ProvisionAnchorSource<T>[];
  repairedByPiece: ReadonlyMap<string, readonly RepairedSentence[]>;
  texts: readonly PieceText[];
  unlocated: UnlocatedRow<T>[];
}) => {
  const neighbours = new Map(
    [...hitsByPiece].map(([pieceId, spans]) => [
      pieceId,
      dropOverlappingSpans(spans)
        .filter(({ source }) => pinned.has(source))
        .map(({ source, start }) => ({
          gap: start - source.spanStart,
          start,
        })),
    ]),
  );
  const sortedRepairedByPiece = new Map(
    [...repairedByPiece].map(([pieceId, sentences]) => [
      pieceId,
      sentences.toSorted(
        (left, right) => left.start - right.start || left.end - right.end,
      ),
    ]),
  );
  const rowsAtOffset = Map.groupBy(provisions, printedOccurrenceKey);
  const placements: { pieceId: string; span: ProvisionAnchorSpan<T> }[] = [];
  for (const { source, sentence, sharedOffset } of open) {
    const report = () =>
      unlocated.push({
        source,
        reason: referencePattern(source.reference).test(sentence[0])
          ? "ambiguous-placement"
          : "reference-unlocatable",
      });
    const stored =
      source.spanEnd === undefined
        ? undefined
        : source.spanEnd - source.spanStart;
    const admitted = possibleStarts(
      source.sentenceText,
      (rowsAtOffset.get(printedOccurrenceKey(source)) ?? [source]).map(
        ({ reference }) => reference,
      ),
    ).filter(
      (candidate) =>
        stored === undefined ||
        endsOnToken(source.sentenceText, candidate + stored),
    );
    const starts = admitted.flatMap((candidate) => {
      const at = renderedIndex(source.sentenceText, sentence, candidate);
      if (at === null) {
        return [];
      }
      const global = sentence.index + at;
      const candidatePiece = findTextPieceByOffset(texts, global);
      const piece =
        candidatePiece !== undefined && global < candidatePiece.end
          ? candidatePiece
          : undefined;
      if (piece === undefined) {
        return [];
      }
      const candidateOffset = global - piece.start;
      const repaired = sortedRepairedByPiece.get(piece.pieceId) ?? [];
      if (
        repaired.some(
          (barrier) =>
            barrier.start <= candidateOffset && candidateOffset < barrier.end,
        )
      ) {
        return stored !== undefined && admitted.length === 1 ? [candidate] : [];
      }
      let leftBarrier: RepairedSentence | undefined;
      let rightBarrier: RepairedSentence | undefined;
      for (const barrier of repaired) {
        if (barrier.end <= candidateOffset) {
          leftBarrier = barrier;
        } else if (
          rightBarrier === undefined &&
          barrier.start > candidateOffset
        ) {
          rightBarrier = barrier;
        }
      }
      // Every witness in the same repaired-sentence segment gives the gap
      // between rendered and stored positions; all of them must agree. With
      // none, the stored end alone admits the start, if no other start
      // survives it.
      const gaps = new Set<number>();
      for (const witness of neighbours.get(piece.pieceId) ?? []) {
        if (
          (leftBarrier === undefined || witness.start >= leftBarrier.end) &&
          (rightBarrier === undefined || witness.start < rightBarrier.start)
        ) {
          gaps.add(witness.gap);
        }
      }
      if (leftBarrier !== undefined && leftBarrier.shift !== null) {
        gaps.add(leftBarrier.shift.endGap);
      }
      if (rightBarrier !== undefined && rightBarrier.shift !== null) {
        gaps.add(rightBarrier.shift.startGap);
      }
      const [gap, ...others] = gaps;
      if (gap === undefined) {
        return stored !== undefined && admitted.length === 1 ? [candidate] : [];
      }
      return others.length === 0 && candidateOffset === source.spanStart + gap
        ? [candidate]
        : [];
    });
    const [position, ...more] = starts;
    if (position === undefined || more.length > 0) {
      report();
      continue;
    }
    const placed = placeAtPosition({
      position,
      sentence,
      sharedOffset,
      source,
      texts,
    });
    if (placed.type === "placed") {
      listEnds.set(source, placed.listEnd);
      placements.push({
        pieceId: placed.pieceId,
        span: { end: placed.end, source, start: placed.start },
      });
    } else if (placed.type === "unlocated") {
      unlocated.push({ source, reason: "reference-unlocatable" });
    } else {
      failures.push({ id: source.id, reason: "span-out-of-bounds" });
    }
  }
  for (const { pieceId, span } of placements) {
    addHit(hitsByPiece, pieceId, span);
  }
};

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
  const textsByPieceId = new Map<
    string,
    { pieceId: string; text: string; start: number; end: number }
  >();
  let offset = 0;
  for (const { pieceId, text } of pieces) {
    const entry = { pieceId, text, start: offset, end: offset + text.length };
    texts.push(entry);
    if (!textsByPieceId.has(pieceId)) {
      textsByPieceId.set(pieceId, entry);
    }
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
  // Rows whose sentence has no unique start, and rows placed by one.
  const open: OpenRow<T>[] = [];
  const pinned = new Set<ProvisionAnchorSource<T>>();
  const repairedByPiece = new Map<string, Map<string, RepairedSentence>>();
  const recordRepairedSentence = ({
    position,
    sentence,
    source,
  }: {
    position: number | null;
    sentence: RegExpExecArray;
    source: ProvisionAnchorSource<T>;
  }) => {
    const endOffset = sentence.index + sentence[0].length;
    const candidatePiece = findTextPieceByOffset(texts, sentence.index);
    if (candidatePiece === undefined || endOffset > candidatePiece.end) {
      return;
    }
    const start = sentence.index - candidatePiece.start;
    const end = endOffset - candidatePiece.start;
    const shift = repairedSentenceShift({
      pieceStart: candidatePiece.start,
      position,
      sentence,
      sentenceText: source.sentenceText,
      spanStart: source.spanStart,
    });
    const key = `${String(start)}:${String(end)}`;
    let bySpan = repairedByPiece.get(candidatePiece.pieceId);
    if (bySpan === undefined) {
      bySpan = new Map();
      repairedByPiece.set(candidatePiece.pieceId, bySpan);
    }
    const existing = bySpan.get(key);
    if (existing === undefined) {
      bySpan.set(key, { start, end, shift });
    } else if (
      existing.shift !== null &&
      (shift === null ||
        existing.shift.startGap !== shift.startGap ||
        existing.shift.endGap !== shift.endGap)
    ) {
      existing.shift = null;
    }
  };
  // Where each placed row's stored citation ends (see `placeAtPosition`).
  const listEnds = new Map<
    ProvisionAnchorSource<T>,
    number | null | undefined
  >();
  for (const source of provisions) {
    let pieceId: string;
    let start: number;
    let end: number;
    if (source.exactSpan !== undefined) {
      const piece = textsByPieceId.get(source.exactSpan.blockId);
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
      if (located.whitespace === "inside-words") {
        recordRepairedSentence({
          position: occurrence.position,
          sentence,
          source,
        });
      }
      // Without a start pinned by its own sentence, the row waits for the
      // paragraph pass below.
      if (occurrence.position === null) {
        open.push({ source, sentence, sharedOffset: occurrence.sharedOffset });
        continue;
      }
      const placed = placeAtPosition({
        position: occurrence.position,
        sentence,
        sharedOffset: occurrence.sharedOffset,
        source,
        texts,
      });
      if (placed.type !== "placed") {
        if (placed.type === "unlocated") {
          unlocated.push({ source, reason: "reference-unlocatable" });
        } else {
          failures.push({ id: source.id, reason: "span-out-of-bounds" });
        }
        continue;
      }
      // A sentence found only by inside-word whitespace repair has drifted
      // offsets and must not feed paragraph offset inference for neighbours.
      if (located.whitespace === "between-words") {
        pinned.add(source);
      }
      listEnds.set(source, placed.listEnd);
      ({ pieceId, start, end } = placed);
    }
    addHit(hitsByPiece, pieceId, { end, source, start });
  }
  placeByParagraph({
    hitsByPiece,
    listEnds,
    open,
    pinned,
    provisions,
    repairedByPiece: new Map(
      [...repairedByPiece].map(([pieceId, bySpan]) => [
        pieceId,
        [...bySpan.values()],
      ]),
    ),
    texts,
    unlocated,
    failures,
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
    listEnds,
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

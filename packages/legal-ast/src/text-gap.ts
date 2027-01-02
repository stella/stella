// parser-output-unchanged: no parser writes the added kinds of missing text, so every parsed document keeps its output.
// parser-output-unchanged: a helper that returns a block's stored text is renamed; no parser calls it.
// parser-output-unchanged: law block projection is used only at delivery.
// parser-output-unchanged: [case-law-citations] law reads do not participate in decision citation extraction.
// parser-output-unchanged: reads the statute text gap, an inline no decision parser writes; a text without one is returned as it is.
/**
 * Text that knows where words are missing.
 *
 * A statute's blocks mark a gap with one sign (`InlineTextGap`). Every read
 * that hands out plain text goes through here, so the sign and what is known
 * about the gap travel together: the reader prints a sentence at the sign,
 * and a text served to a model carries a marker there. A string alone would
 * leave a bare sign nobody can explain.
 */
import { panic } from "better-result";

import { pushEach } from "@stll/collections";

import type { Block, DocumentAst } from "./document-ast.js";
import { allDocumentBlocks, projectBlockText } from "./document-ast.js";
import {
  hasInlineChildren,
  OBJECT_SIGN,
  readableTextGapKind,
} from "./inline.js";
import type { Inline, InlineTextGap, TextGap, TextGapKind } from "./inline.js";

/**
 * Kinds that say something about the whole act, not about one place in it.
 * Whose text lacks the words is another question: `officialTextLacks`.
 */
const ACT_GAP_KINDS: ReadonlySet<TextGapKind> = new Set([
  "most-of-act",
  "title-page-only",
]);

export const concernsWholeAct = ({ kind }: TextGap): boolean =>
  ACT_GAP_KINDS.has(kind);

/** Kinds whose mark speaks for a part of the act, not for its own place. */
const PART_GAP_KINDS: ReadonlySet<TextGapKind> = new Set([
  "missing-in-source-part",
]);

export const concernsPart = ({ kind }: TextGap): boolean =>
  PART_GAP_KINDS.has(kind);

/** Whether a gap speaks for more than the place its mark stands at. */
export const isWideGap = (gap: TextGap): boolean =>
  concernsWholeAct(gap) || concernsPart(gap);

/**
 * What concerns the act first, then a part, then single places: a list cut
 * short must not lose what speaks for the most text.
 */
export const wideGapsFirst = <Gap extends TextGap>(
  gaps: readonly Gap[],
): Gap[] => [
  ...gaps.filter(concernsWholeAct),
  ...gaps.filter(concernsPart),
  ...gaps.filter((gap) => !isWideGap(gap)),
];

/** A gap, and the offset of its sign in the text beside it. */
export type GapInText = TextGap & { at: number };

/** A gap in a text read from blocks, and the block that marks it when known. */
export type PlacedGap = GapInText & { anchorId: string | null };

/** A gap outside a text, by the block that marks it. */
export type GapElsewhere = Omit<PlacedGap, "at">;

export type TextWithGaps<Gap extends GapInText = GapInText> = {
  text: string;
  /** In reading order. */
  gaps: readonly Gap[];
};

/** What is known about a gap, without its place or anything else beside it. */
export const gapFields = ({ file, kind, page }: TextGap): TextGap => ({
  kind,
  ...(file === undefined ? {} : { file }),
  ...(page === undefined ? {} : { page }),
});

export const textGapInline = (gap: TextGap): InlineTextGap => ({
  type: "gap",
  ...gapFields(gap),
  children: [{ type: "text", text: OBJECT_SIGN }],
});

const signOffsets = (text: string): number[] => {
  const offsets: number[] = [];
  let at = text.indexOf(OBJECT_SIGN);
  while (at !== -1) {
    offsets.push(at);
    at = text.indexOf(OBJECT_SIGN, at + OBJECT_SIGN.length);
  }
  return offsets;
};

/**
 * What each sign in the text of `inlines` stands for, in reading order: a gap,
 * or null for a picture's sign and for one the source itself prints.
 */
const signsOf = (inlines: readonly Inline[]): (TextGap | null)[] => {
  const signs: (TextGap | null)[] = [];
  for (const inline of inlines) {
    if (inline.type === "gap") {
      signs.push(gapFields(inline));
    } else if (inline.type === "text") {
      pushEach(
        signs,
        signOffsets(inline.text).map(() => null),
      );
    } else if (hasInlineChildren(inline)) {
      pushEach(signs, signsOf(inline.children));
    }
  }
  return signs;
};

const blockSigns = (block: Block): (TextGap | null)[] => {
  switch (block.type) {
    case "heading":
    case "paragraph":
      return signsOf(block.inlines);
    case "table":
      return block.rows.flatMap((row) =>
        row.flatMap(({ inlines }) => signsOf(inlines)),
      );
    case "image":
      return [];
    default:
      block satisfies never;
      return panic("Unhandled block type");
  }
};

/** The gaps one block marks, in reading order. */
export const blockGaps = (block: Block): TextGap[] =>
  blockSigns(block).filter((sign) => sign !== null);

/** A block that only says something of the whole act, and is no part of it. */
export const isActMark = (block: Block): boolean =>
  block.plainText.trim() === OBJECT_SIGN &&
  blockGaps(block).some(concernsWholeAct);

/** Whether any of these blocks marks missing words. */
export const blocksHoldTextGap = (blocks: readonly Block[]): boolean =>
  blocks.some((block) => blockGaps(block).length > 0);

/** The same for a whole document, its other editions included. */
export const holdsTextGap = (ast: Pick<DocumentAst, "blocks">): boolean =>
  blocksHoldTextGap(allDocumentBlocks<Block>(ast));

/**
 * Kinds that compare the official text in one language with the whole act:
 * only an act published in several languages can be marked with them.
 */
const LANGUAGE_VERSION_GAP_KINDS: ReadonlySet<TextGapKind> = new Set([
  "missing-in-source",
  "missing-in-source-part",
  "most-of-act",
]);

/**
 * Whether the official text itself lacks the words, so that its source has
 * nothing more to read. The other kinds name what only this copy lacks, also
 * where they concern the whole act: of an act held as its title page the
 * source has the rest.
 */
export const officialTextLacks = ({ kind }: TextGap): boolean =>
  LANGUAGE_VERSION_GAP_KINDS.has(kind);

/** Whether a document marks words its own language version lacks. */
export const holdsLanguageVersionGap = (
  ast: Pick<DocumentAst, "blocks">,
): boolean =>
  allDocumentBlocks<Block>(ast).some((block) =>
    blockGaps(block).some(officialTextLacks),
  );

/** Whether `text` holds the same number of signs (`U+FFFC`) as `blocks`. */
export const textSignsMatchBlocks = (
  text: string,
  blocks: readonly Block[],
): boolean =>
  signOffsets(text).length ===
  blocks.reduce((count, block) => count + blockSigns(block).length, 0);

/**
 * `text`, read from `blocks`, with their gaps placed in it. Only a known gap
 * node in `blocks` is a gap: blocks without any (or no blocks at all) return
 * `{ text, gaps: [] }`. A projection keeps every sign in reading order, so the
 * signs of the text and of the blocks pair one to one. Where a text with known
 * gaps does not pair with its blocks, every sign in the text is marked `other`
 * at its own place, and when more known gaps exist than signs (and the text
 * does not already end on a sign) one `other` mark stands at `text.length`.
 */
export const placeGaps = (
  text: string,
  blocks: readonly Block[],
): TextWithGaps<PlacedGap> => {
  const signs = blocks.flatMap((block) =>
    blockSigns(block).map((gap) => ({ gap, anchorId: block.anchorId })),
  );
  const knownGapCount = signs.reduce(
    (count, { gap }) => count + (gap === null ? 0 : 1),
    0,
  );
  if (knownGapCount === 0) {
    return { text, gaps: [] };
  }
  const offsets = signOffsets(text);
  if (offsets.length === signs.length) {
    return {
      text,
      gaps: signs.flatMap(({ anchorId, gap }, index): PlacedGap[] =>
        gap === null
          ? []
          : [{ ...gap, anchorId, at: offsets[index] ?? text.length }],
      ),
    };
  }
  return {
    text,
    gaps: [
      ...offsets.map((at): PlacedGap => ({
        kind: "other",
        anchorId: null,
        at,
      })),
      ...(knownGapCount > offsets.length &&
      offsets.at(-1) !== text.length - OBJECT_SIGN.length
        ? [{ kind: "other" as const, anchorId: null, at: text.length }]
        : []),
    ],
  };
};

/** A law's block as a person or a model reads it: no two numbers run together. */
export const lawBlockText = (block: Block): TextWithGaps<PlacedGap> =>
  placeGaps(projectBlockText(block, "law"), [block]);

/**
 * A block's text exactly as stored, which a decision's quotes are placed in.
 * A raised or lowered number may touch the one before it: a law's text is
 * read with {@link lawBlockText}.
 */
export const storedBlockText = (block: Block): TextWithGaps<PlacedGap> =>
  placeGaps(block.plainText, [block]);

/** `part` without the whitespace around it, its gaps moved along. */
export const trimTextWithGaps = <Gap extends GapInText>({
  gaps,
  text,
}: TextWithGaps<Gap>): TextWithGaps<Gap> => {
  const trimmed = text.trim();
  const cut = text.length - text.trimStart().length;
  return {
    text: trimmed,
    gaps: gaps.map((gap) => ({
      ...gap,
      at: Math.min(Math.max(gap.at - cut, 0), trimmed.length),
    })),
  };
};

export const joinTextsWithGaps = <Gap extends GapInText>(
  parts: readonly TextWithGaps<Gap>[],
  separator: string,
): TextWithGaps<Gap> => {
  const gaps: Gap[] = [];
  let offset = 0;
  for (const part of parts) {
    for (const gap of part.gaps) {
      gaps.push({ ...gap, at: gap.at + offset });
    }
    offset += part.text.length + separator.length;
  }
  return { text: parts.map(({ text }) => text).join(separator), gaps };
};

/** The text cut at its gaps: the words before each, the gap, the rest. */
const cutAtGaps = ({
  gaps,
  text,
}: TextWithGaps): {
  before: { words: string; gap: TextGap }[];
  rest: string;
} => {
  const before: { words: string; gap: TextGap }[] = [];
  let cursor = 0;
  for (const gap of gaps) {
    before.push({ words: text.slice(cursor, gap.at), gap: gapFields(gap) });
    cursor =
      text.charAt(gap.at) === OBJECT_SIGN
        ? gap.at + OBJECT_SIGN.length
        : gap.at;
  }
  return { before, rest: text.slice(cursor) };
};

/** The text with `markerOf` in place of each gap's sign. */
export const textWithGapMarkers = (
  part: TextWithGaps,
  markerOf: (gap: TextGap) => string,
): string => {
  const { before, rest } = cutAtGaps(part);
  return `${before.map(({ gap, words }) => words + markerOf(gap)).join("")}${rest}`;
};

/** Compact mark for a known gap in a line without room for a sentence. */
export const GAP_ELLIPSIS = "[\u2026]";

/**
 * A line that only names a place, such as an outline entry or a title: it
 * has no room for a sentence, and marks only known gaps.
 */
export const textWithGapEllipsis = (part: TextWithGaps): string =>
  textWithGapMarkers(part, () => GAP_ELLIPSIS);

/** The inlines a text that travelled without its structure is drawn from. */
export const inlinesOfTextWithGaps = (part: TextWithGaps): Inline[] => {
  const { before, rest } = cutAtGaps(part);
  const words = (text: string): Inline[] =>
    text === "" ? [] : [{ type: "text", text }];
  return [
    ...before.flatMap(({ gap, words: text }) => [
      ...words(text),
      // A server newer than this reader may send a kind it does not know.
      textGapInline({ ...gap, kind: readableTextGapKind(gap.kind) }),
    ]),
    ...(before.length === 0
      ? [{ type: "text" as const, text: rest }]
      : words(rest)),
  ];
};

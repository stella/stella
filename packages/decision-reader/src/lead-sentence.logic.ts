/**
 * The longest sentence still set large. A headline of up to about five lines
 * reads at a glance; past that, large type is slower to read and pushes the
 * decision itself off the first screen. Courts publish both kinds: one
 * sentence of some two hundred characters, or whole paragraphs from about
 * six hundred up, so the limit stands clear of either.
 */
export const LARGE_LEAD_SENTENCE_MAX_CHARS = 320;

/** Larger than the decision, or the size the decision itself is read at. */
export type LeadSentenceSize = "large" | "reading";

/** How the sentence a decision opens with is set, by its length alone. */
export const leadSentenceSize = (characters: number): LeadSentenceSize =>
  characters <= LARGE_LEAD_SENTENCE_MAX_CHARS ? "large" : "reading";

/** A stretch of a piece's text, on the piece's own offsets. */
export type KeptTextRange = { end: number; start: number };

// Bounded, so a long row of signs or spaces is read once.
const SECTION_SIGN_WITH_NUMBER_RE = /§{1,2}[^\S\r\n]{1,4}\p{N}+\p{L}*/gu;

/** Where a section sign stands with its number ("§ 159"). */
export const sectionSignRanges = (text: string, offset = 0): KeptTextRange[] =>
  Array.from(text.matchAll(SECTION_SIGN_WITH_NUMBER_RE), (match) => ({
    end: offset + match.index + match[0].length,
    start: offset + match.index,
  }));

type GroupAcrossOptions<TPiece extends KeptTextRange> = {
  /** The piece in two at this offset, or `null` where it stays whole. */
  cut: (piece: TPiece, at: number) => [TPiece, TPiece] | null;
  /** In text order, each beginning where the one before it ends. */
  pieces: readonly TPiece[];
  ranges: readonly KeptTextRange[];
};

/**
 * Pieces of one text, grouped so that a range running over a boundary between
 * them has all of its pieces in one group. A piece reaching past the range is
 * cut at its edge where it can be. Every other piece is a group of its own.
 */
export const groupAcross = <TPiece extends KeptTextRange>({
  cut,
  pieces,
  ranges,
}: GroupAcrossOptions<TPiece>): TPiece[][] => {
  const crossing = ranges.filter(
    ({ end, start }) =>
      pieces.some(
        (piece) => start < piece.end && piece.end < end && start >= piece.start,
      ) && pieces.some((piece) => piece.start < end && end <= piece.end),
  );
  const groups: TPiece[][] = [];
  for (const piece of pieces) {
    for (const part of cutPiece({ cut, piece, ranges: crossing })) {
      const last = groups.at(-1);
      const continues = crossing.some(
        ({ end, start }) => start < part.start && part.start < end,
      );
      if (last !== undefined && continues) {
        last.push(part);
      } else {
        groups.push([part]);
      }
    }
  }
  return groups;
};

type CutPieceOptions<TPiece extends KeptTextRange> = Pick<
  GroupAcrossOptions<TPiece>,
  "cut" | "ranges"
> & { piece: TPiece };

/** The piece cut at every edge of a range that falls inside it. */
const cutPiece = <TPiece extends KeptTextRange>({
  cut,
  piece,
  ranges,
}: CutPieceOptions<TPiece>): TPiece[] => {
  const parts: TPiece[] = [];
  let rest = piece;
  const edges = ranges
    .flatMap(({ end, start }) => [start, end])
    .filter((edge) => edge > piece.start && edge < piece.end)
    .toSorted((left, right) => left - right);
  for (const edge of edges) {
    const halves = cut(rest, edge);
    if (halves !== null) {
      parts.push(halves[0]);
      rest = halves[1];
    }
  }
  return [...parts, rest];
};

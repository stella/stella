import { createContext, useContext } from "react";
import type { JSX, ReactElement, ReactNode } from "react";

import { groupAcross, sectionSignRanges } from "./lead-sentence.logic";
import type { KeptTextRange } from "./lead-sentence.logic";

/** Where text stands: in the sentence a decision opens with, or elsewhere. */
type TextPlace = "lead" | "document";

const TextPlaceContext = createContext<TextPlace>("document");
export const TextPlaceProvider = TextPlaceContext.Provider;

/**
 * The stretches of a piece's text that stay on one line. That is layout alone:
 * no character is added or changed, so copies, search and selection offsets
 * read the source's own text.
 */
export type KeptText = {
  /** Drawn inside a stretch that is kept, beside text that may still break. */
  inside: boolean;
  ranges: readonly KeptTextRange[];
};

export const NOTHING_KEPT: KeptText = { inside: false, ranges: [] };

/** The leading sentence keeps a section sign on the line of its number. */
export const useKeptText = (text: string, offset = 0): KeptText =>
  useContext(TextPlaceContext) === "lead"
    ? { inside: false, ranges: sectionSignRanges(text, offset) }
    : NOTHING_KEPT;

/** Text without markup, from `start` on its piece's offsets. */
export const drawKeptText = (
  text: string,
  start: number,
  { inside, ranges }: KeptText,
): string | (string | ReactElement)[] => {
  const end = start + text.length;
  const own = ranges.filter((range) => range.end > start && range.start < end);
  if (own.length === 0 && !inside) {
    return text;
  }
  const drawn: (string | ReactElement)[] = [];
  let cursor = start;
  const drawOther = (until: number) => {
    if (until <= cursor) {
      return;
    }
    const other = text.slice(cursor - start, until - start);
    drawn.push(
      inside ? (
        <span className="whitespace-normal" key={cursor}>
          {other}
        </span>
      ) : (
        other
      ),
    );
  };
  for (const range of own) {
    drawOther(range.start);
    const from = Math.max(range.start, start);
    const until = Math.min(range.end, end);
    const words = text.slice(from - start, until - start);
    // A stretch that began or goes on in other markup is held by the element
    // around all of it (`drawSlices`).
    drawn.push(
      from === range.start && until === range.end ? (
        <span className="whitespace-nowrap" key={from}>
          {words}
        </span>
      ) : (
        words
      ),
    );
    cursor = until;
  }
  drawOther(end);
  return drawn;
};

/** What the reader draws at once: `ReactNode` without a promise of one. */
export type SynchronousNode =
  | JSX.Element
  | ReactNode[]
  | Iterable<SynchronousNode>
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined;

/** A stretch of a piece's text that one element draws. */
export type TextSlice = KeptTextRange & {
  /** Whether two elements may draw it as well as one: a link stays whole. */
  cuttable: boolean;
  draw: (range: KeptTextRange, kept: KeptText) => SynchronousNode;
};

const cutSlice = (
  slice: TextSlice,
  at: number,
): [TextSlice, TextSlice] | null =>
  slice.cuttable
    ? [
        { ...slice, end: at },
        { ...slice, start: at },
      ]
    : null;

/** Slices in text order, a kept stretch in one element whatever it crosses. */
export const drawSlices = (
  slices: readonly TextSlice[],
  kept: KeptText,
): SynchronousNode[] =>
  kept.ranges.length === 0
    ? slices.map((slice) => slice.draw(slice, kept))
    : groupAcross({ cut: cutSlice, pieces: slices, ranges: kept.ranges }).map(
        (group) =>
          keepGroup(group, (slice, held) => slice.draw(slice, held), kept),
      );

/** One group of `groupAcross`: alone as it is, several held on one line. */
export const keepGroup = <TPiece extends KeptTextRange>(
  group: readonly TPiece[],
  draw: (piece: TPiece, kept: KeptText) => SynchronousNode,
  kept: KeptText,
): SynchronousNode => {
  const first = group.at(0);
  if (first === undefined || group.length === 1) {
    return group.map((piece) => draw(piece, kept));
  }
  return (
    <span className="whitespace-nowrap" key={`kept-${String(first.start)}`}>
      {group.map((piece) => draw(piece, { ...kept, inside: true }))}
    </span>
  );
};

/** Kept text drawn outside the document's own renderer. */
export const LeadText = ({ text }: { text: string }) =>
  drawKeptText(text, 0, useKeptText(text));

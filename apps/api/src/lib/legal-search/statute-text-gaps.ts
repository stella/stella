/**
 * What a text served to a model says about the words it lacks.
 *
 * A statute's stored text marks a place with missing words by one sign
 * (`InlineTextGap`). A model is never handed the bare sign: every text that
 * leaves for one passes `servedText`, which puts a marker there, and the
 * answer beside it states `textComplete: false` and where the places are. An
 * answer without `textComplete` states nothing: a source may lack words no
 * parser saw, so no text is ever called complete.
 *
 * The marker is made from the gap's kind alone. The sentences a person reads
 * are the reader's own, translated, and are not repeated here.
 */
import type { Block } from "@stll/legal-ast/document-ast";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import type { TextGap } from "@stll/legal-ast/inline";
import { lawBlockText, textWithGapMarkers } from "@stll/legal-ast/text-gap";
import type {
  GapInText,
  PlacedGap,
  TextWithGaps,
} from "@stll/legal-ast/text-gap";

import type { StatuteTextGaps } from "@/api/lib/chat/legislation-result-projections";
import { LIMITS } from "@/api/lib/limits";

const MARKER_OPENING = "[stella: text missing here";

export const gapMarker = ({ kind }: Pick<TextGap, "kind">): string =>
  kind === "other"
    ? `${MARKER_OPENING}, see source_url]`
    : `${MARKER_OPENING} (${kind.replaceAll("-", " ")}), see source_url]`;

/** The gaps a text kept with its markers states. */
export const gapMarkerCount = (served: string): number =>
  served.split(MARKER_OPENING).length - 1;

export const servedText = (part: TextWithGaps): string =>
  textWithGapMarkers(part, gapMarker);

const MARKER_RE =
  /\[stella: text missing here(?: \([a-z ]+\))?, see source_url\]/gu;

/** The stored form of words a model quotes from a served text. */
export const storedExcerpt = (quoted: string): string =>
  quoted.replaceAll(MARKER_RE, () => OBJECT_SIGN);

/** One block's wording for a model, its gaps marked. */
export const servedBlockText = (block: Block): string =>
  servedText(lawBlockText(block));

/**
 * The same two counts `statuteTextGapFields` states, for a prompt that prints
 * a statute in prose. Empty where nothing is known to be missing.
 */
export const describeTextGaps = ({
  elsewhere,
  here,
}: {
  here: number;
  elsewhere: number;
}): string =>
  here + elsewhere === 0
    ? ""
    : `stella's copy of this act lacks words of the source. Places in the text below, each marked "${MARKER_OPENING} ...]": ${String(here)}. Places in the rest of the act: ${String(elsewhere)}. Never call the wording complete there, never join the words on either side of a mark, and say that the official source has the full wording.`;

/**
 * The size of a window over the stored text that opens at `start` and is at
 * most `maxChars` long once its markers stand in it. Cursors keep counting
 * the stored text, so a marker is never cut in two and its wording never
 * moves a position.
 */
export const servedWindowSize =
  (part: TextWithGaps, maxChars: number) =>
  (start: number): number => {
    let added = 0;
    for (const gap of part.gaps) {
      if (gap.at < start) {
        continue;
      }
      const before = gap.at - start;
      const { length } = gapMarker(gap);
      if (before + added + length > maxChars) {
        // A gap at the text's end rides on the final window; stopping before
        // it leaves at least one character for the next window, and a window
        // always moves on by at least one.
        const stop = gap.at === part.text.length ? before - 1 : before;
        return Math.max(1, Math.min(stop, maxChars - added));
      }
      added +=
        length -
        (part.text.charAt(gap.at) === OBJECT_SIGN ? OBJECT_SIGN.length : 0);
    }
    return Math.max(1, maxChars - added);
  };

type StatedGap = TextGap & Pick<PlacedGap, "anchorId">;

type StatuteTextGapsOptions = {
  /** Marked in the text this answer carries. */
  here: readonly StatedGap[];
  /** In the rest of the unit the caller asked for, which it does not carry. */
  elsewhere: readonly StatedGap[];
};

/** Beside every statute text a model reads; empty where nothing is known. */
export const statuteTextGapFields = ({
  elsewhere,
  here,
}: StatuteTextGapsOptions): StatuteTextGaps => {
  const found = [
    ...here.map((gap) => ({ gap, where: "here" as const })),
    ...elsewhere.map((gap) => ({ gap, where: "elsewhere" as const })),
  ];
  if (found.length === 0) {
    return {};
  }
  const max = LIMITS.legislationTextGapPlacesMax;
  return {
    textComplete: false,
    textGaps: {
      here: here.length,
      elsewhere: elsewhere.length,
      places: found.slice(0, max).map(({ gap, where }) => ({
        where,
        kind: gap.kind,
        ...(gap.anchorId === null ? {} : { anchor: gap.anchorId }),
        ...(gap.file === undefined ? {} : { fileUrl: gap.file }),
        ...(gap.page === undefined ? {} : { page: gap.page }),
      })),
      ...(found.length > max ? { placesOmitted: true } : {}),
    },
  };
};

/** One window of a text with gaps: what it serves, and what the rest holds. */
export const windowWithGaps = <Gap extends GapInText>(
  part: TextWithGaps<Gap>,
  window: { start: number; text: string },
): { text: string; here: Gap[]; elsewhere: Gap[] } => {
  const end = window.start + window.text.length;
  const here: Gap[] = [];
  const elsewhere: Gap[] = [];
  for (const gap of part.gaps) {
    const inWindow =
      gap.at >= window.start &&
      (gap.at < end ||
        (gap.at === part.text.length && end === part.text.length));
    (inWindow ? here : elsewhere).push(gap);
  }
  return {
    text: servedText({
      text: window.text,
      gaps: here.map((gap) => ({ ...gap, at: gap.at - window.start })),
    }),
    here,
    elsewhere,
  };
};

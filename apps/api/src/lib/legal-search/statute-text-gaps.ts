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
import { panic } from "better-result";

import type { Block } from "@stll/legal-ast/document-ast";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import type { TextGap } from "@stll/legal-ast/inline";
import {
  concernsPart,
  concernsWholeAct,
  lawBlockText,
  officialTextLacks,
  textWithGapMarkers,
  wideGapsFirst,
} from "@stll/legal-ast/text-gap";
import type {
  GapInText,
  PlacedGap,
  TextWithGaps,
} from "@stll/legal-ast/text-gap";

import type { StatuteTextGaps } from "@/api/lib/chat/legislation-result-projections";
import { LIMITS } from "@/api/lib/limits";

/** Opens every marker, and nothing else. */
const MARKER_OPENING = "[stella: text missing";

/** The official text has nothing more to read, so its mark names no source. */
const MISSING_IN_SOURCE_MARKER = `${MARKER_OPENING} here, and in the official text in this language]`;
const MOST_OF_ACT_MARKER = `${MARKER_OPENING} from most of this act, and in the official text in this language]`;
const MISSING_IN_SOURCE_PART_MARKER = `${MARKER_OPENING} somewhere in this part, and in the official text in this language]`;

export const gapMarker = ({ kind }: Pick<TextGap, "kind">): string => {
  switch (kind) {
    case "missing-in-source":
      return MISSING_IN_SOURCE_MARKER;
    case "missing-in-source-part":
      return MISSING_IN_SOURCE_PART_MARKER;
    case "most-of-act":
      return MOST_OF_ACT_MARKER;
    case "other":
      return `${MARKER_OPENING} here, see source_url]`;
    case "amends-other-act":
    case "characters":
    case "formula":
    case "left-out":
    case "note-only":
    case "nothing-printed":
    case "picture":
    case "printed-elsewhere":
    case "separate-file":
    case "table":
    case "title-page-only":
    case "unclear-boundary":
      return `${MARKER_OPENING} here (${kind.replaceAll("-", " ")}), see source_url]`;
    default:
      kind satisfies never;
      return panic("Unhandled kind of missing text");
  }
};

export const servedText = (part: TextWithGaps): string =>
  textWithGapMarkers(part, gapMarker);

const MARKER_RE =
  /\[stella: text missing (?:here(?: \([a-z ]+\))?, see source_url|(?:here|somewhere in this part|from most of this act), and in the official text in this language)\]/gu;

/** The markers a text kept with them states, in reading order. */
export const gapMarkersIn = (served: string): readonly string[] =>
  Array.from(served.matchAll(MARKER_RE), ([marker]) => marker);

/** The stored form of words a model quotes from a served text. */
export const storedExcerpt = (quoted: string): string =>
  quoted.replaceAll(MARKER_RE, () => OBJECT_SIGN);

/** One block's wording for a model, its gaps marked. */
export const servedBlockText = (block: Block): string =>
  servedText(lawBlockText(block));

/** What marks outside a text say of it. */
const describeAround = (
  around: NonNullable<StatuteTextGapCounts["around"]>,
): string => {
  const parts = around.filter(concernsPart);
  const ofAct = around.filter(concernsWholeAct);
  return [
    ...(ofAct.some((gap) => !officialTextLacks(gap))
      ? [
          "Only the title page of this act is given here, and the official source has the rest: say so, and never say what the act does not contain.",
        ]
      : []),
    ...(ofAct.some(officialTextLacks)
      ? [
          "The official text in this language lacks most of this act: say so, never say that the official source has the full wording, and never say what the act does not contain.",
        ]
      : []),
    ...(parts.length === 0
      ? []
      : [
          `The official text in this language also lacks words somewhere in the part that opens at ${parts.map(({ anchorId }) => `[${anchorId ?? ""}]`).join(", ")}, which passages below belong to: say so when you use one, and never call it complete.`,
        ]),
  ]
    .map((sentence) => ` ${sentence}`)
    .join("");
};

export type StatuteTextGapCounts = {
  here: number;
  elsewhere: number;
  /** The marks elsewhere that speak for the text all the same. */
  around?: readonly Omit<PlacedGap, "at">[] | undefined;
};

/**
 * The same two counts `statuteTextGapFields` states, for a prompt that prints
 * a statute in prose. Empty where nothing is known to be missing.
 */
export const describeTextGaps = ({
  elsewhere,
  here,
  around = [],
}: StatuteTextGapCounts): string =>
  here + elsewhere === 0
    ? ""
    : `Words are missing from this act as it is given here. Places in the text below, each marked "${MARKER_OPENING} ...]": ${String(here)}. Places in the rest of the act: ${String(elsewhere)}. Never call the wording complete there, never join the words on either side of a mark, and say that the official source has the full wording, except at a mark that says the official text lacks the words too: there say exactly that, and never supply them.${describeAround(around)}`;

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
  const found = wideGapsFirst([
    ...here.map((gap) => ({ ...gap, where: "here" as const })),
    ...elsewhere.map((gap) => ({ ...gap, where: "elsewhere" as const })),
  ]);
  if (found.length === 0) {
    return {};
  }
  const max = LIMITS.legislationTextGapPlacesMax;
  return {
    textComplete: false,
    textGaps: {
      here: here.length,
      elsewhere: elsewhere.length,
      places: found.slice(0, max).map((gap) => ({
        where: gap.where,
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

import * as v from "valibot";

import { OBJECT_SIGN, TEXT_GAP_KINDS } from "@stll/legal-ast/inline";
import type { TextGap } from "@stll/legal-ast/inline";
import { gapFields, wideGapsFirst } from "@stll/legal-ast/text-gap";
import type { GapInText, PlacedGap } from "@stll/legal-ast/text-gap";

import {
  boundedString,
  truncateTextBytes,
} from "@/api/lib/search/response-text-bounds";

const GAP_FILE_BYTES = 2048 * 4;
const GAP_ANCHOR_BYTES = 256 * 4;
const SIGN_BYTES = Buffer.byteLength(OBJECT_SIGN, "utf-8");

const textGapEntries = {
  kind: v.picklist(TEXT_GAP_KINDS),
  file: v.optional(boundedString(GAP_FILE_BYTES)),
  page: v.optional(v.number()),
};
const textGapSchema = v.object({ ...textGapEntries, at: v.number() });
const placedGapSchema = v.object({
  ...textGapSchema.entries,
  anchorId: v.nullable(boundedString(GAP_ANCHOR_BYTES)),
});
const anchoredGapSchema = v.object({
  ...textGapEntries,
  anchorId: v.nullable(boundedString(GAP_ANCHOR_BYTES)),
});

/** A text of `textBytes` holds no more signs than this, so no gap is cut. */
const gapsMax = (textBytes: number): number =>
  Math.floor(textBytes / SIGN_BYTES);

/** The gaps of a text the response carries as a string; absent without any. */
export const textGapsResponse = (textBytes: number) =>
  v.optional(v.pipe(v.array(textGapSchema), v.maxLength(gapsMax(textBytes))));

/** The same, each with the block that marks it. */
export const placedGapsResponse = (textBytes: number) =>
  v.optional(v.pipe(v.array(placedGapSchema), v.maxLength(gapsMax(textBytes))));

/** Gaps outside the texts of a response, by the blocks that mark them. */
export const otherGapsResponse = (max: number) =>
  v.optional(v.pipe(v.array(anchoredGapSchema), v.maxLength(max)));

type ServedGap = v.InferOutput<typeof textGapSchema>;
type ServedPlacedGap = v.InferOutput<typeof placedGapSchema>;
type ServedOtherGap = v.InferOutput<typeof anchoredGapSchema>;

const responseGap = ({ file, ...gap }: TextGap): TextGap => ({
  ...gapFields(gap),
  // An address cut short leads nowhere; the gap is stated without it.
  ...(file === undefined || Buffer.byteLength(file, "utf-8") > GAP_FILE_BYTES
    ? {}
    : { file }),
});

const responseAnchor = ({
  anchorId,
}: {
  anchorId: string | null;
}): string | null =>
  anchorId === null ? null : truncateTextBytes(anchorId, GAP_ANCHOR_BYTES);

type ServedTextOptions<Gap> = {
  /** The text as the response carries it, cut to `textBytes`. */
  text: string;
  textBytes: number;
  gaps: readonly Gap[] | undefined;
};

/** `gaps` for the text beside them; a gap past a cut stands at its end. */
export const projectTextGaps = ({
  gaps = [],
  text,
  textBytes,
}: ServedTextOptions<GapInText>): { gaps?: ServedGap[] | undefined } =>
  gaps.length === 0
    ? {}
    : {
        gaps: gaps.slice(0, gapsMax(textBytes)).map((gap) => ({
          ...responseGap(gap),
          at: Math.min(gap.at, text.length),
        })),
      };

export const projectPlacedGaps = ({
  gaps = [],
  text,
  textBytes,
}: ServedTextOptions<PlacedGap>): { gaps?: ServedPlacedGap[] | undefined } =>
  gaps.length === 0
    ? {}
    : {
        gaps: gaps.slice(0, gapsMax(textBytes)).map((gap) => ({
          ...responseGap(gap),
          at: Math.min(gap.at, text.length),
          anchorId: responseAnchor(gap),
        })),
      };

export const projectOtherGaps = (
  gaps: readonly (TextGap & { anchorId: string | null })[] | undefined,
  max: number,
): { otherGaps?: ServedOtherGap[] | undefined } =>
  gaps === undefined || gaps.length === 0
    ? {}
    : {
        otherGaps: wideGapsFirst(gaps)
          .slice(0, max)
          .map((gap) => ({
            ...responseGap(gap),
            anchorId: responseAnchor(gap),
          })),
      };

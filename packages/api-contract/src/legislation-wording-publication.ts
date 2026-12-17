/**
 * When the wording a legislation version holds was published, where its
 * publisher states it: the latest official publication among the acts and
 * corrigenda the version incorporates.
 *
 * It is evidence beside the text, never a reason to withhold it. A corrigendum
 * corrects an act from its start and an amendment applies from its stated
 * date, so the version that applied on a day may carry wording published
 * after that day.
 */
import * as v from "valibot";

import { stripDangerousChars } from "@stll/legal-ast/text-sanitize";

import { apiDateSchema } from "./api-date";

/** Characters an act's published name may hold. */
export const WORDING_PUBLICATION_ACT_MAX_CHARS = 256;

/**
 * A name is judged as it is stored, after the characters no stored text may
 * hold are stripped: one that only held those names no act. A lone surrogate
 * has no stored form at all.
 */
const isStorableActName = (act: string): boolean => {
  const { length } = stripDangerousChars(act);
  return (
    length >= 1 &&
    length <= WORDING_PUBLICATION_ACT_MAX_CHARS &&
    act.isWellFormed()
  );
};

/**
 * The evidence for one version. Null where the source makes no such
 * statement at all, which is not the same as evidence that is incomplete.
 */
export const legislationWordingPublicationSchema = v.variant("type", [
  /** Every incorporated act has a publication date; the latest is stored. */
  v.strictObject({
    type: v.literal("published"),
    /** ISO day of the latest incorporated publication. */
    on: apiDateSchema,
    /** The act or corrigendum published that day, as its publisher names it. */
    act: v.pipe(
      v.string(),
      v.check(isStorableActName, "Act name is empty, too long or not text"),
    ),
  }),
  /** At least one incorporated act has no stated publication date. */
  v.strictObject({ type: v.literal("incomplete-evidence") }),
]);

export type LegislationWordingPublication = v.InferOutput<
  typeof legislationWordingPublicationSchema
>;

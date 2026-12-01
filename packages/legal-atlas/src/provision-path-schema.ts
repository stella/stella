/**
 * The owner's serialisation of a national provision path: its schema, the
 * selection a citation adds to it (`sentence`, `openEnded`), and one
 * canonical encoding. A decoded path is checked against the profile it is
 * read with and refused, never coerced, where that profile cannot spell it.
 */
import { Result } from "better-result";
import * as v from "valibot";

import { provisionDesignatorSchema } from "@stll/legal-ast/provision-reference";

import type { AdmittedProfile } from "./provision-citation-profiles";
import {
  checkProvisionPath,
  type ProvisionPath,
  type ProvisionPathRefusal,
} from "./provision-citation-resolve";

export { provisionDesignatorSchema } from "@stll/legal-ast/provision-reference";
export { readCanonicalRoman } from "./roman-numeral";

/** A book or a superscript: one or two digits (`6` of `6:519`, `1` of `385¹`). */
const smallNumberSchema = v.pipe(v.string(), v.regex(/^\d{1,2}$/u));

const PATH_ENTRIES = {
  unit: v.picklist(["section", "article"]),
  section: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sectionSuffix: v.nullable(provisionDesignatorSchema),
  book: v.exactOptional(smallNumberSchema),
  sectionSuperscript: v.exactOptional(smallNumberSchema),
  paragraph: v.exactOptional(provisionDesignatorSchema),
  subsection: v.nullable(provisionDesignatorSchema),
  letter: v.nullable(provisionDesignatorSchema),
  point: v.nullable(provisionDesignatorSchema),
};

/**
 * A provision path: the parts a profile may print, the optional ones absent
 * where unprinted (never null).
 */
export const provisionPathSchema = v.strictObject(PATH_ENTRIES);

/** A path with what a citation adds: the sentence it names, `and following`. */
export const provisionSelectionSchema = v.strictObject({
  ...PATH_ENTRIES,
  sentence: v.nullable(provisionDesignatorSchema),
  openEnded: v.boolean(),
});

export type ProvisionPathData = v.InferOutput<typeof provisionPathSchema>;
export type ProvisionSelectionData = v.InferOutput<
  typeof provisionSelectionSchema
>;

/** The canonical key order; an optional key that is absent is left out. */
const KEY_ORDER = [
  "unit",
  "section",
  "sectionSuffix",
  "book",
  "sectionSuperscript",
  "paragraph",
  "subsection",
  "letter",
  "point",
  "sentence",
  "openEnded",
] as const satisfies readonly (keyof ProvisionSelectionData)[];

/** One string per selection: the same selection always encodes the same. */
export const encodeProvisionSelection = (
  selection: ProvisionSelectionData,
): string =>
  JSON.stringify(
    Object.fromEntries(
      KEY_ORDER.flatMap((key) =>
        selection[key] === undefined ? [] : [[key, selection[key]]],
      ),
    ),
  );

export type ProvisionSelectionRefusal =
  ProvisionPathRefusal | { reason: "malformed" };

/** The path part of a selection, for the profile's check. */
const pathOf = ({
  sentence: _sentence,
  openEnded: _openEnded,
  ...path
}: ProvisionSelectionData): ProvisionPath => path;

/**
 * A selection from its canonical encoding, checked against an admitted
 * profile. Anything that is not the canonical encoding of a selection the
 * profile can spell is refused.
 */
export const decodeProvisionSelection = (
  profile: AdmittedProfile,
  raw: string,
): Result<ProvisionSelectionData, ProvisionSelectionRefusal> => {
  const json = Result.try((): unknown => JSON.parse(raw));
  const parsed = json.isOk()
    ? v.safeParse(provisionSelectionSchema, json.value)
    : null;
  if (
    parsed === null ||
    !parsed.success ||
    encodeProvisionSelection(parsed.output) !== raw
  ) {
    return Result.err({ reason: "malformed" });
  }
  const selection = parsed.output;
  return checkProvisionPath(profile, pathOf(selection)).map(() => selection);
};

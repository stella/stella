/**
 * The stored form of a national provision selection over any checked
 * profile. Request paths and writers reach it through
 * `@stll/legal-atlas/provision-path-schema`, which admits only the admitted
 * registry's profiles; tools and tests reach it through
 * `@stll/legal-atlas/provision-citation-resolve-tools`.
 *
 * The encoding is an envelope, `{"version":1,"kind":"section-path",
 * "selection":{...}}`, read before its payload: a version or kind this
 * reader does not know is reported as such, not as damage. A further kind
 * of path (an annex, a recital) is a new `kind` with its own payload,
 * added without changing a byte of this one; `version` changes only when
 * an existing kind's payload changes incompatibly.
 */
import { Result } from "better-result";
import * as v from "valibot";

import type { ReadableProfile } from "./provision-citation-profile";
import {
  checkProvisionPathWithProfile,
  MAX_SECTION_NUMBER,
  type ProvisionPath,
  type ProvisionPathRefusal,
} from "./provision-citation-resolve-core";

/** The envelope version this reader writes and reads. */
export const PROVISION_SELECTION_VERSION = 1;

/** The one kind of path this version stores: a section or an article and its subdivisions. */
export const SECTION_PATH_KIND = "section-path";

/** A value as stored: what a profile's reader can produce, bounded. */
const valueSchema = v.pipe(v.string(), v.regex(/^[\p{L}\p{N}]{1,8}$/u));

const smallNumberSchema = v.pipe(v.string(), v.regex(/^(?:0|[1-9]\d?)$/u));

const PATH_ENTRIES = {
  unit: v.picklist(["section", "article"]),
  section: v.pipe(
    v.number(),
    v.safeInteger(),
    v.minValue(1),
    v.maxValue(MAX_SECTION_NUMBER),
  ),
  sectionSuffix: v.nullable(v.pipe(v.string(), v.regex(/^[A-Za-z]$/u))),
  book: v.exactOptional(smallNumberSchema),
  sectionSuperscript: v.exactOptional(smallNumberSchema),
  paragraph: v.exactOptional(valueSchema),
  subsection: v.nullable(valueSchema),
  letter: v.nullable(valueSchema),
  point: v.nullable(valueSchema),
};

/**
 * A provision path: the parts a profile may print, the optional ones absent
 * where unprinted (never null). Unknown keys are refused, not dropped.
 */
export const provisionPathSchema = v.strictObject(PATH_ENTRIES);

/**
 * A path with what a citation adds: the sentence it names, stored as its
 * number (`věta druhá` is `2`), and `and following`.
 */
export const provisionSelectionSchema = v.strictObject({
  ...PATH_ENTRIES,
  sentence: v.nullable(v.pipe(v.string(), v.regex(/^[1-9]\d?$/u))),
  openEnded: v.boolean(),
});

export type ProvisionPathData = v.InferOutput<typeof provisionPathSchema>;
export type ProvisionSelectionData = v.InferOutput<
  typeof provisionSelectionSchema
>;

/** Why a selection cannot be stored for a profile, or read back from storage. */
export type ProvisionSelectionProblem =
  /** Not a selection of this kind: a missing, unknown or out-of-range part. */
  | { reason: "schema" }
  /** A sentence where the profile names none. */
  | { reason: "undeclared-sentence" }
  | ProvisionPathRefusal;

export type ProvisionSelectionEncodeError = {
  reason: "unencodable";
  problem: ProvisionSelectionProblem;
};

export type ProvisionSelectionDecodeError =
  /**
   * A well-formed envelope of a version or kind this reader does not know:
   * stored by a newer writer. The target degrades; the bytes are not damaged.
   */
  | { reason: "unknown-variant"; version: number; kind: string }
  /** Damaged or non-canonical bytes, or a selection the profile cannot spell. */
  | {
      reason: "malformed";
      problem:
        | ProvisionSelectionProblem
        | { reason: "not-json" }
        | { reason: "envelope" }
        | { reason: "not-canonical-bytes" };
    };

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

const pathOf = ({
  sentence: _sentence,
  openEnded: _openEnded,
  ...path
}: ProvisionSelectionData): ProvisionPath => path;

/**
 * The one check both directions share: the complete input against the
 * schema, its path against the profile, its sentence against the profile's
 * sentence terms.
 */
const checkSelection = (
  profile: ReadableProfile,
  input: unknown,
): Result<ProvisionSelectionData, ProvisionSelectionProblem> => {
  const parsed = v.safeParse(provisionSelectionSchema, input);
  if (!parsed.success) {
    return Result.err({ reason: "schema" });
  }
  const selection = parsed.output;
  if (
    selection.sentence !== null &&
    !profile.subdivisionTerms.some(({ level }) => level === "sentence")
  ) {
    return Result.err({ reason: "undeclared-sentence" });
  }
  return checkProvisionPathWithProfile(profile, pathOf(selection)).map(
    () => selection,
  );
};

const serialize = (selection: ProvisionSelectionData): string =>
  JSON.stringify({
    version: PROVISION_SELECTION_VERSION,
    kind: SECTION_PATH_KIND,
    selection: Object.fromEntries(
      KEY_ORDER.flatMap((key) =>
        selection[key] === undefined ? [] : [[key, selection[key]]],
      ),
    ),
  });

/**
 * The stored form of a selection the profile can spell, or why it cannot be
 * stored. Refuses exactly what `decodeProvisionSelectionWithProfile` refuses.
 * The input is checked whole, whatever its static type: a key the schema
 * does not name is refused, never dropped.
 */
export const encodeProvisionSelectionWithProfile = (
  profile: ReadableProfile,
  selection: unknown,
): Result<string, ProvisionSelectionEncodeError> =>
  checkSelection(profile, selection)
    .map(serialize)
    .mapError((problem) => ({ reason: "unencodable" as const, problem }));

const envelopeSchema = v.looseObject({
  version: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  kind: v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/u)),
});

const knownEnvelopeSchema = v.strictObject({
  version: v.literal(PROVISION_SELECTION_VERSION),
  kind: v.literal(SECTION_PATH_KIND),
  selection: v.unknown(),
});

const malformed = (
  problem: Extract<
    ProvisionSelectionDecodeError,
    { reason: "malformed" }
  >["problem"],
): Result<never, ProvisionSelectionDecodeError> =>
  Result.err({ reason: "malformed", problem });

/**
 * A stored selection, read for a profile. The envelope is read first: a
 * version or kind this reader does not know is `unknown-variant`; anything
 * else that is not the canonical encoding of a selection the profile can
 * spell is `malformed`.
 */
export const decodeProvisionSelectionWithProfile = (
  profile: ReadableProfile,
  raw: string,
): Result<ProvisionSelectionData, ProvisionSelectionDecodeError> => {
  const json = Result.try((): unknown => JSON.parse(raw));
  if (json.isErr()) {
    return malformed({ reason: "not-json" });
  }
  const envelope = v.safeParse(envelopeSchema, json.value);
  if (!envelope.success) {
    return malformed({ reason: "envelope" });
  }
  const { version, kind } = envelope.output;
  if (version !== PROVISION_SELECTION_VERSION || kind !== SECTION_PATH_KIND) {
    return Result.err({ reason: "unknown-variant", version, kind });
  }
  const known = v.safeParse(knownEnvelopeSchema, json.value);
  if (!known.success) {
    return malformed({ reason: "envelope" });
  }
  const checkedSelection = checkSelection(profile, known.output.selection);
  if (checkedSelection.isErr()) {
    return malformed(checkedSelection.error);
  }
  return serialize(checkedSelection.value) === raw
    ? Result.ok(checkedSelection.value)
    : malformed({ reason: "not-canonical-bytes" });
};

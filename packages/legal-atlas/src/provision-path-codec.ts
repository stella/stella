/**
 * The stored form of a national provision selection over any checked
 * profile. Request paths and writers reach it through
 * `@stll/legal-atlas/provision-path-schema`, which admits only the admitted
 * registry's profiles; tools and tests reach it through
 * `@stll/legal-atlas/provision-citation-resolve-tools`.
 *
 * The encoding is an envelope, `{"version":1,"kind":"section-path",
 * "selection":{...}}`: exactly these three keys, once each, in this order,
 * whatever the version or kind. The envelope is read before its payload: a
 * version or kind this reader does not know is reported as such, not as
 * damage, and its payload is left unread. A further kind of path is a new
 * `kind` with its own payload, added without changing a byte of this one;
 * `version` changes only when an existing kind's payload changes
 * incompatibly.
 *
 * Version 1 `section-path` holds a section or an article, an optional book,
 * capital suffix, superscript and paragraph, and the subsection, letter and
 * point levels, with a sentence. It holds no level below a letter (a
 * Polish tiret) and no multi-letter Hungarian alpont (`ca`): those arrive
 * as a new kind or version with the profiles that read them.
 */
import { Result } from "better-result";
import * as v from "valibot";

import {
  checkEuSelection,
  type EuPathProblem,
  type EuSelectionData,
} from "./eu-provision-path";
import { SENTENCE_NUMBER_SOURCE } from "./provision-citation-grammars";
import type { ReadableProfile } from "./provision-citation-profile";
import {
  checkProvisionPathWithProfile,
  nonCanonicalStoredPart,
  type ProvisionPath,
  type ProvisionPathRefusal,
} from "./provision-citation-resolve-core";
import {
  type ProfileChecked,
  profileChecked,
} from "./provision-profile-checked";

/** The envelope version this reader writes and reads. */
export const PROVISION_SELECTION_VERSION = 1;

/** The one kind of path this version stores: a section or an article and its subdivisions. */
export const SECTION_PATH_KIND = "section-path";

/**
 * A stored value: letters and digits, bounded only against abuse. What a
 * value may be is the profile's readers' to say, through the path check.
 */
const valueSchema = v.pipe(v.string(), v.regex(/^[\p{L}\p{N}]{1,64}$/u));

const PATH_ENTRIES = {
  unit: v.picklist(["section", "article"]),
  section: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  sectionSuffix: v.nullable(valueSchema),
  book: v.exactOptional(valueSchema),
  sectionSuperscript: v.exactOptional(valueSchema),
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
  sentence: v.nullable(valueSchema),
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
  /** A sentence its grammar never stores: not a number it reads, nor an ordinal's. */
  | { reason: "sentence-shape" }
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
        /** Past `MAX_STORED_SELECTION_BYTES`: refused before it is parsed. */
        | { reason: "too-large" }
        /** Not a string at all. */
        | { reason: "not-text" }
        | { reason: "not-json" }
        /** Not exactly `version`, `kind`, `selection`, once each, in order. */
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

const SENTENCE_NUMBER = new RegExp(
  String.raw`^(?:${SENTENCE_NUMBER_SOURCE})$`,
  "u",
);

/**
 * Whether a grammar reading the profile's sentence terms stores this
 * sentence: a number it reads, without leading zeros, or an ordinal's
 * number.
 */
const storesSentence = (profile: ReadableProfile, sentence: string) =>
  (SENTENCE_NUMBER.test(sentence) && !/^0\d/u.test(sentence)) ||
  Object.values(profile.ordinalWords).includes(sentence);

/**
 * The one check both directions share for a profile: the complete input
 * against the schema, its path against the profile, its sentence against
 * the profile's sentence terms.
 */
const checkSelection = (
  profile: ReadableProfile,
  input: unknown,
): Result<
  ProfileChecked<ProvisionSelectionData>,
  ProvisionSelectionProblem
> => {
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
  if (
    selection.sentence !== null &&
    !storesSentence(profile, selection.sentence)
  ) {
    return Result.err({ reason: "sentence-shape" });
  }
  return checkProvisionPathWithProfile(profile, pathOf(selection)).map(() =>
    profileChecked(profile, selection),
  );
};

/** A sentence as any profile's readers store it: its number, no leading zeros. */
const STORED_SENTENCE = /^(?:0|[1-9]\d*)$/u;

/**
 * The check the stored form needs before any profile is known: the
 * complete input against the schema, and every value in the form some
 * profile's readers store it. Whatever `checkSelection` accepts for a
 * profile, this accepts.
 */
const checkStored = (
  input: unknown,
): Result<ProvisionSelectionData, ProvisionSelectionProblem> => {
  const parsed = v.safeParse(provisionSelectionSchema, input);
  if (!parsed.success) {
    return Result.err({ reason: "schema" });
  }
  const selection = parsed.output;
  const part = nonCanonicalStoredPart(pathOf(selection));
  if (part !== null) {
    return Result.err({ reason: "not-canonical", part });
  }
  return selection.sentence === null || STORED_SENTENCE.test(selection.sentence)
    ? Result.ok(selection)
    : Result.err({ reason: "sentence-shape" });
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
    .map((checked) => serialize(checked.value))
    .mapError((problem) => ({ reason: "unencodable" as const, problem }));

/**
 * The stored form of a selection before any profile is known (a path whose
 * act or citing country is not yet read): the same envelope and bytes the
 * profile's encoder writes, checked against the schema, the abuse bounds
 * and the form some profile's readers store values in. Whether a profile
 * can spell it is `checkProvisionSelection`'s question, asked later.
 */
export const encodeProvisionSelectionWire = (
  selection: unknown,
): Result<string, ProvisionSelectionEncodeError> =>
  checkStored(selection)
    .map(serialize)
    .mapError((problem) => ({ reason: "unencodable" as const, problem }));

/**
 * Whether a profile can spell a selection read from its stored form: the
 * same check the profile's encoder and decoder make.
 */
export const checkProvisionSelectionWithProfile = (
  profile: ReadableProfile,
  selection: ProvisionSelectionData,
): Result<ProfileChecked<ProvisionSelectionData>, ProvisionSelectionProblem> =>
  checkSelection(profile, selection);

/**
 * The most UTF-8 bytes a stored selection may have, checked before it is
 * parsed. The largest selection the schema admits stays under three
 * kilobytes (eight values of at most 64 four-byte characters, a safe
 * integer, the keys and the envelope); the margin leaves room for a newer
 * variant's payload, and anything past it is refused unread, whatever its
 * version or kind.
 */
export const MAX_STORED_SELECTION_BYTES = 8192;

/** UTF-8 bytes of the stored text: never fewer than its UTF-16 units. */
const tooLarge = (raw: string): boolean =>
  raw.length > MAX_STORED_SELECTION_BYTES ||
  new TextEncoder().encode(raw).length > MAX_STORED_SELECTION_BYTES;

/** The envelope's keys, the same for every version and kind. */
const ENVELOPE_KEYS = ["version", "kind", "selection"] as const;

/**
 * The keys of a JSON object's own top level, in order, duplicates kept:
 * parsing keeps only the last of a repeated key, which would let a
 * corrupted envelope read as a valid one. `raw` is already valid JSON.
 */
const topLevelKeys = (raw: string): string[] => {
  // What follows a key: optional whitespace, then its colon.
  const keyEnd = /\s*:/uy;
  const keys: string[] = [];
  let depth = 0;
  let index = 0;
  while (index < raw.length) {
    const character = raw.charAt(index);
    if (character === '"') {
      let end = index + 1;
      while (raw.charAt(end) !== '"') {
        end += raw.charAt(end) === "\\" ? 2 : 1;
      }
      keyEnd.lastIndex = end + 1;
      if (depth === 1 && keyEnd.test(raw)) {
        const key: unknown = JSON.parse(raw.slice(index, end + 1));
        keys.push(typeof key === "string" ? key : "");
      }
      index = end + 1;
      continue;
    }
    if (character === "{" || character === "[") {
      depth += 1;
    } else if (character === "}" || character === "]") {
      depth -= 1;
    }
    index += 1;
  }
  return keys;
};

const envelopeSchema = v.strictObject({
  version: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  kind: v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/u)),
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
 * The payload of a stored selection of this version and kind, or why there
 * is none: the size first, then the envelope, read whatever its version or
 * kind; a version or kind this reader does not know is `unknown-variant`,
 * its payload unread.
 */
/** Why stored text holds no payload of the expected kind: the envelope's own outcomes. */
type EnvelopeError =
  | { reason: "unknown-variant"; version: number; kind: string }
  | {
      reason: "malformed";
      problem:
        | { reason: "too-large" }
        | { reason: "not-text" }
        | { reason: "not-json" }
        | { reason: "envelope" };
    };

const envelopeMalformed = (
  problem: Extract<EnvelopeError, { reason: "malformed" }>["problem"],
): Result<never, EnvelopeError> => Result.err({ reason: "malformed", problem });

const readEnvelope = (
  raw: unknown,
  expectedKind: string = SECTION_PATH_KIND,
): Result<unknown, EnvelopeError> => {
  // Stored text is a string; anything else a caller hands over is damage.
  if (typeof raw !== "string") {
    return envelopeMalformed({ reason: "not-text" });
  }
  if (tooLarge(raw)) {
    return envelopeMalformed({ reason: "too-large" });
  }
  const json = Result.try((): unknown => JSON.parse(raw));
  if (json.isErr()) {
    return envelopeMalformed({ reason: "not-json" });
  }
  // The invariant envelope first, whatever the version or kind: an object
  // whose top level is exactly its three keys, once each, in order.
  const envelope = v.safeParse(envelopeSchema, json.value);
  const keys = envelope.success ? topLevelKeys(raw) : [];
  if (
    !envelope.success ||
    keys.length !== ENVELOPE_KEYS.length ||
    keys.some((key, index) => key !== ENVELOPE_KEYS[index])
  ) {
    return envelopeMalformed({ reason: "envelope" });
  }
  const { version, kind, selection } = envelope.output;
  if (version !== PROVISION_SELECTION_VERSION || kind !== expectedKind) {
    // A newer writer's variant: its payload is not this reader's to judge.
    return Result.err({ reason: "unknown-variant", version, kind });
  }
  return Result.ok(selection);
};

/** The payload, checked, where `raw` is exactly its canonical encoding. */
const readPayload = <Read>(
  raw: unknown,
  check: (payload: unknown) => Result<Read, ProvisionSelectionProblem>,
  /** The plain selection a read value holds, to compare its bytes. */
  plainOf: (read: Read) => ProvisionSelectionData,
): Result<Read, ProvisionSelectionDecodeError> => {
  const payload = readEnvelope(raw);
  if (payload.isErr()) {
    return Result.err(payload.error);
  }
  const checkedSelection = check(payload.value);
  if (checkedSelection.isErr()) {
    return malformed(checkedSelection.error);
  }
  return serialize(plainOf(checkedSelection.value)) === raw
    ? Result.ok(checkedSelection.value)
    : malformed({ reason: "not-canonical-bytes" });
};

/**
 * A stored selection, read for a profile. The envelope is read first: a
 * version or kind this reader does not know is `unknown-variant`; anything
 * else that is not the canonical encoding of a selection the profile can
 * spell is `malformed`.
 */
export const decodeProvisionSelectionWithProfile = (
  profile: ReadableProfile,
  raw: unknown,
): Result<
  ProfileChecked<ProvisionSelectionData>,
  ProvisionSelectionDecodeError
> =>
  readPayload(
    raw,
    (payload) => checkSelection(profile, payload),
    (checked) => checked.value,
  );

/**
 * A stored selection, read before any profile is known: the same envelope
 * and outcomes, with the selection checked as `encodeProvisionSelectionWire`
 * checks it. `checkProvisionSelection` asks later whether a profile can
 * spell it.
 */
export const decodeProvisionSelectionWire = (
  raw: unknown,
): Result<ProvisionSelectionData, ProvisionSelectionDecodeError> =>
  readPayload(raw, checkStored, (selection) => selection);

/** The kind an EU path is stored as, in the same envelope and version. */
export const EU_PATH_KIND = "eu-path";

/** Why an EU selection cannot be stored. */
export type EuSelectionEncodeError = {
  reason: "unencodable";
  problem: EuPathProblem;
};

/** Why stored text is no EU selection: as for a national one, with the EU check. */
export type EuSelectionDecodeError =
  | EnvelopeError
  | {
      reason: "malformed";
      problem: EuPathProblem | { reason: "not-canonical-bytes" };
    };

/** The stored form: the envelope, then each key in its one order. */
const serializeEu = (selection: EuSelectionData): string =>
  JSON.stringify({
    version: PROVISION_SELECTION_VERSION,
    kind: EU_PATH_KIND,
    selection: {
      root: selection.root,
      label: selection.label,
      children: selection.children.map(({ level, label }) => ({
        level,
        label,
      })),
      sentence: selection.sentence,
      openEnded: selection.openEnded,
    },
  });

/**
 * The stored form of an EU selection, or why it cannot be stored. Refuses
 * exactly what `decodeEuSelectionWire` refuses, an anonymous annex with
 * its own reason.
 */
export const encodeEuSelectionWire = (
  selection: unknown,
): Result<string, EuSelectionEncodeError> =>
  checkEuSelection(selection)
    .map(serializeEu)
    .mapError((problem) => ({ reason: "unencodable" as const, problem }));

/**
 * A stored EU selection: the envelope first, so a version or kind this
 * reader does not know (a national path among them) is `unknown-variant`;
 * anything else that is not the canonical encoding of a valid EU
 * selection is `malformed`.
 */
export const decodeEuSelectionWire = (
  raw: unknown,
): Result<EuSelectionData, EuSelectionDecodeError> => {
  const payload = readEnvelope(raw, EU_PATH_KIND);
  if (payload.isErr()) {
    return Result.err(payload.error);
  }
  const checked = checkEuSelection(payload.value);
  if (checked.isErr()) {
    return Result.err({ reason: "malformed", problem: checked.error });
  }
  return serializeEu(checked.value) === raw
    ? Result.ok(checked.value)
    : Result.err({
        reason: "malformed",
        problem: { reason: "not-canonical-bytes" },
      });
};

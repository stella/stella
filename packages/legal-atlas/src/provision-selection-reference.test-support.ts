import { panic } from "better-result";
/**
 * A fixed set of stored selections and selections to store, with what the
 * profile's decoder and encoder make of each: valid ones per profile, each
 * single fault, and inputs wrong in two ways. The outcomes are recorded in
 * `__fixtures__/provision-selection-reference.json` from main 759879c7, so
 * the profile's functions keep the results they had before the stored form
 * could be read without a profile: the decoded value or the encoded text,
 * or the whole refusal (an unknown variant's version and kind, a malformed
 * input's problem with its part or level). This module uses only what main
 * already had, so it records there unchanged: in a checkout of 759879c7
 * with this file copied in,
 *
 *   bun packages/legal-atlas/src/provision-selection-reference.test-support.ts <output.json>
 *
 * writes the recording to the path given.
 *
 * Two refusals the profile's functions have are not in the set, because no
 * input reaches them through an admitted profile on main: `undeclared-sentence`
 * needs a profile without sentence terms, and both admitted profiles (Czech,
 * Slovak) declare them; `anchor-round-trip` needs a path every earlier check
 * passes that its anchor does not read back, and for these profiles every
 * such path is plain tokens under distinct kinds, which read back unchanged.
 */
import { writeFileSync } from "node:fs";
import * as v from "valibot";

import {
  ADMITTED_PROVISION_PROFILES,
  type AdmittedProfile,
} from "./provision-citation-profiles";
import {
  decodeProvisionSelection,
  encodeProvisionSelection,
  type ProvisionSelectionData,
} from "./provision-path-schema";

type ReferenceJurisdiction = "CZE" | "SVK";

export type ReferenceCase = {
  name: string;
  jurisdiction: ReferenceJurisdiction;
} & (
  | { operation: "decode"; input: string }
  | { operation: "encode"; input: Record<string, unknown> }
);

export type ReferenceOutcome = {
  class: string;
  /** The decoded selection or the encoded text, where it succeeded. */
  value: unknown;
  /** The whole refusal, where it did not. */
  error: unknown;
};

const PROFILES = {
  CZE: ADMITTED_PROVISION_PROFILES.CZE,
  SVK: ADMITTED_PROVISION_PROFILES.SVK,
} as const satisfies Record<ReferenceJurisdiction, AdmittedProfile>;

const BASE = {
  unit: "section",
  section: 5,
  sectionSuffix: null,
  subsection: null,
  letter: null,
  point: null,
  sentence: null,
  openEnded: false,
};

const FULL = {
  ...BASE,
  subsection: "2",
  letter: "b",
  point: "3",
  sentence: "2",
  openEnded: true,
};

const stored = (
  selection: unknown,
  envelope: { version?: unknown; kind?: unknown } = {},
) =>
  JSON.stringify({ version: 1, kind: "section-path", ...envelope, selection });

const reversed = (selection: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(selection).toReversed());

/** Stored texts every admitted profile is asked to decode. */
const decodeCases = (jurisdiction: ReferenceJurisdiction): ReferenceCase[] =>
  [
    ["a plain section", stored(BASE)],
    ["every level and a sentence", stored(FULL)],
    ["an article", stored({ ...BASE, unit: "article" })],
    ["a suffix", stored({ ...BASE, sectionSuffix: "a" })],
    ["over the size limit", stored({ ...BASE, subsection: "1".repeat(9000) })],
    ["not JSON", "{"],
    ["a bare selection", JSON.stringify(BASE)],
    ["version 0", stored(BASE, { version: 0 })],
    ["a version as text", stored(BASE, { version: "1" })],
    ["a kind out of form", stored(BASE, { kind: "Section Path" })],
    [
      "an extra envelope key",
      JSON.stringify({
        version: 1,
        kind: "section-path",
        selection: BASE,
        x: 1,
      }),
    ],
    [
      "a version twice",
      `{"version":1,"version":2,"kind":"section-path","selection":${JSON.stringify(BASE)}}`,
    ],
    ["a missing payload", JSON.stringify({ version: 1, kind: "section-path" })],
    [
      "envelope keys out of order",
      JSON.stringify({ kind: "section-path", version: 1, selection: BASE }),
    ],
    ["an array", JSON.stringify([1, "section-path", BASE])],
    ["a newer version", stored(BASE, { version: 2 })],
    ["a new kind", stored({ annex: "1" }, { kind: "annex" })],
    ["an unknown level", stored({ ...BASE, annex: "1" })],
    ["a negative section", stored({ ...BASE, section: -1 })],
    [
      "a value past 64 characters",
      stored({ ...BASE, subsection: "1".repeat(65) }),
    ],
    ["a subsection with a leading zero", stored({ ...BASE, subsection: "01" })],
    ["a capital letter", stored({ ...BASE, letter: "G" })],
    ["a book", stored({ ...BASE, book: "6" })],
    ["a superscript", stored({ ...BASE, sectionSuperscript: "1" })],
    ["a paragraph", stored({ ...BASE, paragraph: "1" })],
    ["a capital suffix", stored({ ...BASE, sectionSuffix: "A" })],
    ["a numbered letter", stored({ ...BASE, letter: "26" })],
    ["a three-digit sentence", stored({ ...BASE, sentence: "123" })],
    ["keys out of order", stored(reversed(BASE))],
    [
      "over the limit and a book",
      stored({ ...BASE, book: "6", subsection: "1".repeat(9000) }),
    ],
    [
      "a newer version and an unknown level",
      stored({ ...BASE, annex: "1" }, { version: 2 }),
    ],
    [
      "an extra envelope key and a book",
      JSON.stringify({
        version: 1,
        kind: "section-path",
        selection: { ...BASE, book: "6" },
        x: 1,
      }),
    ],
    ["keys out of order and a book", stored(reversed({ ...BASE, book: "6" }))],
    ["a padded book", stored({ ...BASE, book: "06" })],
    ["a padded sentence", stored({ ...BASE, sentence: "05" })],
  ].map(([name, input]) => ({
    name: `${jurisdiction} decode: ${name ?? ""}`,
    jurisdiction,
    operation: "decode" as const,
    input: input ?? "",
  }));

/** Selections every admitted profile is asked to encode. */
const encodeCases = (jurisdiction: ReferenceJurisdiction): ReferenceCase[] =>
  (
    [
      ["a plain section", BASE],
      ["every level and a sentence", FULL],
      ["an unknown level", { ...BASE, annex: "1" }],
      ["a book", { ...BASE, book: "6" }],
      ["a subsection with a leading zero", { ...BASE, subsection: "01" }],
      ["a numbered letter", { ...BASE, letter: "26" }],
      ["a padded book", { ...BASE, book: "06" }],
      ["a padded sentence", { ...BASE, sentence: "05" }],
      ["an unknown level and a book", { ...BASE, annex: "1", book: "6" }],
    ] as const
  ).map(([name, input]) => ({
    name: `${jurisdiction} encode: ${name}`,
    jurisdiction,
    operation: "encode" as const,
    input,
  }));

export const REFERENCE_CASES: readonly ReferenceCase[] = [
  ...decodeCases("CZE"),
  ...encodeCases("CZE"),
  ...decodeCases("SVK").filter((_, index) => index % 3 === 0),
  ...encodeCases("SVK").filter((_, index) => index % 2 === 0),
];

/** A decoded value as plain data, whatever object holds it. */
const plain = (value: unknown): unknown =>
  typeof value === "object" && value !== null && "value" in value
    ? value.value
    : value;

/** Any input, typed as the selection the encoder takes: it is checked there. */
const asSelection = v.custom<ProvisionSelectionData>(() => true);

/** What the profile's decoder or encoder makes of one case, as plain data. */
const referenceOutcome = (referenceCase: ReferenceCase): ReferenceOutcome => {
  const profile = PROFILES[referenceCase.jurisdiction];
  if (referenceCase.operation === "decode") {
    const decoded = decodeProvisionSelection(profile, referenceCase.input);
    return decoded.isOk()
      ? { class: "ok", value: plain(decoded.value), error: null }
      : { class: decoded.error.reason, value: null, error: decoded.error };
  }
  const encoded = encodeProvisionSelection(
    profile,
    // The encoder checks its input whole at run time; the reference hands it
    // malformed selections on purpose, typed as the selection it takes.
    v.parse(asSelection, referenceCase.input),
  );
  return encoded.isOk()
    ? { class: "ok", value: encoded.value, error: null }
    : { class: encoded.error.reason, value: null, error: encoded.error };
};

/** Every case with its outcome, as the fixture records them. */
export const referenceRecordings = () =>
  REFERENCE_CASES.map((referenceCase) => ({
    name: referenceCase.name,
    ...referenceOutcome(referenceCase),
  }));

// Run directly with an output path, this records the set there.
if (import.meta.main) {
  const output = process.argv[2];
  if (output === undefined || output === "") {
    panic(
      "Usage: bun provision-selection-reference.test-support.ts <output.json>",
    );
  }
  writeFileSync(output, `${JSON.stringify(referenceRecordings(), null, 2)}\n`);
}

import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  provisionDesignatorSchema,
  type ProvisionReference,
  provisionReferenceSchema,
} from "@stll/legal-ast/provision-reference";

const designatorSchema = v.pipe(provisionDesignatorSchema, v.maxLength(64));
const partSchema = v.strictObject({
  unit: v.picklist([
    "paragraph",
    "subparagraph",
    "point",
    "subpoint",
    "indent",
    "sentence",
    "part",
    "title",
    "chapter",
    "section",
    "article",
    "appendix",
  ]),
  designator: designatorSchema,
});

/** An ordered printed path; a point and a subparagraph are different levels. */
export const instrumentProvisionReferenceSchema = v.pipe(
  v.strictObject({
    unit: v.picklist(["article", "recital", "annex"]),
    designator: designatorSchema,
    parts: v.pipe(v.array(partSchema), v.maxLength(32)),
  }),
  v.check(
    (path) =>
      path.unit === "annex" ||
      path.parts.every(
        ({ unit }) =>
          unit === "paragraph" ||
          unit === "subparagraph" ||
          unit === "point" ||
          unit === "subpoint" ||
          unit === "indent" ||
          unit === "sentence",
      ),
  ),
);
export type InstrumentProvisionReference = v.InferOutput<
  typeof instrumentProvisionReferenceSchema
>;
export type InstrumentProvisionPart = v.InferOutput<typeof partSchema>;

const primaryWorkSchema = v.picklist([
  "teu",
  "tfeu",
  "charter",
  "tec",
  "eec",
  "euratom",
  "ecsc",
]);

export const euInstrumentIdentitySchema = v.pipe(
  v.variant("kind", [
    v.strictObject({
      namespace: v.literal("eu"),
      kind: v.picklist(["directive", "regulation"]),
      celex: v.pipe(v.string(), v.regex(/^3\d{4}[LR]\d{4}$/u)),
      eli: v.string(),
      year: v.pipe(
        v.number(),
        v.safeInteger(),
        v.minValue(1950),
        v.maxValue(9999),
      ),
      number: v.pipe(
        v.number(),
        v.safeInteger(),
        v.minValue(1),
        v.maxValue(9999),
      ),
    }),
    v.strictObject({
      namespace: v.literal("eu"),
      kind: v.literal("primary"),
      work: primaryWorkSchema,
      /** A printed edition, never inferred from the decision date. */
      edition: v.nullable(v.pipe(v.string(), v.regex(/^\d{4}$/u))),
    }),
  ]),
  v.check(
    (identity) =>
      identity.kind === "primary" ||
      (identity.celex ===
        `3${String(identity.year)}${identity.kind === "directive" ? "L" : "R"}${String(identity.number).padStart(4, "0")}` &&
        identity.eli ===
          `http://data.europa.eu/eli/${identity.kind === "directive" ? "dir" : "reg"}/${String(identity.year)}/${String(identity.number)}/oj`),
  ),
);
export type EuInstrumentIdentity = v.InferOutput<
  typeof euInstrumentIdentitySchema
>;

/** Verified publisher editions, separate from an uneditioned primary work. */
const PRIMARY_EDITIONS = [
  { work: "teu", edition: "2016", celex: "12016M/TXT" },
  { work: "tfeu", edition: "2016", celex: "12016E/TXT" },
  { work: "charter", edition: "2016", celex: "12016P/TXT" },
  { work: "tec", edition: "2006", celex: "12006E/TXT" },
  { work: "eec", edition: "1957", celex: "11957E/TXT" },
  { work: "euratom", edition: "2016", celex: "12016A/TXT" },
  { work: "ecsc", edition: "1951", celex: "11951K/TXT" },
] as const;
export const primaryInstrumentEditionCelex = (
  identity: Extract<EuInstrumentIdentity, { kind: "primary" }>,
): string | null =>
  PRIMARY_EDITIONS.find(
    ({ work, edition }) =>
      work === identity.work && edition === identity.edition,
  )?.celex ?? null;

/** Treaty Office registry keys; protocol numbers are not treaty-series numbers.
 * https://www.coe.int/en/web/human-rights-intergovernmental-cooperation/human-rights-development-cddh/conventions
 */
export const ECHR_PROTOCOL_WORKS = {
  "1": "ets-009",
  "2": "ets-044",
  "3": "ets-045",
  "4": "ets-046",
  "5": "ets-055",
  "6": "ets-114",
  "7": "ets-117",
  "8": "ets-118",
  "9": "ets-140",
  "10": "ets-146",
  "11": "ets-155",
  "12": "ets-177",
  "13": "ets-187",
  "14": "cets-194",
  "14bis": "cets-204",
  "15": "cets-213",
  "16": "cets-214",
} as const;

/** Council of Europe work keys do not share the EU article namespace. */
export const internationalInstrumentIdentitySchema = v.strictObject({
  namespace: v.literal("international"),
  authority: v.literal("coe"),
  work: v.picklist(["ets-005", ...Object.values(ECHR_PROTOCOL_WORKS)]),
});
export type InternationalInstrumentIdentity = v.InferOutput<
  typeof internationalInstrumentIdentitySchema
>;
export const euOrInternationalInstrumentIdentitySchema = v.union([
  euInstrumentIdentitySchema,
  internationalInstrumentIdentitySchema,
]);
export type EuOrInternationalInstrumentIdentity = v.InferOutput<
  typeof euOrInternationalInstrumentIdentitySchema
>;

export const instrumentReferenceFromLegacy = (
  reference: ProvisionReference,
): InstrumentProvisionReference | null => {
  if (
    reference.unit !== "article" ||
    reference.openEnded ||
    reference.section < 1 ||
    !Number.isSafeInteger(reference.section) ||
    !v.safeParse(provisionReferenceSchema, reference).success
  ) {
    return null;
  }
  const parts: InstrumentProvisionPart[] = [];
  if (reference.subsection !== null) {
    parts.push({ unit: "paragraph", designator: reference.subsection });
  }
  if (reference.letter !== null) {
    parts.push({ unit: "point", designator: reference.letter });
  }
  if (reference.point !== null) {
    parts.push({ unit: "point", designator: reference.point });
  }
  if (reference.sentence !== null) {
    parts.push({ unit: "sentence", designator: reference.sentence });
  }
  const result = v.safeParse(instrumentProvisionReferenceSchema, {
    unit: "article",
    designator: `${String(reference.section)}${reference.sectionSuffix ?? ""}`,
    parts,
  });
  return result.success ? result.output : null;
};

/** Refuse every path the flat adapter cannot represent in full and in order. */
export const instrumentReferenceToLegacy = (
  path: InstrumentProvisionReference,
): ProvisionReference | null => {
  if (
    path.unit !== "article" ||
    !v.safeParse(instrumentProvisionReferenceSchema, path).success
  ) {
    return null;
  }
  const match = /^(?<number>[1-9]\d{0,4})(?<suffix>[a-z])?$/u.exec(
    path.designator,
  );
  const number = match?.groups?.["number"];
  if (number === undefined) {
    return null;
  }
  const parsed = parseIntegerToken(number);
  if (parsed.isErr()) {
    return null;
  }
  const reference: ProvisionReference = {
    unit: "article",
    section: parsed.value,
    sectionSuffix: match?.groups?.["suffix"] ?? null,
    subsection: null,
    letter: null,
    point: null,
    sentence: null,
    openEnded: false,
  };
  const expected: InstrumentProvisionPart[] = [];
  for (const part of path.parts) {
    if (
      part.unit === "paragraph" &&
      reference.subsection === null &&
      expected.length === 0
    ) {
      reference.subsection = part.designator;
    } else if (
      part.unit === "point" &&
      /^[a-z]$/u.test(part.designator) &&
      reference.letter === null &&
      reference.point === null &&
      reference.sentence === null
    ) {
      reference.letter = part.designator;
    } else if (
      part.unit === "point" &&
      /^[1-9]\d{0,3}$/u.test(part.designator) &&
      reference.point === null &&
      reference.sentence === null
    ) {
      reference.point = part.designator;
    } else if (part.unit === "sentence" && reference.sentence === null) {
      reference.sentence = part.designator;
    } else {
      return null;
    }
    expected.push(part);
  }
  return reference;
};

const ROOT_LABELS = {
  article: "Article",
  recital: "Recital",
  annex: "Annex",
} as const;
export const formatInstrumentProvisionReference = (
  path: InstrumentProvisionReference,
): string =>
  [
    `${ROOT_LABELS[path.unit]} ${path.designator}`,
    ...path.parts.map(({ unit, designator }) => `${unit} ${designator}`),
  ].join(", ");

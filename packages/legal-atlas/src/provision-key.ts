import { Result } from "better-result";
import * as v from "valibot";

import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import type {
  ProvisionKey,
  ProvisionRef,
} from "@stll/api-contract/provision-key";
import { provisionReferenceSchema } from "@stll/legal-ast/provision-reference";
import type { ProvisionReference } from "@stll/legal-ast/provision-reference";

import { PROVISION_CITATION_GRAMMARS } from "./provision-citation-grammars";
import { keyPartSchema } from "./provision-key-part";

const supportedGrammars = Object.values(PROVISION_CITATION_GRAMMARS).filter(
  (grammar) => grammar.status === "supported",
);
const supportedJurisdictions = supportedGrammars.map(
  (grammar) => grammar.jurisdiction,
);
export type SupportedProvisionJurisdiction =
  (typeof supportedJurisdictions)[number];
const entries = {
  type: v.literal("section"),
  jurisdiction: v.picklist(supportedJurisdictions),
  workIdentifier: keyPartSchema,
  anchor: keyPartSchema,
};
// Private brand pipes: exported operations validate semantic identity before minting.
const keySchema = v.pipe(
  v.object(entries),
  v.brand("ProvisionKey"),
  v.readonly(),
) satisfies v.GenericSchema<
  unknown,
  ProvisionKey<SupportedProvisionJurisdiction>
>;
const refSchema = v.pipe(
  v.object({
    ...entries,
    workEli: v.nullable(keyPartSchema),
    reference: v.pipe(provisionReferenceSchema, v.readonly()),
  }),
  v.brand("ProvisionKey"),
  v.brand("ProvisionRef"),
  v.readonly(),
) satisfies v.GenericSchema<
  unknown,
  ProvisionRef<SupportedProvisionJurisdiction>
>;
const wholeEntries = {
  type: v.literal("whole-work"),
  jurisdiction: v.literal("USA"),
  workIdentifier: keyPartSchema,
};
const wholeKeySchema = v.pipe(
  v.object(wholeEntries),
  v.brand("ProvisionKey"),
  v.readonly(),
);
const wholeRefSchema = v.pipe(
  v.object({ ...wholeEntries, workEli: keyPartSchema }),
  v.brand("ProvisionKey"),
  v.brand("ProvisionRef"),
  v.readonly(),
);

export const appendixRefOf = (workIdentifier: string) => {
  const work = PROVISION_CITATION_GRAMMARS.USA.gazette.parse(workIdentifier);
  if (work === null || !("type" in work) || work.type !== "whole-work") {
    return null;
  }
  const ref = v.safeParse(wholeRefSchema, {
    type: work.type,
    jurisdiction: "USA",
    workIdentifier: work.identifier,
    workEli: work.eli,
  });
  return ref.success ? ref.output : null;
};

const keyTuple = v.union([
  v.strictTuple([v.literal("USA"), keyPartSchema]),
  v.strictTuple([v.picklist(supportedJurisdictions), v.string(), v.string()]),
]);

/** Decode the canonical frame and revalidate its identifier with the owning grammar. */
export const parseProvisionKey = (raw: string) => {
  const value = Result.try(() => {
    const decoded: unknown = JSON.parse(raw);
    return decoded;
  }).unwrapOr(null);
  if (JSON.stringify(value) !== raw) {
    return null;
  }
  const tuple = v.safeParse(keyTuple, value);
  if (!tuple.success) {
    return null;
  }
  const [jurisdiction, workIdentifier, anchor] = tuple.output;
  if (anchor === undefined) {
    const ref = appendixRefOf(workIdentifier);
    return ref === null ? null : v.parse(wholeKeySchema, ref);
  }
  const key = v.safeParse(keySchema, {
    type: "section",
    jurisdiction,
    workIdentifier,
    anchor,
  });
  if (!key.success) {
    return null;
  }
  const grammar = PROVISION_CITATION_GRAMMARS[jurisdiction];
  const work = grammar.gazette.parse(key.output.workIdentifier);
  if (work?.identifier !== key.output.workIdentifier || "type" in work) {
    return null;
  }
  const reference = grammar.parseAnchor(key.output.anchor);
  if (
    reference === null ||
    !v.safeParse(provisionReferenceSchema, reference).success ||
    grammar.anchor(reference) !== key.output.anchor
  ) {
    return null;
  }
  return key.output;
};

type ProvisionRefOfOptions = {
  jurisdiction: CaseLawJurisdiction;
  workIdentifier: string;
  reference: ProvisionReference;
};

export type SectionProvisionRef = Extract<
  ProvisionRef<SupportedProvisionJurisdiction>,
  { type: "section" }
>;

type ProvisionRefOfResult =
  | {
      status: "resolved";
      provision: SectionProvisionRef;
    }
  | { status: "unsupported" }
  | { status: "invalid_work_identifier" }
  | { status: "invalid_reference" };

/** The minting boundary: normalize work and reference, then derive and brand their identity. */
export const provisionRefOf = ({
  jurisdiction,
  workIdentifier,
  reference,
}: ProvisionRefOfOptions): ProvisionRefOfResult => {
  const grammar = PROVISION_CITATION_GRAMMARS[jurisdiction];
  if (grammar.status === "unsupported") {
    return { status: "unsupported" };
  }
  const work = grammar.gazette.parse(workIdentifier);
  if (work === null || "type" in work) {
    return { status: "invalid_work_identifier" };
  }
  const normalized = grammar.normalizeReference(reference);
  if (normalized === null) {
    return { status: "invalid_reference" };
  }
  const validated = v.safeParse(provisionReferenceSchema, normalized);
  if (!validated.success) {
    return { status: "invalid_reference" };
  }
  const provision = v.safeParse(refSchema, {
    type: "section",
    jurisdiction: grammar.jurisdiction,
    workIdentifier: work.identifier,
    workEli: work.eli,
    reference: validated.output,
    anchor: grammar.anchor(validated.output),
  });
  if (!provision.success) {
    return { status: "invalid_reference" };
  }
  return { status: "resolved", provision: provision.output };
};

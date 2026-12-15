import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import { docketFamilyKeyOf } from "@stll/api-contract/decision-docket-reference";
import { DECISION_PRIMARY_REFERENCE_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";

import { decisionCitationKeyOf } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { primaryReferenceIsDocket } from "@/api/lib/legal-search/decision-primary-reference";

/**
 * The columns a decision's primary reference is stored under, every one of
 * them derived from the reference itself: the reference and its kind, its
 * citation key, and the case file its docket belongs to.
 *
 * The one place a row's reference is turned into columns. A write that sets
 * the reference without its derived keys leaves them describing the
 * reference it replaced, so the lookup reads the row under a docket it no
 * longer has; built together here, a writer cannot set one without the
 * others (`decision-docket-columns.test.ts` holds every writer to it).
 */
export type DecisionDocketColumns = {
  readonly caseNumber: string;
  readonly caseNumberType: DecisionPrimaryReferenceType;
  readonly citationKey: string | null;
  readonly docketFamilyKey: string | null;
};

export const decisionDocketColumns = ({
  caseNumber,
  caseNumberType,
  country,
}: {
  caseNumber: string;
  caseNumberType: DecisionPrimaryReferenceType;
  country: string;
}): DecisionDocketColumns => ({
  caseNumber,
  caseNumberType,
  citationKey: decisionCitationKeyOf({ caseNumber, caseNumberType, country }),
  // Only a docket has a case file; a reporter or neutral citation names its
  // decision outright.
  docketFamilyKey: primaryReferenceIsDocket(caseNumberType)
    ? docketFamilyKeyOf(caseNumber, country)
    : null,
});

/**
 * The docket columns of a statement that writes many rows from a relation
 * whose rows hold `decisionDocketColumns`: each read from its own there.
 */
export const incomingDocketColumns = (
  column: (key: keyof DecisionDocketColumns) => SQL,
): Record<keyof DecisionDocketColumns, SQL> => ({
  caseNumber: column("caseNumber"),
  caseNumberType: column("caseNumberType"),
  citationKey: column("citationKey"),
  docketFamilyKey: column("docketFamilyKey"),
});

/** The docket columns as a schema, for rows that cross a file. */
export const decisionDocketColumnsSchema = {
  caseNumber: v.string(),
  caseNumberType: v.picklist(DECISION_PRIMARY_REFERENCE_TYPES),
  citationKey: v.nullable(v.string()),
  docketFamilyKey: v.nullable(v.string()),
} satisfies Record<keyof DecisionDocketColumns, v.GenericSchema>;

/**
 * Whether a row read back holds the docket columns this builder derives from
 * its reference, so a row from a file cannot carry keys of another reference.
 */
export const holdsDerivedDocketColumns = (
  row: DecisionDocketColumns & { readonly country: string },
): boolean => {
  const derived = decisionDocketColumns(row);
  return (
    derived.citationKey === row.citationKey &&
    derived.docketFamilyKey === row.docketFamilyKey
  );
};

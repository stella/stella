import { amendmentsNotTracked } from "@/__fixtures__/statute-amendments";
import { fixtureWordingCheck } from "@/__fixtures__/wording-check";
import type {
  CitedWorkAtDate,
  ResolvedCitedStatute,
  ResolvedCitedWork,
} from "@/features/case-law/queries/provisions";
import type { statuteVersionsOptions } from "@/features/statutes/queries/statutes";

type CitedStatuteFixture = Omit<
  ResolvedCitedStatute,
  | "claimCutoff"
  | "expressionKind"
  | "status"
  | "windowDisposition"
  | "windowDispositionBasis"
  | "wordingCheck"
> & {
  /** The date the read tested; null for a row of the version list. */
  asOf: string | null;
};

/** An effective consolidation, labelled by its own window as the API does. */
export const citedStatute = ({ asOf, ...statute }: CitedStatuteFixture) => {
  const version = {
    ...statute,
    claimCutoff: null,
    status: "current",
    statusDay: "2026-12-01",
    expressionKind: "consolidation",
    windowDisposition: "effective",
    windowDispositionBasis: null,
  } as const;
  return {
    ...version,
    wordingCheck: fixtureWordingCheck(version, asOf),
  } satisfies ResolvedCitedStatute;
};

/** The resolve endpoint's answer for a cited work it holds on that date. */
export const resolvedCitedWork = (
  work: CitedWorkAtDate,
  statute: Omit<CitedStatuteFixture, "asOf" | "country" | "eli">,
): ResolvedCitedWork => ({
  ...work,
  basis: {
    read: "wordings",
    scope: work.eli,
    asOf: work.asOf,
    completeness: "unchecked",
  },
  statute: citedStatute({ ...statute, ...work }),
  unresolvedReason: null,
});

type ListedStatuteVersion = Awaited<
  ReturnType<NonNullable<ReturnType<typeof statuteVersionsOptions>["queryFn"]>>
>[number];

/** A consolidation as the version list of its act returns it. */
export const listedStatuteVersion = (
  statute: Omit<CitedStatuteFixture, "asOf">,
) =>
  ({
    ...citedStatute({ ...statute, asOf: null }),
    amendedBy: amendmentsNotTracked(),
    changes: null,
    documentType: "act",
    documentUrl: null,
    effectiveDate: statute.versionValidFrom,
    isDefault: true,
    sourceUrl: null,
  }) satisfies ListedStatuteVersion;

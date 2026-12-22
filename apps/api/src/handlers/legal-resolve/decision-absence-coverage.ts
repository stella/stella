import { panic, Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type { DecisionDocketGrammar } from "@stll/api-contract/decision-docket-grammar";
import type { DecisionIdentifierIntent } from "@stll/api-contract/decision-query-intent";
import type {
  DecisionAbsenceCoverage,
  DecisionAbsenceSourceVerdict,
  LegalResolveResponse,
} from "@stll/api-contract/legal-resolve";
import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  type AdapterKey,
} from "@stll/case-law-ingestion-core/ingestion-constants";

import { PUBLICATION_COVERAGE_BASIS } from "@/api/lib/case-law/publication-coverage-contract";

/**
 * A source's reconciled-listing state, as the coverage snapshot reports it
 * (`knownGaps`): each reconciled year complete or with known misses.
 */
type AbsenceKnownGaps =
  | {
      type: "reconciled";
      basis?: typeof PUBLICATION_COVERAGE_BASIS | undefined;
      years: readonly (
        | { year: number; type: "complete" }
        | { year: number; type: "gaps" | "unlisted"; missing: number }
        | { year: number; type: "not_yet_surveyed" }
        | { year: number; type: "rechecks_incomplete" }
      )[];
    }
  | { type: "not_reconciled"; reason: string };

/** What the verdict reads from one source of the coverage snapshot. */
export type AbsenceCoverageSource = {
  adapterKey: string;
  name: string;
  decisionYearFrom: number | null;
  decisionYearTo: number | null;
  knownGaps: AbsenceKnownGaps;
  courts: readonly { court: string | null }[];
};

/** What the verdict reads from the coverage snapshot. */
export type AbsenceCoverageSnapshot = {
  generatedAt: string;
  countries: readonly {
    country: string;
    sources: readonly AbsenceCoverageSource[];
  }[];
};

type YearRange = { from: number; to: number };

/**
 * The docket registers only the court a source publishes keeps, by source.
 * A docket naming no court is narrowed to the source keeping its register;
 * an empty list (a source with no register of its own, or several courts)
 * leaves every source of the country a candidate, which is less precise and
 * never wrong. `decision-absence-coverage.test.ts` holds each listed source's
 * conformance fixture to its own registers.
 */
export const EXCLUSIVE_DOCKET_REGISTERS = {
  [ADAPTER_KEYS.CZ_REGIONAL]: [],
  [ADAPTER_KEYS.CZ_NS]: ["Cdo", "Cdon", "Odo", "Odon", "Tdo", "ICdo", "NSČR"],
  [ADAPTER_KEYS.CZ_NSS]: [
    "As",
    "Afs",
    "Ads",
    "Azs",
    "Ars",
    "Aps",
    "Ans",
    "Ao",
    "Komp",
    "Konf",
  ],
  [ADAPTER_KEYS.CZ_US]: ["ÚS"],
  [ADAPTER_KEYS.CZ_UOHS]: [],
  [ADAPTER_KEYS.SK_COURTS]: [],
  [ADAPTER_KEYS.SK_US]: [],
  [ADAPTER_KEYS.PL_COURTS]: [],
  [ADAPTER_KEYS.PL_SN]: [],
  [ADAPTER_KEYS.PL_KIO]: [],
  [ADAPTER_KEYS.ES_TC_BOE]: [],
  [ADAPTER_KEYS.PL_TK]: [],
  [ADAPTER_KEYS.PL_NSA]: [],
  [ADAPTER_KEYS.PL_NCOURT]: [],
  [ADAPTER_KEYS.PL_KIS]: [],
  [ADAPTER_KEYS.PL_UODO]: [],
  [ADAPTER_KEYS.PL_UOKIK]: [],
  [ADAPTER_KEYS.AT_COURTS]: [],
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: [],
  [ADAPTER_KEYS.AT_VFGH]: [],
  [ADAPTER_KEYS.AT_VWGH]: [],
  [ADAPTER_KEYS.AT_BVWG]: [],
  [ADAPTER_KEYS.AT_LVWG]: [],
  [ADAPTER_KEYS.AT_ASYLGH]: [],
  [ADAPTER_KEYS.AT_UBAS]: [],
  [ADAPTER_KEYS.AT_UVS]: [],
  [ADAPTER_KEYS.AT_VERG]: [],
  [ADAPTER_KEYS.AT_UMSE]: [],
  [ADAPTER_KEYS.AT_BKS]: [],
  [ADAPTER_KEYS.AT_FINDOK]: [],
  [ADAPTER_KEYS.EU_ECJ]: [],
  [ADAPTER_KEYS.COE_ECHR]: [],
  [ADAPTER_KEYS.HU_BHGY]: [],
  [ADAPTER_KEYS.UK_FCL]: [],
  [ADAPTER_KEYS.BR_TJDFT]: [],
  // The collection prints every register of the courts it selects from.
  [ADAPTER_KEYS.CZ_NS_SBIRKA]: [],
  // The high courts' registers are the courts' database's too.
  [ADAPTER_KEYS.CZ_ISIR]: [],
  [ADAPTER_KEYS.BR_TST]: [],
} as const satisfies Record<AdapterKey, readonly string[]>;

const NUMBER_AND_YEAR_RE = /^\d+\/\d+/u;
const LETTERS_RE = /^\p{L}+$/u;

/**
 * The register mark of a docket as a grammar formats it: the word of letters
 * just before its number and year (`Cdo` in `29 Cdo 4084/2009`, `ÚS` in
 * `I. ÚS 12/20`).
 */
export const docketRegisterOf = (docket: string): string | undefined => {
  const words = docket.split(" ");
  const numbered = words.findIndex((word) => NUMBER_AND_YEAR_RE.test(word));
  const register = numbered > 0 ? words[numbered - 1] : undefined;
  return register !== undefined && LETTERS_RE.test(register)
    ? register
    : undefined;
};

const foldRegister = (register: string) => register.toLocaleLowerCase("cs");

/** The source of `country` keeping `register` alone, if one does. */
const sourceOfRegister = (
  country: string,
  register: string,
): string | undefined =>
  Object.values(ADAPTER_MANIFESTS).find(
    ({ key, country: sourceCountry }) =>
      sourceCountry === country &&
      EXCLUSIVE_DOCKET_REGISTERS[key].some(
        (mark) => foldRegister(mark) === foldRegister(register),
      ),
  )?.key;

const ECLI_YEAR_RE = /^ECLI:[A-Z]{2}:[A-Z0-9]{1,12}:(?<year>\d{4}):/iu;
const TRAILING_YEAR_RE = /\/(?<year>(?:19|20)\d{2})(?:\D|$)/u;

/**
 * The first year the named decision can carry in a listing: the docket's
 * filing year, the ECLI's year, or a year a stored reference prints. Null
 * when the identifier states none.
 */
const earliestYearOf = (
  intent: DecisionIdentifierIntent,
  grammar: DecisionDocketGrammar | null,
): number | null => {
  const yearOf = (match: RegExpExecArray | null) => {
    const year = parseIntegerToken(match?.groups?.["year"], {
      sign: "unsigned",
    });
    return Result.isOk(year) ? year.value : null;
  };
  switch (intent.kind) {
    case "docket": {
      const filing = grammar?.filingYear(intent.family);
      return filing?.type === "known" ? filing.year : null;
    }
    case "ecli":
      return yearOf(ECLI_YEAR_RE.exec(intent.value));
    case "neutral":
    case "reporter":
    case "reference":
      return yearOf(TRAILING_YEAR_RE.exec(intent.value));
    default: {
      intent satisfies never;
      return panic(`Unhandled decision identifier: ${String(intent)}`);
    }
  }
};

/** Ascending consecutive years folded into ranges. */
const rangesOf = (years: readonly number[]): YearRange[] => {
  const ranges: YearRange[] = [];
  for (const year of years) {
    const last = ranges.at(-1);
    if (last !== undefined && last.to + 1 === year) {
      last.to = year;
    } else {
      ranges.push({ from: year, to: year });
    }
  }
  return ranges;
};

/**
 * One source's verdict over `years`. Every year is read from the reconciled
 * ledger: complete, with known misses, or absent from it (not reconciled).
 */
export const sourceAbsenceVerdict = (
  source: AbsenceCoverageSource,
  years: YearRange,
): DecisionAbsenceSourceVerdict => {
  const identity = { source: source.adapterKey, sourceName: source.name };
  const gaps = source.knownGaps;
  if (gaps.type === "not_reconciled") {
    return { verdict: "not_reconciled", ...identity, reason: gaps.reason };
  }
  if (
    gaps.basis === PUBLICATION_COVERAGE_BASIS ||
    source.adapterKey === ADAPTER_KEYS.CZ_US
  ) {
    return {
      verdict: "not_reconciled",
      ...identity,
      reason:
        "Publication-year coverage cannot establish absence by decision year.",
    };
  }
  const byYear = new Map(gaps.years.map((entry) => [entry.year, entry]));
  const gapYears: { year: number; missing: number }[] = [];
  const unreconciled: number[] = [];
  for (let year = years.from; year <= years.to; year += 1) {
    const entry = byYear.get(year);
    if (
      entry === undefined ||
      entry.type === "not_yet_surveyed" ||
      entry.type === "rechecks_incomplete"
    ) {
      unreconciled.push(year);
    } else if (entry.type !== "complete") {
      gapYears.push({ year, missing: entry.missing });
    }
  }
  return gapYears.length === 0 && unreconciled.length === 0
    ? { verdict: "listing_reconciled", ...identity, years }
    : {
        verdict: "incomplete",
        ...identity,
        years,
        gapYears,
        unreconciledYears: rangesOf(unreconciled),
      };
};

type DecisionAbsenceInput = {
  snapshot: AbsenceCoverageSnapshot;
  country: string;
  intent: DecisionIdentifierIntent;
  grammar: DecisionDocketGrammar | null;
  /** Courts the citation names, as the court directory reads them. */
  namedCourts: readonly string[];
};

/**
 * The sources that could hold the decision: those publishing a court the
 * citation names, else the one source keeping the docket's register, else
 * every source of the country.
 */
const candidateSources = ({
  sources,
  country,
  intent,
  namedCourts,
}: {
  sources: readonly AbsenceCoverageSource[];
  country: string;
  intent: DecisionIdentifierIntent;
  namedCourts: readonly string[];
}): readonly AbsenceCoverageSource[] => {
  if (namedCourts.length > 0) {
    const publishing = sources.filter((source) =>
      source.courts.some(
        ({ court }) => court !== null && namedCourts.includes(court),
      ),
    );
    if (publishing.length > 0) {
      return publishing;
    }
  }
  const register =
    intent.kind === "docket" ? docketRegisterOf(intent.family) : undefined;
  const owner =
    register === undefined ? undefined : sourceOfRegister(country, register);
  const owned = sources.filter((source) => source.adapterKey === owner);
  return owned.length > 0 ? owned : sources;
};

/**
 * The first year a source's publisher can hold, where its manifest declares
 * its coverage in decision dates. It bounds the years read for a source that
 * holds nothing yet: such a source states no held range, and the identifier
 * may state no year either (a two-digit docket year the grammar does not
 * read), so without it the range would shrink to the current year and name
 * none of the publisher's own.
 */
const declaredDecisionYearFrom = (adapterKey: string): number | null => {
  const manifest = Object.values(ADAPTER_MANIFESTS).find(
    ({ key }) => key === adapterKey,
  );
  if (manifest?.dateRange.type !== "decision-date") {
    return null;
  }
  const year = parseIntegerToken(manifest.dateRange.fromInclusive.slice(0, 4), {
    sign: "unsigned",
  });
  return Result.isOk(year) ? year.value : null;
};

export const decisionAbsenceCoverage = ({
  snapshot,
  country,
  intent,
  grammar,
  namedCourts,
}: DecisionAbsenceInput): Extract<
  DecisionAbsenceCoverage,
  { status: "read" }
> => {
  const sources =
    snapshot.countries.find((entry) => entry.country === country)?.sources ??
    [];
  const earliest = earliestYearOf(intent, grammar);
  // The ledger can say nothing past the moment the snapshot was taken, so
  // the snapshot's year closes every range.
  const snapshotYear = parseIntegerToken(snapshot.generatedAt.slice(0, 4), {
    sign: "unsigned",
  });
  const currentYear = Result.isOk(snapshotYear)
    ? snapshotYear.value
    : panic(`Coverage snapshot has no year: ${snapshot.generatedAt}`);
  return {
    status: "read",
    asOf: snapshot.generatedAt,
    sources: candidateSources({ sources, country, intent, namedCourts }).map(
      (source) => {
        const from =
          earliest ??
          source.decisionYearFrom ??
          declaredDecisionYearFrom(source.adapterKey);
        if (from === null || from > currentYear) {
          return {
            verdict: "not_reconciled",
            source: source.adapterKey,
            sourceName: source.name,
            reason:
              from === null
                ? "First decision year unknown."
                : "Range starts after snapshot.",
          };
        }
        return sourceAbsenceVerdict(source, { from, to: currentYear });
      },
    ),
  };
};

const yearsText = ({ from, to }: YearRange) =>
  from === to ? String(from) : `${String(from)}–${String(to)}`;

type DecisionAbsence = Pick<
  Extract<LegalResolveResponse, { status: "not_found" }>,
  "basis" | "reason"
>;

/** What was looked for and not found, as far as the lookup read. */
const absenceText = ({ basis, reason }: DecisionAbsence): string => {
  if (basis.completeness !== "complete") {
    return "The lookup stopped at its limit before it read every stored entry for this identifier.";
  }
  switch (reason) {
    case "not_at_this_court":
      return "No stored entry at the court named matched this identifier.";
    case "court_unrecognized":
      return "The court named was not recognized, so no stored entry could be matched to it.";
    case "other_kind_held":
      return "The stored entries for this identifier are of another kind.";
    case "no_exact_identity":
      return "No stored entry matched this identifier.";
    case "after_last_wording":
    case "before_first_wording":
    case "document_unavailable":
    case "no_stored_wording":
    case "promulgated_only":
    case "publisher_window_inconsistent":
    case "unknown_document":
    case "unknown_section":
    case "unparsed_section":
    case "wording_gap":
      return panic(`A decision absence carries a statute reason: ${reason}`);
    default:
      reason satisfies never;
      return panic("Unhandled decision absence reason");
  }
};

export const decisionAbsenceHint = (
  coverage: DecisionAbsenceCoverage,
  absence: DecisionAbsence,
): string | undefined => {
  if (coverage.status !== "read" || coverage.sources.length === 0) {
    return undefined;
  }
  const listings = coverage.sources.map((source) => {
    switch (source.verdict) {
      case "listing_reconciled":
        return `${source.source} ${yearsText(source.years)} (reconciled)`;
      case "incomplete":
        return `${source.source} ${yearsText(source.years)} (open years: ${[
          ...source.gapYears.map(({ year }) => String(year)),
          ...source.unreconciledYears.map(yearsText),
        ].join(", ")})`;
      case "not_reconciled":
        return `${source.source} (not reconciled: ${source.reason.replace(/\.$/u, "")})`;
      default:
        source satisfies never;
        return panic("Unhandled listing verdict");
    }
  });
  return `${absenceText(absence)} Publisher listing reconciliation with the corpus as of ${coverage.asOf}: ${listings.join("; ")}. Check the identifier, alternate references and the publisher's records.`;
};

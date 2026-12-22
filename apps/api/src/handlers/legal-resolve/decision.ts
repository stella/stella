import { panic } from "better-result";

import { normalizeCountry } from "@stll/agent-input";
import {
  DECISION_IDENTITY_READ,
  decisionIdentityAnswer,
  type DecisionIdentityMatch,
  exactDecisionMatches,
  resolveDecisionIdentity,
} from "@stll/api-contract/decision-query-intent";
import { decisionReporterGrammarForJurisdiction } from "@stll/api-contract/decision-reporter-grammar";
import type { LegalResolveResponse } from "@stll/api-contract/legal-resolve";
import {
  isPublicCountry,
  PUBLIC_COUNTRY_CAPABILITIES,
  PUBLIC_COUNTRY_SURFACE_OPEN,
} from "@stll/api-contract/public-country-capability";
import type { PublicCountry } from "@stll/api-contract/public-country-capability";
import { decisionDocketGrammarForCountry } from "@stll/case-law-ingestion-core/adapter-manifest";
import { compareByLocale, compareCodeUnit } from "@stll/collation";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import type { DecisionIdentityRow } from "@/api/handlers/case-law/decisions/lookup-by-identity";
import {
  decisionIdentityLocatorOf,
  lookupDecisionsByIdentity,
} from "@/api/handlers/case-law/decisions/lookup-by-identity";
import { readDecisionReaderSource } from "@/api/handlers/case-law/decisions/reader";
import type { LawReadAdmission } from "@/api/handlers/legal-resolve/admission";
import {
  type AbsenceCoverageSnapshot,
  decisionAbsenceCoverage,
  decisionAbsenceHint,
} from "@/api/handlers/legal-resolve/decision-absence-coverage";
import {
  admitResolvedDecision,
  atNamedCourt,
  type DecisionConstraints,
  decisionConstraints,
  decisionResolveIntent,
  type DecisionResolveResponse,
  namesCourt,
  namesUnrecognizedCourt,
  readDecisionCitation,
} from "@/api/handlers/legal-resolve/decision-constraints";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { parseCachedDecisionAst } from "@/api/lib/case-law/decision-ast-normalization";
import {
  readDecisionReviews,
  requireDecisionReviews,
} from "@/api/lib/case-law/decision-reviews";
import { CASE_LAW_SURFACE_COUNTRIES } from "@/api/lib/case-law/public-subject";
import { decisionBasis } from "@/api/lib/legal-search/legal-answer-basis";
import { buildCaseLawDecisionUrl } from "@/api/lib/legal-search/public-law-app-urls";
import { LIMITS } from "@/api/lib/limits";
import { toPlainCorpusText } from "@/api/mcp/tool-utils";

type DecisionResolverDependencies = {
  lookup?: typeof lookupDecisionsByIdentity;
  read?: typeof readDecisionReaderSource;
  readReviews?: typeof readDecisionReviews;
  /**
   * Required once any dependency is injected: every absence reads the stored
   * coverage, and a caller that injects its reads must not reach the
   * production one on an absence it did not plan for.
   */
  readCoverage: () => Promise<AbsenceCoverageSnapshot | null>;
};

/**
 * The stored coverage answer, or null when it could not be read. Imported on
 * use, as the coverage tool does, so resolve loads it only for an absence.
 */
const readStoredCoverage =
  async (): Promise<AbsenceCoverageSnapshot | null> => {
    const { readCaseLawCoverageHandler } =
      await import("@/api/handlers/case-law/decisions/coverage");
    const answer = await readCaseLawCoverageHandler(caseLawPublicReadDb);
    return "message" in answer ? null : answer;
  };

/** The directory courts a citation's words name, for narrowing its sources. */
const namedCourtsOf = (constraints: DecisionConstraints): string[] =>
  constraints.courts.flatMap((constraint) => {
    switch (constraint.type) {
      case "court":
        return [...constraint.courts];
      case "ecli-code":
        return constraint.court === undefined ? [] : [constraint.court];
      case "unrecognized":
        return [];
      default: {
        constraint satisfies never;
        return panic(`Unhandled court constraint: ${String(constraint)}`);
      }
    }
  });

type ResolvedDecisionDocument = Extract<
  Extract<LegalResolveResponse, { status: "resolved" }>["document"],
  { kind: "decision" }
>;

const decisionText = (
  content: Awaited<ReturnType<typeof readDecisionReaderSource>>,
): ResolvedDecisionDocument["text"] => {
  if (content?.status !== "read") {
    return { status: "unavailable" };
  }
  switch (content.textAccess) {
    case "unavailable":
      return { status: "unavailable" };
    case "withheld":
      return { status: "withheld", reason: "licence" };
    case "readable": {
      // Top matter without a printed body is missing text, not an empty
      // decision.
      const document = parseCachedDecisionAst(content.ast);
      const plainText =
        document === null
          ? null
          : toPlainCorpusText({ blocks: document.blocks, fulltext: null });
      return plainText === null || plainText === ""
        ? { status: "unavailable" }
        : { status: "readable", charCount: plainText.length };
    }
    default:
      content satisfies never;
      return panic("Unhandled decision text access");
  }
};

/**
 * Publisher identity evidence distinguishes siblings of a docket even when
 * the court, kind and date coincide. Reporter references remain typed: a
 * cited docket or a parallel case number is not a publication label.
 */
const candidateLabel = (row: DecisionIdentityRow): string =>
  [
    row.court,
    row.decisionType,
    row.senate,
    row.decisionDate ?? row.caseNumber,
    row.publishedCaseNumber,
    ...new Set(
      row.identifiers
        .filter(
          ({ type }) => type === DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        )
        .map(({ value }) => value)
        .toSorted(compareCodeUnit),
    ),
  ]
    .filter((part) => typeof part === "string" && part !== "")
    .join(", ");

/**
 * Other-court candidates in a stable order: court name in the docket's own
 * language, then decision date with undated decisions last, then id, so the
 * same docket always lists the same holders in the same places whatever order
 * the lookup returned them in.
 */
const compareDecisionDate = (
  left: string | null,
  right: string | null,
): number => {
  if (left === right) {
    return 0;
  }
  if (left === null) {
    return 1;
  }
  if (right === null) {
    return -1;
  }
  return compareCodeUnit(left, right);
};

const byCourtThenDate = (
  locale: string,
): ((left: DecisionIdentityRow, right: DecisionIdentityRow) => number) => {
  const compareCourt = compareByLocale(locale);
  return (left, right) =>
    compareCourt(left.court, right.court) ||
    compareDecisionDate(left.decisionDate, right.decisionDate) ||
    compareCodeUnit(left.id, right.id);
};

const candidate = (row: DecisionIdentityRow) => ({
  decisionId: row.id,
  identifier: row.ecli ?? row.caseNumber,
  label: candidateLabel(row),
  readerUrl: buildCaseLawDecisionUrl({
    caseNumber: row.caseNumber,
    country: row.country,
    court: row.court,
    decisionId: row.id,
    language: row.language,
    languageAlternates: row.languageAlternates,
    slug: row.slug,
  }),
});

/**
 * The document of a decision. Only `admitResolvedDecision` turns it into a
 * resolved answer, once the decision has met every constraint.
 */
type DecisionDocumentOptions = {
  row: DecisionIdentityRow;
  match: DecisionIdentityMatch;
  read: typeof readDecisionReaderSource;
  readReviews: typeof readDecisionReviews;
};

const decisionDocument = async ({
  row,
  match,
  read,
  readReviews,
}: DecisionDocumentOptions): Promise<ResolvedDecisionDocument> => {
  const content = await read({
    decisionId: row.id,
    phase: "blocks",
    audience: "model",
    surface: "identity",
  });
  const readerUrl = buildCaseLawDecisionUrl({
    caseNumber: row.caseNumber,
    country: row.country,
    court: row.court,
    decisionId: row.id,
    language: row.language,
    languageAlternates: row.languageAlternates,
    slug: row.slug,
  });
  return {
    kind: "decision",
    decisionId: row.id,
    identifier: row.ecli ?? row.caseNumber,
    country: row.country,
    caseNumber: row.caseNumber,
    court: row.court,
    decisionDate: row.decisionDate,
    language: row.language,
    languageAlternates: row.languageAlternates.map(({ id, language }) => ({
      decisionId: id,
      language,
    })),
    ecli: row.ecli,
    identityMatch: match,
    readerUrl,
    text: decisionText(content),
    appealReviews:
      content?.status === "read" && content.decision.id === row.id
        ? content.decision.appealReviews
        : requireDecisionReviews(
            await readReviews({
              decisionIds: [row.id],
              caseLawDb: caseLawPublicReadDb,
            }),
            row.id,
          ),
  };
};

const ambiguousDecisionCandidates = (
  rows: readonly DecisionIdentityRow[],
  completeness: "complete" | "truncated",
) =>
  ({
    status: "ambiguous",
    ...(completeness === "truncated" ||
    rows.length > LIMITS.caseLawLookupCandidatesMax
      ? { candidateSet: "truncated" as const }
      : {}),
    candidates: rows.slice(0, LIMITS.caseLawLookupCandidatesMax).map(candidate),
  }) as const satisfies DecisionResolveResponse;

/**
 * A cut read offers what it read at the court named, of the kind named,
 * through the same owner as a complete one; with nothing of it read there,
 * no decision answers.
 */
const answerCutRead = ({
  intent,
  family,
  constraints,
  reporters,
  statedKind,
  toOtherCourtCandidates,
}: {
  intent: Parameters<typeof resolveDecisionIdentity>[0];
  family: readonly DecisionIdentityRow[];
  constraints: Parameters<typeof namesCourt>[0];
  reporters: ReturnType<typeof decisionReporterGrammarForJurisdiction>;
  statedKind: ReturnType<typeof readDecisionCitation>["statedKind"];
  toOtherCourtCandidates: (
    rows: readonly DecisionIdentityRow[],
  ) => ReturnType<typeof otherCourtCandidate>[];
}): DecisionResolveResponse => {
  const constrained = namesCourt(constraints);
  const cut = resolveDecisionIdentity(
    intent,
    family.filter((row) => !constrained || atNamedCourt(constraints, row)),
    {
      reporters,
      exactIdentityRead: DECISION_IDENTITY_READ.TRUNCATED,
      statedKind,
    },
  );
  const offered = cut.status === "ambiguous" ? cut.candidates : [];
  const elsewhere = constrained
    ? toOtherCourtCandidates(
        family.filter((row) => !atNamedCourt(constraints, row)),
      )
    : [];
  const withElsewhere =
    elsewhere.length === 0 ? {} : { otherCourtCandidates: elsewhere };
  return offered.length > 0
    ? { ...ambiguousDecisionCandidates(offered, "truncated"), ...withElsewhere }
    : {
        status: "not_found",
        basis: decisionBasis(constraints.country, "partial"),
        reason: "no_exact_identity",
        ...withElsewhere,
      };
};

/** A decision the number holds as another kind than the one named. */
const heldDecision = (row: DecisionIdentityRow) => ({
  ...candidate(row),
  kind: row.decisionTypeKind,
  decisionDate: row.decisionDate,
});

const otherCourtCandidate = (row: DecisionIdentityRow) => ({
  ...candidate(row),
  court: row.court,
  decisionDate: row.decisionDate,
  decisionType: row.decisionType,
  subjectSummary: row.subjectSummary ?? null,
});

type ResolveDecisionOptions = {
  admission: LawReadAdmission;
  country: string;
  identifier: string;
  /**
   * The caller's reading languages (`caseLawReadingLanguages`): which
   * language version the resolved decision is read as.
   */
  readingLanguages: readonly string[];
  dependencies?: DecisionResolverDependencies;
};

const COUNTRY_UNAVAILABLE = { status: "country_unavailable" } as const;

/**
 * The country a decision is resolved in, as its alpha-3 code, or the
 * `country_unavailable` answer when the input names no country or one whose
 * identity surface is not open.
 */
const identityCountry = (
  countryInput: string,
): PublicCountry | typeof COUNTRY_UNAVAILABLE => {
  const normalized = normalizeCountry(countryInput);
  if (!normalized.ok) {
    return COUNTRY_UNAVAILABLE;
  }
  const country = normalized.value.alpha3;
  return isPublicCountry(country) &&
    PUBLIC_COUNTRY_SURFACE_OPEN.identity[
      PUBLIC_COUNTRY_CAPABILITIES[country].caseLaw
    ]
    ? country
    : COUNTRY_UNAVAILABLE;
};

type StateAbsenceCoverageOptions = {
  response: DecisionResolveResponse;
  readCoverage: DecisionResolverDependencies["readCoverage"];
  lookup: Omit<Parameters<typeof decisionAbsenceCoverage>[0], "snapshot">;
};

/**
 * Whatever the reason, "not found" speaks for the corpus read here: what the
 * corpus does not hold is stated beside it.
 */
const stateAbsenceCoverage = async ({
  response,
  readCoverage,
  lookup,
}: StateAbsenceCoverageOptions): Promise<DecisionResolveResponse> => {
  if (response.status !== "not_found") {
    return response;
  }
  const snapshot = await readCoverage();
  if (snapshot === null) {
    return { ...response, coverage: { status: "unavailable" } };
  }
  const coverage = decisionAbsenceCoverage({ snapshot, ...lookup });
  const hint = decisionAbsenceHint(coverage, response);
  return {
    ...response,
    coverage,
    ...(hint === undefined ? {} : { hint }),
  };
};

/** A read cut short anywhere leaves what it did not read unknown. */
const anyReadCut = (rows: readonly DecisionIdentityRow[]) =>
  rows.some(
    ({ exactIdentityRead }) =>
      exactIdentityRead === DECISION_IDENTITY_READ.TRUNCATED ||
      exactIdentityRead === DECISION_IDENTITY_READ.FILE_TRUNCATED,
  );

/**
 * Every answer the resolver gives is typed `DecisionResolveResponse`, whose
 * resolved member only `admitResolvedDecision` can make; the exported entry
 * point widens it to the wire type at the very end.
 */
const resolveConstrainedDecision = async ({
  admission: _admission,
  country: countryInput,
  identifier,
  readingLanguages,
  dependencies: {
    lookup = lookupDecisionsByIdentity,
    read = readDecisionReaderSource,
    readReviews = readDecisionReviews,
    readCoverage,
  } = { readCoverage: readStoredCoverage },
}: ResolveDecisionOptions): Promise<DecisionResolveResponse> => {
  if (identifier.trim().length === 0) {
    return { status: "incomplete_identifier", missing: ["identifier"] };
  }
  const country = identityCountry(countryInput);
  if (typeof country !== "string") {
    return country;
  }
  const grammar = decisionDocketGrammarForCountry(country);
  const reporters = decisionReporterGrammarForJurisdiction(country);
  const { intent, courtText, statedKind } = readDecisionCitation({
    country,
    identifier,
    intent: decisionResolveIntent(identifier, { grammar, reporters }),
    grammar,
    reporters,
  });
  const rows = await lookup({
    caseLawDb: caseLawPublicReadDb,
    country,
    countries: CASE_LAW_SURFACE_COUNTRIES.identity,
    locator: decisionIdentityLocatorOf(intent),
    readingLanguages,
  });
  const named = namesCourt(
    decisionConstraints({
      country,
      intent,
      reporters,
      courtText,
      holders: rows,
    }),
  );
  // A sheet lookup intentionally does not load every member of a file.
  // Discover other courts through the indexed bare-family lookup while
  // retaining the exact read for selecting the requested decision.
  const docketRows =
    named && intent.kind === "docket" && intent.selector.kind !== "none"
      ? await lookup({
          caseLawDb: caseLawPublicReadDb,
          country,
          countries: CASE_LAW_SURFACE_COUNTRIES.identity,
          locator: {
            kind: "docket",
            value: intent.family,
            family: intent.family,
            selector: { kind: "none" },
          },
          readingLanguages,
        })
      : [];
  const holders = [
    ...new Map([...rows, ...docketRows].map((row) => [row.id, row])).values(),
  ];
  // Read the court against the directory and every holder's stored court: a
  // court with no hit must still constrain the citation.
  const constraints = decisionConstraints({
    country,
    intent,
    reporters,
    courtText,
    holders,
  });
  const family = exactDecisionMatches(intent, holders, { reporters });
  const withAbsenceCoverage = async (response: DecisionResolveResponse) =>
    await stateAbsenceCoverage({
      response,
      readCoverage,
      lookup: {
        country,
        intent,
        grammar,
        namedCourts: namedCourtsOf(constraints),
      },
    });
  const toOtherCourtCandidates = (
    holdersElsewhere: readonly DecisionIdentityRow[],
  ) =>
    holdersElsewhere
      .toSorted(byCourtThenDate(family[0]?.language ?? "en"))
      .slice(0, LIMITS.caseLawLookupCandidatesMax)
      .map(otherCourtCandidate);
  if (
    rows.some(
      (row) => row.exactIdentityRead === DECISION_IDENTITY_READ.TRUNCATED,
    )
  ) {
    return await withAbsenceCoverage(
      answerCutRead({
        intent,
        family,
        constraints,
        reporters,
        statedKind,
        toOtherCourtCandidates,
      }),
    );
  }
  // The bare-docket read that finds the other holders may be cut on its own.
  const familyBasis = decisionBasis(
    constraints.country,
    anyReadCut([...rows, ...docketRows]) ? "partial" : "complete",
  );
  if (namesUnrecognizedCourt(constraints) && family.length > 0) {
    return await withAbsenceCoverage({
      status: "not_found",
      basis: familyBasis,
      reason: "court_unrecognized",
      otherCourtCandidates: toOtherCourtCandidates(family),
    });
  }
  const constrained = namesCourt(constraints);
  const atCourt = (row: DecisionIdentityRow) => atNamedCourt(constraints, row);
  const otherCourtCandidates = constrained
    ? toOtherCourtCandidates(family.filter((row) => !atCourt(row)))
    : [];
  const scopedRows = constrained ? rows.filter(atCourt) : rows;
  if (constrained && family.length > 0 && !family.some(atCourt)) {
    return await withAbsenceCoverage({
      status: "not_found",
      basis: familyBasis,
      reason: "not_at_this_court",
      otherCourtCandidates,
    });
  }
  const admit = async (
    row: DecisionIdentityRow,
    match: DecisionIdentityMatch,
  ) =>
    await admitResolvedDecision({
      constraints,
      row,
      document: async (verified) =>
        await decisionDocument({ row: verified, match, read, readReviews }),
      candidate,
      otherCourtCandidate,
      otherCourtCandidates,
    });
  const withOtherCourts = <
    T extends Exclude<DecisionResolveResponse, { status: "resolved" }>,
  >(
    response: T,
  ): T =>
    otherCourtCandidates.length === 0
      ? response
      : { ...response, otherCourtCandidates };
  const resolution = resolveDecisionIdentity(intent, scopedRows, {
    reporters,
    exactIdentityRead: rows.at(0)?.exactIdentityRead,
    statedKind,
  });
  const answer = async (): Promise<DecisionResolveResponse> => {
    const answered = decisionIdentityAnswer(resolution, {
      constrained,
      identifier: intent,
    });
    switch (answered.type) {
      case "none":
        return withOtherCourts({
          status: "not_found",
          basis: decisionBasis(
            constraints.country,
            answered.read === DECISION_IDENTITY_READ.COMPLETE
              ? "complete"
              : "partial",
          ),
          reason: "no_exact_identity",
        });
      case "candidates":
        return withOtherCourts(
          ambiguousDecisionCandidates(
            answered.candidates,
            answered.reason === "candidate_limit" ? "truncated" : "complete",
          ),
        );
      case "other_kind":
        return withOtherCourts({
          status: "not_found",
          basis: decisionBasis(constraints.country, "complete"),
          reason: "other_kind_held",
          heldDecisions: answered.held
            .slice(0, LIMITS.caseLawLookupCandidatesMax)
            .map(heldDecision),
        });
      case "decision":
        return await admit(answered.decision, answered.match);
      default:
        answered satisfies never;
        return panic("Unhandled decision identity answer");
    }
  };
  return await withAbsenceCoverage(await answer());
};

export const resolveDecision = async (
  options: ResolveDecisionOptions,
): Promise<LegalResolveResponse> => await resolveConstrainedDecision(options);

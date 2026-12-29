/**
 * Resolving a published case reference to the decisions that answer to it.
 *
 * A docket, an ECLI or a reporter citation is an identity, not a query. The
 * text index ranks: it answers a docket with every decision that mentions it,
 * in an order that has nothing to do with which one *is* that docket, and a
 * bounded page of that order can leave the decision itself out. So this reads the identity columns
 * the citator resolves by and never the ranking, which also makes it
 * independent of which search provider a deployment runs: the columns are
 * there either way.
 *
 * Identity spans two tables. `case_law_decisions` holds the primary docket and
 * the ECLI; the parallel references a publisher supplies (a second docket, a
 * reporter citation) are stored only as `case_law_decision_identifiers` rows.
 * Both are read, so a reference that names a decision by either one resolves.
 *
 * `searchDecisionsHandler` has an identity branch too, reading the same id set
 * (`decisionIdsNamedBy`), but only inside the corpus-index provider and only
 * as a first attempt before it falls through to the text index. A lookup
 * cannot fall through, so it reads here.
 *
 * Both public gates apply, in one statement with the read: a decision whose
 * country is outside the public list, whose source may not be redistributed,
 * or which is listing-only, does not exist for this caller either.
 */

import { panic } from "better-result";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Column, SQL, Subquery } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";

import type { DecisionTypeKind } from "@stll/api-contract/case-law-decision-types";
import { caseLawLanguageVersionsFirst } from "@stll/api-contract/case-law-reading-languages";
import type { DecisionDocketReach } from "@stll/api-contract/decision-docket-grammar";
import {
  decisionDocketFamilySpellings,
  type DecisionDocketSelector,
  decisionDocketTailSpellings,
  docketFamilyKeyOf,
  docketFamilyKeysToRead,
} from "@stll/api-contract/decision-docket-reference";
import {
  DECISION_IDENTITY_READ,
  type DecisionCopyIdentity,
  type DecisionIdentifierIntent,
  type DecisionIdentityRead,
} from "@stll/api-contract/decision-query-intent";
import { czechReporterLookupSpellings } from "@stll/api-contract/decision-reporter-grammar";
import {
  readsUsReporterCitations,
  US_REPORTER_JURISDICTION,
} from "@stll/api-contract/us-reporter-citation";
import { IMPORT_SOURCE_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { normalizeUsDocketKeys } from "@stll/legal-ast/decision-docket-list";
import {
  DECISION_IDENTIFIER_TYPES,
  type DecisionIdentifierType,
  type DecisionPrimaryReferenceType,
  isCitableDecisionIdentifier,
  normalizeStructuredDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";

import { anyOf } from "@/api/db/predicates";
import {
  caseLawDecisionAliases,
  caseLawDecisionIdentifiers,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import {
  bareCitationKey,
  normalizeDecisionIdentifierValueIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  caseNumberKeyAmongSql,
  caseNumberMatchKey,
  caseNumberMatchKeySql,
} from "@/api/lib/case-law/case-number-match-key";
import {
  courtPresentation,
  readCourtRegistry,
} from "@/api/lib/case-law/court-presentation";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import { DECISION_IDENTIFIER_BACKFILL_VERSION } from "@/api/lib/case-law/decision-identifier-backfill-version";
import type { DECISION_AUTHENTIC_LANGUAGE_METADATA_KEY } from "@/api/lib/case-law/decision-language";
import { authenticLanguageTag } from "@/api/lib/case-law/decision-language";
import { whileDecisionTextShownSql } from "@/api/lib/case-law/decision-text-availability";
import { classifiedDecisionTypeKind } from "@/api/lib/case-law/decision-type-kind";
import { derivedAiCaseLawSourceFor } from "@/api/lib/case-law/derived-ai-source";
import { readPublicDecisionLanguageAlternatesInTx } from "@/api/lib/case-law/language-alternates";
import type { PublicDecisionLanguageAlternate } from "@/api/lib/case-law/language-alternates";
import { loadPublicCourtWeightsWithin } from "@/api/lib/case-law/public-case-law-config";
import { CASE_LAW_SURFACE_COUNTRIES } from "@/api/lib/case-law/public-subject";
import { publisherSummaryMetadataSql } from "@/api/lib/case-law/publisher-summary";
import { redistributableCaseLawSourceFor } from "@/api/lib/case-law/redistribution-sql";
import { collapseByLanguageGroup } from "@/api/lib/legal-search/language-group-collapse";
import { LIMITS } from "@/api/lib/limits";

/**
 * What a lookup names its subject by: a docket, an ECLI, a reporter citation,
 * or a neutral citation. The kind is the caller's; a neutral citation arrives
 * only typed as one, since no free-text grammar claims it.
 *
 * A docket is read by its case file (`family`): the read returns every
 * decision filed under it, and the `selector` the reference printed is what
 * the caller's resolution narrows them by. The file is never narrowed here,
 * because a stored row does not always carry what tells siblings apart.
 */
export type DecisionIdentityLocator =
  | {
      kind: "docket";
      value: string;
      printedValue?: string;
      family: string;
      selector: DecisionDocketSelector;
      docketJurisdiction?: string;
      /**
       * How far the docket is read (`equivalentDecisionDocketFamilies`):
       * every case it may name when absent, the case named alone for a
       * reader of one decision's own file.
       */
      reach?: DecisionDocketReach;
    }
  | { kind: "ecli"; value: string }
  | { kind: "reporter"; value: string }
  | { kind: "neutral"; value: string }
  | { kind: "reference"; value: string };

/** The locator an entry's identifier is read by. */
export const decisionIdentityLocatorOf = (
  identifier: DecisionIdentifierIntent,
): DecisionIdentityLocator => {
  switch (identifier.kind) {
    case "docket":
      return {
        kind: identifier.kind,
        value: identifier.value,
        ...(identifier.printedValue === undefined
          ? {}
          : { printedValue: identifier.printedValue }),
        family: identifier.family,
        selector: identifier.selector,
        docketJurisdiction: identifier.jurisdiction,
      };
    case "ecli":
    case "neutral":
    case "reporter":
    case "reference":
      return { kind: identifier.kind, value: identifier.value };
    default: {
      identifier satisfies never;
      return panic(`Unhandled decision identifier: ${String(identifier)}`);
    }
  }
};

/**
 * Every spelling a member of the docket's file can be stored under: the
 * docket itself, the docket with a part numeral or a stray separator a
 * publisher left on it (stored where its document carries no key of its own),
 * and, when the reference printed a sheet, the full file number a legacy row
 * or a parallel identifier still holds. Each is keyed as the stored column is.
 */
const docketSpellingsOf = (
  {
    family,
    selector,
    reach = "every_case",
  }: Pick<
    Extract<DecisionIdentityLocator, { kind: "docket" }>,
    "family" | "selector" | "reach"
  >,
  jurisdiction: string | undefined,
): string[] =>
  decisionDocketFamilySpellings(family, jurisdiction, reach).flatMap(
    (spelling) => [
      spelling,
      ...decisionDocketTailSpellings(spelling),
      ...(selector.kind === "sheet"
        ? [`${spelling}-${selector.value}`, `${spelling} - ${selector.value}`]
        : []),
    ],
  );

const docketCitationKeys = (
  value: string,
  jurisdiction: string | undefined,
) => {
  if (readsUsReporterCitations(jurisdiction)) {
    return normalizeUsDocketKeys(value, "reference");
  }
  const key = bareCitationKey(value);
  return jurisdiction === undefined
    ? [key, ...normalizeUsDocketKeys(value, "reference")]
    : [key];
};

/**
 * The `citation_key` values a docket's file is read under: each stored
 * spelling of a member, keyed by the function that writes the column.
 */
export const docketFamilyCitationKeys = (
  locator: Pick<
    Extract<DecisionIdentityLocator, { kind: "docket" }>,
    "family" | "selector" | "docketJurisdiction" | "reach"
  >,
  jurisdiction?: string,
  scope: "all" | "legacy" = "all",
): string[] => {
  if (scope === "all" && readsUsReporterCitations(jurisdiction)) {
    return normalizeUsDocketKeys(locator.family, "reference");
  }
  // Unscoped, the docket is also read under the jurisdiction whose grammar
  // read it, so the other spellings that grammar names are read too.
  const mainKeys = [
    ...docketSpellingsOf(locator, jurisdiction),
    ...(jurisdiction === undefined && locator.docketJurisdiction !== undefined
      ? docketSpellingsOf(locator, locator.docketJurisdiction)
      : []),
  ].map(bareCitationKey);
  const usKeys =
    scope === "all" &&
    jurisdiction === undefined &&
    readsUsReporterCitations(locator.docketJurisdiction)
      ? normalizeUsDocketKeys(locator.family, "reference")
      : [];
  return [...new Set([...mainKeys, ...usKeys].filter((key) => key.length > 0))];
};

/**
 * Each stored identifier's specialized lookup. An unclaimed displayed value
 * is read as a reference across every stored kind; a recognized citation is
 * restricted to its own kind, so a docket cannot impersonate a reporter.
 */
const LOCATOR_KIND_OF_IDENTIFIER_TYPE = {
  [DECISION_IDENTIFIER_TYPES.SOURCE_RECORD]: null,
  [DECISION_IDENTIFIER_TYPES.CASE_NUMBER]: "docket",
  [DECISION_IDENTIFIER_TYPES.ECLI]: "ecli",
  [DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION]: "neutral",
  [DECISION_IDENTIFIER_TYPES.REPORTER_CITATION]: "reporter",
  [DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER]: "reference",
  [DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER]: "reference",
  [DECISION_IDENTIFIER_TYPES.COMMISSION_CASE_NUMBER]: "reference",
} as const satisfies Record<
  DecisionIdentifierType,
  DecisionIdentityLocator["kind"] | null
>;

/**
 * One decision as a lookup answers it: enough to cite it and to fetch it.
 * `identifiers` carries the parallel references the publisher supplied (a
 * second docket, a reporter citation), so a caller's exact-match check can see
 * every name the decision answers to and not only its primary one.
 */
export type DecisionIdentityRow = {
  caseNumber: string;
  /** What kind of reference `caseNumber` is. */
  caseNumberType: DecisionPrimaryReferenceType;
  country: string;
  court: string;
  courtAbbreviation: string | null;
  decisionDate: string | null;
  /**
   * The publisher's kind of decision (`judgment`, `opinion`): one docket
   * can hold several, which a list of candidates has to tell apart.
   */
  decisionType: string | null;
  /**
   * The kind `decisionType` states, which tells a court's own decision from
   * one cited only by name (an Advocate General's opinion).
   */
  decisionTypeKind: DecisionTypeKind | null;
  /** The publisher's designation of the deciding senate or chamber. */
  senate?: string | null;
  /** Bounded publisher headnote or classification, where recorded. */
  subjectSummary?: string | null;
  ecli: string | null;
  id: SafeId<"caseLawDecision">;
  identifiers: readonly { type: DecisionIdentifierType; value: string }[];
  /** The identity of each copy an alias retired into this decision; none when absent. */
  retiredCopies?: readonly DecisionCopyIdentity[];
  /** Completeness of the exact typed identifier-key scan, before family expansion. */
  exactIdentityRead?: DecisionIdentityRead;
  /** The reference as the court published it, sheet included, if recorded. */
  publishedCaseNumber?: string | null;
  /** The sheet the court published the decision on, if recorded. */
  sheetNumber?: string | null;
  language: string;
  /** Every language version, which decides whether its route names one. */
  languageAlternates: readonly PublicDecisionLanguageAlternate[];
  slug: string | null;
};

type LookupDecisionsByIdentityOptions = {
  caseLawDb: CaseLawPublicReadDb;
  country: string;
  countries?: readonly string[];
  locator: DecisionIdentityLocator;
  /**
   * Further jurisdictions the same reference is read in, matched in the
   * same statement (`lookupDecisionsByIdentities`).
   */
  otherReads?: readonly JurisdictionIdentityRead[];
  /**
   * The caller's reading languages (`caseLawReadingLanguages`): which
   * language version stands for each decision answered.
   */
  readingLanguages: readonly string[];
};

/**
 * Candidates read before the caller's exact-identity filter. Every predicate
 * below is key equality, but the caller compares by its own canonical key and
 * drops what merely collides under this normalization, so the listed-candidate
 * cap belongs after that filter; this read is bounded by the wider page size
 * the search handler's identity branch already reads by.
 */
const IDENTITY_CANDIDATE_SCAN_MAX = LIMITS.caseLawSearchPageSizeMax;

/**
 * How far a scan of up to `IDENTITY_CANDIDATE_SCAN_MAX + 1` rows read. Exact
 * holders sort first, so a family-only row past them proves their scan
 * complete, but not the file's: rows past the cut may be more of it.
 */
const identityReadOf = ({
  scanned,
  exactHoldersFirst,
}: {
  readonly scanned: readonly { readonly exactDocketIdentity: boolean }[];
  readonly exactHoldersFirst: boolean;
}): DecisionIdentityRead => {
  if (scanned.length <= IDENTITY_CANDIDATE_SCAN_MAX) {
    return DECISION_IDENTITY_READ.COMPLETE;
  }
  return exactHoldersFirst &&
    scanned.some((decision) => !decision.exactDocketIdentity)
    ? DECISION_IDENTITY_READ.FILE_TRUNCATED
    : DECISION_IDENTITY_READ.TRUNCATED;
};

/**
 * The `(type, normalized_value)` pairs a reference is read under in the
 * identifier rows: each spelling keyed by the function ingestion writes that
 * type's column with.
 */
const identifierRowKeysOf = ({
  caseNumberKeys,
  jurisdiction,
  types,
  values,
}: {
  caseNumberKeys: readonly string[];
  /** Whose key the column holds: the jurisdiction the reference is read in. */
  jurisdiction: string | undefined;
  types: readonly DecisionIdentifierType[];
  /** As the reference spells them; normalized here for the column. */
  values: readonly string[];
}) =>
  types.map((type) => ({
    type,
    keys:
      type === DECISION_IDENTIFIER_TYPES.CASE_NUMBER
        ? caseNumberKeys
        : [
            ...new Set(
              values.flatMap((value) => [
                normalizeDecisionIdentifierValueIn(jurisdiction, type, value),
                // Old Czech reporter rows predate the canonical writer. Remove
                // these aliases only after their stored keys have been migrated.
                ...(jurisdiction === "CZE" &&
                type === DECISION_IDENTIFIER_TYPES.REPORTER_CITATION
                  ? [normalizeStructuredDecisionIdentifier({ type, value })]
                  : []),
              ]),
            ),
          ],
  }));

/**
 * The decision ids a publisher-supplied identifier row points at, normalized
 * by the function ingestion writes that column with. A set, not a correlated
 * `EXISTS`: joined to the decision's own column by `OR`, a correlated
 * subquery leaves the planner no index to drive and the read walks the
 * whole table.
 */
const identifierRowDecisionIds = ({
  rows,
  tx,
}: {
  rows: ReturnType<typeof identifierRowKeysOf>;
  tx: Pick<CaseLawPublicReadTransaction, "select">;
}) => {
  // A stored key matches in either year form: `caseNumberMatchKey`.
  const conditions = rows.map(({ type, keys }) => {
    const [firstKey, ...otherKeys] = keys;
    return and(
      eq(caseLawDecisionIdentifiers.type, type),
      firstKey === undefined
        ? sql`false`
        : caseNumberKeyAmongSql(caseLawDecisionIdentifiers.normalizedValue, [
            firstKey,
            ...otherKeys,
          ]),
    );
  });
  const [onlyCondition] = conditions;
  return tx
    .select({ id: caseLawDecisionIdentifiers.decisionId })
    .from(caseLawDecisionIdentifiers)
    .where(
      conditions.length === 1 && onlyCondition !== undefined
        ? onlyCondition
        : anyOf(conditions),
    );
};

/**
 * The decision's own column a kind of reference is also held in, or null for
 * a kind held only in the identifier rows. An ECLI's letter case carries no
 * identity (`Pl.US` and `PL.US` name one decision) while the column keeps the
 * published spelling, so it is compared folded, by
 * `case_law_decisions_ecli_upper_idx`. The docket's identity is its citation
 * key, which `bareCitationKey` already normalizes: the same function that
 * writes the column.
 */
type OwnColumnKeys =
  | { column: "citation-key"; keys: readonly [string, ...string[]] }
  | { column: "ecli-folded"; keys: readonly [string] };

const ownColumnKeysOf = (
  locator: DecisionIdentityLocator,
  country: string | undefined,
  scope: "all" | "legacy" = "all",
): OwnColumnKeys | null => {
  switch (locator.kind) {
    case "docket": {
      const keys = docketFamilyCitationKeys(locator, country, scope);
      const directUsKeys =
        scope === "all" &&
        readsUsReporterCitations(country ?? locator.docketJurisdiction)
          ? normalizeUsDocketKeys(locator.value, "reference")
          : [];
      const existingKeys =
        country === undefined
          ? [bareCitationKey(locator.value), ...keys]
          : keys;
      const [first, ...rest] = new Set([...existingKeys, ...directUsKeys]);
      return first === undefined
        ? null
        : { column: "citation-key", keys: [first, ...rest] };
    }
    case "ecli":
      return { column: "ecli-folded", keys: [locator.value.toUpperCase()] };
    case "reference": {
      // A decision's citation key is its displayed docket under the key
      // function that writes the column, read as a docket's spellings are;
      // a reference with none is held only in the identifier rows.
      const [first, ...rest] = new Set(
        (scope === "legacy"
          ? [bareCitationKey(locator.value)]
          : docketCitationKeys(locator.value, country)
        ).filter((key) => key.length > 0),
      );
      return first === undefined
        ? null
        : { column: "citation-key", keys: [first, ...rest] };
    }
    case "neutral":
    case "reporter":
      return null;
    default: {
      locator satisfies never;
      return panic(`Unhandled decision locator: ${String(locator)}`);
    }
  }
};

const identifierLookupSpellings = (
  locator: DecisionIdentityLocator,
  country: string | undefined,
) => {
  if (locator.kind === "reporter" && country === "CZE") {
    return czechReporterLookupSpellings(locator.value);
  }
  return [locator.value];
};

/**
 * Every stored key a reference is read under: the identifier rows' keys per
 * type and the decision's own column. What `decisionIdsNamedBy` turns into
 * SQL, exposed so a test can hold the reader's keys to the ones ingestion
 * writes for the same decision.
 */
export const decisionIdentityReadKeys = ({
  country,
  locator,
}: {
  country: string | undefined;
  locator: DecisionIdentityLocator;
}) => {
  const ownColumn = ownColumnKeysOf(locator, country);
  return {
    identifierRows: identifierRowKeysOf({
      caseNumberKeys:
        ownColumn?.column === "citation-key" ? ownColumn.keys : [],
      jurisdiction: country,
      types: Object.values(DECISION_IDENTIFIER_TYPES).filter(
        (type) =>
          isCitableDecisionIdentifier(type) &&
          (locator.kind === "reference" ||
            LOCATOR_KIND_OF_IDENTIFIER_TYPE[type] === locator.kind),
      ),
      values: identifierLookupSpellings(locator, country),
    }),
    ownColumn,
  };
};

const ownColumnCondition = (own: OwnColumnKeys | null) => {
  if (own === null) {
    return null;
  }
  switch (own.column) {
    case "citation-key":
      return caseNumberKeyAmongSql(
        publishedCaseLawDecisions.citationKey,
        own.keys,
      );
    case "ecli-folded":
      return and(
        isNotNull(publishedCaseLawDecisions.ecli),
        eq(sql`upper(${publishedCaseLawDecisions.ecli})`, own.keys[0]),
      );
    default: {
      own satisfies never;
      return panic(`Unhandled own column: ${String(own)}`);
    }
  }
};

/**
 * What the canonical decision of a named id must also be, beyond published,
 * for the evidence to name it: nothing more, a United States decision (a
 * spelling only the US grammar reads), or one of a CourtListener source still
 * holding legacy-keyed rows (the bare legacy key).
 */
const CANONICAL_REQUIREMENTS = {
  NONE: "none",
  UNITED_STATES: "united-states",
  LEGACY_US_SOURCE: "legacy-us-source",
} as const;

type CanonicalRequirement =
  (typeof CANONICAL_REQUIREMENTS)[keyof typeof CANONICAL_REQUIREMENTS];

/** Ids some evidence of a reference holds, and what their canonical decision must be. */
type NamedEvidence = {
  readonly ids: { as: (alias: "named") => Subquery & { id: Column } };
  readonly canonical: CanonicalRequirement;
};

const canonicalRequirementSql = (
  requirement: CanonicalRequirement,
  canonicalId: SQL,
): SQL | undefined => {
  // A scalar subquery keeps the lookup correlated even when the planner
  // expects many matching spellings. A missing published row yields NULL.
  const decision = publishedCaseLawDecisions;
  const byId = (condition: SQL) => sql`(SELECT ${condition}
    FROM ${decision} WHERE ${decision.id} = ${canonicalId})`;
  switch (requirement) {
    case CANONICAL_REQUIREMENTS.NONE:
      return undefined;
    case CANONICAL_REQUIREMENTS.UNITED_STATES:
      return byId(eq(decision.country, US_REPORTER_JURISDICTION));
    case CANONICAL_REQUIREMENTS.LEGACY_US_SOURCE:
      return byId(sql`(SELECT ${caseLawSources.adapterKey} = ${IMPORT_SOURCE_KEYS.COURTLISTENER}
        AND ${caseLawSources.decisionIdentifierBackfillVersion} IS DISTINCT FROM ${DECISION_IDENTIFIER_BACKFILL_VERSION}
        FROM ${caseLawSources} WHERE ${caseLawSources.id} = ${decision.sourceId})`);
    default: {
      requirement satisfies never;
      return panic(`Unhandled canonical requirement: ${String(requirement)}`);
    }
  }
};

/**
 * The canonical decisions the evidence names: each held id taken to its
 * canonical decision, since a copy an alias retired is that decision, and
 * every requirement checked on that decision, never on the row holding the
 * evidence. Evidence rows are read whatever their publication; the caller
 * keeps the published canonical decisions. The one step every branch of an
 * identity read goes through.
 */
const canonicalIdsNamedBy = (
  tx: Pick<CaseLawPublicReadTransaction, "select">,
  [first, ...rest]: readonly [NamedEvidence, ...NamedEvidence[]],
) => {
  const read = ({ ids, canonical }: NamedEvidence) => {
    const named = ids.as("named");
    const id = canonicalDecisionIdSql(named.id);
    return tx
      .select({ id: sql<SafeId<"caseLawDecision">>`${id}`.as("id") })
      .from(named)
      .where(canonicalRequirementSql(canonical, id));
  };
  const [second, ...others] = rest;
  const firstQuery = read(first);
  if (second === undefined) {
    return firstQuery;
  }
  const secondQuery = read(second);
  const remaining = others.map(read);
  let merged = unionAll(firstQuery, secondQuery);
  for (const query of remaining) {
    merged = unionAll(firstQuery, query);
  }
  return merged;
};

type LegacyUsDocketDecisionIdsOptions = {
  tx: Pick<CaseLawPublicReadTransaction, "select">;
  country: string | undefined;
  locator: DecisionIdentityLocator;
  canonical: readonly string[];
  scope: "family" | "exact";
};

const legacyUsDocketDecisionIds = ({
  tx,
  country,
  locator,
  canonical,
  scope,
}: LegacyUsDocketDecisionIdsOptions) => {
  if (
    !readsUsReporterCitations(country) ||
    (locator.kind !== "docket" && locator.kind !== "reference")
  ) {
    return null;
  }
  // Legacy rows were keyed from the printed label. A selector may identify
  // a decision filed under its family key with the part stored separately.
  let legacyValue = locator.value;
  if (locator.kind === "docket") {
    legacyValue =
      locator.selector.kind === "none"
        ? (locator.printedValue ?? locator.value)
        : locator.family;
  }
  const legacyKey = bareCitationKey(legacyValue);
  if (legacyKey.length === 0 || canonical.includes(legacyKey)) {
    return null;
  }
  const primary = tx
    .select({
      id: publishedCaseLawDecisions.id,
      storedKey: sql<
        string | null
      >`${publishedCaseLawDecisions.citationKey}`.as("stored_docket_key"),
    })
    .from(publishedCaseLawDecisions);
  const parallel = tx
    .select({
      id: caseLawDecisionIdentifiers.decisionId,
      storedKey: sql<
        string | null
      >`${caseLawDecisionIdentifiers.normalizedValue}`.as("stored_docket_key"),
    })
    .from(caseLawDecisionIdentifiers)
    .where(
      eq(
        caseLawDecisionIdentifiers.type,
        DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      ),
    );
  // Exact ranking requires a typed docket. Family discovery also admits the
  // decision's own key with the same bound predicate pushed into both reads.
  const stored = (
    scope === "exact" ? parallel : unionAll(primary, parallel)
  ).as("legacy_us_docket_keys");
  return {
    ids: tx
      .select({ id: stored.id })
      .from(stored)
      .where(caseNumberKeyAmongSql(stored.storedKey, [legacyKey])),
    canonical: CANONICAL_REQUIREMENTS.LEGACY_US_SOURCE,
  } as const satisfies NamedEvidence;
};

/**
 * The case-file key a reference reads its file by, or null when it reads none.
 *
 * Only a bare docket: a sheet or part names one decision, which its stored
 * spellings reach directly, while the whole file can outgrow the candidates a
 * read keeps and push the named decision out before the selector is applied.
 */
export const docketFamilyKeyToRead = ({
  country,
  locator,
}: {
  country: string | undefined;
  locator: DecisionIdentityLocator;
}): string | null =>
  locator.kind !== "docket" ||
  locator.selector.kind !== "none" ||
  country === undefined
    ? null
    : docketFamilyKeyOf(locator.family, country);

/**
 * The ids of the decisions a reference names: the identifier rows of the
 * reference's type, unioned with the decision's own column where the kind has
 * one, so the outer read is a membership test that the primary key answers;
 * each side of the union has its own index. Shared by the lookup and the
 * search handler's identity branch, so the two cannot disagree about which
 * decisions a reference names. The country only normalizes the reference;
 * both callers scope the outer read to it, so the own-column sides stay on
 * their identity indexes alone.
 *
 * `familyKey` (from `docketFamilyKeyToRead`) adds the docket's case file by
 * its stored key: the members stored with a sheet or part after their
 * docket, which no spelling reaches. The spellings stay for rows not keyed
 * yet.
 */
type DecisionIdsNamedByOptions = {
  country: string | undefined;
  familyKey: string | null;
  locator: DecisionIdentityLocator;
  tx: Pick<CaseLawPublicReadTransaction, "select">;
};

const namedEvidenceOf = ({
  country,
  familyKey,
  locator,
  tx,
}: DecisionIdsNamedByOptions): readonly [NamedEvidence, ...NamedEvidence[]] => {
  const keys = decisionIdentityReadKeys({ country, locator });
  const ownColumn =
    country === undefined
      ? ownColumnKeysOf(locator, country, "legacy")
      : keys.ownColumn;
  const mainDocketKeys: readonly string[] =
    ownColumn?.column === "citation-key" ? ownColumn.keys : [];
  const identifierRows = identifierRowDecisionIds({
    rows: keys.identifierRows.map((row) =>
      row.type === DECISION_IDENTIFIER_TYPES.CASE_NUMBER
        ? { type: row.type, keys: mainDocketKeys }
        : row,
    ),
    tx,
  });
  // An unscoped docket expands to many possible printed suffixes. Without
  // expression statistics PostgreSQL sums their selectivities and scans
  // every published decision. Materialize the search keys once instead.
  const ownCondition =
    country === undefined &&
    ownColumn?.column === "citation-key" &&
    ownColumn.keys.length > 1
      ? sql`${caseNumberMatchKeySql(publishedCaseLawDecisions.citationKey)} = ANY (
          ARRAY(SELECT unnest(${sql.param([...new Set(ownColumn.keys.map(caseNumberMatchKey))])}::text[]))
        )`
      : ownColumnCondition(ownColumn);
  const family =
    familyKey === null || ownCondition === null
      ? null
      : tx
          .select({ id: publishedCaseLawDecisions.id })
          .from(publishedCaseLawDecisions)
          .where(
            inArray(
              publishedCaseLawDecisions.docketFamilyKey,
              locator.kind === "docket" && country !== undefined
                ? docketFamilyKeysToRead(
                    locator.family,
                    country,
                    locator.reach ?? "every_case",
                  )
                : [familyKey],
            ),
          );
  const own =
    ownCondition === null
      ? null
      : tx
          .select({ id: publishedCaseLawDecisions.id })
          .from(publishedCaseLawDecisions)
          .where(ownCondition);
  let ids = own === null ? identifierRows : unionAll(own, identifierRows);
  if (own !== null && family !== null) {
    ids = unionAll(own, family);
  }
  const main: NamedEvidence = {
    ids,
    canonical: CANONICAL_REQUIREMENTS.NONE,
  };
  const [firstUsKey, ...otherUsKeys] =
    ownCondition !== null &&
    country === undefined &&
    keys.ownColumn?.column === "citation-key"
      ? keys.ownColumn.keys.filter((key) => !mainDocketKeys.includes(key))
      : [];
  // A new US spelling must never admit a decision in another jurisdiction.
  const usDocketKeys: readonly [string, ...string[]] | null =
    firstUsKey === undefined ? null : [firstUsKey, ...otherUsKeys];
  const usSpellings: NamedEvidence[] =
    usDocketKeys === null
      ? []
      : [
          {
            ids: unionAll(
              tx
                .select({ id: publishedCaseLawDecisions.id })
                .from(publishedCaseLawDecisions)
                .where(
                  caseNumberKeyAmongSql(
                    publishedCaseLawDecisions.citationKey,
                    usDocketKeys,
                  ),
                ),
              identifierRowDecisionIds({
                rows: [
                  {
                    type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
                    keys: usDocketKeys,
                  },
                ],
                tx,
              }),
            ),
            canonical: CANONICAL_REQUIREMENTS.UNITED_STATES,
          },
        ];
  const legacy =
    ownCondition === null
      ? null
      : legacyUsDocketDecisionIds({
          tx,
          country,
          locator,
          canonical: mainDocketKeys,
          scope: "family",
        });
  return [main, ...usSpellings, ...(legacy === null ? [] : [legacy])];
};

/**
 * The canonical decisions a reference names (`canonicalIdsNamedBy` over
 * `namedEvidenceOf`), published or not; the caller keeps the published ones.
 */
export const decisionIdsNamedBy = (options: DecisionIdsNamedByOptions) =>
  canonicalIdsNamedBy(options.tx, namedEvidenceOf(options));

// A scalar subquery tests scope on the row found by id. An indexable
// scope beside the ids can start a scan of a whole country or source
// when statistics underestimate its population.
export const decisionScopeValue = (scope: SQL) => sql`(SELECT ${scope})`;

// Collect every canonical id before probing published decisions. Only
// scoped matches count towards the caller's limit, even for a shared key.
export const namedPublishedDecisionsCondition = (
  options: DecisionIdsNamedByOptions,
): SQL =>
  and(
    sql`${publishedCaseLawDecisions.id} = ANY(ARRAY(${decisionIdsNamedBy(options)}))`,
    options.country === undefined
      ? undefined
      : decisionScopeValue(
          eq(publishedCaseLawDecisions.country, options.country),
        ),
  ) ?? panic("An identity read has an id condition");

/**
 * The sheet a decision sits on, as the source's adapter recorded it when it
 * split the court's published reference (`3 Afs 41/2008 - 98`) into the
 * docket and the sheet. Read from the row's metadata, which the public reader
 * holds, so a sibling with no ECLI and no parallel file number is still told
 * apart by its sheet. Absent for a source that publishes none.
 */
const publishedSheetColumns = {
  publishedCaseNumber: sql<
    string | null
  >`${publishedCaseLawDecisions.metadata} ->> 'publishedCaseNumber'`,
  sheetNumber: sql<
    string | null
  >`${publishedCaseLawDecisions.metadata} ->> 'sheetNumber'`,
};

type AnsweringIdentities = {
  identifiers: { type: DecisionIdentifierType; value: string }[];
  retiredCopies: DecisionCopyIdentity[];
};

/**
 * What each decision answers to beyond its own columns: its identifier rows,
 * and every copy an alias retired into it (`answeringIdentitiesOf` reads
 * them as the decision). A copy's publication does not decide whether it
 * answers, only how much of it the public reader holds: a published copy's
 * columns, sheet and identifier rows, an unpublished copy's identifier rows
 * (its columns sit behind the publication views). A removed copy keeps
 * neither. Read in one statement so identity lookups add no round trips when
 * a decision has no retired copies.
 */
const readAnsweringIdentities = async (
  tx: CaseLawPublicReadTransaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<Map<string, AnsweringIdentities>> => {
  if (decisionIds.length === 0) {
    return new Map();
  }
  const retiredInto = inArray(caseLawDecisionAliases.canonicalDecisionId, [
    ...decisionIds,
  ]);
  const identifierColumns = {
    kind: sql<"identifier" | "alias">`'identifier'`.as("kind"),
    canonicalId: sql<SafeId<"caseLawDecision"> | null>`NULL::uuid`.as(
      "canonical_id",
    ),
    decisionId: caseLawDecisionIdentifiers.decisionId,
    identifierType:
      sql<DecisionIdentifierType | null>`${caseLawDecisionIdentifiers.type}`.as(
        "identifier_type",
      ),
    identifierValue: sql<string | null>`${caseLawDecisionIdentifiers.value}`.as(
      "identifier_value",
    ),
    publishedId: sql<SafeId<"caseLawDecision"> | null>`NULL::uuid`.as(
      "published_id",
    ),
    caseNumber: sql<string | null>`NULL`.as("case_number"),
    caseNumberType: sql<DecisionPrimaryReferenceType | null>`NULL`.as(
      "case_number_type",
    ),
    ecli: sql<string | null>`NULL`.as("ecli"),
    publishedCaseNumber: sql<string | null>`NULL`.as("published_case_number"),
    sheetNumber: sql<string | null>`NULL`.as("sheet_number"),
  };
  const ownIdentifierRows = tx
    .select(identifierColumns)
    .from(caseLawDecisionIdentifiers)
    .where(inArray(caseLawDecisionIdentifiers.decisionId, [...decisionIds]));
  const retiredIdentifierRows = tx
    .select(identifierColumns)
    .from(caseLawDecisionAliases)
    .innerJoin(
      caseLawDecisionIdentifiers,
      eq(
        caseLawDecisionIdentifiers.decisionId,
        caseLawDecisionAliases.retiredDecisionId,
      ),
    )
    .where(retiredInto);
  const aliasRows = tx
    .select({
      kind: sql<"identifier" | "alias">`'alias'`.as("kind"),
      canonicalId:
        sql<SafeId<"caseLawDecision"> | null>`${caseLawDecisionAliases.canonicalDecisionId}`.as(
          "canonical_id",
        ),
      decisionId: caseLawDecisionAliases.retiredDecisionId,
      identifierType: sql<DecisionIdentifierType | null>`NULL`.as(
        "identifier_type",
      ),
      identifierValue: sql<string | null>`NULL`.as("identifier_value"),
      publishedId:
        sql<SafeId<"caseLawDecision"> | null>`${publishedCaseLawDecisions.id}`.as(
          "published_id",
        ),
      caseNumber: sql<
        string | null
      >`${publishedCaseLawDecisions.caseNumber}`.as("case_number"),
      caseNumberType:
        sql<DecisionPrimaryReferenceType | null>`${publishedCaseLawDecisions.caseNumberType}`.as(
          "case_number_type",
        ),
      ecli: sql<string | null>`${publishedCaseLawDecisions.ecli}`.as("ecli"),
      publishedCaseNumber: sql<
        string | null
      >`${publishedCaseLawDecisions.metadata} ->> 'publishedCaseNumber'`.as(
        "published_case_number",
      ),
      sheetNumber: sql<
        string | null
      >`${publishedCaseLawDecisions.metadata} ->> 'sheetNumber'`.as(
        "sheet_number",
      ),
    })
    .from(caseLawDecisionAliases)
    .leftJoin(
      publishedCaseLawDecisions,
      eq(
        publishedCaseLawDecisions.id,
        caseLawDecisionAliases.retiredDecisionId,
      ),
    )
    .where(retiredInto);

  const rows = await unionAll(
    ownIdentifierRows,
    retiredIdentifierRows,
    aliasRows,
  );

  const identifiersByDecision = new Map<
    string,
    { type: DecisionIdentifierType; value: string }[]
  >(decisionIds.map((id) => [String(id), []]));
  const aliases: {
    canonicalId: SafeId<"caseLawDecision">;
    id: SafeId<"caseLawDecision">;
  }[] = [];
  const publishedCopies = new Map<
    string,
    {
      caseNumber: string;
      caseNumberType: DecisionPrimaryReferenceType;
      ecli: string | null;
      publishedCaseNumber: string | null;
      sheetNumber: string | null;
    }
  >();

  for (const row of rows) {
    if (row.kind === "identifier") {
      if (row.identifierType === null || row.identifierValue === null) {
        panic("Read an identifier row without type or value");
      }
      const key = String(row.decisionId);
      const list = identifiersByDecision.get(key);
      if (list !== undefined) {
        list.push({ type: row.identifierType, value: row.identifierValue });
      } else {
        identifiersByDecision.set(key, [
          { type: row.identifierType, value: row.identifierValue },
        ]);
      }
      continue;
    }
    if (row.canonicalId === null) {
      panic("Read an alias row without a canonical decision id");
    }
    aliases.push({ canonicalId: row.canonicalId, id: row.decisionId });
    const copyKey = String(row.decisionId);
    if (!identifiersByDecision.has(copyKey)) {
      identifiersByDecision.set(copyKey, []);
    }
    if (
      row.publishedId !== null &&
      row.caseNumber !== null &&
      row.caseNumberType !== null
    ) {
      publishedCopies.set(copyKey, {
        caseNumber: row.caseNumber,
        caseNumberType: row.caseNumberType,
        ecli: row.ecli,
        publishedCaseNumber: row.publishedCaseNumber,
        sheetNumber: row.sheetNumber,
      });
    }
  }

  const identifiersOf = (id: SafeId<"caseLawDecision">) =>
    identifiersByDecision.get(String(id)) ??
    panic("Lost a decision's identifier list");
  const copyIdentity = (
    id: SafeId<"caseLawDecision">,
  ): DecisionCopyIdentity => {
    const columns = publishedCopies.get(String(id));
    return columns === undefined
      ? { held: "identifier-rows", identifiers: identifiersOf(id) }
      : { held: "published", ...columns, identifiers: identifiersOf(id) };
  };
  return new Map(
    decisionIds.map((id) => [
      String(id),
      {
        identifiers: identifiersOf(id),
        retiredCopies: aliases
          .filter(({ canonicalId }) => canonicalId === id)
          .map(({ id: copyId }) => copyIdentity(copyId)),
      },
    ]),
  );
};

/** What a decision answers to, enough to resolve a reference among several. */
export type DecisionIdentityHit = {
  caseNumber: string;
  country: string;
  ecli: string | null;
  id: SafeId<"caseLawDecision">;
  identifiers: readonly { type: DecisionIdentifierType; value: string }[];
  publishedCaseNumber: string | null;
  retiredCopies: readonly DecisionCopyIdentity[];
  sheetNumber: string | null;
};

/**
 * The identity columns of decisions an identity read already named, by
 * primary key: the docket, the ECLI, the published reference and sheet, and
 * the parallel references, which are what tell a file's siblings apart. In
 * the read's own order.
 */
export const readDecisionIdentityHits = async (
  tx: CaseLawPublicReadTransaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<DecisionIdentityHit[]> => {
  if (decisionIds.length === 0) {
    return [];
  }
  const rows = await tx
    .select({
      caseNumber: publishedCaseLawDecisions.caseNumber,
      country: publishedCaseLawDecisions.country,
      ecli: publishedCaseLawDecisions.ecli,
      id: publishedCaseLawDecisions.id,
      ...publishedSheetColumns,
    })
    .from(publishedCaseLawDecisions)
    .where(and(inArray(publishedCaseLawDecisions.id, [...decisionIds])));
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const answering = await readAnsweringIdentities(tx, decisionIds);
  return decisionIds.flatMap((id) => {
    const row = byId.get(String(id));
    return row === undefined
      ? []
      : [
          {
            ...row,
            ...(answering.get(String(id)) ??
              panic("Lost a decision's identities")),
          },
        ];
  });
};

/**
 * The metadata key stating a decision's own language, spelled here so the
 * query's text is this file's; `satisfies` keeps it the owner's key.
 */
const AUTHENTIC_LANGUAGE_KEY =
  "procedureLanguage" satisfies typeof DECISION_AUTHENTIC_LANGUAGE_METADATA_KEY;

/** One jurisdiction a reference is read in, with the locator its grammar gives. */
type JurisdictionIdentityRead = {
  country: string;
  locator: DecisionIdentityLocator;
};

type LookupDecisionsByIdentitiesOptions = {
  caseLawDb: CaseLawPublicReadDb;
  /** Non-empty: every jurisdiction the reference is read in. */
  reads: readonly [JurisdictionIdentityRead, ...JurisdictionIdentityRead[]];
  countries?: readonly string[];
  readingLanguages: readonly string[];
};

/** One condition, or the disjunction of several, without a lone `OR` wrapper. */
const nonemptyDisjunction = (conditions: readonly [SQL, ...SQL[]]): SQL => {
  const [only, ...rest] = conditions;
  return rest.length === 0 ? only : (anyOf(conditions) ?? only);
};

/**
 * The decisions a reference names across several jurisdictions, in one
 * read: a reference can be well-formed in more than one jurisdiction's
 * grammar, each spelling it its own way, and which corpus holds the decision
 * is the answer. Each jurisdiction's locator is matched only within that
 * jurisdiction, exactly as a single-jurisdiction lookup is.
 */
export const lookupDecisionsByIdentities = async ({
  caseLawDb,
  countries,
  reads: [first, ...otherReads],
  readingLanguages,
}: LookupDecisionsByIdentitiesOptions): Promise<DecisionIdentityRow[]> =>
  await lookupDecisionsByIdentity({
    caseLawDb,
    country: first.country,
    locator: first.locator,
    ...(countries === undefined ? {} : { countries }),
    otherReads,
    readingLanguages,
  });

export const lookupDecisionsByIdentity = async ({
  caseLawDb,
  countries = CASE_LAW_SURFACE_COUNTRIES.pages,
  otherReads = [],
  readingLanguages,
  ...first
}: LookupDecisionsByIdentityOptions): Promise<DecisionIdentityRow[]> => {
  const reads: readonly [
    JurisdictionIdentityRead,
    ...JurisdictionIdentityRead[],
  ] = [first, ...otherReads];
  const rows = await caseLawDb(async (tx) => {
    const exactDocketSets = reads.flatMap(({ country, locator }) => {
      if (locator.kind !== "docket" || locator.selector.kind !== "none") {
        return [];
      }
      const caseNumberKeys = decisionDocketFamilySpellings(
        locator.value,
        country,
        locator.reach ?? "every_case",
      )
        .flatMap((spelling) => docketCitationKeys(spelling, country))
        .filter((key) => key.length > 0);
      const canonical = identifierRowDecisionIds({
        tx,
        rows: identifierRowKeysOf({
          caseNumberKeys,
          jurisdiction: country,
          types: [DECISION_IDENTIFIER_TYPES.CASE_NUMBER],
          values: [],
        }),
      });
      const legacy = legacyUsDocketDecisionIds({
        tx,
        country,
        locator,
        canonical: caseNumberKeys,
        scope: "exact",
      });
      const evidence: readonly [NamedEvidence, ...NamedEvidence[]] =
        legacy === null
          ? [{ ids: canonical, canonical: CANONICAL_REQUIREMENTS.NONE }]
          : [
              { ids: canonical, canonical: CANONICAL_REQUIREMENTS.NONE },
              legacy,
            ];
      return [evidence];
    });
    const [firstExactSet, ...otherExactSets] = exactDocketSets.map((evidence) =>
      inArray(publishedCaseLawDecisions.id, canonicalIdsNamedBy(tx, evidence)),
    );
    const exactDocketIds = firstExactSet === undefined ? null : exactDocketSets;
    const exactDocketIdentity =
      firstExactSet === undefined
        ? sql<boolean>`false`
        : sql<boolean>`${nonemptyDisjunction([firstExactSet, ...otherExactSets])}`;
    const readCondition = ({ country, locator }: JurisdictionIdentityRead) =>
      namedPublishedDecisionsCondition({
        country,
        familyKey: docketFamilyKeyToRead({ country, locator }),
        locator,
        tx,
      });
    const [firstRead, ...laterReads] = reads;
    const scannedDecisions = await tx
      .select({
        caseNumber: publishedCaseLawDecisions.caseNumber,
        exactDocketIdentity,
        caseNumberType: publishedCaseLawDecisions.caseNumberType,
        country: publishedCaseLawDecisions.country,
        court: publishedCaseLawDecisions.court,
        courtId: publishedCaseLawDecisions.courtId,
        decisionDate: publishedCaseLawDecisions.decisionDate,
        decisionType: publishedCaseLawDecisions.decisionType,
        senate: sql<
          string | null
        >`${publishedCaseLawDecisions.metadata} ->> 'senate'`,
        // The publisher's classification text goes to the model, so a
        // source that allows showing its text but not AI use returns none,
        // and neither does a decision whose text is not shown: the summary
        // is read from the text.
        subjectSummary: whileDecisionTextShownSql(
          publishedCaseLawDecisions,
          sql<string | null>`CASE WHEN ${derivedAiCaseLawSourceFor(
            caseLawSources.descriptor,
          )} THEN left(split_part(${publisherSummaryMetadataSql(publishedCaseLawDecisions.metadata)}, E'\\n', 1), ${LIMITS.caseLawLookupSubjectMaxChars}) END`,
        ),
        ecli: publishedCaseLawDecisions.ecli,
        id: publishedCaseLawDecisions.id,
        language: publishedCaseLawDecisions.language,
        languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
        authenticLanguageCode: sql<
          string | null
        >`${publishedCaseLawDecisions.metadata} -> ${sql.raw(`'${AUTHENTIC_LANGUAGE_KEY}'`)} -> 0 ->> 'code'`,
        ...publishedSheetColumns,
        slug: publishedCaseLawDecisions.slug,
      })
      .from(publishedCaseLawDecisions)
      .innerJoin(
        caseLawSources,
        eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
      )
      .where(
        and(
          nonemptyDisjunction([
            readCondition(firstRead),
            ...laterReads.map(readCondition),
          ]),
          redistributableCaseLawSourceFor(caseLawSources.descriptor),
        ),
      )
      // Court, then date, then id: the candidates a caller has to choose
      // between come back in the same order twice, and in the order the choice
      // is actually made in.
      .orderBy(() => [
        ...(exactDocketIds === null ? [] : [desc(exactDocketIdentity)]),
        publishedCaseLawDecisions.court,
        publishedCaseLawDecisions.decisionDate,
        publishedCaseLawDecisions.id,
      ])
      .limit(IDENTITY_CANDIDATE_SCAN_MAX + 1);
    const exactIdentityRead = identityReadOf({
      scanned: scannedDecisions,
      exactHoldersFirst: exactDocketIds !== null,
    });
    const decisions = scannedDecisions.slice(0, IDENTITY_CANDIDATE_SCAN_MAX);

    if (decisions.length === 0) {
      return [];
    }

    const answering = await readAnsweringIdentities(
      tx,
      decisions.map((decision) => decision.id),
    );

    const alternates = await readPublicDecisionLanguageAlternatesInTx(
      tx,
      decisions.map((decision) => decision.languageGroupKey),
      countries,
    );

    const registry = await readCourtRegistry(
      async () => await loadPublicCourtWeightsWithin(tx),
    );
    // Only collapse versions the reader can switch between. Namesakes
    // share a docket key but have no alternates in that work.
    const groupById = new Map(
      decisions.map((decision) => [
        String(decision.id),
        alternates.alternatesFor(decision).length > 0
          ? decision.languageGroupKey
          : null,
      ]),
    );
    const { representatives } = collapseByLanguageGroup(
      caseLawLanguageVersionsFirst(
        decisions.map(({ authenticLanguageCode, ...decision }) => ({
          ...decision,
          // Rank only the versions the collapse below folds together.
          languageGroupKey: groupById.get(String(decision.id)) ?? null,
          caseLanguage: authenticLanguageTag(authenticLanguageCode),
        })),
        { readingLanguages },
      ),
      (id) => {
        const group = groupById.get(id);
        return group === undefined
          ? panic("Lost an identity's language group")
          : group;
      },
    );
    return representatives.map(
      ({
        languageGroupKey,
        courtId,
        caseLanguage: _caseLanguage,
        exactDocketIdentity: _exactDocketIdentity,
        ...decision
      }): DecisionIdentityRow => ({
        ...decision,
        exactIdentityRead,
        courtAbbreviation: courtPresentation(registry, {
          ...decision,
          courtId,
        }).courtAbbreviation,
        decisionTypeKind: classifiedDecisionTypeKind(
          decision.decisionType,
          decision.country,
        ),
        ...(answering.get(String(decision.id)) ??
          panic("Lost a decision's identities")),
        languageAlternates: alternates.alternatesFor({
          id: decision.id,
          languageGroupKey,
        }),
      }),
    );
  });

  return rows;
};

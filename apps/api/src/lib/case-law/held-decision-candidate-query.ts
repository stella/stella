import { and, eq, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";

import {
  attachmentYearAlternative,
  decisionDocketFamilySpellings,
  docketFamilyKeysToRead,
} from "@stll/api-contract/decision-docket-reference";
import {
  isWholeEntryIdentifier,
  parseDecisionQuery,
} from "@stll/api-contract/decision-query-intent";
import {
  DECISION_IDENTIFIER_TYPES,
  normalizeStructuredDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";

import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { ecliKeyAmongSql } from "@/api/lib/case-law/case-number-match-key";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import { ecliPublisherSpellings } from "@/api/lib/case-law/ecli-spellings";
import {
  heldDocketPredicate,
  heldDocketStrings,
} from "@/api/lib/case-law/held-decision-docket-predicate";
import { republishedRulingCourtPredicate } from "@/api/lib/case-law/ruling-identity-match";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HELD_DECISION_AMBIGUOUS_CANDIDATES_MAX } from "@/api/lib/legal-search/held-decision-attachment-values";

/** A placeholder or prose containing an ECLI cannot supply a ruling identity. */
export const heldDecisionEcliIdentity = (
  country: string,
  value: string | undefined,
) => {
  if (value === undefined) {
    return null;
  }
  const spellings = ecliPublisherSpellings(country, value.trim());
  // A publisher can print accents in a docket register whose ECLI uses ASCII.
  let canonicalEcli: string | undefined;
  for (const spelling of spellings) {
    const intent = parseDecisionQuery(spelling);
    if (
      intent.type === "identifier" &&
      intent.kind === "ecli" &&
      isWholeEntryIdentifier(intent)
    ) {
      canonicalEcli = intent.value;
      break;
    }
  }
  if (canonicalEcli === undefined) {
    return null;
  }
  const primaryValues = [
    ...new Set([
      ...spellings,
      ...ecliPublisherSpellings(country, canonicalEcli),
    ]),
  ];
  const keys = [
    ...new Set(
      primaryValues.map((spelling) =>
        normalizeStructuredDecisionIdentifier({
          type: DECISION_IDENTIFIER_TYPES.ECLI,
          value: spelling,
        }),
      ),
    ),
  ];
  return { primaryValues, keys };
};

const canonical = alias(caseLawDecisions, "held_candidate_canonical");
const publisher = alias(caseLawSources, "held_candidate_publisher");

type EcliIdentity = {
  readonly keys: readonly string[];
  readonly primaryValues: readonly string[];
};

type CandidateIdentityPath =
  | { basis: "ecli"; keys: readonly string[]; primaryValues: readonly string[] }
  | {
      basis: "court-docket-date";
      decisionDate: string;
      docketKeys: readonly string[];
      caseNumber: string;
      /** The sheet or part the record states, whether or not it is compared. */
      statedOrder: string | undefined;
      /** Spellings of the ECLI the record states, null where it states none. */
      ecliIdentity: EcliIdentity | null;
      /** Set where the record states which order of the docket it is. */
      orderMark?: CandidateOrderMark | null | undefined;
    }
  | {
      basis: "court-docket-other-date";
      docketKeys: readonly string[];
      caseNumber: string;
    };

type CandidateOrderMark = {
  readonly sheetNumber: string | null;
  readonly filePosition: string | null;
  /** Where a same-source candidate keeps its own file position. */
  readonly metadataKey: string;
};

const DOCKET_DASH = "[-‐‑‒–—]";

/**
 * A candidate states the same order: the same sheet, or the same file
 * position in its metadata or at the end of its docket (`…/2023-B-24`). A
 * candidate that states no order is not taken for any one of several.
 */
const sameOrderPredicate = ({
  sheetNumber,
  filePosition,
  metadataKey,
}: CandidateOrderMark) => {
  const positionParts =
    filePosition === null
      ? null
      : /^([A-Z]{1,3})-(\d{1,5})$/u.exec(filePosition);
  return or(
    sheetNumber === null
      ? undefined
      : eq(caseLawDecisions.sheetNumber, sheetNumber),
    filePosition === null
      ? undefined
      : sql`(${caseLawDecisions.metadata} -> ${metadataKey} ->> 'filePosition') = ${filePosition}`,
    positionParts === null
      ? undefined
      : sql`${caseLawDecisions.caseNumber} ~ ${`${DOCKET_DASH} ?${positionParts[1] ?? ""} ?${DOCKET_DASH} ?${positionParts[2] ?? ""}$`}`,
  );
};

/** Another year spelling must not reach a sibling order nobody compares. */
const comparesStatedOrder = ({
  statedOrder,
  orderMark,
}: Pick<
  Extract<CandidateIdentityPath, { basis: "court-docket-date" }>,
  "statedOrder" | "orderMark"
>) =>
  statedOrder === undefined ||
  (orderMark?.sheetNumber ?? orderMark?.filePosition ?? null) !== null;

const docketSpelledAs = (
  caseNumber: string,
  keys: readonly string[],
  country: string,
) =>
  heldDocketPredicate({
    candidateKey: caseLawDecisions.docketFamilyKey,
    candidateNumber: caseLawDecisions.caseNumber,
    expectedKeys: heldDocketStrings(keys),
    expectedSpellings: heldDocketStrings([
      ...new Set([
        caseNumber,
        // A held decision is the case its docket names, never another
        // court's case of the number.
        ...decisionDocketFamilySpellings(caseNumber, country, "same_case"),
      ]),
    ]),
  });

/**
 * The row states one of these ECLIs, or none at all. Its own ECLI decides;
 * without one, the ECLIs kept among its identifiers do.
 */
const statesNoOtherEcli = (
  { id, ecli }: { id: AnyPgColumn; ecli: AnyPgColumn },
  { keys, primaryValues }: EcliIdentity,
) => {
  const ownEcliAgrees = inArray(
    sql`upper(${ecli})`,
    primaryValues.map((value) => value.toLocaleUpperCase("und")),
  );
  const identifiersAgree = sql`(
    SELECT bool_or(${ecliKeyAmongSql(caseLawDecisionIdentifiers.normalizedValue, keys)})
    FROM ${caseLawDecisionIdentifiers}
    WHERE ${caseLawDecisionIdentifiers.decisionId} = ${id}
      AND ${caseLawDecisionIdentifiers.type} = ${DECISION_IDENTIFIER_TYPES.ECLI})`;
  // Both are null where nothing is stated.
  return sql`coalesce(${ownEcliAgrees}, ${identifiersAgree}, true)`;
};

const candidateDocketPredicate = (
  path: Exclude<CandidateIdentityPath, { basis: "ecli" }>,
  country: string,
) => {
  const stated = docketSpelledAs(path.caseNumber, path.docketKeys, country);
  const alternate =
    path.basis === "court-docket-date" && comparesStatedOrder(path)
      ? attachmentYearAlternative({
          caseNumber: path.caseNumber,
          jurisdiction: country,
          decisionDate: path.decisionDate,
        })
      : null;
  if (path.basis !== "court-docket-date" || alternate === null) {
    return stated;
  }
  // The other year spelling is weaker evidence than two ECLIs that differ,
  // on the matched row and on the decision a retired copy stands for.
  return or(
    stated,
    and(
      docketSpelledAs(
        alternate,
        docketFamilyKeysToRead(alternate, country, "same_case"),
        country,
      ),
      path.ecliIdentity === null
        ? undefined
        : and(
            statesNoOtherEcli(caseLawDecisions, path.ecliIdentity),
            statesNoOtherEcli(canonical, path.ecliIdentity),
          ),
    ),
  );
};

type HeldDecisionCandidateQueryOptions = {
  country: string;
  court: string;
  courtId: string | undefined;
  sourceId: SafeId<"caseLawSource">;
  collectionAdapterKeys: readonly string[];
  role: "host" | "collection";
  path: CandidateIdentityPath;
};

/**
 * Every identity lookup shares this candidate owner. Match indexed historical
 * rows first, then collapse approved aliases before checking the candidate cap.
 */
export const readHeldDecisionCandidates = async (
  tx: Transaction,
  {
    country,
    court,
    courtId,
    sourceId,
    collectionAdapterKeys,
    role,
    path,
  }: HeldDecisionCandidateQueryOptions,
) => {
  const sourceIsCollection = or(
    eq(canonical.sourceId, sourceId),
    inArray(publisher.adapterKey, [...collectionAdapterKeys]),
  );
  const sourceIsHost = and(
    ne(canonical.sourceId, sourceId),
    notInArray(publisher.adapterKey, [...collectionAdapterKeys]),
  );
  const docket =
    path.basis === "ecli"
      ? undefined
      : and(
          republishedRulingCourtPredicate(
            {
              court: sql`${court}::text`,
              courtId: courtId === undefined ? null : sql`${courtId}::text`,
            },
            {
              court: caseLawDecisions.court,
              courtId: caseLawDecisions.courtId,
            },
          ),
          candidateDocketPredicate(path, country),
          path.basis === "court-docket-date"
            ? eq(caseLawDecisions.decisionDate, path.decisionDate)
            : undefined,
          path.basis === "court-docket-date" &&
            path.orderMark !== null &&
            path.orderMark !== undefined
            ? sameOrderPredicate(path.orderMark)
            : undefined,
        );
  const identity =
    path.basis === "ecli"
      ? sql`${caseLawDecisions.id} IN (
      SELECT ${caseLawDecisionIdentifiers.decisionId} FROM ${caseLawDecisionIdentifiers}
      WHERE ${caseLawDecisionIdentifiers.type} = ${DECISION_IDENTIFIER_TYPES.ECLI}
        AND ${ecliKeyAmongSql(caseLawDecisionIdentifiers.normalizedValue, path.keys)}
      UNION
      SELECT primary_ecli.id FROM ${caseLawDecisions} primary_ecli
      WHERE primary_ecli.ecli IS NOT NULL
        AND ${inArray(
          sql`upper(primary_ecli.ecli)`,
          path.primaryValues.map((value) => value.toLocaleUpperCase("und")),
        )})`
      : docket;
  return await readBounded(
    tx
      .selectDistinct({
        id: canonical.id,
        sourceId: canonical.sourceId,
        redactedAt: canonical.redactedAt,
        ecli: canonical.ecli,
        adapterKey: publisher.adapterKey,
      })
      .from(caseLawDecisions)
      .innerJoin(
        canonical,
        eq(canonical.id, canonicalDecisionIdSql(caseLawDecisions.id)),
      )
      .innerJoin(publisher, eq(publisher.id, canonical.sourceId))
      .where(
        and(
          eq(caseLawDecisions.country, country),
          eq(canonical.country, country),
          role === "host" ? sourceIsHost : sourceIsCollection,
          identity,
        ),
      )
      .orderBy(canonical.id),
    HELD_DECISION_AMBIGUOUS_CANDIDATES_MAX,
  );
};

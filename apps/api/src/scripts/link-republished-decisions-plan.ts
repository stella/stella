import { panic, TaggedError } from "better-result";
import { type SQL, sql } from "drizzle-orm";

import {
  ADAPTER_KEYS,
  type AdapterKey,
  IMPORT_SOURCE_KEYS,
} from "@stll/case-law-ingestion-core/ingestion-constants";

import { CASE_LAW_DECISION_ALIAS_PAIR_KIND } from "@/api/db/schema";
import type { CaseLawDecisionAliasPairKind } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { ExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { writeDecisionResolution } from "@/api/lib/case-law/decision-resolution-write";
import { republishedRulingCourtPredicate } from "@/api/lib/case-law/ruling-identity-match";
import {
  lockCaseLawAliasSources,
  lockCaseLawDecisionRows,
  lockCaseLawRepublication,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";
import { isRecord } from "@/api/lib/type-guards";

/**
 * Database plan for `link-republished-decisions.ts`.
 *
 * This module has no entrypoint side effects, so its complete selection and
 * mutation can be exercised against PostgreSQL. A candidate is deliberately
 * narrower than a probable duplicate: both rows must have the same complete
 * ruling identity, come from different publishers, and be each other's only
 * cross-publisher match.
 */

export const SOURCE_AUTHORITY = {
  [ADAPTER_KEYS.CZ_REGIONAL]: 0,
  [ADAPTER_KEYS.CZ_NS]: 0,
  [ADAPTER_KEYS.CZ_NSS]: 0,
  [ADAPTER_KEYS.CZ_US]: 0,
  [ADAPTER_KEYS.CZ_UOHS]: 0,
  [ADAPTER_KEYS.BR_TST]: 0,
  [ADAPTER_KEYS.SK_COURTS]: 1,
  [ADAPTER_KEYS.SK_US]: 0,
  [ADAPTER_KEYS.PL_COURTS]: 1,
  [ADAPTER_KEYS.PL_SN]: 0,
  [ADAPTER_KEYS.PL_KIO]: 0,
  [ADAPTER_KEYS.ES_TC_BOE]: 0,
  [ADAPTER_KEYS.PL_TK]: 0,
  [ADAPTER_KEYS.PL_NSA]: 0,
  [ADAPTER_KEYS.PL_NCOURT]: 0,
  [ADAPTER_KEYS.AT_COURTS]: 1,
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: 0,
  [ADAPTER_KEYS.AT_VFGH]: 0,
  [ADAPTER_KEYS.AT_VWGH]: 0,
  [ADAPTER_KEYS.AT_BVWG]: 0,
  [ADAPTER_KEYS.AT_LVWG]: 0,
  [ADAPTER_KEYS.AT_ASYLGH]: 0,
  [ADAPTER_KEYS.AT_UBAS]: 0,
  [ADAPTER_KEYS.AT_UVS]: 0,
  [ADAPTER_KEYS.AT_VERG]: 0,
  [ADAPTER_KEYS.AT_UMSE]: 0,
  [ADAPTER_KEYS.AT_BKS]: 0,
  [ADAPTER_KEYS.AT_FINDOK]: 1,
  [ADAPTER_KEYS.EU_ECJ]: 0,
  [ADAPTER_KEYS.COE_ECHR]: 0,
  [ADAPTER_KEYS.HU_BHGY]: 0,
  [ADAPTER_KEYS.UK_FCL]: 0,
  [ADAPTER_KEYS.PL_KIS]: 0,
  [ADAPTER_KEYS.PL_UODO]: 0,
  [ADAPTER_KEYS.PL_UOKIK]: 0,
  [ADAPTER_KEYS.BR_TJDFT]: 0,
  [ADAPTER_KEYS.CZ_NS_SBIRKA]: 0,
  [ADAPTER_KEYS.CZ_ISIR]: 0,
} as const satisfies Record<AdapterKey, number>;

type CandidateSide = {
  adapterKey: AdapterKey;
  createdAt: Date;
  id: SafeId<"caseLawDecision">;
};

type PlanTransaction = {
  execute: (query: SQL) => PromiseLike<unknown>;
};

export type RepublishedDecisionReport = {
  outcomes: {
    linked: number;
    separateAliasGroupSurvivor: number;
    separateAlreadyRetired: number;
    separateAmbiguous: number;
    separatePartial: {
      dateAbsent: number;
      dateDiffers: number;
      signatureAbsent: number;
      typeAbsent: number;
      typeDiffers: number;
    };
  };
  bySource: ReadonlyMap<string, number>;
};

/** Two stored decisions of one ruling, and which of them stays. */
export type DecisionAliasPair = {
  canonical: { id: SafeId<"caseLawDecision"> };
  duplicate: { id: SafeId<"caseLawDecision"> };
};

export type RepublishedDecisionCandidate = {
  canonical: CandidateSide;
  duplicate: CandidateSide;
  disposition: CandidateDisposition;
};

type CandidateDisposition =
  "link" | "separate_alias_group_survivor" | "separate_already_retired";

export type ApplyRepublishedDecisionOutcome =
  | { type: "linked"; retiredId: SafeId<"caseLawDecision"> }
  | {
      type: "separate_alias_group_survivor";
      retiredId: SafeId<"caseLawDecision">;
    }
  | {
      type: "separate_already_retired";
      retiredId: SafeId<"caseLawDecision">;
    }
  | { type: "skipped_erased"; retiredId: SafeId<"caseLawDecision"> }
  | { type: "skipped_changed"; retiredId: SafeId<"caseLawDecision"> };

export type ReverseRepublishedDecisionOutcome =
  | { type: "reversed"; retiredId: SafeId<"caseLawDecision"> }
  | { type: "refused_withdrawn"; retiredId: SafeId<"caseLawDecision"> }
  | { type: "refused_erased"; retiredId: SafeId<"caseLawDecision"> }
  | { type: "refused_unrestorable"; retiredId: SafeId<"caseLawDecision"> };

const isAdapterKey = (value: string): value is AdapterKey =>
  Object.values(ADAPTER_KEYS).some((candidate) => candidate === value);

const adapterKey = (value: unknown): AdapterKey => {
  if (typeof value !== "string" || !isAdapterKey(value)) {
    return panic(
      "Republished-decision selection returned an unknown adapter key",
    );
  }
  return value;
};

const side = (
  row: Record<string, unknown>,
  prefix: "left" | "right",
): CandidateSide => {
  const id = row[`${prefix}Id`];
  const rawCreatedAt = row[`${prefix}CreatedAt`];
  if (
    typeof id !== "string" ||
    (typeof rawCreatedAt !== "string" && !(rawCreatedAt instanceof Date))
  ) {
    return panic("Republished-decision selection returned an invalid row");
  }
  const createdAt =
    rawCreatedAt instanceof Date ? rawCreatedAt : new Date(rawCreatedAt);
  if (Number.isNaN(createdAt.getTime())) {
    return panic(
      "Republished-decision selection returned an invalid timestamp",
    );
  }
  return {
    adapterKey: adapterKey(row[`${prefix}AdapterKey`]),
    createdAt,
    id: brandPersistedCaseLawDecisionId(id),
  };
};

export const pairStateSql = (duplicateId: SQL, canonicalId: SQL) => {
  const survivor = sql`EXISTS (SELECT 1 FROM case_law_decision_aliases alias
                                WHERE alias.canonical_decision_id = ${duplicateId})`;
  const alreadyRetired = sql`EXISTS (SELECT 1 FROM case_law_decision_aliases alias
                                     WHERE alias.retired_decision_id IN (${duplicateId}, ${canonicalId}))`;
  return {
    actionable: sql`NOT (${survivor}) AND NOT (${alreadyRetired})`,
    alreadyRetired,
    survivor,
  };
};

const sourceAuthoritySql = (sourceAdapterKey: SQL): SQL =>
  sqlCaseFragment({
    branches: Object.entries(SOURCE_AUTHORITY).map(
      ([key, authority]) => sql`WHEN ${key} THEN ${authority}`,
    ),
    fallback: sql`2147483647`,
    operand: sourceAdapterKey,
  });

/**
 * A row of the court's index is a copy whose complete ECLI names one decision:
 * it retires as a `publisher-copy`, never on docket, date and type, which two
 * decisions of one file can share. The subquery names no outer column, so the
 * database reads it once.
 */
const isNotIndexCopySql = (row: SQL): SQL => sql`
  ${row}.source_id <> ALL (ARRAY(
    SELECT copy_source.id FROM case_law_sources copy_source
     WHERE copy_source.adapter_key = ${IMPORT_SOURCE_KEYS.SK_NSS_INDEX}
  ))`;

/**
 * Two decisions from different publishers that name the same ruling, as a
 * condition on their table aliases. Not true when either lacks a docket, a
 * date or a type.
 */
const sameRulingSql = (leftAlias: string, rightAlias: string): SQL => {
  const left = sql.raw(leftAlias);
  const right = sql.raw(rightAlias);
  const sameCourt = republishedRulingCourtPredicate(
    { court: sql`${left}.court`, courtId: sql`${left}.court_id` },
    { court: sql`${right}.court`, courtId: sql`${right}.court_id` },
  );
  return sql`(
    ${left}.source_id <> ${right}.source_id
    AND ${isNotIndexCopySql(left)}
    AND ${isNotIndexCopySql(right)}
    AND ${left}.country = ${right}.country
    AND ${sameCourt}
    AND ${left}.docket_family_key = ${right}.docket_family_key
    AND ${left}.decision_date = ${right}.decision_date
    AND lower(${left}.decision_type) = lower(${right}.decision_type)
  )`;
};

/**
 * Whether the joined `retired` and `canonical` rows are still what selection
 * requires of a pair: the same ruling, and each other's only match.
 */
const stillOnlyMatchSql = (): SQL => {
  const noOtherMatch = (alias: string) => sql`NOT EXISTS (
    SELECT 1 FROM case_law_decisions other
     WHERE other.id NOT IN (retired.id, canonical.id)
       AND other.redacted_at IS NULL
       AND ${sameRulingSql(alias, "other")}
  )`;
  return sql`(
    COALESCE(${sameRulingSql("retired", "canonical")}, false)
    AND ${noOtherMatch("retired")}
    AND ${noOtherMatch("canonical")}
  )`;
};

const pairLiveSql = (left: SQL, right: SQL) =>
  sql`(${left}.redacted_at IS NULL AND ${right}.redacted_at IS NULL
       AND ${left}.text_withdrawn_at IS NULL AND ${right}.text_withdrawn_at IS NULL
       AND ${left}.retired_at IS NULL AND ${right}.retired_at IS NULL)`;

/**
 * Pairs where each decision is the other's only match. `until` bounds the
 * pairs, not the matches: a later decision still makes a pair ambiguous, as
 * it does when the pair is applied.
 */
const candidatePairsSql = (until: Date): SQL => {
  const leftFirst = sql`(
    ${sourceAuthoritySql(sql`a_source.adapter_key`)} < ${sourceAuthoritySql(sql`b_source.adapter_key`)}
    OR (${sourceAuthoritySql(sql`a_source.adapter_key`)} = ${sourceAuthoritySql(sql`b_source.adapter_key`)}
        AND (a.created_at < b.created_at OR (a.created_at = b.created_at AND a.id < b.id)))
  )`;
  return sql`
    pairs AS MATERIALIZED (
      SELECT a.id AS left_id, b.id AS right_id
        FROM case_law_decisions a
        JOIN case_law_decisions b
          ON a.id < b.id
         AND ${sameRulingSql("a", "b")}
       WHERE a.docket_family_key IS NOT NULL
         AND a.redacted_at IS NULL
         AND b.redacted_at IS NULL
         AND a.decision_date IS NOT NULL
         AND a.decision_type IS NOT NULL
    ), singles AS MATERIALIZED (
      SELECT p.*
        FROM pairs p
       WHERE (SELECT count(*) FROM pairs q WHERE q.left_id = p.left_id OR q.right_id = p.left_id) = 1
         AND (SELECT count(*) FROM pairs q WHERE q.left_id = p.right_id OR q.right_id = p.right_id) = 1
    ), classified AS MATERIALIZED (
      SELECT CASE WHEN ${leftFirst} THEN a.id ELSE b.id END AS canonical_id,
             CASE WHEN ${leftFirst} THEN b.id ELSE a.id END AS duplicate_id,
             ${pairLiveSql(sql`a`, sql`b`)} AS live
        FROM singles p
        JOIN case_law_decisions a ON a.id = p.left_id
        JOIN case_law_sources a_source ON a_source.id = a.source_id
        JOIN case_law_decisions b ON b.id = p.right_id
        JOIN case_law_sources b_source ON b_source.id = b.source_id
       WHERE a.created_at <= ${until}::timestamptz
         AND b.created_at <= ${until}::timestamptz
    )`;
};

/** One bounded, stable page. A complete identity requires date, type and docket. */
export const selectRepublishedDecisionCandidatesStatement = (
  limit: number,
  until: Date = new Date("9999-12-31T23:59:59.999Z"),
) => {
  const pairState = pairStateSql(sql`p.duplicate_id`, sql`p.canonical_id`);
  return sql`
  WITH ${candidatePairsSql(until)}, actionable AS (
    SELECT p.*
      FROM classified p
     WHERE p.live AND ${pairState.actionable}
     ORDER BY p.canonical_id, p.duplicate_id
     LIMIT ${limit}
  )
  SELECT l.id AS "leftId", ls.adapter_key AS "leftAdapterKey", l.created_at AS "leftCreatedAt",
         r.id AS "rightId", rs.adapter_key AS "rightAdapterKey", r.created_at AS "rightCreatedAt"
    FROM actionable p
    JOIN case_law_decisions l ON l.id = p.canonical_id
    JOIN case_law_sources ls ON ls.id = l.source_id
    JOIN case_law_decisions r ON r.id = p.duplicate_id
    JOIN case_law_sources rs ON rs.id = r.source_id
   ORDER BY l.id, r.id
`;
};

export const selectRepublishedDecisionCandidates = async (
  tx: PlanTransaction,
  limit: number,
  until?: Date,
): Promise<RepublishedDecisionCandidate[]> =>
  executedRows(
    await tx.execute(
      selectRepublishedDecisionCandidatesStatement(limit, until),
    ),
  ).map((value) => {
    if (!isRecord(value)) {
      return panic("Republished-decision selection returned a non-row");
    }
    return {
      canonical: side(value, "left"),
      disposition: "link",
      duplicate: side(value, "right"),
    } satisfies RepublishedDecisionCandidate;
  });

const reportCount = (row: Record<string, unknown>, key: string): number => {
  const value = row[key];
  if (typeof value !== "number" && typeof value !== "bigint") {
    return panic("Republished-decision report returned an invalid count");
  }
  return Number(value);
};

/** Re-read the current corpus rather than predicting the effect of a repair page. */
export const selectRepublishedDecisionReport = async (
  tx: PlanTransaction,
): Promise<RepublishedDecisionReport> => {
  const candidates = await selectRepublishedDecisionCandidates(
    tx,
    2_147_483_647,
  );
  const pairState = pairStateSql(sql`p.duplicate_id`, sql`p.canonical_id`);
  const refusalRows = executedRows(
    await tx.execute(sql`
      WITH ${candidatePairsSql(new Date("9999-12-31T23:59:59.999Z"))}
      SELECT count(*) FILTER (WHERE ${pairState.survivor}) AS "survivor",
             count(*) FILTER (WHERE NOT (${pairState.survivor}) AND ${pairState.alreadyRetired}) AS "alreadyRetired"
        FROM classified p
    `),
  );
  const refusalRow = refusalRows.at(0);
  if (!isRecord(refusalRow)) {
    return panic("Republished-decision refusal report returned an invalid row");
  }
  const bySource = new Map<string, number>();
  for (const { disposition, duplicate } of candidates) {
    if (disposition !== "link") {
      continue;
    }
    bySource.set(
      duplicate.adapterKey,
      (bySource.get(duplicate.adapterKey) ?? 0) + 1,
    );
  }

  const rows = executedRows(
    await tx.execute(sql`
      WITH active AS MATERIALIZED (
        SELECT d.*
          FROM case_law_decisions d
         WHERE NOT EXISTS (
           SELECT 1 FROM case_law_decision_aliases a
            WHERE a.retired_decision_id = d.id
         )
      ), comparable AS MATERIALIZED (
        SELECT d.id,
               d.decision_date,
               d.decision_type,
               d.docket_family_key,
               count(p.id) FILTER (
                 WHERE d.decision_date = p.decision_date
                   AND lower(d.decision_type) = lower(p.decision_type)
               ) AS exact_count,
               bool_or(d.decision_date <> p.decision_date) AS date_differs
          FROM active d
          JOIN active p
            ON p.id <> d.id
           AND p.source_id <> d.source_id
           AND p.country = d.country
           AND p.court = d.court
           AND (d.docket_family_key IS NULL OR p.docket_family_key = d.docket_family_key)
         GROUP BY d.id, d.decision_date, d.decision_type, d.docket_family_key
      )
      SELECT count(*) FILTER (WHERE docket_family_key IS NOT NULL AND decision_date IS NULL) AS "dateAbsent",
             count(*) FILTER (WHERE docket_family_key IS NOT NULL AND decision_date IS NOT NULL AND decision_type IS NULL) AS "typeAbsent",
             count(*) FILTER (WHERE docket_family_key IS NULL) AS "signatureAbsent",
             count(*) FILTER (WHERE docket_family_key IS NOT NULL AND decision_date IS NOT NULL AND decision_type IS NOT NULL AND exact_count > 1) AS "separateAmbiguous",
             count(*) FILTER (WHERE docket_family_key IS NOT NULL AND decision_date IS NOT NULL AND decision_type IS NOT NULL AND exact_count = 0 AND date_differs) AS "dateDiffers",
             count(*) FILTER (WHERE docket_family_key IS NOT NULL AND decision_date IS NOT NULL AND decision_type IS NOT NULL AND exact_count = 0 AND NOT date_differs) AS "typeDiffers"
        FROM comparable
    `),
  );
  const row = rows.at(0);
  if (!isRecord(row)) {
    return panic("Republished-decision report returned an invalid row");
  }
  return {
    outcomes: {
      linked: candidates.filter(({ disposition }) => disposition === "link")
        .length,
      separateAliasGroupSurvivor: reportCount(refusalRow, "survivor"),
      separateAlreadyRetired: reportCount(refusalRow, "alreadyRetired"),
      separateAmbiguous: reportCount(row, "separateAmbiguous"),
      separatePartial: {
        dateAbsent: reportCount(row, "dateAbsent"),
        dateDiffers: reportCount(row, "dateDiffers"),
        signatureAbsent: reportCount(row, "signatureAbsent"),
        typeAbsent: reportCount(row, "typeAbsent"),
        typeDiffers: reportCount(row, "typeDiffers"),
      },
    },
    bySource,
  };
};

type Reconcile = (
  pairs: readonly DecisionAliasPair[],
  direction: "apply" | "reverse",
) => Promise<void>;

const decisionIdArray = (
  candidates: readonly DecisionAliasPair[],
  candidateSide: "canonical" | "duplicate",
): SQL =>
  sql`ARRAY[${sql.join(
    candidates.map((candidate) => sql`${candidate[candidateSide].id}`),
    sql`, `,
  )}]::uuid[]`;

/** For each retired id asked about, the host its post points at now, if any. */
export type ReadPartHosts = (
  tx: ExclusiveCitationGraphTransaction,
  retiredIds: readonly SafeId<"caseLawDecision">[],
) => Promise<
  ReadonlyMap<SafeId<"caseLawDecision">, SafeId<"caseLawDecision"> | null>
>;

/**
 * What the pairs of a batch are, and so what must still hold of each pair
 * when it is written.
 *
 * - `republished`: the same ruling from two publishers, as
 *   `selectRepublishedDecisionCandidates` selects them. Each still names the
 *   same ruling as the other, and neither matches any third decision.
 * - `collection-part`: a row of a collection source folded into the host
 *   its post is a part of. Several parts share one host and need not name
 *   its ruling, so the republished check would refuse every one. Instead
 *   `readPartHosts` says, inside the write, which host each post points at
 *   now; a pair whose post no longer points at its canonical is skipped.
 * - `source-twin`: two documents one source publishes of one ruling, as a
 *   comparison of their texts named them. Nothing the rows state proves such
 *   a pair, so each must still hold the content that was compared:
 *   `comparedContentHash` gives it by decision, and a pair with another
 *   content, or none given, is skipped. Several twins share one canonical.
 * - `publisher-copy`: the court index's copy of a decision the portal has
 *   since published, named by the complete ECLI alone. The portal's row must
 *   still hold the text that was checked, which `checkedContentHash` gives by
 *   its id, and be the portal's only decision of that ECLI. Stored as
 *   `republished`: one ruling from two publishers.
 */
export type RepublishedPairKind =
  | { type: typeof CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished }
  | {
      type: typeof CASE_LAW_DECISION_ALIAS_PAIR_KIND.collectionPart;
      readPartHosts: ReadPartHosts;
    }
  | {
      type: typeof CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin;
      comparedContentHash: ReadonlyMap<SafeId<"caseLawDecision">, string>;
    }
  | {
      type: "publisher-copy";
      checkedContentHash: ReadonlyMap<SafeId<"caseLawDecision">, string>;
    };

/** The kind an alias of the pair is stored and reversed under. */
const storedPairKindOf = ({
  type,
}: RepublishedPairKind): CaseLawDecisionAliasPairKind =>
  type === "publisher-copy"
    ? CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished
    : type;

/**
 * The pairs of a batch, as `retired_id` and `canonical_id`, with what its
 * kind's `stillMatchesSql` compares besides.
 */
const requestedPairsSql = async (
  tx: ExclusiveCitationGraphTransaction,
  kind: RepublishedPairKind,
  candidates: readonly DecisionAliasPair[],
): Promise<SQL> => {
  switch (kind.type) {
    case CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished:
      return sql`
        SELECT retired_id, canonical_id
          FROM unnest(
            ${decisionIdArray(candidates, "duplicate")},
            ${decisionIdArray(candidates, "canonical")}
          ) AS pair(retired_id, canonical_id)`;
    case CASE_LAW_DECISION_ALIAS_PAIR_KIND.collectionPart: {
      const hosts = await kind.readPartHosts(
        tx,
        candidates.map(({ duplicate }) => duplicate.id),
      );
      const pointsAtHost = candidates.map(
        ({ duplicate, canonical }) => hosts.get(duplicate.id) === canonical.id,
      );
      return sql`
        SELECT retired_id, canonical_id, points_at_host
          FROM unnest(
            ${decisionIdArray(candidates, "duplicate")},
            ${decisionIdArray(candidates, "canonical")},
            ARRAY[${sql.join(
              pointsAtHost.map((points) => sql`${points}`),
              sql`, `,
            )}]::boolean[]
          ) AS pair(retired_id, canonical_id, points_at_host)`;
    }
    case CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin: {
      const compared = (member: keyof DecisionAliasPair) =>
        sql`ARRAY[${sql.join(
          candidates.map(
            (candidate) =>
              sql`${kind.comparedContentHash.get(candidate[member].id) ?? null}`,
          ),
          sql`, `,
        )}]::text[]`;
      return sql`
        SELECT retired_id, canonical_id, retired_content, canonical_content
          FROM unnest(
            ${decisionIdArray(candidates, "duplicate")},
            ${decisionIdArray(candidates, "canonical")},
            ${compared("duplicate")},
            ${compared("canonical")}
          ) AS pair(retired_id, canonical_id, retired_content, canonical_content)`;
    }
    case "publisher-copy":
      return sql`
        SELECT retired_id, canonical_id, canonical_content
          FROM unnest(
            ${decisionIdArray(candidates, "duplicate")},
            ${decisionIdArray(candidates, "canonical")},
            ARRAY[${sql.join(
              candidates.map(
                ({ canonical }) =>
                  sql`${kind.checkedContentHash.get(canonical.id) ?? null}`,
              ),
              sql`, `,
            )}]::text[]
          ) AS pair(retired_id, canonical_id, canonical_content)`;
    default:
      kind satisfies never;
      return panic(`Unhandled republished pair kind: ${String(kind)}`);
  }
};

/**
 * Whether a kind's pair has the sources it joins, as a condition on the table
 * aliases `retired` and `canonical`. Apply writes no other pair and reverse
 * takes none: a part never folds into a host of its own source, and a twin
 * never into another source's decision.
 */
const joinsItsSourcesSql = (pairKind: CaseLawDecisionAliasPairKind): SQL => {
  switch (pairKind) {
    case CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished:
    case CASE_LAW_DECISION_ALIAS_PAIR_KIND.collectionPart:
      return sql`retired.source_id <> canonical.source_id`;
    case CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin:
      return sql`retired.source_id = canonical.source_id`;
    default:
      pairKind satisfies never;
      return panic(`Unhandled alias pair kind: ${String(pairKind)}`);
  }
};

/**
 * Whether the joined twins `retired` and `canonical` still hold the content
 * that was compared, which `requested` states.
 */
const twinsHoldComparedContentSql = (): SQL =>
  sql`(${joinsItsSourcesSql(CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin)}
       AND COALESCE(retired.content_hash = requested.retired_content, false)
       AND COALESCE(canonical.content_hash = requested.canonical_content, false))`;

const isFromSourceSql = (
  row: SQL,
  sourceAdapterKey: string,
): SQL => sql`EXISTS (
  SELECT 1 FROM case_law_sources source
   WHERE source.id = ${row}.source_id
     AND source.adapter_key = ${sourceAdapterKey})`;

/** Whether the joined `retired` copy may still retire under `canonical`. */
const copyMayRetireSql = (): SQL =>
  sql`(${isFromSourceSql(sql`retired`, IMPORT_SOURCE_KEYS.SK_NSS_INDEX)}
       AND ${isFromSourceSql(sql`canonical`, ADAPTER_KEYS.SK_COURTS)}
       AND COALESCE(upper(retired.ecli) = upper(canonical.ecli), false)
       AND COALESCE(canonical.content_hash = requested.canonical_content, false)
       AND NOT EXISTS (
         SELECT 1 FROM case_law_decisions other
          WHERE other.source_id = canonical.source_id
            AND upper(other.ecli) = upper(canonical.ecli)
            AND other.id <> canonical.id
            AND other.retired_at IS NULL
            AND other.redacted_at IS NULL))`;

/** Whether a joined pair is still one its kind may alias. */
export const stillMatchesSql = (kind: RepublishedPairKind["type"]): SQL =>
  sql`(${pairLiveSql(sql`retired`, sql`canonical`)} AND ${matchesKindSql(kind)})`;

const matchesKindSql = (kind: RepublishedPairKind["type"]): SQL => {
  switch (kind) {
    case CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished:
      return stillOnlyMatchSql();
    case CASE_LAW_DECISION_ALIAS_PAIR_KIND.collectionPart:
      return sql`(${joinsItsSourcesSql(kind)}
                  AND COALESCE(requested.points_at_host, false))`;
    case CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin:
      return twinsHoldComparedContentSql();
    case "publisher-copy":
      return copyMayRetireSql();
    default:
      kind satisfies never;
      return panic(`Unhandled republished pair kind: ${String(kind)}`);
  }
};

const ALIAS_PAGE_EDGE_LIMIT = 5000;

export class AliasPageTooLarge extends TaggedError("AliasPageTooLarge")<{
  message: string;
  pairs: number;
}> {}

/**
 * Retirement can change which version answers for a whole language group.
 * Count each possible target once across the locked page. The lateral scan
 * can stop on the cited-page index even for a single very popular decision.
 */
const checkAliasPage = async (
  tx: ExclusiveCitationGraphTransaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
  pairs: number,
) => {
  const [row] = executedRows(
    await tx.execute(sql`
    WITH named AS (
      SELECT unnest(string_to_array(${decisionIds.join(",")}, ',')::uuid[]) AS id
    ), targets AS (
      SELECT id FROM named
      UNION
      SELECT member.id
        FROM named
        JOIN case_law_decisions held ON held.id = named.id
        JOIN case_law_decisions member ON member.language_group_key = held.language_group_key
    )
    SELECT count(*)::int AS edges FROM (
      SELECT 1 FROM targets t
      CROSS JOIN LATERAL (
        SELECT 1 FROM case_law_citations c
         WHERE c.cited_decision_id = t.id
         LIMIT ${ALIAS_PAGE_EDGE_LIMIT + 1}
      ) incoming
      LIMIT ${ALIAS_PAGE_EDGE_LIMIT + 1}
    ) probe`),
  );
  if (!isRecord(row)) {
    panic("Missing alias page citation count");
  }
  if (reportCount(row, "edges") <= ALIAS_PAGE_EDGE_LIMIT) {
    return;
  }
  const message = `Alias page covers more than ${ALIAS_PAGE_EDGE_LIMIT.toLocaleString("en-US")} citation edges`;
  if (pairs > 1) {
    throw new AliasPageTooLarge({
      message: `${message}. Rerun with a smaller page (--limit for republications, --page for twins).`,
      pairs,
    });
  }
  console.warn(`${message}. Processing one pair alone.`);
};

/**
 * Run the one statement that makes or removes aliases of `pairs`, and decide
 * the citations it moves again. Their links are kept until the walk answers:
 * most still hold, and a batch would otherwise blank them all at once.
 */
const writeAliases = async (
  tx: ExclusiveCitationGraphTransaction,
  pairs: readonly DecisionAliasPair[],
  statement: SQL,
): Promise<unknown[]> => {
  const decisionIds = pairs.flatMap(({ canonical, duplicate }) => [
    canonical.id,
    duplicate.id,
  ]);
  await checkAliasPage(tx, decisionIds, pairs.length);
  await lockCaseLawAliasSources(tx, decisionIds);
  // A first withdrawal mark takes only its row lock, outside the graph.
  await lockCaseLawDecisionRows({ tx, decisionIds });
  const { value } = await writeDecisionResolution(
    tx,
    decisionIds,
    async (write) => ({
      value: executedRows(await write.execute(statement)),
      written: new Set(decisionIds),
    }),
    // `retired_at` is nothing the citation statistics count by.
    { countedInputs: "kept", holderReopen: "keep-links" },
  );
  return value;
};

/**
 * Apply one selected page atomically. No decision or identity row is
 * inserted. An alias moves what resolution reads, so the page runs under an
 * exclusive graph admission, taken before the republication lock.
 *
 * The candidates were selected before this transaction, so each pair is
 * checked again here, as its kind says, and one that no longer holds is
 * skipped. Writers of the columns compared, and inserts of decisions, are
 * admitted to the graph, so none runs beside the check. Reconciliation
 * reuses the source locks taken before the decision rows in writeAliases.
 *
 * A retired copy stops answering citations and its canonical decision starts
 * to answer for it, so the write goes through the resolution write owner,
 * which decides the citations either one may answer differently again.
 */
export const applyRepublishedDecisionBatch = async (
  tx: ExclusiveCitationGraphTransaction,
  kind: RepublishedPairKind,
  candidates: readonly DecisionAliasPair[],
  reconcile: Reconcile,
): Promise<ApplyRepublishedDecisionOutcome[]> => {
  if (candidates.length === 0) {
    return [];
  }
  await lockCaseLawRepublication({ tx, mode: "exclusive" });
  const pairState = pairStateSql(
    sql`requested.retired_id`,
    sql`requested.canonical_id`,
  );
  const requested = await requestedPairsSql(tx, kind, candidates);
  const rows = await writeAliases(
    tx,
    candidates,
    sql`
      WITH requested AS MATERIALIZED (${requested}
      ), pairs AS MATERIALIZED (
        SELECT requested.retired_id, requested.canonical_id,
               retired.redacted_at IS NOT NULL OR canonical.redacted_at IS NOT NULL AS erased,
               ${pairState.survivor} AS survivor,
               ${pairState.alreadyRetired} AS already_retired,
               ${pairState.actionable} AS actionable,
               ${stillMatchesSql(kind.type)} AS still_matches
          FROM requested
          JOIN case_law_decisions retired ON retired.id = requested.retired_id
          JOIN case_law_decisions canonical ON canonical.id = requested.canonical_id
      ), moved AS (
        UPDATE case_law_decision_source_identities identity
           SET decision_id = pair.canonical_id
          FROM pairs pair
         WHERE NOT pair.erased
           AND pair.actionable
           AND pair.still_matches
           AND identity.decision_id = pair.retired_id
        RETURNING pair.retired_id, pair.canonical_id,
                  identity.source_id, identity.source_document_id
      ), aliases AS (
        INSERT INTO case_law_decision_aliases
          (retired_decision_id, canonical_decision_id, pair_kind)
        SELECT DISTINCT retired_id, canonical_id, ${storedPairKindOf(kind)}
          FROM moved
        RETURNING retired_decision_id
      ), moved_identities AS (
        INSERT INTO case_law_decision_alias_moved_identities
          (retired_decision_id, source_id, source_document_id)
        SELECT moved.retired_id, moved.source_id, moved.source_document_id
          FROM moved
          JOIN aliases ON aliases.retired_decision_id = moved.retired_id
        RETURNING retired_decision_id
      )
      SELECT pairs.retired_id AS "retiredId", pairs.erased AS "skippedErased",
             pairs.survivor AS "survivor", pairs.already_retired AS "alreadyRetired",
             NOT pairs.still_matches AS "changed"
        FROM pairs
        LEFT JOIN aliases ON aliases.retired_decision_id = pairs.retired_id
       WHERE (SELECT count(*) FROM moved_identities) >= 0
         AND (pairs.erased OR pairs.survivor OR pairs.already_retired
              OR NOT pairs.still_matches
              OR aliases.retired_decision_id IS NOT NULL)
       ORDER BY pairs.retired_id
    `,
  );
  const appliedIds = new Set<string>();
  const outcomes: ApplyRepublishedDecisionOutcome[] = [];
  for (const row of rows) {
    if (
      !isRecord(row) ||
      typeof row["retiredId"] !== "string" ||
      typeof row["skippedErased"] !== "boolean"
    ) {
      return panic("Republished-decision apply returned an invalid row");
    }
    const retiredId = brandPersistedCaseLawDecisionId(row["retiredId"]);
    if (row["survivor"] === true) {
      outcomes.push({ type: "separate_alias_group_survivor", retiredId });
      continue;
    }
    if (row["alreadyRetired"] === true) {
      outcomes.push({ type: "separate_already_retired", retiredId });
      continue;
    }
    if (row["skippedErased"]) {
      outcomes.push({ type: "skipped_erased", retiredId });
      continue;
    }
    if (row["changed"] === true) {
      outcomes.push({ type: "skipped_changed", retiredId });
      continue;
    }
    appliedIds.add(retiredId);
    outcomes.push({ type: "linked", retiredId });
  }
  const applied = candidates.filter(({ duplicate }) =>
    appliedIds.has(duplicate.id),
  );
  if (applied.length > 0) {
    await reconcile(applied, "apply");
  }
  return outcomes;
};

/** The aliases a reversal takes: the next page of its kind, or named pairs. */
export type ReverseScope =
  | { type: "page"; limit: number }
  | { type: "pairs"; pairs: readonly DecisionAliasPair[] };

/**
 * The aliases of one kind a reversal may take, as a query: each pair, and
 * what refuses it. `taken` is a condition on the alias `a`.
 */
const reversibleAliasesSql = (
  pairKind: CaseLawDecisionAliasPairKind,
  taken: SQL,
): SQL => sql`
      SELECT a.retired_decision_id, a.canonical_decision_id,
             (canonical.redacted_at IS NOT NULL OR retired.redacted_at IS NOT NULL) AS either_erased,
             (canonical.text_withdrawn_at IS NOT NULL OR retired.text_withdrawn_at IS NOT NULL) AS withdrawn,
             -- All or nothing: one moved identity removed or reassigned since
             -- apply leaves the pair aliased, with its recovery record intact.
             EXISTS (SELECT 1
                       FROM case_law_decision_alias_moved_identities m
                      WHERE m.retired_decision_id = a.retired_decision_id
                        AND NOT EXISTS (
                          SELECT 1
                            FROM case_law_decision_source_identities i
                           WHERE i.source_id = m.source_id
                             AND i.source_document_id = m.source_document_id
                             AND i.decision_id = a.canonical_decision_id
                        )) AS unrestorable
        FROM case_law_decision_aliases a
        JOIN case_law_decisions retired ON retired.id = a.retired_decision_id
        JOIN case_law_decisions canonical ON canonical.id = a.canonical_decision_id
       WHERE a.pair_kind = ${pairKind}
         AND ${taken}
         AND ${joinsItsSourcesSql(pairKind)}
         AND EXISTS (SELECT 1 FROM case_law_decision_alias_moved_identities m
                      WHERE m.retired_decision_id = a.retired_decision_id)`;

/** A reversal row, with the pair it names. */
const reversalRowOf = (
  value: unknown,
): { pair: DecisionAliasPair; row: Record<string, unknown> } => {
  if (
    !isRecord(value) ||
    typeof value["retiredId"] !== "string" ||
    typeof value["canonicalId"] !== "string"
  ) {
    return panic(
      "Republished-decision reverse selection returned an invalid row",
    );
  }
  return {
    pair: {
      canonical: { id: brandPersistedCaseLawDecisionId(value["canonicalId"]) },
      duplicate: { id: brandPersistedCaseLawDecisionId(value["retiredId"]) },
    },
    row: value,
  };
};

/**
 * The pairs a reversal takes. The resolution write reads its decisions before
 * the aliases go, so a page is named first; the republication lock the caller
 * holds keeps it as named.
 */
const pairsToReverse = async (
  tx: ExclusiveCitationGraphTransaction,
  pairKind: CaseLawDecisionAliasPairKind,
  scope: ReverseScope,
): Promise<readonly DecisionAliasPair[]> => {
  switch (scope.type) {
    case "page":
      return executedRows(
        await tx.execute(sql`
          SELECT retired_decision_id AS "retiredId",
                 canonical_decision_id AS "canonicalId"
            FROM (${reversibleAliasesSql(pairKind, sql`true`)}) reversible
           ORDER BY either_erased, withdrawn, unrestorable, retired_decision_id
           LIMIT ${scope.limit}`),
      ).map((value) => reversalRowOf(value).pair);
    case "pairs":
      return scope.pairs;
    default:
      scope satisfies never;
      return panic(`Unhandled reverse scope: ${String(scope)}`);
  }
};

/**
 * Undo aliases of one pair kind, as `scope` bounds them, and restore
 * identities to their stored owner, under an exclusive graph admission like
 * apply. An alias of another kind is never taken.
 */
export const reverseRepublishedDecisionBatch = async (
  tx: ExclusiveCitationGraphTransaction,
  pairKind: CaseLawDecisionAliasPairKind,
  scope: ReverseScope,
  reconcile: Reconcile,
): Promise<ReverseRepublishedDecisionOutcome[]> => {
  // Like apply: the erasure check below stays valid for the whole page only
  // while no erasure can run beside it.
  await lockCaseLawRepublication({ tx, mode: "exclusive" });
  const pairs = await pairsToReverse(tx, pairKind, scope);
  if (pairs.length === 0) {
    return [];
  }
  const named = sql`(a.retired_decision_id, a.canonical_decision_id) IN (
    SELECT retired_id, canonical_id
      FROM unnest(
        ${decisionIdArray(pairs, "duplicate")},
        ${decisionIdArray(pairs, "canonical")}
      ) AS named(retired_id, canonical_id))`;
  const rows = await writeAliases(
    tx,
    pairs,
    sql`
    WITH selected AS MATERIALIZED (${reversibleAliasesSql(pairKind, named)}
    ), restored AS (
      UPDATE case_law_decision_source_identities identity
         SET decision_id = selected.retired_decision_id
        FROM selected
       WHERE NOT selected.either_erased
         AND NOT selected.withdrawn
         AND NOT selected.unrestorable
         AND identity.decision_id = selected.canonical_decision_id
         AND (identity.source_id, identity.source_document_id) IN (
           SELECT moved.source_id, moved.source_document_id
             FROM case_law_decision_alias_moved_identities moved
            WHERE moved.retired_decision_id = selected.retired_decision_id
         )
      RETURNING selected.retired_decision_id
    ), restored_page AS (
      SELECT DISTINCT retired_decision_id FROM restored
    ), deleted AS (
      DELETE FROM case_law_decision_aliases alias
       USING selected, restored_page
       WHERE alias.retired_decision_id = selected.retired_decision_id
         AND restored_page.retired_decision_id = selected.retired_decision_id
      RETURNING selected.retired_decision_id AS "retiredId"
    )
    SELECT selected.retired_decision_id AS "retiredId",
           selected.canonical_decision_id AS "canonicalId",
           selected.withdrawn,
           selected.either_erased AS "refusedErased",
           deleted."retiredId" IS NOT NULL AS "aliasDeleted"
      FROM selected
      LEFT JOIN deleted
        ON deleted."retiredId" = selected.retired_decision_id
     ORDER BY selected.retired_decision_id
  `,
  );
  const reversed: DecisionAliasPair[] = [];
  const outcomes: ReverseRepublishedDecisionOutcome[] = [];
  for (const value of rows) {
    const { pair, row } = reversalRowOf(value);
    const retiredId = pair.duplicate.id;
    if (row["refusedErased"] === true) {
      outcomes.push({ type: "refused_erased", retiredId });
      continue;
    }
    if (row["withdrawn"] === true) {
      outcomes.push({ type: "refused_withdrawn", retiredId });
      continue;
    }
    // Only a deleted alias is a reversal; an unrestorable pair keeps its alias
    // and must not be reconciled as live.
    if (row["aliasDeleted"] !== true) {
      outcomes.push({ type: "refused_unrestorable", retiredId });
      continue;
    }
    reversed.push(pair);
    outcomes.push({ type: "reversed", retiredId });
  }
  if (reversed.length > 0) {
    await reconcile(reversed, "reverse");
  }
  return outcomes;
};

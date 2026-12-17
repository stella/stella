/**
 * The rows one absorption reads and writes, and the one lock it takes on them.
 *
 * An absorption writes the row's record, moves the rows that name the row,
 * and the database checks the decision it goes into
 * (`case_law_decision_absorption_one_hop`). A writer that took one of these
 * after another would hold a later id while it waits for an earlier one, and
 * an erasure or a removal working through the same rows in id order would
 * wait for it in turn. So every absorption names all of them here first, and
 * takes them in one statement, in id order, each in the strongest mode any
 * later statement of the transaction needs.
 */
import { panic } from "better-result";
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

import { caseLawDecisions, caseLawDecisionSupplements } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { observationStillOwns } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { lockSupplementTargets } from "@/api/handlers/case-law/ingestion/supplement-composition";
import type { SupplementTargetKey } from "@/api/handlers/case-law/ingestion/supplement-composition";
import type { SafeId } from "@/api/lib/branded-types";
import type { ExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  absorbedAnchorPrefix,
  DECISION_ABSORBED_ROWS_MAX,
  decisionAbsorbedIntoSql,
  decisionAbsorptionSql,
  readDecisionAbsorption,
} from "@/api/lib/case-law/decision-absorption";
import { lockCaseLawDecisionRowsForRemoval } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  absorptionDestinationsSql,
  rowsReservedInSql,
} from "@/api/lib/legal-search/withdrawal-hold-store";
import {
  brandPersistedCaseLawDecisionId,
  brandPersistedCaseLawSourceId,
} from "@/api/lib/safe-id-boundaries";

type AbsorptionTarget = {
  decisionId: SafeId<"caseLawDecision">;
  outerAnchorPrefix: string;
};

/**
 * Where a supplement of `judgmentId` is read: the judgment, or the decision
 * the judgment itself went into, with the prefix the judgment's anchors take
 * there. A record names that last decision, so one hop always opens it.
 */
export const absorptionTargetOf = async (
  tx: Pick<Transaction, "select">,
  judgmentId: SafeId<"caseLawDecision">,
): Promise<AbsorptionTarget> => {
  const judgment = (
    await tx
      .select({ absorption: decisionAbsorptionSql(caseLawDecisions.metadata) })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, judgmentId))
      .limit(1)
  ).at(0);
  const absorption = readDecisionAbsorption(judgment?.absorption);
  return absorption === null
    ? { decisionId: judgmentId, outerAnchorPrefix: "" }
    : {
        decisionId: absorption.decisionId,
        outerAnchorPrefix: absorbedAnchorPrefix(absorption),
      };
};

/** The absorbed rows that name one of two decisions. */
const rowsNamingEither = (
  tx: Pick<Transaction, "select">,
  decisionIds: readonly [SafeId<"caseLawDecision">, SafeId<"caseLawDecision">],
) => {
  const namedBy = decisionAbsorbedIntoSql(caseLawDecisions.metadata);
  return tx
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(or(...decisionIds.map((id) => eq(namedBy, id))));
};

/**
 * Every decision a supplement of `judgmentId` ends up in, in id order: the
 * judgment, and, for each one that is absorbed or whose absorption is pending,
 * the decision that one goes into.
 */
export const absorptionDestinations = async (
  tx: Pick<Transaction, "select">,
  judgmentId: SafeId<"caseLawDecision">,
): Promise<readonly SafeId<"caseLawDecision">[]> => {
  const read = await readBounded(
    tx
      .select({ id: sql<string>`destination.id` })
      .from(
        sql`(${absorptionDestinationsSql(sql`${judgmentId}`)}) AS destination`,
      )
      .orderBy(sql`destination.id`),
    DECISION_ABSORBED_ROWS_MAX,
  );
  return read.type === "overflow"
    ? panic("A supplement ends up in more decisions than one takes rows")
    : read.rows.map(({ id }) => brandPersistedCaseLawDecisionId(id));
};

/**
 * As SQL: the rows that go where this decision goes, as `id`: those absorbed
 * into it, and those whose pending absorption will bring them there.
 */
const rowsAlongSql = (decisionId: SQLWrapper): SQL => sql`
              SELECT ${caseLawDecisions.id} AS id
                FROM ${caseLawDecisions}
               WHERE ${decisionAbsorbedIntoSql(caseLawDecisions.metadata)} = ${decisionId}::text
              UNION ALL
              ${rowsReservedInSql(decisionId)}`;

/** A supplement's own row, and the judgment that holds the supplement. */
export type StandingSupplement = {
  rowId: SafeId<"caseLawDecision">;
  judgmentId: SafeId<"caseLawDecision">;
};

/**
 * As SQL: the recursive `works (id)` of these decisions, every row that goes
 * into one of them included.
 */
const worksSql = (
  decisionIds: readonly SafeId<"caseLawDecision">[],
): SQL => sql`
        WITH RECURSIVE works (id) AS (
          SELECT unnest(string_to_array(${decisionIds.join(",")}, ',')::uuid[])
          UNION
          SELECT along.id
            FROM works
            CROSS JOIN LATERAL (${rowsAlongSql(sql`works.id`)}) along
        )`;

/**
 * The most dockets one redaction locks for its supplements: the dockets of
 * one decision, the rows that went into it, and their supplements.
 */
const SUPPLEMENT_DOCKETS_MAX = 2 * DECISION_ABSORBED_ROWS_MAX;

/** How often the dockets are read again when a read finds one more. */
export const SUPPLEMENT_DOCKET_READS_MAX = 4;

/**
 * The most standing supplements one redaction withholds for each decision it
 * takes down. A read past it fails the redaction before anything is written,
 * so no supplement is left public beside a decision taken down.
 */
export const STANDING_SUPPLEMENTS_PER_DECISION_MAX = 1000;

const docketKeyText = ({
  sourceId,
  court,
  caseNumber,
  language,
}: SupplementTargetKey): string =>
  `${sourceId}:${court}:${caseNumber}:${language}`;

/** The dockets of these decisions, of the rows along them, and of their supplements. */
const supplementDocketsOf = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<readonly SupplementTargetKey[]> => {
  const read = await readBounded(
    tx
      .select({
        sourceId: sql<string>`docket.source_id`,
        court: sql<string>`docket.court`,
        caseNumber: sql<string>`docket.case_number`,
        language: sql<string>`docket.language`,
      })
      .from(
        sql`(
          ${worksSql(decisionIds)}
          SELECT decision.source_id, decision.court, decision.case_number, decision.language
            FROM works
            JOIN ${caseLawDecisions} decision ON decision.id = works.id
          UNION
          SELECT supplement.source_id, supplement.court, supplement.case_number, supplement.language
            FROM works
            JOIN ${caseLawDecisionSupplements} supplement
              ON supplement.decision_id = works.id
        ) AS docket`,
      )
      .orderBy(
        sql`docket.source_id, docket.court, docket.case_number, docket.language`,
      ),
    SUPPLEMENT_DOCKETS_MAX,
  );
  return read.type === "overflow"
    ? panic("A redaction reaches more supplement dockets than it locks")
    : read.rows.map(({ sourceId, court, caseNumber, language }) => ({
        sourceId: brandPersistedCaseLawSourceId(sourceId),
        court,
        caseNumber,
        language,
      }));
};

/**
 * Take the docket lock (`lockSupplementTargets`) of every supplement these
 * decisions hold, and of every row that goes into one of them, before the
 * supplements are read: a placement moves a supplement only under its
 * docket's lock, so what is read after this stays as read until the
 * transaction ends. A docket read only once one is held is taken too; false
 * when the dockets still move after `SUPPLEMENT_DOCKET_READS_MAX` reads.
 * Taken under the citation graph, before any source or decision row lock:
 * a placement holds its docket while it writes the supplement's row.
 */
export const lockSupplementDocketsTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<boolean> => {
  const held = new Set<string>();
  return await settlesWithinRounds(async () => {
    const fresh = (await supplementDocketsOf(tx, decisionIds)).filter(
      (docket) => !held.has(docketKeyText(docket)),
    );
    if (fresh.length === 0) {
      return "settled";
    }
    await lockSupplementTargets(tx, fresh);
    for (const docket of fresh) {
      held.add(docketKeyText(docket));
    }
    return "moved";
  });
};

/**
 * Runs `round` until one reports `settled`: true then, false once
 * `SUPPLEMENT_DOCKET_READS_MAX` rounds have all moved, without a further one.
 */
export const settlesWithinRounds = async (
  round: () => Promise<"settled" | "moved">,
): Promise<boolean> => {
  for (let read = 0; read < SUPPLEMENT_DOCKET_READS_MAX; read += 1) {
    // db-await-in-loop: each read follows the locks the one before it took
    if ((await round()) === "settled") {
      return true;
    }
  }
  return false;
};

/**
 * The supplements of these decisions, and of every row that goes into one of
 * them, whose own row still stands: neither absorbed, nor on its way there
 * under a pending hold, nor taken down itself. Read under the citation graph,
 * which every absorption and every redaction holds, and under the dockets'
 * locks (`lockSupplementDocketsTx`), which every placement holds.
 */
export const standingSupplementsOf = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<readonly StandingSupplement[]> => {
  // Every standing supplement is needed: one left out would stay public
  // beside the decision taken down, so a read past the cap fails instead.
  const read = await readBounded(
    tx
      .select({
        rowId: sql<string>`standing.row_id`,
        judgmentId: sql<string>`standing.judgment_id`,
      })
      .from(
        sql`(
          ${worksSql(decisionIds)}
          SELECT ${caseLawDecisions.id} AS row_id, works.id AS judgment_id
            FROM works
            JOIN ${caseLawDecisionSupplements}
              ON ${caseLawDecisionSupplements.decisionId} = works.id
            JOIN ${caseLawDecisions}
              ON ${caseLawDecisions.sourceId} = ${caseLawDecisionSupplements.sourceId}
             AND ${caseLawDecisions.sourceDocumentId} = ${caseLawDecisionSupplements.sourceDocumentId}
           WHERE ${caseLawDecisions.redactedAt} IS NULL
             AND ${caseLawDecisions.id} NOT IN (SELECT works.id FROM works)
        ) AS standing`,
      )
      .orderBy(sql`standing.row_id, standing.judgment_id`),
    STANDING_SUPPLEMENTS_PER_DECISION_MAX * decisionIds.length,
  );
  return read.type === "overflow"
    ? panic("A redaction reaches more standing supplements than it withholds")
    : read.rows.map(({ rowId, judgmentId }) => ({
        rowId: brandPersistedCaseLawDecisionId(rowId),
        judgmentId: brandPersistedCaseLawDecisionId(judgmentId),
      }));
};

/** Whether two reads of `standingSupplementsOf` found the same supplements. */
export const sameStandingSupplements = (
  read: readonly StandingSupplement[],
  again: readonly StandingSupplement[],
): boolean =>
  read.length === again.length &&
  read.every(
    ({ rowId, judgmentId }, index) =>
      again[index]?.rowId === rowId && again[index].judgmentId === judgmentId,
  );

/**
 * Whether a decision an absorption into the judgment ends up in is redacted.
 * Asked under the citation graph, which every redaction holds too.
 */
export const absorptionMeetsRedaction = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  judgmentId: SafeId<"caseLawDecision">,
): Promise<boolean> => {
  const destinations = await absorptionDestinations(tx, judgmentId);
  const redacted = await tx
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(
      and(
        inArray(caseLawDecisions.id, [...destinations]),
        isNotNull(caseLawDecisions.redactedAt),
      ),
    )
    .limit(1);
  return redacted.length > 0;
};

/**
 * Whether the row still stands as the observation left it: neither absorbed
 * nor taken down, and written by no later observation, which places the
 * supplement itself. Asked under the row's lock.
 */
export const supplementRowStands = async (
  tx: Pick<Transaction, "select">,
  rowId: SafeId<"caseLawDecision">,
  observationOrder: bigint,
): Promise<boolean> => {
  const row = (
    await tx
      .select({
        sourceObservationOrder: caseLawDecisions.sourceObservationOrder,
      })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.id, rowId),
          isNull(caseLawDecisions.redactedAt),
          isNull(decisionAbsorptionSql(caseLawDecisions.metadata)),
        ),
      )
      .limit(1)
  ).at(0);
  return observationStillOwns(row, observationOrder);
};

/** Why an absorption is refused a place, or null when it has one. */
export type AbsorptionPlaceRefusal =
  /** A destination is gone, or is the row itself: there is nowhere to go. */
  | "no-destination"
  /** A destination went elsewhere before it was locked; ask again. */
  | "moved"
  /** A destination takes no more rows (`DECISION_ABSORBED_ROWS_MAX`). */
  | "full";

/**
 * Whether every decision a row ends up in has a place for it. Taken places
 * are the rows absorbed into the decision and the rows whose pending
 * absorption will bring them there, each with the rows that go along with it;
 * the row counts with its own. Asked in the transaction that records the
 * row's hold, which takes the place, and under the locks of the row and of
 * every destination. Any other absorption that would take a place in one of
 * them holds the same lock, so a place given here is still free at the
 * absorption's last write. `ABSORBED_ROWS_MAX_CONSTRAINT` holds every other
 * writer to the bound.
 */
export const absorptionPlaceRefusal = async (
  tx: Pick<Transaction, "select">,
  {
    rowId,
    judgmentId,
    destinations,
  }: {
    rowId: SafeId<"caseLawDecision">;
    judgmentId: SafeId<"caseLawDecision">;
    /** `absorptionDestinations` as read before the lock, locked now. */
    destinations: readonly SafeId<"caseLawDecision">[];
  },
): Promise<AbsorptionPlaceRefusal | null> => {
  const now = await absorptionDestinations(tx, judgmentId);
  if (now.join(",") !== destinations.join(",")) {
    return "moved";
  }
  const standing = await tx
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, [...destinations]))
    .limit(destinations.length);
  if (standing.length < destinations.length || destinations.includes(rowId)) {
    return "no-destination";
  }
  const overfull = await tx
    .select({ id: sql<string>`overfull.id` })
    .from(
      sql`(
        WITH RECURSIVE taken (destination, id) AS (
          SELECT destination.id, start.id
            FROM ${caseLawDecisions} destination
            CROSS JOIN LATERAL (VALUES (destination.id), (${rowId}::uuid)) AS start (id)
           WHERE destination.id IN (${sql.join(
             destinations.map((id) => sql`${id}::uuid`),
             sql`, `,
           )})
          UNION
          SELECT taken.destination, along.id
            FROM taken
            CROSS JOIN LATERAL (${rowsAlongSql(sql`taken.id`)}) along
        )
        SELECT taken.destination AS id
          FROM taken
         WHERE taken.id <> taken.destination
         GROUP BY taken.destination
        HAVING count(*) > ${DECISION_ABSORBED_ROWS_MAX}
      ) AS overfull`,
    )
    .limit(1);
  return overfull.length === 0 ? null : "full";
};

/**
 * Lock the row an absorption takes, the judgment it is placed in, the
 * decision it goes into, every row that names the first or the last, and the
 * decisions the row's citations lead to or come from
 * (`lockCaseLawDecisionRowsForRemoval`), and answer the decision it goes
 * into; null when that decision is gone. The
 * graph is held exclusive and every record is written under it, so the rows
 * read before the lock are the rows that name them after it.
 */
export const lockAbsorptionRowsTx = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  {
    rowId,
    judgmentId,
  }: {
    rowId: SafeId<"caseLawDecision">;
    judgmentId: SafeId<"caseLawDecision">;
  },
): Promise<AbsorptionTarget | null> => {
  const target = await absorptionTargetOf(tx, judgmentId);
  const namingRows = await rowsNamingEither(tx, [rowId, target.decisionId]);
  // The row leaves publication: its neighbours are locked with it.
  await lockCaseLawDecisionRowsForRemoval({
    tx,
    decisionIds: [rowId],
    alongside: [
      judgmentId,
      target.decisionId,
      ...namingRows.map(({ id }) => id),
    ],
  });
  // A removal takes no part in the graph's admission, so the decision may
  // have gone while the lock waited for it.
  const held = await tx
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, target.decisionId))
    .limit(1);
  return held.length === 0 ? null : target;
};

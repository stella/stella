import { and, inArray, isNull, not, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawDroppedCopies,
  caseLawHeldDecisionAttachments,
  caseLawSavedStates,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readDecisionIdsWithRetiredTx } from "@/api/lib/case-law/decision-alias";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { PACKED_LOCATION_PREFIX } from "@/api/lib/legal-search/corpus-location";
import {
  writeCaseLawRedactionTombstonesTx,
  writeCaseLawWithdrawalTombstonesTx,
} from "@/api/lib/legal-search/corpus-tombstones";

/**
 * The copies of a decision's text that no row names any more.
 *
 * Triggers record every address a row stops naming (`caseLawDroppedCopies`),
 * and a replacing load records where it saves a former row
 * (`caseLawSavedStates`). An erasure reaches both from here, in the
 * transaction that erases the row and under its lock: whoever would add a
 * copy either committed first and is seen, or waits and finds the row erased.
 *
 * What a pack holds is denied at once and its record becomes the tombstone. A
 * standalone object and a saved state are owed a removal; their record stays
 * until the scheduled task has done it.
 */

/** A publisher document, by the key a record has before it has a decision. */
export type CaseLawPublisherDocument = {
  sourceId: SafeId<"caseLawSource">;
  sourceDocumentId: string;
};

/** What an erasure still owes once its transaction commits. */
export type OwedCaseLawCopies = { objects: number; savedStates: number };

const isPacked = sql`starts_with(${caseLawDroppedCopies.address}, ${PACKED_LOCATION_PREFIX})`;

const removalOwedNow = {
  owedSince: sql`now()`,
  nextAttemptAt: sql`now()`,
};

/** Deny the packed copies `matched` selects, and owe the others a removal. */
const takeDroppedCopiesTx = async (
  tx: Transaction,
  matched: SQL,
): Promise<{ denied: string[]; owed: number }> => {
  // audit: skip — erasure bookkeeping; the removal it belongs to is audited in case_law_index_jobs
  const packed = await tx
    .delete(caseLawDroppedCopies)
    .where(and(sql`${caseLawDroppedCopies.id} IN (${matched})`, isPacked))
    .returning({ address: caseLawDroppedCopies.address });
  const owe = replayWrite(caseLawDroppedCopies, removalOwedNow);
  const owed = await tx
    .update(caseLawDroppedCopies)
    .set(owe.set)
    .where(
      and(
        owe.setWhere,
        sql`${caseLawDroppedCopies.id} IN (${matched})`,
        not(isPacked),
        isNull(caseLawDroppedCopies.owedSince),
      ),
    )
    .returning({ id: caseLawDroppedCopies.id });
  return { denied: packed.map(({ address }) => address), owed: owed.length };
};

/** Of the table under the name `dropped`. */
const droppedByOneOf = (decisionIds: readonly SafeId<"caseLawDecision">[]) =>
  sql`dropped.decision_id IN (${sql.join(
    decisionIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})`;

type EraseCaseLawCopiesOptions = {
  decisionId: SafeId<"caseLawDecision">;
  /** Documents the erasure has taken off the decision already. */
  documents: readonly CaseLawPublisherDocument[];
};

/**
 * Deny or owe every former copy of a decision an erasure takes down: those of
 * its own row and of each id retired into it, and those of every publisher
 * document it or its attachments stand for. Called after the erasure's own
 * writes, so what they made the rows stop naming is taken with the rest.
 */
export const eraseCaseLawCopiesTx = async (
  tx: Transaction,
  { decisionId, documents }: EraseCaseLawCopiesOptions,
): Promise<OwedCaseLawCopies> => {
  const decisionIds = await readDecisionIdsWithRetiredTx(tx, decisionId);
  const taken = documents.map(
    ({ sourceId, sourceDocumentId }) =>
      sql`UNION SELECT ${sourceId}::uuid, ${sourceDocumentId}::text`,
  );
  // One branch per index: an OR over both keys would read the whole table.
  const { denied, owed } = await takeDroppedCopiesTx(
    tx,
    sql`
      SELECT dropped.id FROM ${caseLawDroppedCopies} AS dropped
      WHERE ${droppedByOneOf(decisionIds)}
      UNION
      SELECT dropped.id FROM (
        SELECT ${caseLawDecisions.sourceId} AS source_id,
               ${caseLawDecisions.sourceDocumentId}::text AS source_document_id
        FROM ${caseLawDecisions}
        WHERE ${inArray(caseLawDecisions.id, decisionIds)}
        UNION
        SELECT ${caseLawDecisionSourceIdentities.sourceId}, ${caseLawDecisionSourceIdentities.sourceDocumentId}
        FROM ${caseLawDecisionSourceIdentities}
        WHERE ${inArray(caseLawDecisionSourceIdentities.decisionId, decisionIds)}
        UNION
        SELECT ${caseLawHeldDecisionAttachments.sourceId}, ${caseLawHeldDecisionAttachments.sourceDocumentId}
        FROM ${caseLawHeldDecisionAttachments}
        WHERE ${inArray(caseLawHeldDecisionAttachments.hostDecisionId, decisionIds)}
        ${sql.join(taken, sql` `)}
      ) AS document
      JOIN ${caseLawDroppedCopies} AS dropped
        ON dropped.source_id = document.source_id
       AND dropped.source_document_id = document.source_document_id
    `,
  );
  await writeCaseLawRedactionTombstonesTx(tx, {
    decisionId,
    addresses: denied,
  });
  // audit: skip — erasure bookkeeping; the removal it belongs to is audited in case_law_index_jobs
  const owe = replayWrite(caseLawSavedStates, removalOwedNow);
  const savedStates = await tx
    .update(caseLawSavedStates)
    .set(owe.set)
    .where(
      and(
        owe.setWhere,
        inArray(caseLawSavedStates.decisionId, decisionIds),
        isNull(caseLawSavedStates.owedSince),
      ),
    )
    .returning({ saveKey: caseLawSavedStates.saveKey });
  return { objects: owed, savedStates: savedStates.length };
};

/**
 * Deny or owe the former text, sections and trees of a decision whose text
 * its publisher withdrew. The publisher's originals stay, as the row's own do,
 * and so does a saved state: it names addresses, which are denied here.
 */
export const withdrawCaseLawTextCopiesTx = async (
  tx: Transaction,
  decisionId: SafeId<"caseLawDecision">,
): Promise<void> => {
  const { denied } = await takeDroppedCopiesTx(
    tx,
    sql`
      SELECT dropped.id FROM ${caseLawDroppedCopies} AS dropped
      WHERE ${droppedByOneOf(await readDecisionIdsWithRetiredTx(tx, decisionId))}
        AND dropped.kind IN ('text', 'sections', 'ast')
    `,
  );
  await writeCaseLawWithdrawalTombstonesTx(tx, {
    decisionId,
    addresses: denied,
  });
};

/**
 * Record, before a load uploads it, that the save at `saveKey` will hold these
 * decisions' rows. The caller holds the rows against an erasure.
 */
export const recordCaseLawSavedStatesTx = async (
  tx: Transaction,
  {
    decisionIds,
    saveKey,
  }: {
    decisionIds: readonly SafeId<"caseLawDecision">[];
    saveKey: string;
  },
): Promise<void> => {
  // audit: skip — background case-law load bookkeeping; public case-law data
  await tx
    .insert(caseLawSavedStates)
    .values(decisionIds.map((decisionId) => ({ decisionId, saveKey })));
};

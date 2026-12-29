import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  not,
  type SQL,
} from "drizzle-orm";

import { DEFERRED_DOCUMENT_ADAPTER_KEYS } from "@stll/case-law-ingestion-core/adapter-manifest";

import {
  caseLawCorpusTombstones,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { decisionTextReadableSql } from "@/api/lib/case-law/decision-text-availability";
import { runDecisionWriteExtension } from "@/api/lib/case-law/decision-write-extension";
import { loadableDecisionSql } from "@/api/lib/case-law/loadable-decision";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { lockCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";
import {
  movedPackDecisionIds,
  packPointerChange,
  recordCorpusPackRefsTx,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { recordCorpusWithdrawalAuditEvent } from "@/api/lib/legal-search/corpus-index-job-audit";
import { lockActiveCorpusProjectionSourceByIdTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { synchronizeLockedCaseLawProjectionBatchTx } from "@/api/lib/legal-search/corpus-index-projection-quarantine";
import { corpusTombstoneReaderForTx } from "@/api/lib/legal-search/corpus-tombstones";
import { storesNoCorpusDocumentSql } from "@/api/lib/legal-search/sk-document-pending-sql";

/**
 * The way back into the deferred document queue for a decision whose stored
 * copy readers refuse.
 *
 * The queue hands out decisions that store no document, and its indexes can
 * only say that from the decision's own columns: a row that still names a
 * refused copy looks stored. A publisher whose documents are fetched later
 * sends none with a refresh, so nothing else would store such a decision
 * again. This step takes the refused pointers off the row, and the queue then
 * fetches the document at its own pace.
 *
 * It starts from the refusals, which are few, and leaves three kinds of row
 * alone: one that still serves any member of its copy, a withdrawn one, which
 * only its withdrawal's owner rebuilds, and a redacted one.
 */

type RefusedCopyPageOptions = {
  after: SafeId<"caseLawDecision"> | null;
  /** Refusals read at most; a copy has one for each of its refused members. */
  limit: number;
};

/**
 * The decisions the next refusals name, in id order and named once for each:
 * a DISTINCT would read on past the page for a decision refused many times.
 */
export const refusedCopyPageQuery = (
  tx: Transaction,
  { after, limit }: RefusedCopyPageOptions,
) =>
  tx
    .select({ id: caseLawCorpusTombstones.decisionId })
    .from(caseLawCorpusTombstones)
    .where(
      after === null
        ? undefined
        : gt(caseLawCorpusTombstones.decisionId, after),
    )
    .orderBy(asc(caseLawCorpusTombstones.decisionId))
    .limit(limit);

/** A row the queue would refill if it stored no document. */
const storesOnlyCorpusDocument = (): SQL | undefined =>
  and(
    decisionTextReadableSql(caseLawDecisions),
    loadableDecisionSql(),
    isNull(caseLawDecisions.fulltext),
    isNull(caseLawDecisions.sections),
    isNotNull(caseLawDecisions.documentUrl),
    not(storesNoCorpusDocumentSql(caseLawDecisions)),
  );

type CorpusServedDecisionsOptions = {
  decisionIds: readonly SafeId<"caseLawDecision">[];
  /** The publishers whose documents are fetched after the decision. */
  adapterKeys: readonly string[];
};

/** Those of these decisions whose document only the corpus holds. */
export const corpusServedDecisionsQuery = (
  tx: Transaction,
  { decisionIds, adapterKeys }: CorpusServedDecisionsOptions,
) =>
  tx
    .select({
      id: caseLawDecisions.id,
      sourceId: caseLawDecisions.sourceId,
      textKey: caseLawDecisions.textS3Key,
      sectionsKey: caseLawDecisions.normalizedS3Key,
      astKey: caseLawDecisions.astS3Key,
    })
    .from(caseLawDecisions)
    .innerJoin(caseLawSources, eq(caseLawSources.id, caseLawDecisions.sourceId))
    .where(
      and(
        inArray(caseLawDecisions.id, [...decisionIds]),
        inArray(caseLawSources.adapterKey, [...adapterKeys]),
        storesOnlyCorpusDocument(),
      ),
    )
    .orderBy(asc(caseLawDecisions.id))
    .limit(decisionIds.length);

type CopyService = "served" | "partly-refused" | "refused";

const copyServiceOf = (
  addresses: readonly string[],
  refused: ReadonlySet<string>,
): CopyService => {
  const count = addresses.filter((address) => refused.has(address)).length;
  if (count === 0) {
    return "served";
  }
  return count === addresses.length ? "refused" : "partly-refused";
};

const readCopyServicesTx = async (
  tx: Transaction,
  options: CorpusServedDecisionsOptions,
) => {
  if (options.decisionIds.length === 0) {
    return [];
  }
  const rows = (await corpusServedDecisionsQuery(tx, options)).map(
    ({ id, sourceId, textKey, sectionsKey, astKey }) => ({
      id,
      sourceId,
      addresses: [textKey, sectionsKey, astKey].filter((key) => key !== null),
    }),
  );
  const refused = await corpusTombstoneReaderForTx(tx)(
    rows.flatMap(({ addresses }) => addresses),
  );
  return rows.map(({ id, sourceId, addresses }) => ({
    id,
    sourceId,
    service: copyServiceOf(addresses, refused),
  }));
};

type CopyServices = Awaited<ReturnType<typeof readCopyServicesTx>>;

const partlyRefusedOf = (services: CopyServices) =>
  services.flatMap(({ id, service }) =>
    service === "partly-refused" ? [id] : [],
  );

type ReopenSourceBatchOptions = {
  sourceId: SafeId<"caseLawSource">;
  /** The decisions to reopen, all of them this source's. */
  refusedIds: readonly SafeId<"caseLawDecision">[];
  /** Every decision the step met, those to reopen among them. */
  metIds: readonly SafeId<"caseLawDecision">[];
  adapterKeys: readonly string[];
};

/**
 * Take the refused copies of one source's decisions off their rows. Every
 * decision the step met is asked again once the rows to reopen are locked,
 * where their answer stands until the commit.
 */
const reopenSourceBatchTx = async (
  tx: Transaction,
  { sourceId, refusedIds, metIds, adapterKeys }: ReopenSourceBatchOptions,
): Promise<Pick<RefusedCopyReopenStep, "reopened" | "partlyRefused">> => {
  const lock = await lockActiveCorpusProjectionSourceByIdTx(tx, {
    family: "case_law",
    sourceId,
  });
  await lockCaseLawDecisionRows({ tx, decisionIds: refusedIds });
  const services = await readCopyServicesTx(tx, {
    decisionIds: metIds,
    adapterKeys,
  });
  const partlyRefused = partlyRefusedOf(services);
  const locked = new Set(refusedIds);
  const ids = services.flatMap((row) =>
    row.service === "refused" && row.sourceId === sourceId && locked.has(row.id)
      ? [row.id]
      : [],
  );
  if (ids.length === 0) {
    return { reopened: [], partlyRefused };
  }
  // The document columns hold nothing on these rows, and a check constraint
  // keeps a row with a content hash settled, so neither is written.
  const write = replayWrite(caseLawDecisions, {
    contentHash: null,
    textS3Key: null,
    normalizedS3Key: null,
    astS3Key: null,
    fulltextBytes: null,
    documentFetchAttempts: 0,
  });
  const updated = await tx
    .update(caseLawDecisions)
    .set(write.set)
    .where(and(write.setWhere, inArray(caseLawDecisions.id, ids)))
    .returning(packPointerChange);
  await recordCorpusPackRefsTx(tx, movedPackDecisionIds(updated));
  if (lock !== null) {
    await synchronizeLockedCaseLawProjectionBatchTx(tx, {
      lock,
      sourceId,
      decisionIds: ids,
    });
  }
  // After the desired-state write: see `recordCorpusWithdrawalAuditEvent`.
  await recordCorpusWithdrawalAuditEvent(tx, {
    decisionId: ids,
    reason: "Requeue a decision whose stored copy readers refuse",
  });
  for (const id of ids) {
    // db-await-in-loop: each extension runs in a savepoint of this transaction, so the calls cannot overlap; at most one page of decisions.
    await runDecisionWriteExtension(tx, id);
  }
  return { reopened: ids, partlyRefused };
};

export type RefusedCopyReopenStep = {
  /** Where the next step starts; null once the walk reached its end. */
  cursor: SafeId<"caseLawDecision"> | null;
  reopened: SafeId<"caseLawDecision">[];
  /** Rows left as they are because readers still serve part of their copy. */
  partlyRefused: SafeId<"caseLawDecision">[];
};

type RefusedCopyReopenOptions = RefusedCopyPageOptions &
  Partial<Pick<CorpusServedDecisionsOptions, "adapterKeys">>;

/**
 * One step of the walk over the refusals: at most `limit` of them, reopening
 * the refused copies of one source, so a transaction locks one source only.
 * The step ends before the first refused copy of another source, which the
 * next one starts with. A page may end inside one decision's refusals: the
 * decision is judged whole from its own row, so the next page starts after it.
 */
export const reopenRefusedCopiesTx = async (
  tx: Transaction,
  {
    after,
    limit,
    adapterKeys = DEFERRED_DOCUMENT_ADAPTER_KEYS,
  }: RefusedCopyReopenOptions,
): Promise<RefusedCopyReopenStep> => {
  const page = (await refusedCopyPageQuery(tx, { after, limit })).map(
    ({ id }) => id,
  );
  const services = await readCopyServicesTx(tx, {
    decisionIds: [...new Set(page)],
    adapterKeys,
  });
  const refused = services.filter(({ service }) => service === "refused");
  const first = refused.at(0);
  const other = refused.find(({ sourceId }) => sourceId !== first?.sourceId);
  const met =
    other === undefined
      ? new Set(page)
      : new Set(page.slice(0, page.indexOf(other.id)));
  const { reopened, partlyRefused } =
    first === undefined
      ? { reopened: [], partlyRefused: partlyRefusedOf(services) }
      : await reopenSourceBatchTx(tx, {
          sourceId: first.sourceId,
          refusedIds: refused.flatMap(({ id }) => (met.has(id) ? [id] : [])),
          metIds: [...met],
          adapterKeys,
        });
  const walked = other === undefined && page.length < limit;
  return {
    cursor: walked ? null : ([...met].at(-1) ?? null),
    reopened,
    partlyRefused,
  };
};

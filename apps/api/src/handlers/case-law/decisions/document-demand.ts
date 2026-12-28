/**
 * A reader's request for a decision whose document is not stored yet.
 *
 * A read answers from the store and never downloads the document. What it may
 * do is leave a durable request, which moves the decision ahead of the rest of
 * the ingestion queue (`lib/legal-search/sk-document-backfill.ts`).
 *
 * The request is written after the read has answered, one at a time for this
 * process and under its own deadline, so a stalled pool or a locked row can
 * neither slow a read nor fail it, and one read naming many decisions takes
 * one connection.
 */

import { Result } from "better-result";

import { isDeferredDocumentAdapterKey } from "@stll/case-law-ingestion-core/adapter-manifest";
import { createCoalescedDrain } from "@stll/concurrency/coalesced-drain";

import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { setSharedTransactionTimeouts } from "@/api/db/shared-pool-timeouts";
import { detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { getCaseLawIngestionDb } from "@/api/lib/case-law-ingestion-db";
import { recordDocumentFetchRequest } from "@/api/lib/legal-search/deferred-document-state";
import type { DocumentFetchRequest } from "@/api/lib/legal-search/deferred-document-state";
import { runOutsidePublicReadScope } from "@/api/lib/legal-search/public-read-timeout-context";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { withTimeout } from "@/api/lib/with-timeout";

type DeferredDocumentState = {
  adapterKey: string;
  documentUrl: string | null;
  documentPending: boolean;
  /**
   * Whether the read reported pending because object storage refused a
   * payload it does hold, rather than because nothing was ever fetched.
   */
  documentReadFailed: boolean;
};

/**
 * Whether the ingestion queue can still fetch this decision's document.
 *
 * `documentPending` is the read's own answer to "is anything readable
 * stored for this decision": no text, no AST, and no canonical payload
 * in object storage. This adds the conditions the read does not judge:
 * the source has to be one that defers its documents, there has to be
 * something to fetch, and the pending state has to mean the document is
 * genuinely missing.
 *
 * That last one is the difference between a document nobody has fetched
 * and one object storage could not serve. The store refuses a row that
 * already carries a corpus document, so a fetch for the second could never
 * land, and a request for it would hold a place in the queue for nothing.
 */
export const isDeferredDocumentFetchable = ({
  adapterKey,
  documentUrl,
  documentPending,
  documentReadFailed,
}: DeferredDocumentState): boolean =>
  documentPending &&
  !documentReadFailed &&
  documentUrl !== null &&
  isDeferredDocumentAdapterKey(adapterKey);

export const DEMAND_WRITE_TIMEOUT_MS = 15_000;

/**
 * The database's own bounds on a request's transaction. The deadline above
 * cannot end it: the driver does not cancel a running statement on abort, so a
 * write waiting on a row lock would keep its transaction and connection after
 * the deadline, and the next write would open another beside it. Both bounds
 * sit under the deadline, so the transaction has ended before the drain moves
 * on. A request that loses its lock wait is dropped like any failed write.
 */
const DEMAND_LOCK_TIMEOUT_MS = 2000;
const DEMAND_STATEMENT_TIMEOUT_MS = 10_000;

/**
 * The bounds for a transaction that opened `waitedMs` into the deadline: a
 * write that waited for its connection gets only what the deadline has left.
 */
export const demandTransactionTimeouts = (waitedMs: number) => {
  const leftMs = Math.max(1, Math.floor(DEMAND_WRITE_TIMEOUT_MS - waitedMs));
  return {
    statementTimeoutMs: Math.min(DEMAND_STATEMENT_TIMEOUT_MS, leftMs),
    lockTimeoutMs: Math.min(DEMAND_LOCK_TIMEOUT_MS, leftMs),
  };
};

/**
 * Decisions whose request may wait for the writer at once. Past it a request
 * is dropped: the next reader of that decision leaves it again.
 */
export const WAITING_DOCUMENT_REQUESTS_MAX = 100;

const DEMAND_WRITE_FAILED = failureSink({
  event: "case_law.document_demand.write_failed",
  expected: [],
});

const DEMAND_DRAIN_FAILED = failureSink({
  event: "case_law.document_demand.drain_failed",
  expected: [],
});

/** The writer of requests through `ingestionDb`, resolved on each write. */
export const createDocumentRequestWriter =
  (ingestionDb: () => IngestionScopedDb) =>
  async (request: DocumentFetchRequest): Promise<void> =>
    await withTimeout(
      async (signal) => {
        const startedAt = performance.now();
        await recordDocumentFetchRequest({
          ...request,
          scopedDb: async (write) =>
            await ingestionDb()(
              async (tx) => {
                await setSharedTransactionTimeouts(
                  tx,
                  demandTransactionTimeouts(performance.now() - startedAt),
                );
                return await write(tx);
              },
              { signal },
            ),
        });
      },
      {
        label: "caseLaw.recordDocumentFetchRequest",
        timeoutMs: DEMAND_WRITE_TIMEOUT_MS,
      },
    );

/** The requests of one process, with the writer supplied so tests can drive it. */
export const createDocumentDemand = (
  write: (request: DocumentFetchRequest) => Promise<void>,
) => {
  const waiting = new Map<SafeId<"caseLawDecision">, DocumentFetchRequest>();

  const writeWaiting = async () => {
    for (
      let next = waiting.values().next();
      next.done !== true;
      next = waiting.values().next()
    ) {
      const request = next.value;
      // Removed before the write: a reader who arrives during it may have seen
      // a newer revision of the document.
      waiting.delete(request.decisionId);
      const written = await Result.tryPromise({
        try: async () => await write(request),
        catch: (error) => error,
      });
      if (Result.isError(written)) {
        observeFailure(written.error, {
          sink: DEMAND_WRITE_FAILED,
          ctx: { decisionId: request.decisionId },
        });
      }
    }
  };

  // No reader holds a ticket, so the run never rejects one: it reports its own
  // unexpected failure, once per drain.
  const drain = createCoalescedDrain(async () => {
    const drained = await Result.tryPromise({
      try: writeWaiting,
      catch: (error) => error,
    });
    if (Result.isError(drained)) {
      observeFailure(drained.error, { sink: DEMAND_DRAIN_FAILED });
    }
  });

  return (request: DocumentFetchRequest): void => {
    // loss-ok: the next reader who opens the decision asks for its document
    // again
    detached(() => {
      if (
        waiting.size >= WAITING_DOCUMENT_REQUESTS_MAX &&
        !waiting.has(request.decisionId)
      ) {
        logger.warn("case_law.document_demand.dropped", {
          decisionId: request.decisionId,
        });
        return;
      }
      waiting.set(request.decisionId, request);
      // Started outside the read's scope, so a rerun the drain starts later
      // inherits none of it either. The ticket is not awaited.
      runOutsidePublicReadScope(drain);
    }, "case-law.document-demand");
  };
};

/** Leave a reader's request with the ingestion queue, after the read answers. */
export const requestDeferredDocument = createDocumentDemand(
  createDocumentRequestWriter(getCaseLawIngestionDb),
);

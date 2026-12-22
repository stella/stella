import { Err, Result, TaggedError } from "better-result";
import { eq } from "drizzle-orm";

import { ingestionStopKindOf } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import {
  assertRegisteredPublisherGate,
  type RegisteredPublisherGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";

export class StandalonePublisherProbeDeferred extends TaggedError(
  "StandalonePublisherProbeDeferred",
)<{ message: string }> {}

type StandalonePublisherProbeOptions<T> = {
  adapterKey: string;
  minimumHoldMs: number;
  probe: () => Promise<T>;
  /** The gate this process registered; its publisher requests wait on it. */
  publisherGate: RegisteredPublisherGate;
  scopedDb?: ScopedDb | undefined;
  sourceId?: SafeId<"caseLawSource"> | undefined;
};

/** Recheck the publisher deadline on the source row obtained after claiming its lease. */
export const runStandalonePublisherProbe = async <T>({
  adapterKey,
  minimumHoldMs,
  probe,
  publisherGate,
  scopedDb,
  sourceId,
}: StandalonePublisherProbeOptions<T>): Promise<Result<T, unknown>> => {
  assertRegisteredPublisherGate(publisherGate);
  const [
    { caseLawSources },
    { withCaseLawSourceIngestionLease },
    { extendPublisherRefusalHold, settlePublisherRefusalHold },
  ] = await Promise.all([
    import("@/api/db/schema"),
    import("@/api/lib/legal-search/case-law-source-ingestion-lease"),
    import("@/api/handlers/case-law/ingestion/publisher-refusal-hold"),
  ]);
  const db =
    scopedDb ??
    (await import("@/api/lib/case-law-ingestion-db")).getCaseLawIngestionDb();
  const id =
    sourceId ??
    (
      await db(async (tx) =>
        (
          await tx
            .select({ id: caseLawSources.id })
            .from(caseLawSources)
            .where(eq(caseLawSources.adapterKey, adapterKey))
            .limit(1)
        ).at(0),
      )
    )?.id;
  if (id === undefined) {
    return Result.err(
      new StandalonePublisherProbeDeferred({
        message: `${adapterKey}: publisher probe deferred because no source is configured`,
      }),
    );
  }
  const outcome = await withCaseLawSourceIngestionLease(
    { scopedDb: db, sourceId: id },
    async (lease) => {
      if (lease.source.adapterKey !== adapterKey) {
        return Result.err(
          new StandalonePublisherProbeDeferred({
            message: `${adapterKey}: publisher probe deferred because the source key changed`,
          }),
        );
      }
      if (!lease.source.enabled) {
        return Result.err(
          new StandalonePublisherProbeDeferred({
            message: `${adapterKey}: publisher probe deferred because the source is disabled`,
          }),
        );
      }
      const heldUntil = lease.publisherHeldUntilMs;
      if (heldUntil !== undefined) {
        return Result.err(
          new StandalonePublisherProbeDeferred({
            message: `${adapterKey}: publisher hold until ${new Date(heldUntil).toISOString()}`,
          }),
        );
      }
      await lease.beforeDatabaseMark();
      const answer = await Result.tryPromise({
        try: probe,
        catch: (error) => error,
      });
      let error: unknown;
      if (answer.isErr()) {
        error = answer.error;
      } else if (answer.value instanceof Err) {
        error = answer.value.error;
      }
      if (
        ingestionStopKindOf(error) === INGESTION_STOP_KIND.PUBLISHER_REFUSAL
      ) {
        await extendPublisherRefusalHold({
          error,
          lease,
          minimumHoldMs,
          scopedDb: db,
        });
      }
      // Only a completed remote effect renews the lease on return.
      if (answer.isOk()) {
        if (!(answer.value instanceof Err)) {
          await settlePublisherRefusalHold({ lease, scopedDb: db });
        }
        await lease.beforeDatabaseMark();
      }
      return answer;
    },
  );
  if (outcome === null) {
    return Result.err(
      new StandalonePublisherProbeDeferred({
        message: `${adapterKey}: publisher probe deferred because the source lease is busy`,
      }),
    );
  }
  return outcome;
};

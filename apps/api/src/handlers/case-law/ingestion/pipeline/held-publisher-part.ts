import { Result } from "better-result";
import { eq } from "drizzle-orm";
import { AsyncLocalStorage } from "node:async_hooks";

import { publisherGateFixtureGeneration } from "@stll/case-law-adapters/publisher-gate-fixture-state";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import {
  type CanaryPublisherPart,
  orderedDocumentHoldState,
} from "@stll/case-law-ingestion-core/ordered-document-hold";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { isLocalTestRun } from "@/api/runtime-mode";

type PartProbe = { part: CanaryPublisherPart; documentId: string };

type PartSource = {
  db: ScopedDb;
  id: SafeId<"caseLawSource">;
  probe?: PartProbe & { used: boolean };
};

const sourceScope = new AsyncLocalStorage<PartSource>();
class PublisherPartDeferredError extends AdapterFetchError {
  override name = "PublisherPartDeferredError";
}

export const isHeldPublisherPartDeferral = (failure: unknown): boolean =>
  failure instanceof PublisherPartDeferredError;

/** Use the caller's corpus and, for writers, its source-lease-fenced handle. */
export const withPublisherPartSource = <T>(
  db: ScopedDb,
  id: SafeId<"caseLawSource">,
  operation: () => T,
): T => sourceScope.run({ db, id }, operation);

/** One permit for the same surface, after the pipeline reserves its probe window. */
export const withPublisherPartProbe = <T>(
  db: ScopedDb,
  id: SafeId<"caseLawSource">,
  probe: PartProbe,
  operation: () => T,
): T =>
  sourceScope.run({ db, id, probe: { ...probe, used: false } }, operation);

/** Every part request must cross this boundary, even outside a source lease. */
export const sendPublisherPart = async <T>(
  part: CanaryPublisherPart,
  adapterKey: string,
  documentId: string | undefined,
  send: () => Promise<Result<T, AdapterFetchError>>,
): Promise<Result<T, AdapterFetchError>> => {
  const source = sourceScope.getStore();
  // An HTTP-only adapter fixture has no corpus row. Bound engine fixtures still use their real database.
  if (
    source === undefined &&
    isLocalTestRun() &&
    publisherGateFixtureGeneration() !== 0
  ) {
    return await send();
  }
  const db =
    source?.db ??
    (await import("@/api/lib/case-law-ingestion-db")).getCaseLawIngestionDb();
  const rows = await db(
    async (tx) =>
      await tx
        .select({ config: caseLawSources.config })
        .from(caseLawSources)
        .where(
          source === undefined
            ? eq(caseLawSources.adapterKey, adapterKey)
            : eq(caseLawSources.id, source.id),
        )
        .limit(1),
  );
  if (
    orderedDocumentHoldState(rows.at(0)?.config ?? null)?.canaryPart !== part
  ) {
    return await send();
  }
  const probe = source?.probe;
  if (probe?.part === part && probe.documentId === documentId && !probe.used) {
    probe.used = true;
    return await send();
  }
  return Result.err(
    new PublisherPartDeferredError({
      message: `Publisher ${part} read deferred during a source hold`,
      adapterKey,
      cursor: null,
    }),
  );
};

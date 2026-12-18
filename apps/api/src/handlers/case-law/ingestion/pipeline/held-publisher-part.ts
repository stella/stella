import { Result } from "better-result";
import { eq } from "drizzle-orm";

import { publisherGateTestRunner } from "@stll/case-law-adapters/publisher-gate-fixture-state";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import {
  type CanaryPublisherPart,
  orderedDocumentHoldState,
  publisherPartHoldKey,
} from "@stll/case-law-ingestion-core/ordered-document-hold";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import { contextStore } from "@/api/lib/async-context/context-stores";
import type { SafeId } from "@/api/lib/branded-types";
import { isLocalTestRun } from "@/api/runtime-mode";

type PartProbe = { part: CanaryPublisherPart; documentId: string };

type PartSource = {
  db: ScopedDb;
  probe?: PartProbe & { used: boolean };
} & ({ id: SafeId<"caseLawSource"> } | { adapterKey: string });

const sourceScope = contextStore<PartSource>(
  "case-law.held-publisher-part-source",
);
class PublisherPartDeferredError extends AdapterFetchError {
  override name = "PublisherPartDeferredError";
  readonly holdKey: string;

  constructor(
    options: ConstructorParameters<typeof AdapterFetchError>[0],
    holdKey: string,
  ) {
    super(options);
    this.holdKey = holdKey;
  }
}

export const publisherPartDeferralKey = (
  failure: unknown,
): string | undefined =>
  failure instanceof PublisherPartDeferredError ? failure.holdKey : undefined;

export const isHeldPublisherPartDeferral = (
  failure: unknown,
): failure is PublisherPartDeferredError =>
  failure instanceof PublisherPartDeferredError;

/** Use the caller's corpus and, for writers, its source-lease-fenced handle. */
export const withPublisherPartSource = <T>(
  db: ScopedDb,
  id: SafeId<"caseLawSource">,
  operation: () => T,
): T => sourceScope.run({ db, id }, operation);

/** Standalone recording binds the read-only handle acquired by its command. */
export const withPublisherPartSourceKey = <T>(
  db: ScopedDb,
  adapterKey: string,
  operation: () => T,
): T => sourceScope.run({ db, adapterKey }, operation);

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
  // An HTTP-only adapter fixture has no corpus row, in a test or in its
  // hooks. Bound engine fixtures still use their real database.
  if (source === undefined && isLocalTestRun() && publisherGateTestRunner()) {
    return await send();
  }
  if (source === undefined) {
    return Result.err(
      new AdapterFetchError({
        message:
          "Publisher part read requires a bound source: run it inside withPublisherPartSource, or as a bun test from apps/api",
        adapterKey,
        cursor: null,
      }),
    );
  }
  const predicate =
    "id" in source
      ? eq(caseLawSources.id, source.id)
      : eq(caseLawSources.adapterKey, source.adapterKey);
  const rows = await source.db(
    async (tx) =>
      await tx
        .select({ config: caseLawSources.config })
        .from(caseLawSources)
        .where(predicate)
        .limit(1),
  );
  const hold = orderedDocumentHoldState(rows.at(0)?.config ?? null);
  if (hold === undefined || hold.canaryPart !== part) {
    return await send();
  }
  const probe = source.probe;
  if (probe?.part === part && probe.documentId === documentId && !probe.used) {
    probe.used = true;
    return await send();
  }
  return Result.err(
    new PublisherPartDeferredError(
      {
        message: `Publisher ${part} read deferred during a source hold`,
        adapterKey,
        cursor: null,
      },
      publisherPartHoldKey(hold),
    ),
  );
};

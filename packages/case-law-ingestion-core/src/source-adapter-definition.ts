// parser-output-unchanged: a stored row's texts and URL diagnostics are split off its metadata before every re-parse; a row that re-parsed before gives the same result.
// parser-output-unchanged: the adapter definition moves unchanged out of ingestion-types, so that a reader of its types loads no publisher client.
import { panic, Result } from "better-result";

import { withExceptionScope } from "@stll/errors/exception-scope-context";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";

import { AdapterFetchError } from "./adapter-fetch-error";
import { ADAPTER_MANIFESTS } from "./adapter-manifest";
import {
  type DocumentStagePageOptions,
  withDocumentStageWindow,
} from "./document-stage-observation";
import type { AdapterKey } from "./ingestion-constants";
import {
  type IngestionResult,
  type ReconciliationSlicePageOptions,
  SOURCE_TOTAL_PROBE_FAILURE,
  type SourceAdapter,
  type SourceFieldInventory,
  type SourcePageCallbacks,
  type SourceRecapture,
  type SourceReconciliation,
  sourceTotalProbeFailed,
  sourceTotalRefusalOf,
  type StoredDocumentBuildOutcome,
  type StoredRawReparseInput,
  type StoredRawReparseOutcome,
  type StoredRawReparseValue,
  type TextlessHeldRecheck,
} from "./ingestion-types";
import { readListingHold, withPublisherReadRun } from "./publisher-page";
import type { SkCollectionConnector } from "./sk-collection-enrichment";
import {
  decodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "./source-raw-envelope";
import {
  type AdapterStoredRawInput,
  splitStoredRawInput,
} from "./stored-raw-input";
import { readStoredRawReparseResult } from "./stored-raw-reparse-boundary";

type SourceAdapterDefinition<TKey extends AdapterKey> = Omit<
  SourceAdapter,
  "country" | "key" | "name" | "observeDocumentStage" | "reparseStoredRaw"
> & {
  readonly key: TKey;
  readonly documentStage: (typeof ADAPTER_MANIFESTS)[TKey]["documentStage"];
  reparseStoredRaw?:
    | ((
        stored: AdapterStoredRawInput,
      ) => StoredRawReparseValue | Promise<StoredRawReparseValue>)
    | undefined;
};

type ScopedCallbacks<TSource> = {
  [
    TKey in keyof TSource as Extract<
      TSource[TKey],
      (...args: never[]) => unknown
    > extends never
      ? never
      : TKey
  ]-?: TSource[TKey] | undefined;
};

/** The publisher record a stored replay produced, for field-coverage inspection. */
const replayedPublisherRecord = (
  outcome: StoredRawReparseOutcome,
): IngestionResult | undefined => {
  switch (outcome.type) {
    case "parsed":
      return outcome.result;
    case "supplement":
      return outcome.supplement.document;
    case "rejected":
      return undefined;
    default:
      outcome satisfies never;
      return panic("Unhandled publisher replay outcome");
  }
};

/**
 * A page fetch that threw, as the failure a cycle stores. It keeps the
 * cause's own words: they are stored on the cycle event, logged when the
 * cycle stops and what a park compares, and the wrapper's text alone says
 * nothing about why the page failed. A thrown adapter failure passes through
 * as it was raised.
 */
const thrownPageFailure = (
  adapterKey: AdapterKey,
  cursor: string | null,
  cause: unknown,
): AdapterFetchError =>
  cause instanceof AdapterFetchError
    ? cause
    : new AdapterFetchError({
        message: `Adapter page fetch failed: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        adapterKey,
        cursor,
        cause,
      });

const inspectBuiltPublisherRecords = async (
  outcome: StoredDocumentBuildOutcome,
  inspectRecord: (result: IngestionResult) => Promise<void>,
) => {
  switch (outcome.type) {
    case "built":
      await inspectRecord(outcome.decision);
      if (outcome.companions !== undefined) {
        for (const companion of outcome.companions) {
          await inspectRecord(companion);
        }
      }
      break;
    case "built-supplement":
      await inspectRecord(outcome.supplement.document);
      break;
    case "unkeyable":
    case "excluded":
    case "detail-unavailable":
    case "incomplete-locator":
      break;
    default:
      outcome satisfies never;
      panic("Unhandled publisher build outcome");
  }
};

const observePublisherAdapterPage =
  (
    adapter: Pick<SourceAdapter, "key" | "fetchPage">,
    observeDocumentStage: SourceAdapter["observeDocumentStage"],
    inspectRecord: (record: IngestionResult) => Promise<void>,
  ): SourceAdapter["fetchPage"] =>
  async (cursor, config, signal, pageCallbacks) => {
    const callbacks: SourcePageCallbacks | undefined =
      typeof pageCallbacks === "function"
        ? { onDocumentObservation: pageCallbacks }
        : pageCallbacks;
    return await observeDocumentStage({
      fetchPage: async () => {
        const fetched = await Result.tryPromise({
          try: async () =>
            await withPublisherReadRun(
              adapter.key,
              async () => {
                const page = await adapter.fetchPage(cursor, config, signal, {
                  refreshPartRetries: callbacks?.refreshPartRetries,
                  checkPublisherProceedings:
                    callbacks?.checkPublisherProceedings,
                });
                // Keep the adapter's cursor and failure context when it already propagated the hold.
                return page.isErr() &&
                  page.error.stopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL
                  ? await Promise.reject(page.error)
                  : page;
              },
              cursor,
            ),
          catch: (cause) => thrownPageFailure(adapter.key, cursor, cause),
        });
        const page = fetched.andThen((outcome) => outcome);
        if (Result.isError(page)) {
          return page;
        }
        for (const decision of page.value.decisions) {
          await inspectRecord(decision);
        }
        if (page.value.supplements !== undefined) {
          for (const supplement of page.value.supplements) {
            await inspectRecord(supplement.document);
          }
        }
        if (page.value.orderedDocumentHold !== undefined) {
          await inspectRecord(page.value.orderedDocumentHold.listing);
        }
        if (page.value.unreadItems !== undefined) {
          for (const unread of page.value.unreadItems) {
            await inspectRecord(unread.listing);
          }
        }
        return page;
      },
      observe: callbacks?.onDocumentObservation,
    });
  };

const readSourceTotalProbe = (read: SourceAdapter["getTotalCount"]) =>
  async function (this: unknown, signal: AbortSignal) {
    const probe = read.call(this, signal);
    const result = await Result.tryPromise({
      try: async () => await probe,
      catch: (cause) => cause,
    });
    if (
      result.isErr() &&
      result.error instanceof AdapterFetchError &&
      sourceTotalRefusalOf(result.error)
    ) {
      return sourceTotalProbeFailed(
        SOURCE_TOTAL_PROBE_FAILURE.UNREADABLE_PAYLOAD,
        result.error,
      );
    }
    return await probe;
  };

/** Build an adapter from the source facts declared for its registry key. */
export const defineSourceAdapter = <
  const TKey extends AdapterKey,
  const TAdapter extends SourceAdapterDefinition<TKey>,
>(
  // `key` names TKey for inference; the constraint then binds documentStage to
  // that key's manifest instead of the union of every manifest's stage.
  adapter: TAdapter & { readonly key: TKey },
): Omit<SourceAdapter, "key" | "documentStage" | "reconciliation"> & {
  readonly key: TAdapter["key"];
  readonly documentStage: TAdapter["documentStage"];
  readonly reconciliation: TAdapter["reconciliation"] & SourceReconciliation;
} => {
  const scope = { type: "ingestion", adapterKey: adapter.key } as const;
  const scoped = <TArgs extends unknown[], TResult>(
    operation: (...args: TArgs) => TResult,
  ) =>
    function (this: unknown, ...args: TArgs) {
      return withExceptionScope(scope, () => operation.apply(this, args));
    };
  const inspectRecord = async (result: IngestionResult) => {
    const { inspectPublisherFieldCoverage } =
      await import("./publisher-field-coverage");
    await inspectPublisherFieldCoverage({
      adapterKey: adapter.key,
      inventory: adapter.sourceFields,
      result,
    });
  };
  const inspectBuild = <
    TArgs extends unknown[],
    TOutcome extends StoredDocumentBuildOutcome,
  >(
    operation: (...args: TArgs) => Promise<TOutcome>,
  ) =>
    scoped(async function (this: unknown, ...args: TArgs) {
      const outcome = await withPublisherReadRun(
        adapter.key,
        async () => await operation.apply(this, args),
      );
      await inspectBuiltPublisherRecords(outcome, inspectRecord);
      return outcome;
    });
  const reconciliation = adapter.reconciliation;
  const createSliceBuildDecision = reconciliation.createSliceBuildDecision;
  const textlessHeldRecheck = reconciliation.textlessHeldRecheck;
  const reparseStoredRaw = adapter.reparseStoredRaw;
  const buildStoredDocument = adapter.buildStoredDocument;
  const collectionEnrichment = adapter.collectionEnrichment;
  const observeDocumentStage = async (
    options: Omit<DocumentStagePageOptions, "source">,
  ) =>
    await withExceptionScope(
      scope,
      async () =>
        await withDocumentStageWindow({ ...options, source: adapter.key }),
    );
  // Total callback projections make a new callback require a scope decision.
  const callbacks = {
    buildStoredDocument:
      buildStoredDocument === undefined
        ? undefined
        : inspectBuild(buildStoredDocument),
    observeDocumentStage,
    getTotalCount: scoped(readSourceTotalProbe(adapter.getTotalCount)),
    reparseStoredRaw:
      reparseStoredRaw === undefined
        ? undefined
        : scoped(async function (this: unknown, stored: StoredRawReparseInput) {
            const outcome = readStoredRawReparseResult(
              await reparseStoredRaw.call(this, splitStoredRawInput(stored)),
            );
            const record = replayedPublisherRecord(outcome);
            if (
              record !== undefined &&
              (stored.contentType === SOURCE_RAW_ENVELOPE_CONTENT_TYPE ||
                decodeSourceRawEnvelope(record.sourceRaw ?? "") !== null)
            ) {
              await inspectRecord(record);
            }
            return outcome;
          }),
    fetchPage: observePublisherAdapterPage(
      adapter,
      observeDocumentStage,
      inspectRecord,
    ),
  } satisfies ScopedCallbacks<SourceAdapter>;
  const {
    reparseStoredRaw: scopedReparseStoredRaw,
    buildStoredDocument: scopedStoredDocument,
    ...requiredCallbacks
  } = callbacks;
  const reconciliationCallbacks = {
    revisionOf: scoped(reconciliation.revisionOf),
    storedListingRevisionOf:
      reconciliation.storedListingRevisionOf === undefined
        ? undefined
        : scoped(reconciliation.storedListingRevisionOf),
    sliceOf: scoped(reconciliation.sliceOf),
    nextSlice: scoped(reconciliation.nextSlice),
    previousSlice: scoped(reconciliation.previousSlice),
    listSlicePage: scoped(async (options: ReconciliationSlicePageOptions) => {
      const hold = await readListingHold(adapter.key, options.slice);
      if (hold.isErr()) {
        return await Promise.reject(hold.error);
      }
      if (hold.value !== null) {
        return await Promise.reject(hold.value);
      }
      return await withPublisherReadRun(
        adapter.key,
        async () => await reconciliation.listSlicePage(options),
        options.slice,
      );
    }),
    listingInScope:
      reconciliation.listingInScope === undefined
        ? undefined
        : scoped(reconciliation.listingInScope),
    proceedingOfListing:
      reconciliation.proceedingOfListing === undefined
        ? undefined
        : scoped(reconciliation.proceedingOfListing),
    identityOfStoredListing:
      reconciliation.identityOfStoredListing === undefined
        ? undefined
        : scoped(reconciliation.identityOfStoredListing),
    buildDecision: inspectBuild(reconciliation.buildDecision),
    heldWithoutDetail:
      reconciliation.heldWithoutDetail === undefined
        ? undefined
        : scoped(reconciliation.heldWithoutDetail),
    createSliceBuildDecision:
      createSliceBuildDecision === undefined
        ? undefined
        : scoped(function (this: unknown) {
            return inspectBuild(createSliceBuildDecision.call(this));
          }),
  } satisfies ScopedCallbacks<SourceReconciliation>;
  const recapture =
    reconciliation.recapture === undefined
      ? undefined
      : ({
          lookupOf: scoped(reconciliation.recapture.lookupOf),
          listLookup: scoped(reconciliation.recapture.listLookup),
          matchesStored: scoped(reconciliation.recapture.matchesStored),
          recaptureStoredRaw:
            reconciliation.recapture.recaptureStoredRaw === undefined
              ? undefined
              : scoped(reconciliation.recapture.recaptureStoredRaw),
        } satisfies SourceRecapture);
  const sourceFieldCallbacks = {
    listSourceFields: scoped(adapter.sourceFields.listSourceFields),
  } satisfies ScopedCallbacks<SourceFieldInventory>;
  const collection =
    collectionEnrichment === undefined
      ? undefined
      : {
          ...collectionEnrichment,
          ...({
            readIssue: scoped(collectionEnrichment.readIssue),
            readIndexPage: scoped(collectionEnrichment.readIndexPage),
            readDecisionPdf: scoped(collectionEnrichment.readDecisionPdf),
            join: scoped(collectionEnrichment.join),
          } satisfies ScopedCallbacks<SkCollectionConnector>),
        };
  const textless =
    textlessHeldRecheck === undefined
      ? undefined
      : {
          ...textlessHeldRecheck,
          ...({
            buildDecisionFromStored: inspectBuild(
              textlessHeldRecheck.buildDecisionFromStored,
            ),
          } satisfies ScopedCallbacks<TextlessHeldRecheck>),
        };
  return {
    ...adapter,
    ...requiredCallbacks,
    ...(scopedStoredDocument === undefined
      ? {}
      : { buildStoredDocument: scopedStoredDocument }),
    ...(scopedReparseStoredRaw === undefined
      ? {}
      : { reparseStoredRaw: scopedReparseStoredRaw }),
    country: ADAPTER_MANIFESTS[adapter.key].country,
    name: ADAPTER_MANIFESTS[adapter.key].name,
    sourceFields: { ...adapter.sourceFields, ...sourceFieldCallbacks },
    collectionEnrichment: collection,
    reconciliation: {
      ...reconciliation,
      ...reconciliationCallbacks,
      textlessHeldRecheck: textless,
      recapture,
    },
  };
};

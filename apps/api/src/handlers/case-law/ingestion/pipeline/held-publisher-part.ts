import { AsyncLocalStorage } from "node:async_hooks";

import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import {
  type CanaryPublisherPart,
  type OrderedDocumentHoldState,
  orderedDocumentHoldState,
} from "@stll/case-law-ingestion-core/ordered-document-hold";

const heldPartScope = new AsyncLocalStorage<CanaryPublisherPart>();

class PublisherPartDeferredError extends AdapterFetchError {
  override name = "PublisherPartDeferredError";
}

export const isHeldPublisherPartDeferral = (failure: unknown): boolean =>
  failure instanceof PublisherPartDeferredError;

export const heldPublisherPart = (
  config: Record<string, unknown> | null,
): CanaryPublisherPart | undefined =>
  orderedDocumentHoldState(config)?.canaryPart;

/** Bind the source marker while the caller owns the source lease. A health canary
 * supplies no hold, so the very same readers can prove that the surface is back.
 */
export const withHeldPublisherPart = <T>(
  hold: OrderedDocumentHoldState | undefined,
  operation: () => T,
): T =>
  hold?.origin === "reconciliation" && hold.canaryPart !== undefined
    ? heldPartScope.run(hold.canaryPart, operation)
    : operation();

export const deferHeldPublisherPart = (
  part: CanaryPublisherPart,
  adapterKey: string,
): PublisherPartDeferredError | undefined =>
  heldPartScope.getStore() === part
    ? new PublisherPartDeferredError({
        message: `Publisher ${part} read deferred during a source hold`,
        adapterKey,
        cursor: null,
      })
    : undefined;

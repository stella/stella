import type {
  ReconciliationBuildOutcome,
  SourceAdapter,
  SourceReconciliation,
} from "@stll/case-law-ingestion-core/ingestion-types";

import { buildCzRegionalDecision } from "@/api/handlers/case-law/ingestion/adapters/cz-regional";
import { fetchDecisionsByCelex } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";

const PUBLISHER_READ: unique symbol = Symbol("publisherRead");

/**
 * Evidence that the input in hand was read from the publisher in this
 * attempt: the only thing `processDecision` accepts to write an input as an
 * observation, which is what may end a withdrawal of the decision's text.
 *
 * Only the functions below build it, each around one of the publisher read
 * entry points: a source page, a reconciliation build, a CJEU lookup by
 * CELEX, a regional-court build. Input rebuilt from stored bytes, or put
 * together partly from them, gets none, so it is written as stored or
 * recovered input and cannot end a withdrawal.
 */
export type PublisherReadEvidence = { readonly [PUBLISHER_READ]: true };

const evidence = (): PublisherReadEvidence => ({ [PUBLISHER_READ]: true });

type Read<T> = { read: T; publisherRead: PublisherReadEvidence };

/** One page of a source's listing, read from its publisher. */
export const fetchPageFromPublisher = async (
  adapter: Pick<SourceAdapter, "fetchPage">,
  ...args: Parameters<SourceAdapter["fetchPage"]>
): Promise<Read<Awaited<ReturnType<SourceAdapter["fetchPage"]>>>> => ({
  read: await adapter.fetchPage(...args),
  publisherRead: evidence(),
});

/** Builds a reconciliation item from the publisher's detail page. */
export type PublisherDecisionBuilder = (
  payload: unknown,
  signal?: AbortSignal,
) => Promise<Read<ReconciliationBuildOutcome>>;

/**
 * The reconciliation's publisher builder for one slice walk: the slice's own
 * reader where the source has one, its plain builder otherwise. Never the
 * stored-bytes builder, which is a separate member of the source.
 */
export const publisherDecisionBuilder = (
  reconciliation: Pick<
    SourceReconciliation,
    "buildDecision" | "createSliceBuildDecision"
  >,
): PublisherDecisionBuilder => {
  const build =
    reconciliation.createSliceBuildDecision?.() ?? reconciliation.buildDecision;
  return async (payload, signal) => ({
    read: await build(payload, signal),
    publisherRead: evidence(),
  });
};

/**
 * A held listing-only row's rebuild: the stored listing only names the item,
 * as a reconciliation payload does, and the document is read from the
 * publisher's detail page now.
 */
export const textlessRecheckBuilder =
  (
    recheck: Pick<
      NonNullable<SourceReconciliation["textlessHeldRecheck"]>,
      "buildDecisionFromStored"
    >,
    stored: Parameters<
      NonNullable<
        SourceReconciliation["textlessHeldRecheck"]
      >["buildDecisionFromStored"]
    >[0],
  ): PublisherDecisionBuilder =>
  async (_payload, signal) => ({
    read: await recheck.buildDecisionFromStored(stored, signal),
    publisherRead: evidence(),
  });

/** CJEU decisions looked up by CELEX at the publisher. */
export const fetchEcjDecisionsFromPublisher = async (
  options: Parameters<typeof fetchDecisionsByCelex>[0],
): Promise<Read<Awaited<ReturnType<typeof fetchDecisionsByCelex>>>> => ({
  read: await fetchDecisionsByCelex(options),
  publisherRead: evidence(),
});

/** One regional-court listing item built from its publisher detail page. */
export const buildCzRegionalDecisionFromPublisher = async (
  ...args: Parameters<typeof buildCzRegionalDecision>
): Promise<Read<Awaited<ReturnType<typeof buildCzRegionalDecision>>>> => ({
  read: await buildCzRegionalDecision(...args),
  publisherRead: evidence(),
});

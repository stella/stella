import { adapterSourceControls } from "@stll/case-law-ingestion-core/adapter-manifest";
import type { CheckPublisherProceedings } from "@stll/case-law-ingestion-core/ingestion-types";

import { REMOVAL_RECONCILIATION_CONFIG_KEY } from "@/api/handlers/case-law/ingestion/source-controls";
import type { CorpusSourceDescriptor } from "@/api/lib/legal-search/corpus-source";

/** A descriptor that withholds redistribution. */
export const WITHHELD_DESCRIPTOR = {
  license: "restricted",
  attribution: null,
  allowsRedistribution: false,
  allowsDerivedAi: false,
} satisfies CorpusSourceDescriptor;

/** The source config that switches the publisher removal sweep on. */
export const REMOVALS_ENABLED_CONFIG = {
  [REMOVAL_RECONCILIATION_CONFIG_KEY]: { status: "enabled" },
};

/**
 * The source row fields the adapter's declared controls require, so a test
 * row of that adapter is crawled; none for an adapter that declares none.
 */
export const controlledSourceRowFields = (adapterKey: string) =>
  adapterSourceControls(adapterKey) === undefined
    ? {}
    : { descriptor: WITHHELD_DESCRIPTOR, config: REMOVALS_ENABLED_CONFIG };

/**
 * A proceeding check that finds nothing struck off, for an adapter whose
 * controls require one; undefined for any other.
 */
export const fixtureProceedingCheck = (
  adapterKey: string,
): CheckPublisherProceedings | undefined =>
  adapterSourceControls(adapterKey)?.proceedingFence === "required"
    ? async () => await Promise.resolve([])
    : undefined;

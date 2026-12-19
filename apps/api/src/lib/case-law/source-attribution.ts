import * as v from "valibot";

import {
  type SourceAttribution,
  sourceAttributionSchema,
} from "@stll/api-contract/source-attribution";
import { AT_RIS_APPLICATIONS } from "@stll/case-law-adapters/at-ris-fields";
import { publisherCredit } from "@stll/case-law-adapters/publisher-credits";
import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  type AdapterKey,
} from "@stll/case-law-ingestion-core/ingestion-constants";

import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const UNKNOWN_ATTRIBUTION_SOURCE = failureSink({
  event: "case_law.attribution_source_unregistered",
  expected: [],
});
const INVALID_STORED_CREDIT = failureSink({
  event: "case_law.attribution_invalid",
  expected: [],
});

type DecisionSourceAttributionInput = {
  /** The `case_law_sources.adapter_key` the decision was ingested under. */
  adapterKey: string;
  /** The publisher's own page for this decision, where one was captured. */
  sourceUrl: string | null;
};

const isAdapterKey = (value: string): value is AdapterKey =>
  Object.values(ADAPTER_KEYS).some((key) => key === value);

/**
 * A URL a reader can follow, or null. `source_url` is whatever the adapter
 * captured, so it can be empty, a `ftp:` location, or not a URL at all.
 */
const browsableUrl = (value: string | null): string | null => {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  if (!URL.canParse(trimmed)) {
    return null;
  }
  const { protocol } = new URL(trimmed);
  return protocol === "http:" || protocol === "https:" ? trimmed : null;
};

/**
 * Where this decision's data is freely available, for the attribution line
 * the reader ends with.
 *
 * The decision's own source page wins: it is the page a reader would check
 * the text against. A row without one falls back to the publisher's landing
 * page, which the adapter manifest makes every source declare.
 *
 * Null means the row names an adapter key the manifest map does not hold,
 * which is a defect rather than a state to render around: a decision loses
 * its attribution line, and some courts make that line a condition of reuse.
 * The manifest is what a retired adapter leaves behind (see `publicHomeUrl`),
 * so the miss is reported rather than swallowed, and never answered with
 * whichever publisher happens to be first in the map.
 */
export const decisionSourceAttributionUrl = ({
  adapterKey,
  sourceUrl,
}: DecisionSourceAttributionInput): string | null => {
  const ownPage = browsableUrl(sourceUrl);
  if (ownPage !== null) {
    return ownPage;
  }
  if (isAdapterKey(adapterKey)) {
    return ADAPTER_MANIFESTS[adapterKey].publicHomeUrl;
  }
  observeFailure(
    new DatabaseError({
      message: "Case-law source names an unregistered adapter key",
    }),
    {
      sink: UNKNOWN_ATTRIBUTION_SOURCE,
      ctx: { source: "case-law-source-attribution", adapterKey },
    },
  );
  return null;
};

type CreditRead =
  | { type: "missing" | "invalid" }
  | { type: "structured" | "legacy"; credit: SourceAttribution };

type CreditReadOptions = {
  adapterKey: string;
  stored: unknown;
  listingOnly: boolean;
};

export const decisionSourceAttribution = ({
  adapterKey,
  stored,
  listingOnly,
}: CreditReadOptions): CreditRead => {
  if (stored === undefined || stored === null) {
    return { type: "missing" };
  }
  // Remove these exact historical strings after PL_KIS replay to parser 45
  // and verification that no pre-15 RIS rows remain.
  if (typeof stored === "string") {
    const adaptation = listingOnly
      ? ({ type: "unmodified" } as const)
      : ({ type: "adapted" } as const);
    if (
      Object.hasOwn(AT_RIS_APPLICATIONS, adapterKey) &&
      stored === "RIS, Austrian Federal Chancellery, CC BY 4.0"
    ) {
      return { type: "legacy", credit: publisherCredit("ris", adaptation) };
    }
    const kis = publisherCredit("kis", adaptation);
    if (adapterKey === ADAPTER_KEYS.PL_KIS && stored === kis.publisher) {
      return { type: "legacy", credit: kis };
    }
  }
  const parsed = v.safeParse(sourceAttributionSchema, stored);
  if (parsed.success) {
    return { type: "structured", credit: parsed.output };
  }
  observeFailure(
    new DatabaseError({ message: "Invalid stored decision attribution" }),
    {
      sink: INVALID_STORED_CREDIT,
      ctx: { source: "case-law-source-attribution", adapterKey },
    },
  );
  return { type: "invalid" };
};

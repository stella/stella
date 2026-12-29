import { panic } from "better-result";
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
  IMPORT_SOURCE_KEYS,
  type ImportSourceKey,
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

// Some publishers put a download, archive or index in source_url. Others
// use the same HTML decision page for source_url and document_url.
const IDENTITY_LINK = {
  [ADAPTER_KEYS.AT_ASYLGH]: "page",
  [ADAPTER_KEYS.AT_BKS]: "page",
  [ADAPTER_KEYS.AT_BVWG]: "page",
  [ADAPTER_KEYS.AT_COURTS]: "page",
  [ADAPTER_KEYS.AT_FINDOK]: "omit",
  [ADAPTER_KEYS.AT_LVWG]: "page",
  [ADAPTER_KEYS.AT_UBAS]: "page",
  [ADAPTER_KEYS.AT_UMSE]: "page",
  [ADAPTER_KEYS.AT_UVS]: "page",
  [ADAPTER_KEYS.AT_VERG]: "page",
  [ADAPTER_KEYS.AT_VFGH]: "page",
  [ADAPTER_KEYS.AT_VWGH]: "page",
  [ADAPTER_KEYS.BR_TJDFT]: "br-tjdft",
  [ADAPTER_KEYS.BR_TST]: "omit",
  [ADAPTER_KEYS.COE_ECHR]: "page",
  [ADAPTER_KEYS.CZ_ISIR]: "omit",
  [ADAPTER_KEYS.CZ_NS_SBIRKA]: "page",
  [ADAPTER_KEYS.CZ_NS]: "page",
  [ADAPTER_KEYS.CZ_NSS]: "page",
  [ADAPTER_KEYS.CZ_REGIONAL]: "omit",
  [ADAPTER_KEYS.CZ_UOHS]: "page",
  [ADAPTER_KEYS.CZ_US]: "cz-us",
  [ADAPTER_KEYS.ES_TC_BOE]: "omit",
  [ADAPTER_KEYS.EU_ECJ]: "page",
  [ADAPTER_KEYS.HU_BHGY]: "page",
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: "omit",
  [ADAPTER_KEYS.PL_COURTS]: "page",
  [ADAPTER_KEYS.PL_KIO]: "page",
  [ADAPTER_KEYS.PL_KIS]: "page",
  [ADAPTER_KEYS.PL_NCOURT]: "page",
  [ADAPTER_KEYS.PL_NSA]: "page",
  [ADAPTER_KEYS.PL_SN]: "page",
  [ADAPTER_KEYS.PL_TK]: "page",
  [ADAPTER_KEYS.PL_UODO]: "page",
  [ADAPTER_KEYS.PL_UOKIK]: "page",
  [ADAPTER_KEYS.SK_COURTS]: "omit",
  [ADAPTER_KEYS.SK_US]: "omit",
  [ADAPTER_KEYS.UK_FCL]: "page",
  [IMPORT_SOURCE_KEYS.SK_NSS_INDEX]: "omit",
  [IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES]: "omit",
  [IMPORT_SOURCE_KEYS.COURTLISTENER]: "page",
} as const satisfies Record<
  AdapterKey | ImportSourceKey,
  "page" | "omit" | "cz-us" | "br-tjdft"
>;

const hasIdentityLinkPolicy = (
  key: string,
): key is keyof typeof IDENTITY_LINK => Object.hasOwn(IDENTITY_LINK, key);

export const decisionIdentityPage = ({
  adapterKey,
  sourceUrl,
}: DecisionSourceAttributionInput): string | null => {
  const page = browsableUrl(sourceUrl);
  if (page === null || !hasIdentityLinkPolicy(adapterKey)) {
    return null;
  }
  const policy = IDENTITY_LINK[adapterKey];
  switch (policy) {
    case "omit":
      return null;
    case "page":
      return page;
    case "cz-us":
      return /^\/Search\/(GetText|ResultDetail)\.aspx$/iu.test(
        new URL(page).pathname,
      )
        ? page
        : null;
    case "br-tjdft":
      return /^\/(acordaos\/[^/]+|decisoes\/[^/]+\/inteiro-teor)$/u.test(
        new URL(page).pathname,
      )
        ? page
        : null;
    default:
      policy satisfies never;
      return panic("Unhandled decision identity link policy");
  }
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

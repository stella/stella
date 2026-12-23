// parser-output-unchanged: The new ITA entry leaves existing jurisdictions and their outputs unchanged.
// parser-output-unchanged: the cz-ns-sbirka adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the br-tjdft adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
import "@/api/lib/case-law/citation-storage-bounds";
import "@/api/lib/case-law/ingestion-user-agent";

import { atAsylghAdapter } from "@stll/case-law-adapters/at-asylgh";
import { atBksAdapter } from "@stll/case-law-adapters/at-bks";
import { atBvwgAdapter } from "@stll/case-law-adapters/at-bvwg";
import { atCourtsAdapter } from "@stll/case-law-adapters/at-courts";
import { atLvwgAdapter } from "@stll/case-law-adapters/at-lvwg";
import { atUbasAdapter } from "@stll/case-law-adapters/at-ubas";
import { atUmseAdapter } from "@stll/case-law-adapters/at-umse";
import { atUvsAdapter } from "@stll/case-law-adapters/at-uvs";
import { atVergAdapter } from "@stll/case-law-adapters/at-verg";
import { atVfghAdapter } from "@stll/case-law-adapters/at-vfgh";
import { atVwghAdapter } from "@stll/case-law-adapters/at-vwgh";
import { esTcBoeAdapter } from "@stll/case-law-adapters/es-tc-boe";
import { plCourtsAdapter } from "@stll/case-law-adapters/pl-courts";
import { plKisAdapter } from "@stll/case-law-adapters/pl-kis";
import { plNcourtAdapter } from "@stll/case-law-adapters/pl-ncourt";
import { plNsaAdapter } from "@stll/case-law-adapters/pl-nsa";
import { plSnAdapter } from "@stll/case-law-adapters/pl-sn";
import { plTkAdapter } from "@stll/case-law-adapters/pl-tk";
import { plUodoAdapter } from "@stll/case-law-adapters/pl-uodo";
import { plUokikAdapter } from "@stll/case-law-adapters/pl-uokik";
import {
  ADAPTER_KEYS,
  type AdapterKey,
  IMPORT_SOURCE_KEYS,
  type ImportSourceKey,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import type { SourceAdapter } from "@stll/case-law-ingestion-core/ingestion-types";

import { atFindokAdapter } from "@/api/handlers/case-law/ingestion/adapters/at-findok";
import { brTjdftAdapter } from "@/api/handlers/case-law/ingestion/adapters/br-tjdft";
import { brTstAdapter } from "@/api/handlers/case-law/ingestion/adapters/br-tst";
import { coeEchrAdapter } from "@/api/handlers/case-law/ingestion/adapters/coe-echr";
import { czIsirAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-isir";
import { czNsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-ns";
import { czNsSbirkaAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-ns-sbirka";
import { czNssAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-nss";
import { czRegionalAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-regional";
import { czUohsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-uohs";
import { czUsAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-us";
import { euEcjAdapter } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { huBhgyAdapter } from "@/api/handlers/case-law/ingestion/adapters/hu-bhgy";
import { itConstitutionalAdapter } from "@/api/handlers/case-law/ingestion/adapters/it-constitutional";
import { plKioAdapter } from "@/api/handlers/case-law/ingestion/adapters/pl-kio";
import { skCourtsAdapter } from "@/api/handlers/case-law/ingestion/adapters/sk-courts";
import { skUsAdapter } from "@/api/handlers/case-law/ingestion/adapters/sk-us";
import { ukFclAdapter } from "@/api/handlers/case-law/ingestion/adapters/uk-fcl";

import { courtListenerImport } from "./courtlistener/import";
import { skNssIndexImport } from "./sk-nss-index";
import { skNssSentencesImport } from "./sk-nss-sentences";
import { checkedSourceRegistrations } from "./source-registrations";

/**
 * The deferred-document drains, carried here because the registry is how
 * anything outside this slice reaches an adapter.
 */
export { listDeferredDocumentDrains } from "@/api/handlers/case-law/ingestion/adapters/deferred-document-processors";

/**
 * The graded budget each deferred-document fetch starts, carried with the
 * drains so a drain outside this slice grades a slow publisher the same way.
 */
export { startDocumentFetchBudget } from "@/api/lib/legal-search/document-fetch-budget";
/**
 * The runner registers its gate through the module it already imports. Nothing
 * here calls it: the process that runs the adapters does.
 */
export { registerSharedPublisherGate } from "@/api/lib/rate-limit/publisher-request-gate";

type AdapterRegistry = {
  readonly [TKey in AdapterKey]: SourceAdapter & { readonly key: TKey };
};

const ADAPTER_REGISTRY = {
  [ADAPTER_KEYS.CZ_NS]: czNsAdapter,
  [ADAPTER_KEYS.CZ_NSS]: czNssAdapter,
  [ADAPTER_KEYS.CZ_US]: czUsAdapter,
  [ADAPTER_KEYS.CZ_REGIONAL]: czRegionalAdapter,
  [ADAPTER_KEYS.CZ_UOHS]: czUohsAdapter,
  [ADAPTER_KEYS.BR_TST]: brTstAdapter,
  [ADAPTER_KEYS.SK_COURTS]: skCourtsAdapter,
  [ADAPTER_KEYS.SK_US]: skUsAdapter,
  [ADAPTER_KEYS.PL_COURTS]: plCourtsAdapter,
  [ADAPTER_KEYS.PL_SN]: plSnAdapter,
  [ADAPTER_KEYS.PL_KIO]: plKioAdapter,
  [ADAPTER_KEYS.ES_TC_BOE]: esTcBoeAdapter,
  [ADAPTER_KEYS.PL_TK]: plTkAdapter,
  [ADAPTER_KEYS.PL_NSA]: plNsaAdapter,
  [ADAPTER_KEYS.PL_NCOURT]: plNcourtAdapter,
  [ADAPTER_KEYS.AT_COURTS]: atCourtsAdapter,
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: itConstitutionalAdapter,
  [ADAPTER_KEYS.AT_VFGH]: atVfghAdapter,
  [ADAPTER_KEYS.AT_VWGH]: atVwghAdapter,
  [ADAPTER_KEYS.AT_BVWG]: atBvwgAdapter,
  [ADAPTER_KEYS.AT_LVWG]: atLvwgAdapter,
  [ADAPTER_KEYS.AT_ASYLGH]: atAsylghAdapter,
  [ADAPTER_KEYS.AT_UBAS]: atUbasAdapter,
  [ADAPTER_KEYS.AT_UVS]: atUvsAdapter,
  [ADAPTER_KEYS.AT_VERG]: atVergAdapter,
  [ADAPTER_KEYS.AT_UMSE]: atUmseAdapter,
  [ADAPTER_KEYS.AT_BKS]: atBksAdapter,
  [ADAPTER_KEYS.AT_FINDOK]: atFindokAdapter,
  [ADAPTER_KEYS.EU_ECJ]: euEcjAdapter,
  [ADAPTER_KEYS.COE_ECHR]: coeEchrAdapter,
  [ADAPTER_KEYS.HU_BHGY]: huBhgyAdapter,
  [ADAPTER_KEYS.UK_FCL]: ukFclAdapter,
  [ADAPTER_KEYS.PL_KIS]: plKisAdapter,
  [ADAPTER_KEYS.PL_UODO]: plUodoAdapter,
  [ADAPTER_KEYS.PL_UOKIK]: plUokikAdapter,
  [ADAPTER_KEYS.BR_TJDFT]: brTjdftAdapter,
  [ADAPTER_KEYS.CZ_NS_SBIRKA]: czNsSbirkaAdapter,
  [ADAPTER_KEYS.CZ_ISIR]: czIsirAdapter,
} as const satisfies AdapterRegistry;

type SourceImport = Pick<
  SourceAdapter,
  "name" | "country" | "language" | "sourceFields" | "sourceSurfaces"
> & {
  readonly key: ImportSourceKey;
  readonly reparseStoredRaw: NonNullable<SourceAdapter["reparseStoredRaw"]>;
};

type ImportRegistry = {
  readonly [TKey in ImportSourceKey]: SourceImport & { readonly key: TKey };
};

const IMPORT_REGISTRY = {
  [IMPORT_SOURCE_KEYS.COURTLISTENER]: courtListenerImport,
  [IMPORT_SOURCE_KEYS.SK_NSS_INDEX]: skNssIndexImport,
  [IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES]: skNssSentencesImport,
} as const satisfies ImportRegistry;

const SOURCE_REGISTRATIONS = [
  ...Object.values(ADAPTER_KEYS).map(
    (key) =>
      ({ key, capability: "crawl", source: ADAPTER_REGISTRY[key] }) as const,
  ),
  ...Object.values(IMPORT_SOURCE_KEYS).map(
    (key) =>
      ({ key, capability: "import", source: IMPORT_REGISTRY[key] }) as const,
  ),
];

export type SourceRegistration = (typeof SOURCE_REGISTRATIONS)[number];
export type SourceRegistrationKey = SourceRegistration["key"];

/** Both importers and crawlers participate in inventory and surface conformance. */
export const listSourceRegistrations = (): readonly SourceRegistration[] =>
  checkedSourceRegistrations(SOURCE_REGISTRATIONS);

export const getSourceRegistration = (
  key: string,
): SourceRegistration | undefined =>
  listSourceRegistrations().find((registration) => registration.key === key);

/** Look up an adapter by its key. */
export const getAdapter = (key: string): SourceAdapter | undefined => {
  const registration = getSourceRegistration(key);
  return registration?.capability === "crawl" ? registration.source : undefined;
};

/** List all registered adapters. */
export const listAdapters = (): readonly AdapterRegistry[AdapterKey][] =>
  listSourceRegistrations().flatMap((registration) =>
    registration.capability === "crawl" ? [registration.source] : [],
  );

/** List all registered adapter keys. */
export const listAdapterKeys = (): readonly AdapterKey[] =>
  Object.values(ADAPTER_KEYS);

/** Decision-producing sources with an inline or deferred document stage. */
export const listDocumentStageAdapters = () =>
  listAdapters().map(({ key, documentStage }) => ({ key, documentStage }));

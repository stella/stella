// parser-output-unchanged: The new ITA entry leaves existing jurisdictions and their outputs unchanged.
// parser-output-unchanged: the cz-ns-sbirka adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the br-tjdft adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
import "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import "@/api/lib/case-law/citation-storage-bounds";
import "@/api/lib/case-law/ingestion-user-agent";
/**
 * Lazy adapter module registry.
 *
 * Shared between health-check.ts and update-adapter-fixtures.ts to
 * avoid duplicating the adapter import map. Uses dynamic
 * imports to avoid pulling in the full app dependency graph.
 */

import { panic } from "better-result";

import {
  ADAPTER_KEYS,
  type AdapterKey,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import type { SourceAdapter } from "@stll/case-law-ingestion-core/ingestion-types";

type AdapterLoader = () => Promise<SourceAdapter>;

/**
 * Map of adapter keys to lazy-import functions.
 * Each entry returns the adapter's module without
 * eagerly resolving posthog, env, or other heavy deps.
 */
export const ADAPTER_MODULES = {
  [ADAPTER_KEYS.CZ_NS]: async () => (await import("./cz-ns")).czNsAdapter,
  [ADAPTER_KEYS.CZ_NSS]: async () => (await import("./cz-nss")).czNssAdapter,
  [ADAPTER_KEYS.CZ_US]: async () => (await import("./cz-us")).czUsAdapter,
  [ADAPTER_KEYS.CZ_REGIONAL]: async () =>
    (await import("./cz-regional")).czRegionalAdapter,
  [ADAPTER_KEYS.CZ_UOHS]: async () => (await import("./cz-uohs")).czUohsAdapter,
  [ADAPTER_KEYS.BR_TST]: async () => (await import("./br-tst")).brTstAdapter,
  [ADAPTER_KEYS.SK_COURTS]: async () =>
    (await import("./sk-courts")).skCourtsAdapter,
  [ADAPTER_KEYS.SK_US]: async () => (await import("./sk-us")).skUsAdapter,
  [ADAPTER_KEYS.PL_COURTS]: async () =>
    (await import("@stll/case-law-adapters/pl-courts")).plCourtsAdapter,
  [ADAPTER_KEYS.PL_SN]: async () =>
    (await import("@stll/case-law-adapters/pl-sn")).plSnAdapter,
  [ADAPTER_KEYS.PL_KIO]: async () => (await import("./pl-kio")).plKioAdapter,
  [ADAPTER_KEYS.ES_TC_BOE]: async () =>
    (await import("@stll/case-law-adapters/es-tc-boe")).esTcBoeAdapter,
  [ADAPTER_KEYS.PL_TK]: async () =>
    (await import("@stll/case-law-adapters/pl-tk")).plTkAdapter,
  [ADAPTER_KEYS.PL_NSA]: async () =>
    (await import("@stll/case-law-adapters/pl-nsa")).plNsaAdapter,
  [ADAPTER_KEYS.PL_NCOURT]: async () =>
    (await import("@stll/case-law-adapters/pl-ncourt")).plNcourtAdapter,
  [ADAPTER_KEYS.AT_COURTS]: async () =>
    (await import("@stll/case-law-adapters/at-courts")).atCourtsAdapter,
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: async () =>
    (await import("./it-constitutional")).itConstitutionalAdapter,
  [ADAPTER_KEYS.AT_VFGH]: async () =>
    (await import("@stll/case-law-adapters/at-vfgh")).atVfghAdapter,
  [ADAPTER_KEYS.AT_VWGH]: async () =>
    (await import("@stll/case-law-adapters/at-vwgh")).atVwghAdapter,
  [ADAPTER_KEYS.AT_BVWG]: async () =>
    (await import("@stll/case-law-adapters/at-bvwg")).atBvwgAdapter,
  [ADAPTER_KEYS.AT_LVWG]: async () =>
    (await import("@stll/case-law-adapters/at-lvwg")).atLvwgAdapter,
  [ADAPTER_KEYS.AT_ASYLGH]: async () =>
    (await import("@stll/case-law-adapters/at-asylgh")).atAsylghAdapter,
  [ADAPTER_KEYS.AT_UBAS]: async () =>
    (await import("@stll/case-law-adapters/at-ubas")).atUbasAdapter,
  [ADAPTER_KEYS.AT_UVS]: async () =>
    (await import("@stll/case-law-adapters/at-uvs")).atUvsAdapter,
  [ADAPTER_KEYS.AT_VERG]: async () =>
    (await import("@stll/case-law-adapters/at-verg")).atVergAdapter,
  [ADAPTER_KEYS.AT_UMSE]: async () =>
    (await import("@stll/case-law-adapters/at-umse")).atUmseAdapter,
  [ADAPTER_KEYS.AT_BKS]: async () =>
    (await import("@stll/case-law-adapters/at-bks")).atBksAdapter,
  [ADAPTER_KEYS.AT_FINDOK]: async () =>
    (await import("./at-findok")).atFindokAdapter,
  [ADAPTER_KEYS.EU_ECJ]: async () => (await import("./eu-ecj")).euEcjAdapter,
  [ADAPTER_KEYS.COE_ECHR]: async () =>
    (await import("./coe-echr")).coeEchrAdapter,
  [ADAPTER_KEYS.HU_BHGY]: async () => (await import("./hu-bhgy")).huBhgyAdapter,
  [ADAPTER_KEYS.UK_FCL]: async () => (await import("./uk-fcl")).ukFclAdapter,
  [ADAPTER_KEYS.PL_KIS]: async () =>
    (await import("@stll/case-law-adapters/pl-kis")).plKisAdapter,
  [ADAPTER_KEYS.PL_UODO]: async () =>
    (await import("@stll/case-law-adapters/pl-uodo")).plUodoAdapter,
  [ADAPTER_KEYS.PL_UOKIK]: async () =>
    (await import("@stll/case-law-adapters/pl-uokik")).plUokikAdapter,
  [ADAPTER_KEYS.BR_TJDFT]: async () =>
    (await import("./br-tjdft")).brTjdftAdapter,
  [ADAPTER_KEYS.CZ_NS_SBIRKA]: async () =>
    (await import("./cz-ns-sbirka")).czNsSbirkaAdapter,
  [ADAPTER_KEYS.CZ_ISIR]: async () => (await import("./cz-isir")).czIsirAdapter,
} as const satisfies Record<AdapterKey, AdapterLoader>;

const adapterKeyFromString = (key: string): AdapterKey | undefined =>
  Object.values(ADAPTER_KEYS).find((candidate) => candidate === key);

/**
 * Load a single adapter by key. Returns undefined if the key is not
 * registered. Import failures propagate to the caller.
 */
export const loadAdapterByKey = async (
  key: string,
): Promise<SourceAdapter | undefined> => {
  const adapterKey = adapterKeyFromString(key);
  if (adapterKey === undefined) {
    return undefined;
  }
  const adapter = await ADAPTER_MODULES[adapterKey]();
  if (adapter.key !== adapterKey) {
    return panic(`Adapter registry key mismatch for ${adapterKey}`);
  }
  return adapter;
};

/** List all registered adapter keys. */
export const listAdapterKeys = (): readonly AdapterKey[] =>
  Object.values(ADAPTER_KEYS);

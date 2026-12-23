// parser-output-unchanged: The new ITA entry leaves existing jurisdictions and their outputs unchanged.
// parser-output-unchanged: the cz-ns-sbirka adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the br-tjdft adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the TST adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: Registers the NSS publisher-reference URL schema; other adapters retain their own schemas.
// parser-output-unchanged: the ÚOHS adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
import { AT_RIS_HEADNOTE_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/at-courts.metadata-urls";
import { CZ_NSS_PUBLISHER_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/cz-nss.metadata-urls";
import { CZ_UOHS_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/cz-uohs.metadata-urls";
import { ES_TC_BOE_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/es-tc-boe.metadata-urls";
import { EU_ECJ_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/eu-ecj.metadata-urls";
import { PL_COURTS_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/pl-courts.metadata-urls";
import { PL_KIS_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/pl-kis.metadata-urls";
import { PL_NSA_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/pl-nsa.metadata-urls";
import { PL_TK_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/pl-tk.metadata-urls";
import { PL_UOKIK_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/pl-uokik.metadata-urls";
import { SK_COURTS_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/sk-courts.metadata-urls";
import {
  ADAPTER_KEYS,
  type AdapterKey,
  IMPORT_SOURCE_KEYS,
  type ImportSourceKey,
} from "@stll/case-law-ingestion-core/ingestion-constants";

import { CZ_NS_COLLECTION_METADATA_URL_SCHEMA } from "@/api/lib/legal-search/cz-ns-collection-entry";

const DOCUMENT_SUPPLEMENTS_METADATA_URL_SCHEMA = {
  documentSupplements: { items: { sourceUrl: "url" } },
} as const;

/** Pure companion imports avoid the eager adapter registry and its source clients. */
export const METADATA_URL_SCHEMAS = {
  [ADAPTER_KEYS.CZ_REGIONAL]: undefined,
  [ADAPTER_KEYS.CZ_NS]: undefined,
  [ADAPTER_KEYS.CZ_NSS]: CZ_NSS_PUBLISHER_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.CZ_US]: undefined,
  [ADAPTER_KEYS.SK_COURTS]: SK_COURTS_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.SK_US]: undefined,
  [ADAPTER_KEYS.PL_COURTS]: {
    ...PL_COURTS_METADATA_URL_SCHEMA,
    ...DOCUMENT_SUPPLEMENTS_METADATA_URL_SCHEMA,
  },
  [ADAPTER_KEYS.PL_SN]: undefined,
  [ADAPTER_KEYS.PL_KIO]: undefined,
  [ADAPTER_KEYS.ES_TC_BOE]: ES_TC_BOE_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.PL_TK]: PL_TK_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.PL_NSA]: PL_NSA_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.PL_NCOURT]: DOCUMENT_SUPPLEMENTS_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.AT_COURTS]: AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: {
    italianArchive: {
      source: { sourceUri: "url", licenceUrl: "url", publisherUrl: "url" },
    },
  },
  [ADAPTER_KEYS.AT_VFGH]: AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.AT_VWGH]: AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.AT_BVWG]: AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.AT_LVWG]: AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.AT_ASYLGH]: AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.AT_UBAS]: AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.AT_UVS]: AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.AT_VERG]: AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.AT_UMSE]: AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.AT_BKS]: AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.AT_FINDOK]: undefined,
  [ADAPTER_KEYS.EU_ECJ]: EU_ECJ_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.COE_ECHR]: undefined,
  [ADAPTER_KEYS.HU_BHGY]: undefined,
  [ADAPTER_KEYS.UK_FCL]: undefined,
  [ADAPTER_KEYS.PL_KIS]: PL_KIS_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.PL_UODO]: undefined,
  [ADAPTER_KEYS.PL_UOKIK]: PL_UOKIK_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.BR_TJDFT]: undefined,
  [ADAPTER_KEYS.CZ_NS_SBIRKA]: CZ_NS_COLLECTION_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.CZ_ISIR]: undefined,
  [ADAPTER_KEYS.CZ_UOHS]: CZ_UOHS_METADATA_URL_SCHEMA,
  [ADAPTER_KEYS.BR_TST]: undefined,
  [IMPORT_SOURCE_KEYS.COURTLISTENER]: undefined,
  [IMPORT_SOURCE_KEYS.SK_NSS_INDEX]: undefined,
  [IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES]: undefined,
} as const satisfies Record<AdapterKey | ImportSourceKey, unknown>;

/** Callers carry the adapter identity; metadata values never select their own contract. */
export const metadataUrlSchemaForAdapter = (adapterKey: string): unknown => {
  if (!Object.hasOwn(METADATA_URL_SCHEMAS, adapterKey)) {
    return undefined;
  }
  return Reflect.get(METADATA_URL_SCHEMAS, adapterKey);
};

export const composedMetadataUrlSchema = (schema?: unknown) => ({
  ...(typeof schema === "object" && schema !== null ? schema : {}),
  ...DOCUMENT_SUPPLEMENTS_METADATA_URL_SCHEMA,
});

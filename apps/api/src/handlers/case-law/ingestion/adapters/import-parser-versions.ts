import {
  IMPORT_SOURCE_KEYS,
  type ImportSourceKey,
} from "@stll/case-law-ingestion-core/ingestion-constants";

import { COURTLISTENER_PARSER_VERSION } from "./courtlistener/map";
import { SK_NSS_INDEX_PARSER_VERSION } from "./sk-nss-index";
import { SK_NSS_SENTENCES_PARSER_VERSION } from "./sk-nss-sentences";

/** The parser version each import source stamps on what it builds today. */
export const IMPORT_PARSER_VERSIONS = {
  [IMPORT_SOURCE_KEYS.COURTLISTENER]: COURTLISTENER_PARSER_VERSION,
  [IMPORT_SOURCE_KEYS.SK_NSS_INDEX]: SK_NSS_INDEX_PARSER_VERSION,
  [IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES]: SK_NSS_SENTENCES_PARSER_VERSION,
} as const satisfies Record<ImportSourceKey, number>;

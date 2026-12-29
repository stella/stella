// parser-output-unchanged: include the existing document identity in field diagnostics.
// parser-output-unchanged: diagnostics and pure helper imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: source-exclusion-contract: Publisher schemas, raw retention and coverage checks do not change parsed decision projections.
import { IMPORT_SOURCE_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { getIngestionDiagnosticsSink } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
import {
  recordPublisherFieldCoverage,
  retainedPublisherParts,
} from "@stll/case-law-ingestion-core/publisher-field-coverage";

import {
  COURTLISTENER_SOURCE_FIELD_INVENTORY,
  COURTLISTENER_SOURCE_SURFACES,
} from "./inventory";
import {
  COURTLISTENER_IMPORT_KEY,
  COURTLISTENER_PARSER_VERSION,
  mapCourtListenerRecord,
  reparseStoredRaw,
} from "./map";

/** Import discovery and source leases belong to the caller; this capability performs no I/O. */
const manifest = IMPORT_SOURCE_MANIFESTS[COURTLISTENER_IMPORT_KEY];

export const courtListenerImport = {
  key: manifest.key,
  name: manifest.name,
  country: manifest.country,
  language: "en",
  manifest,
  parserVersion: COURTLISTENER_PARSER_VERSION,
  mapRecord: (input: unknown) =>
    mapCourtListenerRecord(input).tap((result) => {
      const parts = retainedPublisherParts({
        adapterKey: manifest.key,
        result,
      });
      recordPublisherFieldCoverage({
        sourceDocumentId: result.sourceDocumentId,
        adapterKey: manifest.key,
        inventory: COURTLISTENER_SOURCE_FIELD_INVENTORY,
        observedFields:
          COURTLISTENER_SOURCE_FIELD_INVENTORY.listSourceFields(parts),
        report: getIngestionDiagnosticsSink().error,
      });
    }),
  reparseStoredRaw,
  sourceFields: COURTLISTENER_SOURCE_FIELD_INVENTORY,
  sourceSurfaces: COURTLISTENER_SOURCE_SURFACES,
} as const;

// parser-output-unchanged: Publisher accounting observes the assembled item without changing its decision.
// parser-output-unchanged: diagnostics and pure helper imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: imports ingestion bindings directly from their existing owner.
import { panic } from "better-result";

import {
  type AdapterKey,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import { getIngestionDiagnosticsSink } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
import {
  acceptedDocument,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { createDocumentReadSequence } from "@stll/case-law-ingestion-core/publisher-page";
import { classifyFailure } from "@stll/errors";

type PlainTextItemOptions<T> = {
  adapterKey: AdapterKey;
  rawListing: string;
  build: () => Promise<T>;
  decisionOf: (value: T) => IngestionResult | undefined;
};

type PlainTextItemOutcome<T> =
  | { type: "built"; value: T }
  | { type: "item_build_failed"; decision: IngestionResult; value: T };

/** Source assembly keeps rejected raw; the page records its explicit item outcome. */
export const buildPlainTextItem = async <T>({
  adapterKey,
  rawListing,
  build,
  decisionOf,
}: PlainTextItemOptions<T>): Promise<PlainTextItemOutcome<T>> => {
  const readDocument = createDocumentReadSequence(adapterKey);
  const { value, decision } = await readDocument(
    async () => {
      const built = await build();
      return { value: built, decision: decisionOf(built) };
    },
    {
      accepted: (item) => acceptedDocument(item.decision),
    },
  );
  if (decision === undefined) {
    return { type: "built", value };
  }
  switch (decision.plainTextOutcome.type) {
    case "accepted":
      return { type: "built", value };
    case "item_build_failed":
      break;
    default:
      decision.plainTextOutcome satisfies never;
      return panic("Unhandled plain-text item outcome");
  }
  getIngestionDiagnosticsSink().observeFailure(
    classifyFailure(decision.plainTextOutcome.error, "response_invalid"),
    {
      event: "case_law.ingestion.item_build_failed",
      ctx: {
        adapterKey,
        ...(decision.sourceDocumentId === undefined
          ? {}
          : { documentId: decision.sourceDocumentId }),
      },
    },
  );
  const hasSourceRaw =
    decision.sourceRaw !== undefined ||
    decision.sourceRawBytes !== undefined ||
    (decision.sourceRawObjects !== undefined &&
      Object.keys(decision.sourceRawObjects).length > 0);
  const parserVersion = decision.parserVersion ?? PARSER_VERSIONS[adapterKey];
  return {
    type: "item_build_failed",
    value,
    decision: {
      ...decision,
      ...(hasSourceRaw
        ? {}
        : {
            sourceRaw: encodeSourceRawEnvelope({ listing: rawListing }),
            sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
          }),
      parserVersion,
    },
  };
};

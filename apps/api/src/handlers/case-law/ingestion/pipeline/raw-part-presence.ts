import { Result } from "better-result";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  decodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  type SourceRawPartPresence,
  sourceRawPartPresence,
} from "@stll/case-law-ingestion-core/source-raw-envelope";

/**
 * Which parts a stored raw envelope holds, or null for a raw artifact that
 * is no envelope. Read from the observation alone, apart from the raw write,
 * so an offline plan records it too.
 */
export const storedArtifactPartPresence = (
  result: Pick<IngestionResult, "sourceRaw" | "sourceRawBytes">,
  contentType: string,
): SourceRawPartPresence | null => {
  if (contentType !== SOURCE_RAW_ENVELOPE_CONTENT_TYPE) {
    return null;
  }
  const { sourceRaw, sourceRawBytes } = result;
  const raw =
    sourceRawBytes === undefined
      ? sourceRaw
      : Result.try(() =>
          new TextDecoder("utf-8", { fatal: true }).decode(sourceRawBytes),
        ).unwrapOr(undefined);
  const parts = raw === undefined ? null : decodeSourceRawEnvelope(raw);
  return parts === null ? null : sourceRawPartPresence(parts);
};

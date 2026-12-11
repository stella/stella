import type { PreparedBulkChunk } from "@/api/handlers/case-law/ingestion/bulk-load/chunk";

// @ts-expect-error A chunk is loadable only as `prepareBulkChunk` readied it, raw envelopes included.
export const forged: PreparedBulkChunk = {
  fromRecord: 0,
  toRecord: 0,
  decisions: [],
};

import { PUBLISHER_FIELD_COVERAGE_EVENT } from "@stll/case-law-ingestion-core/publisher-field-coverage";

import type { LogRecord } from "../apps/api/src/lib/observability/logger";

const FIELD_COVERAGE_EVENTS: ReadonlySet<string> = new Set(
  Object.values(PUBLISHER_FIELD_COVERAGE_EVENT),
);

/** What a field coverage message adds for its reader. No stored value. */
const READER_AIDS: ReadonlySet<string> = new Set([
  "sourceDocumentId",
  "unmappedFields",
]);

/**
 * A warning as the output proof compares it. A field coverage message keeps
 * its event, source, failure and counts. The record and field names it spells
 * out are for the reader of the log, so rewording them is no new output. Every
 * other warning is compared whole.
 */
export const comparableRecord = (record: LogRecord): LogRecord =>
  record.attributes !== undefined && FIELD_COVERAGE_EVENTS.has(record.message)
    ? {
        ...record,
        attributes: Object.fromEntries(
          Object.entries(record.attributes).filter(
            ([key]) => !READER_AIDS.has(key),
          ),
        ),
      }
    : record;

import { STORED_RAW_REPARSE_REJECTION } from "@stll/case-law-ingestion-core/ingestion-types";
import type { PlainTextError } from "@stll/case-law-ingestion-core/plain-text";
import {
  sharedTextRuleForPlainTextRefusal,
  type SharedTextRuleId,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";

/**
 * A stored input whose plain text the text rules refused, as every path that
 * re-derives a decision from it records it: no document, under the shared
 * text rule that refused it when one did. A property of the input, never of
 * the run reading it.
 */
type PlainTextRefusal = {
  reason: typeof STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT;
  refusedTextRule?: SharedTextRuleId;
};

export const plainTextRefusalOf = (error: PlainTextError): PlainTextRefusal => {
  const refusedTextRule = sharedTextRuleForPlainTextRefusal(error.reason);
  return {
    reason: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
    ...(refusedTextRule === undefined ? {} : { refusedTextRule }),
  };
};

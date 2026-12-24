import type * as v from "valibot";

import { CONTACT_IMPORT_FIELDS } from "@stll/api-contract";
import {
  type BrowserOperations,
  createBrowserResponseContract,
} from "@stll/api-contract/operations";
import { chatTurnResumeProbeSchema } from "@stll/chat/resume-contract";
import { CSV_PARSE_STATUS, parseCSVWithMetadata } from "@stll/spreadsheet/csv";

export const browserBindings = {
  probe: chatTurnResumeProbeSchema,
  validateCsv(value: unknown) {
    if (typeof value !== "string") {
      return false;
    }
    const parsed = parseCSVWithMetadata(value);
    if (
      parsed.status !== CSV_PARSE_STATUS.SUCCESS ||
      parsed.skippedBlankRowCount > 0
    ) {
      return false;
    }
    const header = parsed.rows.at(0);
    return (
      header !== undefined &&
      CONTACT_IMPORT_FIELDS.every((field, index) => header[index] === field) &&
      parsed.rows.every((row) => row.length === CONTACT_IMPORT_FIELDS.length)
    );
  },
};

export const browserResponseContract =
  createBrowserResponseContract(browserBindings);
export type PilotRoutes = BrowserOperations<
  v.InferOutput<typeof browserBindings.probe>
>;

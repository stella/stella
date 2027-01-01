import { CASE_LAW_RECONCILIATION_ITEM_PARSER_BRAKE_CONSTRAINT } from "../case-law-reconciliation-item-parser-brake-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-case-law-reconciliation-items-parser-brake",
  introducedBy: "20261231172300_case_law_reconciliation_parser_brake",
  lifecycle: "pending",
  type: "constraints",
  values: [CASE_LAW_RECONCILIATION_ITEM_PARSER_BRAKE_CONSTRAINT],
} satisfies OnlineMigrationEntry;

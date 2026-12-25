import { LEGAL_LIST_PURPOSE_CONSTRAINTS } from "../legal-list-purpose-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-legal-list-purpose-constraints",
  introducedBy: "20261225034000_legal_list_purpose",
  lifecycle: "pending",
  type: "constraints",
  values: LEGAL_LIST_PURPOSE_CONSTRAINTS,
} satisfies OnlineMigrationEntry;

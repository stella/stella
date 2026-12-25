import { LEGAL_LIST_PURPOSE_CONSTRAINT_VALIDATIONS } from "../legal-list-purpose-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-legal-list-purpose-constraint-validations",
  introducedBy: "20261225034000_legal_list_purpose",
  lifecycle: "pending",
  type: "repairs",
  values: LEGAL_LIST_PURPOSE_CONSTRAINT_VALIDATIONS,
} satisfies OnlineMigrationEntry;

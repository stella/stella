import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SHAREPOINT_CONNECTION_SCOPE_REPAIR } from "../sharepoint-connection-scope-repair";

export default {
  id: "repairs-sharepoint-connection-scope-repair",
  introducedBy: "20261209163024_legal_list_claim_review_reason_cutoff",
  lifecycle: "pending",
  type: "repairs",
  values: [SHAREPOINT_CONNECTION_SCOPE_REPAIR],
} satisfies OnlineMigrationEntry;

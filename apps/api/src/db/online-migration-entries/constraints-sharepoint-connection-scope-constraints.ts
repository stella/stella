import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SHAREPOINT_CONNECTION_SCOPE_CONSTRAINTS } from "../sharepoint-connection-scope-repair";

export default {
  id: "constraints-sharepoint-connection-scope-constraints",
  introducedBy: "20261209163024_legal_list_claim_review_reason_cutoff",
  lifecycle: "pending",
  type: "constraints",
  values: [...SHAREPOINT_CONNECTION_SCOPE_CONSTRAINTS],
} satisfies OnlineMigrationEntry;

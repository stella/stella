import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SHAREPOINT_PUSH_ATTEMPT_CREATE_CONSTRAINTS } from "../sharepoint-push-attempt-create-constraint-validation";

export default {
  id: "constraints-sharepoint-push-attempt-create-constraints",
  introducedBy: "20261213163027_sharepoint_push_attempt_create",
  lifecycle: "pending",
  type: "constraints",
  values: [...SHAREPOINT_PUSH_ATTEMPT_CREATE_CONSTRAINTS],
} satisfies OnlineMigrationEntry;

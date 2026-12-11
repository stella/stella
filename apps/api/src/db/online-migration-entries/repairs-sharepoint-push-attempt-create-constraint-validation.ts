import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SHAREPOINT_PUSH_ATTEMPT_CREATE_CONSTRAINT_VALIDATIONS } from "../sharepoint-push-attempt-create-constraint-validation";

export default {
  id: "repairs-sharepoint-push-attempt-create-constraint-validation",
  introducedBy: "20261213163027_sharepoint_push_attempt_create",
  lifecycle: "pending",
  type: "repairs",
  values: [...SHAREPOINT_PUSH_ATTEMPT_CREATE_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;

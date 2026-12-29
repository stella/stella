import {
  CORRESPONDENCE_DROP_REASON_CONSTRAINT,
  CORRESPONDENCE_DROP_REASON_CONSTRAINT_VALIDATION,
} from "../correspondence-drop-reason-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-correspondence-drop-reason-constraint-validation",
  introducedBy: CORRESPONDENCE_DROP_REASON_CONSTRAINT.introducedBy,
  lifecycle: "pending",
  type: "repairs",
  values: [CORRESPONDENCE_DROP_REASON_CONSTRAINT_VALIDATION],
} satisfies OnlineMigrationEntry;

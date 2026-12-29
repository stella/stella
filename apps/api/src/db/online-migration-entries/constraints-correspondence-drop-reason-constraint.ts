import { CORRESPONDENCE_DROP_REASON_CONSTRAINT } from "../correspondence-drop-reason-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-correspondence-drop-reason-constraint",
  introducedBy: CORRESPONDENCE_DROP_REASON_CONSTRAINT.introducedBy,
  lifecycle: "pending",
  type: "constraints",
  values: [CORRESPONDENCE_DROP_REASON_CONSTRAINT],
} satisfies OnlineMigrationEntry;

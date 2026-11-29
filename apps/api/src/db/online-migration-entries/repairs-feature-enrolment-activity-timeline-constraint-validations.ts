import { FEATURE_ENROLMENT_ACTIVITY_TIMELINE_CONSTRAINT_VALIDATIONS } from "../feature-enrolment-activity-timeline-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-feature-enrolment-activity-timeline-constraint-validations",
  revision: 1617,
  lifecycle: "pending",
  type: "repairs",
  values: [...FEATURE_ENROLMENT_ACTIVITY_TIMELINE_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;

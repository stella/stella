import { FEATURE_ENROLMENT_ACTIVITY_TIMELINE_CONSTRAINTS } from "../feature-enrolment-activity-timeline-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-feature-enrolment-activity-timeline-constraints",
  revision: 1616,
  lifecycle: "pending",
  type: "constraints",
  values: [...FEATURE_ENROLMENT_ACTIVITY_TIMELINE_CONSTRAINTS],
} satisfies OnlineMigrationEntry;

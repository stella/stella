import type { OnlineMigrationEntry } from "../online-migration-entry";
import { RATE_CARD_OWNER_CONSTRAINT_VALIDATIONS } from "../rate-card-owner-constraints";

export default {
  id: "repairs-rate-card-owner-constraint-validations",
  revision: 1614,
  lifecycle: "pending",
  type: "repairs",
  values: [...RATE_CARD_OWNER_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;

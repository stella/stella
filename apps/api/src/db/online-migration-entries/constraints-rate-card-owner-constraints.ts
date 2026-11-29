import type { OnlineMigrationEntry } from "../online-migration-entry";
import { RATE_CARD_OWNER_CONSTRAINTS } from "../rate-card-owner-constraints";

export default {
  id: "constraints-rate-card-owner-constraints",
  revision: 1610,
  lifecycle: "pending",
  type: "constraints",
  values: [...RATE_CARD_OWNER_CONSTRAINTS],
} satisfies OnlineMigrationEntry;

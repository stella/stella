import { DESKTOP_AI_ACTIONS_CONSTRAINT } from "../desktop-ai-actions-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-desktop-ai-actions-constraint",
  revision: 1624,
  lifecycle: "pending",
  type: "constraints",
  values: [DESKTOP_AI_ACTIONS_CONSTRAINT],
} satisfies OnlineMigrationEntry;

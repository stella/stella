import { CHAT_TURN_PLACED_APPROVALS_CONSTRAINT_VALIDATIONS } from "../chat-turn-placed-approvals-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-chat-turn-placed-approvals-constraint-validations",
  introducedBy: "20261226030500_chat_turn_placed_approvals",
  lifecycle: "pending",
  type: "repairs",
  values: [...CHAT_TURN_PLACED_APPROVALS_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;

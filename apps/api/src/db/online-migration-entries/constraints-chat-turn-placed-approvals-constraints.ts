import { CHAT_TURN_PLACED_APPROVALS_CONSTRAINTS } from "../chat-turn-placed-approvals-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-chat-turn-placed-approvals-constraints",
  introducedBy: "20261226030500_chat_turn_placed_approvals",
  lifecycle: "pending",
  type: "constraints",
  values: [...CHAT_TURN_PLACED_APPROVALS_CONSTRAINTS],
} satisfies OnlineMigrationEntry;

import { constraintRepairs } from "./constraint-repairs";
import type { OnlineConstraintValidation } from "./online-ddl";

const INTRODUCED_BY = "20261226061000_chat_turn_placed_approvals";

/** Each added NOT VALID with its nullable column, so every stored row fits. */
export const CHAT_TURN_PLACED_APPROVALS_CONSTRAINTS = [
  {
    tableName: "chat_turns",
    constraintName: "chat_turns_placed_approvals_check",
  },
  {
    tableName: "chat_queued_messages",
    constraintName: "chat_queued_messages_accepted_approvals_check",
  },
] as const satisfies readonly OnlineConstraintValidation[];

export const CHAT_TURN_PLACED_APPROVALS_CONSTRAINT_VALIDATIONS =
  constraintRepairs(INTRODUCED_BY, CHAT_TURN_PLACED_APPROVALS_CONSTRAINTS);

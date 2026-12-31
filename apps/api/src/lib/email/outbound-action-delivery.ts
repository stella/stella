import {
  OUTBOUND_ACTION_STATUSES,
  type OutboundActionStatus,
} from "@stll/api-contract/outbound-action";

/**
 * Whether an action in the state may have reached its recipient. `sending`
 * counts as delivered: it stays there when the outcome of the provider call is
 * unknown. `failed` is entered only on the provider's own refusal.
 */
const DELIVERY = {
  pending: "never",
  sending: "possible",
  sent: "possible",
  failed: "never",
  discarded: "never",
  expired: "never",
} as const satisfies Record<OutboundActionStatus, "never" | "possible">;

/**
 * The states of an action that never left stella. It is no correspondence, so
 * a person's departure deletes it and no legal hold keeps it by itself.
 */
export const NEVER_SENT_OUTBOUND_ACTION_STATUSES =
  OUTBOUND_ACTION_STATUSES.filter((status) => DELIVERY[status] === "never");

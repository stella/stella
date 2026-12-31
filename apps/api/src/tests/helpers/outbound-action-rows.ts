import {
  OUTBOUND_ACTION_STATUSES,
  type OutboundActionStatus,
} from "@stll/api-contract/outbound-action";

import type { outboundActions } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";

const SETTLED_AT = new Date("2026-12-27T08:00:00.000Z");

/** The fields each status carries under outbound_actions_state_fields_check. */
const STATE_FIELDS = {
  pending: {},
  sending: { confirmedAt: SETTLED_AT },
  sent: {
    confirmedAt: SETTLED_AT,
    completedAt: SETTLED_AT,
    providerMessageId: "provider-message",
  },
  failed: {
    confirmedAt: SETTLED_AT,
    completedAt: SETTLED_AT,
    failureCode: "recipient_rejected",
  },
  discarded: { completedAt: SETTLED_AT },
  expired: {},
} as const satisfies Record<
  OutboundActionStatus,
  Partial<
    Record<"confirmedAt" | "completedAt", Date> &
      Record<"providerMessageId" | "failureCode", string>
  >
>;

type OutboundActionOwner = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  chatThreadId: SafeId<"chatThread">;
};

/** One action of the person's in the chat, in every state there is. */
export const outboundActionInEveryState = (owner: OutboundActionOwner) =>
  OUTBOUND_ACTION_STATUSES.map((status) => ({
    ...owner,
    id: createSafeId<"outboundAction">(),
    kind: "email.send" as const,
    status,
    previewEncrypted: Buffer.from("preview"),
    previewIv: Buffer.alloc(12),
    previewHash: "a".repeat(64),
    expiresAt: new Date("2099-01-01T00:00:00Z"),
    ...STATE_FIELDS[status],
  })) satisfies (typeof outboundActions.$inferInsert)[];

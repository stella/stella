import { lawSuggestionComputerChangedRealtimeEvent } from "@stll/api-contract";

import type { LawMember } from "@/api/lib/agent-skills/law-member-computers";
import { broadcastToUser } from "@/api/lib/sse";

/** The member's answer changed, or a run began or ended on their computer. */
export const announceLawComputerChanged = ({
  organizationId,
  userId,
}: LawMember): void => {
  broadcastToUser(
    userId,
    organizationId,
    lawSuggestionComputerChangedRealtimeEvent(),
  );
};

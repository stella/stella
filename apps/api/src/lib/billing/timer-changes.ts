import { timersChangedRealtimeEvent } from "@stll/api-contract";

import { scheduleTimerActivityUpdates } from "@/api/lib/push/timer-activity-queue";
import type { TimerOwnerChange } from "@/api/lib/push/timer-activity-queue";
import { broadcastToUser } from "@/api/lib/sse";

/**
 * Tells the owner's own devices that their timers changed: open tabs and apps
 * read the timers again, and Lock Screens are redrawn. Call it once the
 * transaction that changed the timers has committed.
 */
export const announceTimerChange = (owner: TimerOwnerChange): void => {
  broadcastToUser(
    owner.userId,
    owner.organizationId,
    timersChangedRealtimeEvent(),
  );
  scheduleTimerActivityUpdates([owner]);
};

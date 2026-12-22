import { timerRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import {
  keyboardTimerBody,
  quickOwnedTimer,
} from "@/api/lib/billing/time-timers";

const quickTimer = createSafeRootHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Use the keyboard shortcut to pause running work, resume an identified timer or start when no timer exists.",
    permissions: { timeEntry: ["create", "update"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: timerRealtimeUpdates,
    mcp: { type: "internal", reason: "native_device" },
    aggregateMutation: {
      type: "independent",
      reason:
        "The timer owner lock serializes selection and mutation of the caller's own timers.",
    },
    body: keyboardTimerBody,
  },
  async function* (context) {
    return yield* quickOwnedTimer({ ...context, canStart: true });
  },
);
export default quickTimer;

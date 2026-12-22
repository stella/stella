import { timerRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  timerParams,
  timerStateTransition,
} from "@/api/lib/billing/time-timers";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Pause your timer without creating a time entry. Pausing an already paused timer leaves its elapsed time unchanged.",
  permissions: { timeEntry: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  realtime: timerRealtimeUpdates,
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  params: timerParams,
} satisfies HandlerConfig;

const pauseTimer = createSafeRootHandler(
  config,
  timerStateTransition("paused"),
);
export default pauseTimer;

import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";

import type { SafeId } from "@/api/lib/branded-types";
import { localAgentsTurnedOff } from "@/api/lib/desktop-runner/runtime";

type Member = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/**
 * What still works for a member after they turned a feature off, and how it
 * ends. Called after the change committed. Null for a feature that works only
 * inside the member's own requests, which its access check refuses from then
 * on.
 */
export const FEATURE_TURNED_OFF = {
  "time-billing": null,
  // The desktop reads the decision and stops recording by itself.
  "activity-timeline": null,
  "local-agents": localAgentsTurnedOff,
} as const satisfies Record<
  SelfServeFeatureId,
  ((member: Member) => void) | null
>;

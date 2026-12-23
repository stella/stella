import { panic } from "better-result";

import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import { useMemberStanding } from "@/hooks/use-permissions";
import { rateReadGrantFor } from "@/lib/workspaces/queries/rate-read-grant";
import type { RateReadGrant } from "@/lib/workspaces/queries/rate-read-grant";

export type RateReadAccess =
  | { type: "pending" }
  | { type: "granted"; grant: RateReadGrant }
  | { type: "denied" };

/**
 * Whether the signed-in member may read rates. "pending" is kept apart from
 * "denied": a form that hides rates saves without looking one up, so it must
 * not treat a member who may read them that way while the role loads.
 */
export const useRateReadAccess = (): RateReadAccess => {
  const standing = useMemberStanding(BILLING_MATTER_READ_PERMISSION);
  switch (standing.type) {
    case "pending":
      return { type: "pending" };
    case "unreadable":
      return { type: "denied" };
    case "known": {
      const grant = rateReadGrantFor(standing);
      return grant === null ? { type: "denied" } : { type: "granted", grant };
    }
    default:
      standing satisfies never;
      return panic("Unhandled member standing");
  }
};

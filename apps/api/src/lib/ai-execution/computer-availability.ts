import { panic } from "better-result";

import { DESKTOP_RUNNER_FEATURE_ID } from "@stll/api-contract/desktop-runner";
import type { ComputerAIAvailability } from "@stll/api-contract/organization-ai-availability";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { OrgAIConfigStatus } from "@/api/lib/ai-config-loader-core";
import { ownedActionStatusError } from "@/api/lib/ai-config-response";
import {
  type ActionPlaceDeps,
  chooseComputer,
} from "@/api/lib/ai-execution/action-place";
import { actionPlaceDeps } from "@/api/lib/ai-execution/action-place-deps";
import { loadFeatureAccessSnapshot } from "@/api/lib/auth/feature-access/context";
import type { MemberRunner, RunOwner } from "@/api/lib/desktop-runner/store";
import { isFeatureEnabled } from "@/api/lib/feature-access/policy";

/** What the member's computers report, by the same choice an action makes. */
export const reportedAvailability = (
  runners: readonly MemberRunner[],
): ComputerAIAvailability => {
  // The load is not read here: a busy computer frees itself, and an action
  // that meets one says so.
  const side = chooseComputer({ runners, openCompletions: 0 });
  if (side.type === "computer") {
    return { status: "ready" };
  }
  const { gap } = side;
  switch (gap.type) {
    case "busy":
      return { status: "ready" };
    case "not_connected":
      return { status: runners.length === 0 ? "none" : "offline" };
    case "needs_login":
      return { status: "needs_login" };
    case "limited":
      return { status: "limited", resetsAt: gap.resetsAt };
    case "harness_unavailable":
      return { status: "harness_unavailable" };
    default:
      gap satisfies never;
      return panic("Unknown gap of a reported computer");
  }
};

type ReadComputerAvailabilityOptions = {
  safeDb: SafeDb;
  owner: RunOwner;
  orgAIConfigStatus: OrgAIConfigStatus;
  /** What an action's own decision reads; the running service's by default. */
  placeDeps?: (safeDb: SafeDb) => {
    readPolicy: ActionPlaceDeps["readPolicy"];
    control: Pick<ActionPlaceDeps["control"], "readMemberRunners">;
  };
};

/**
 * What the member's computers can do with AI actions now. Clients ask for it
 * often, so it reads no further than its answer needs: nothing for a member
 * who may start no AI work, one statement for a member who did not turn
 * agents on, and the policy and the computers' rows for the rest.
 */
export const readComputerAvailability = async ({
  safeDb,
  owner,
  orgAIConfigStatus,
  placeDeps = actionPlaceDeps,
}: ReadComputerAvailabilityOptions): Promise<ComputerAIAvailability> => {
  if (ownedActionStatusError(orgAIConfigStatus) !== null) {
    return { status: "not_permitted" };
  }
  const snapshot = await loadFeatureAccessSnapshot({ safeDb, ...owner });
  if (snapshot.isErr()) {
    return { status: "unreadable" };
  }
  if (!isFeatureEnabled(snapshot.value, DESKTOP_RUNNER_FEATURE_ID, owner)) {
    return { status: "feature_off" };
  }
  const { control, readPolicy } = placeDeps(safeDb);
  const [policy, runners] = await Promise.all([
    readPolicy(owner.organizationId),
    control.readMemberRunners({ owner }),
  ]);
  if (policy === "unreadable" || runners.isErr()) {
    return { status: "unreadable" };
  }
  return policy === "off"
    ? { status: "organization_off" }
    : reportedAvailability(runners.value);
};

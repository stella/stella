import { panic } from "better-result";

import type { ComputerAIAvailability } from "@stll/api-contract/organization-ai-availability";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { OrgAIConfigStatus } from "@/api/lib/ai-config-loader-core";
import { ownedActionStatusError } from "@/api/lib/ai-config-response";
import {
  type ActionPlaceDeps,
  chooseComputer,
  readAccessGap,
} from "@/api/lib/ai-execution/action-place";
import { actionPlaceDeps } from "@/api/lib/ai-execution/action-place-deps";
import type { MemberRunner, RunOwner } from "@/api/lib/desktop-runner/store";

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
    readAccess: ActionPlaceDeps["readAccess"];
    control: Pick<ActionPlaceDeps["control"], "readMemberRunners">;
  };
};

/**
 * What the member's computers can do with AI actions now. Clients ask for it
 * often, so it reads no further than its answer needs: nothing for a member
 * who may start no AI work, and the computers' rows only where the
 * organization and the member let AI actions use them.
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
  const { control, readAccess } = placeDeps(safeDb);
  const gap = await readAccessGap({ readAccess }, owner);
  if (gap !== null) {
    return {
      status: gap.type === "policy_unreadable" ? "unreadable" : gap.type,
    };
  }
  const runners = await control.readMemberRunners({ owner });
  return runners.isErr()
    ? { status: "unreadable" }
    : reportedAvailability(runners.value);
};

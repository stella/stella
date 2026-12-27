import { panic, Result } from "better-result";

import type { ComputerAIAvailability } from "@stll/api-contract/organization-ai-availability";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { OrgAIConfigStatus } from "@/api/lib/ai-config-loader-core";
import { AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE } from "@/api/lib/ai-config-response";
import {
  accessGapOf,
  type ActionPlaceDeps,
  chooseComputer,
} from "@/api/lib/ai-execution/action-place";
import { actionPlaceDeps } from "@/api/lib/ai-execution/action-place-deps";
import {
  requestComputerAccess,
  type RequestComputerFacts,
} from "@/api/lib/ai-execution/desktop-ai-actions";
import { requireMemberAIAccess } from "@/api/lib/ai-execution/member-ai-access";
import type { MemberRunner, RunOwner } from "@/api/lib/desktop-runner/store";

/** What the member's computers report, by the same choice an action makes. */
export const reportedAvailability = (
  runners: readonly MemberRunner[],
): ComputerAIAvailability => {
  // The load is not read here: a busy computer frees itself, and an action
  // that meets one says so.
  const side = chooseComputer({
    runners,
    openCompletions: 0,
    maxOpenCompletions: 1,
  });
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

/** What these reads take from an action's own decision. */
export type ReportedComputersDeps = {
  readAccess: ActionPlaceDeps["readAccess"];
  control: Pick<ActionPlaceDeps["control"], "readMemberRunners">;
};

type ReadReportedComputersOptions = {
  deps: ReportedComputersDeps;
  owner: RunOwner;
  requestFacts: RequestComputerFacts;
};

/**
 * What the member's computers report, or why they may not be asked: whether
 * they may be used at all comes from what the request has read, and only then
 * are their rows read.
 */
export const readReportedComputers = async ({
  deps: { control, readAccess },
  owner,
  requestFacts,
}: ReadReportedComputersOptions) => {
  const known = await requestComputerAccess(requestFacts, owner);
  const gap = accessGapOf(known ?? (await readAccess(owner)));
  if (gap !== null) {
    return { type: "barred", gap } as const;
  }
  const runners = await control.readMemberRunners({ owner });
  return runners.isErr()
    ? ({ type: "unreadable" } as const)
    : ({ type: "reported", runners: runners.value } as const);
};

type ReadComputerAvailabilityOptions = {
  safeDb: SafeDb;
  owner: RunOwner;
  orgAIConfigStatus: OrgAIConfigStatus;
  requestFacts: RequestComputerFacts;
  /** What an action's own decision reads; the running service's by default. */
  placeDeps?: (safeDb: SafeDb) => ReportedComputersDeps;
};

/**
 * What the member's computers can do with AI actions now. Every signed-in page
 * asks, so it reads no further than its answer needs (`readReportedComputers`).
 * The two switches are therefore as old as the request; an action reads them,
 * and the computers' load, by itself when it starts.
 */
export const readComputerAvailability = async ({
  safeDb,
  owner,
  orgAIConfigStatus,
  requestFacts,
  placeDeps = actionPlaceDeps,
}: ReadComputerAvailabilityOptions): Promise<ComputerAIAvailability> => {
  const access = await requireMemberAIAccess({
    ...owner,
    orgAIConfigStatus,
    safeDb,
  });
  if (Result.isError(access)) {
    return {
      status:
        access.error.code === AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE
          ? "not_permitted"
          : "unreadable",
    };
  }
  const computers = await readReportedComputers({
    deps: placeDeps(safeDb),
    owner,
    requestFacts,
  });
  switch (computers.type) {
    case "reported":
      return reportedAvailability(computers.runners);
    case "unreadable":
      return { status: "unreadable" };
    case "barred":
      return {
        status:
          computers.gap.type === "policy_unreadable"
            ? "unreadable"
            : computers.gap.type,
      };
    default:
      computers satisfies never;
      return panic("Unknown read of a member's computers");
  }
};

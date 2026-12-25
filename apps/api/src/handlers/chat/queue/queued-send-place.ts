import { panic, Result } from "better-result";

import { CHAT_LOCAL_RUN_REFUSAL } from "@stll/api-contract/chat-run-target";
import { DESKTOP_RUNNER_FEATURE_ID } from "@stll/api-contract/desktop-runner";

import { startRefusalFailure } from "@/api/handlers/chat/local-run-chunks";
import type { SessionMemberCaller } from "@/api/lib/auth";
import { readChatLastRunOn } from "@/api/lib/chat/last-run-on";
import { readLocalRunApprovalCeiling } from "@/api/lib/chat/local-run-approval-ceiling";
import { agentOnComputer } from "@/api/lib/chat/new-chat-start";
import {
  queuedTurnRunTarget,
  type TurnPlacement,
} from "@/api/lib/chat/run-target";
import type { MemberRunner, RunOwner } from "@/api/lib/desktop-runner/store";
import { isFeatureEnabled } from "@/api/lib/feature-access/policy";

type PlaceQueuedSendOptions = Pick<
  Parameters<typeof queuedTurnRunTarget>[0],
  "send" | "shownPlace" | "thread"
> & {
  caller: Pick<SessionMemberCaller, "featureAccessSnapshot" | "safeDb">;
  owner: RunOwner;
  readMemberRunners: (
    owner: RunOwner,
  ) => Promise<Result<readonly MemberRunner[], unknown>>;
};

/** Where a queued message runs now, or why it cannot go there. */
type QueuedSendPlace =
  | { type: "placed"; placement: TurnPlacement }
  /** No connected computer has reported the agent it was shown. */
  | { type: "computer-away" }
  /** `code` is what a turn sent there itself would be refused or fail with. */
  | { type: "refused"; code: string };

/**
 * Where a queued message runs now, and at which level. One that names its
 * target (the web's) keeps that place, agent, model and folder. One queued
 * without (the phone's, which names the place it showed) runs where the thread
 * runs, or in the shown place once the thread left it: it then waits for that
 * computer, and the turn is placed there rather than left to guess. Neither
 * runs above the thread's level or the organization's limit of now.
 */
export const placeQueuedSend = async ({
  caller,
  owner,
  readMemberRunners,
  ...queued
}: PlaceQueuedSendOptions): Promise<Result<QueuedSendPlace, unknown>> => {
  const placed = await queuedTurnRunTarget<unknown>({
    ...queued,
    readAgentOnComputer: async ({ desktopId, harness }) =>
      await Result.gen(async function* () {
        const runners = yield* Result.await(readMemberRunners(owner));
        const lastChoice = yield* Result.await(
          caller.safeDb(async (tx) => await readChatLastRunOn(tx, owner)),
        );
        return Result.ok(
          agentOnComputer({ desktopId, harness, lastChoice, runners }),
        );
      }),
    readApprovalCeiling: async () =>
      await readLocalRunApprovalCeiling(caller.safeDb, owner.organizationId),
  });
  return placed.map((place): QueuedSendPlace => {
    if (place.type === "placed") {
      return place;
    }
    if (
      !isFeatureEnabled(
        caller.featureAccessSnapshot,
        DESKTOP_RUNNER_FEATURE_ID,
        owner,
      )
    ) {
      return { type: "refused", code: CHAT_LOCAL_RUN_REFUSAL.unavailable };
    }
    switch (place.type) {
      case "not-reported":
        return { type: "computer-away" };
      case "not-ready":
        return {
          type: "refused",
          code: startRefusalFailure({
            type: "harness_unavailable",
            report: place.report,
          }),
        };
      case "no-level":
        return {
          type: "refused",
          code: startRefusalFailure({ type: "approvals_unavailable" }),
        };
      default:
        place satisfies never;
        return panic("Unhandled place of a queued message");
    }
  });
};

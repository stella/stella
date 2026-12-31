import { panic, Result } from "better-result";

import type { ChatAgentPermissionSubjectType } from "@stll/api-contract/chat-agent-permission-subject";
import type {
  ChatLocalRunHarness,
  ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import {
  DESKTOP_RUNNER_LINKED_FOLDER_STATE,
  type DesktopRunnerApprovalMode,
  type DesktopRunnerHarnessCapability,
  type DesktopRunnerHarnessReport,
  type DesktopRunnerReasoningEffort,
} from "@stll/api-contract/desktop-runner";

import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import type { RunOwner } from "@/api/lib/desktop-runner/store";
import type { DatabaseError } from "@/api/lib/errors/tagged-errors";

/** What the member asked a new turn to run on, as the send carried it. */
export type LocalRunTarget = Extract<ChatRunTarget, { kind: "local" }>;

/** The computer and harness a new turn runs on, picked as its run starts. */
type LocalRunDestination = {
  desktopId: string;
  harness: ChatLocalRunHarness;
  harnessVersion: string;
  model: string;
  reasoningEffort: DesktopRunnerReasoningEffort | null;
  approvals: DesktopRunnerApprovalMode;
  /** What the harness on that computer reports it can do now. */
  capabilities: readonly DesktopRunnerHarnessCapability[];
  /** The kinds of standing permission that computer understands. */
  agentPermissionTypes: readonly ChatAgentPermissionSubjectType[];
  /** The folder linked on that computer the run works in, if any. */
  linkedFolderId: string | null;
};

/**
 * Why no computer of the member can take the turn as asked. The turn is
 * stored by now, so each of these ends it as a failed turn the member reads
 * on every client, never as a refused request.
 */
export type LocalRunRouteRefusal =
  /** None of the member's computers is connected. */
  | { type: "no_computer" }
  /** The computer holding the chat's linked folder is not connected. */
  | { type: "folder_computer_away" }
  /** A computer is connected, but has not reported about the harness yet. */
  | { type: "harness_not_reported" }
  /** The harness is not ready on the computer; `report` says why. */
  | { type: "harness_unavailable"; report: DesktopRunnerHarnessReport }
  | { type: "model_unavailable" }
  | { type: "reasoning_effort_unavailable" }
  | { type: "approvals_unavailable" }
  /** The folder's computer is connected, and reports the folder not available. */
  | { type: "folder_unavailable" }
  /** The member has not yet let runs work in the chat's folder. */
  | { type: "folder_not_approved" };

export type LocalRunRoute =
  { type: "routed"; destination: LocalRunDestination } | LocalRunRouteRefusal;

/**
 * Whether a queued local turn waits for a computer instead of being sent now:
 * only when no computer that could take it is connected, or none has reported
 * about its harness yet. Any definite report (ready, signed out, limit, folder
 * missing on a connected computer) goes to the send so it runs or fails with
 * the exact reason.
 */
export const routeWaitsForComputer = (route: LocalRunRoute): boolean => {
  switch (route.type) {
    case "no_computer":
    case "folder_computer_away":
    case "harness_not_reported":
      return true;
    case "routed":
    case "harness_unavailable":
    case "model_unavailable":
    case "reasoning_effort_unavailable":
    case "approvals_unavailable":
    case "folder_unavailable":
    case "folder_not_approved":
      return false;
    default:
      route satisfies never;
      return panic("Unhandled local run route");
  }
};

type RouteLocalRunOptions = {
  control: Pick<DesktopRunnerControl, "pickDesktop">;
  owner: RunOwner;
  target: LocalRunTarget;
};

/**
 * Pick the computer a new turn runs on, from what the member's computers
 * report now. A turn in a linked folder runs on the computer the folder is
 * on. The run's insert checks the same facts again under the capacity lock,
 * so this decides the reason the member reads, not whether the run may start.
 */
export const routeLocalRun = async ({
  control,
  owner,
  target,
}: RouteLocalRunOptions): Promise<Result<LocalRunRoute, DatabaseError>> => {
  const { folder } = target;
  const picked = await control.pickDesktop({
    owner,
    harness: target.harness,
    ...(folder === undefined ? {} : { desktopId: folder.desktopId }),
  });
  if (picked.isErr()) {
    return Result.err(picked.error);
  }
  const desktop = picked.value;
  switch (desktop.type) {
    case "no_computer":
      return Result.ok(
        folder === undefined
          ? { type: "no_computer" }
          : { type: "folder_computer_away" },
      );
    case "harness_unavailable":
      return Result.ok(
        desktop.report === null
          ? { type: "harness_not_reported" }
          : {
              type: "harness_unavailable",
              report: desktop.report,
            },
      );
    case "available": {
      const model = desktop.harness.models.find(
        ({ id }) => id === target.model,
      );
      if (model === undefined) {
        return Result.ok({ type: "model_unavailable" });
      }
      if (
        target.reasoningEffort !== null &&
        !model.reasoningEfforts.includes(target.reasoningEffort)
      ) {
        return Result.ok({ type: "reasoning_effort_unavailable" });
      }
      if (!desktop.harness.approvalModes.includes(target.approvals)) {
        return Result.ok({ type: "approvals_unavailable" });
      }
      if (folder !== undefined) {
        const linked = desktop.linkedFolders.find(
          ({ id }) => id === folder.linkId,
        );
        if (linked?.state !== DESKTOP_RUNNER_LINKED_FOLDER_STATE.available) {
          return Result.ok({ type: "folder_unavailable" });
        }
        if (!desktop.approvedFolderIds.includes(folder.linkId)) {
          return Result.ok({ type: "folder_not_approved" });
        }
      }
      return Result.ok({
        type: "routed",
        destination: {
          desktopId: desktop.desktopId,
          harness: target.harness,
          harnessVersion: desktop.harness.version,
          model: target.model,
          reasoningEffort: target.reasoningEffort,
          approvals: target.approvals,
          capabilities: desktop.harness.capabilities,
          agentPermissionTypes: desktop.agentPermissionTypes,
          linkedFolderId: folder?.linkId ?? null,
        },
      });
    }
    default:
      desktop satisfies never;
      return panic("Unknown computer pick");
  }
};

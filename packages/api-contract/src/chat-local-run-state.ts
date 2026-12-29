import { panic } from "better-result";

import {
  CHAT_LOCAL_RUN_HARNESSES,
  type ChatLocalFolderApproval,
  type ChatLocalHarnessReadiness,
  type ChatLocalRunFolder,
  type ChatLocalRunHarness,
  type ChatLocalRunReadiness,
  type ChatLocalRunTarget,
  type ChatRunTarget,
} from "./chat-run-target";
import {
  DESKTOP_RUNNER_LINKED_FOLDER_STATE,
  type DesktopRunnerApprovalMode,
  type DesktopRunnerLinkedFolderState,
} from "./desktop-runner";

/** Agents the member installs and signs in to outside stella desktop. */
const MEMBER_INSTALLED_HARNESSES: ReadonlySet<ChatLocalRunHarness> = new Set([
  "antigravity",
]);

type HarnessState = ChatLocalHarnessReadiness["state"];
type ReadyHarnessReport = Extract<
  ChatLocalHarnessReadiness,
  { state: "ready" }
>;
type HarnessModels = ReadyHarnessReport["models"];

/**
 * One harness as the Run on menu offers it: ready with its models, or why it
 * cannot take a turn right now. `offline` means no computer of the member is
 * connected, whatever it reported before; `organization_off` that the
 * organization keeps AI off members' computers.
 */
export type ChatLocalHarnessOption =
  | {
      harness: ChatLocalRunHarness;
      state: "ready";
      /** As the harness reports them: `isDefault` marks the one it runs
       *  when none is named, and each lists the efforts a turn may ask for. */
      models: HarnessModels;
      /** The permission modes the computer can run the harness in. */
      approvalModes: readonly DesktopRunnerApprovalMode[];
    }
  | { harness: ChatLocalRunHarness; state: "limit_until"; resetsAt: string }
  | {
      harness: ChatLocalRunHarness;
      state:
        | Exclude<HarnessState, "ready" | "limit_until">
        | "offline"
        | "organization_off";
    };

const optionOf = (
  harness: ChatLocalRunHarness,
  report: ChatLocalHarnessReadiness | undefined,
): ChatLocalHarnessOption => {
  if (report === undefined) {
    return { harness, state: "not_installed" };
  }
  switch (report.state) {
    case "ready":
      return {
        harness,
        state: "ready",
        models: report.models,
        approvalModes: report.approvalModes,
      };
    case "limit_until":
      return { harness, state: "limit_until", resetsAt: report.resetsAt };
    case "needs_login":
    case "not_installed":
    case "unsupported":
    case "unavailable":
      return { harness, state: report.state };
    default:
      report satisfies never;
      return panic("Unknown harness state");
  }
};

/**
 * What the Run on menu offers for each harness, or `null` when the member
 * cannot run turns on a computer and the menu shows no Run on choice. A ready
 * report on any connected computer wins, as the API routes a turn to it;
 * otherwise the most recently seen connected computer says why not.
 */
export const chatLocalHarnessOptions = (
  readiness: ChatLocalRunReadiness | undefined,
): ChatLocalHarnessOption[] | null => {
  if (readiness === undefined || readiness.status === "hidden") {
    return null;
  }
  if (readiness.status === "organization_off") {
    // Every harness the member could run is shown, turned off, so the menu
    // says why the computer is not offered rather than leaving it out.
    return CHAT_LOCAL_RUN_HARNESSES.flatMap((harness) =>
      MEMBER_INSTALLED_HARNESSES.has(harness)
        ? []
        : [{ harness, state: "organization_off" as const }],
    );
  }
  const connected = readiness.runners.filter((runner) => runner.connected);
  return CHAT_LOCAL_RUN_HARNESSES.flatMap((harness) => {
    const reports = connected.flatMap((runner) =>
      runner.harnesses.filter((report) => report.id === harness),
    );
    // An agent the member installs themselves is listed only where a
    // computer looks for it; stella desktop installs the others.
    if (MEMBER_INSTALLED_HARNESSES.has(harness) && reports.length === 0) {
      return [];
    }
    if (connected.length === 0) {
      return [{ harness, state: "offline" }];
    }
    return [
      optionOf(
        harness,
        reports.find((report) => report.state === "ready") ?? reports.at(0),
      ),
    ];
  });
};

/**
 * What the Run on menu offers for each harness on the computers a turn on
 * `target` can run on. A turn in a linked folder runs only on the folder's
 * computer, so only that computer's reports count for it, however ready
 * another computer is; any connected computer counts otherwise.
 */
export const chatLocalHarnessOptionsFor = (
  readiness: ChatLocalRunReadiness | undefined,
  target: ChatRunTarget,
): ChatLocalHarnessOption[] | null => {
  if (
    readiness?.status !== "enabled" ||
    target.kind !== "local" ||
    target.folder === undefined
  ) {
    return chatLocalHarnessOptions(readiness);
  }
  const { desktopId } = target.folder;
  return chatLocalHarnessOptions({
    ...readiness,
    runners: readiness.runners.filter(
      (runner) => runner.desktopId === desktopId,
    ),
  });
};

/**
 * A folder linked on one of the member's computers, as the Run on menu
 * offers it: `computer_offline` while its computer is not connected,
 * whatever it reported before.
 */
export type ChatLocalFolderOption = {
  folder: ChatLocalRunFolder;
  state: DesktopRunnerLinkedFolderState | "computer_offline";
  approval: ChatLocalFolderApproval;
};

/** Every folder linked on the member's computers, most recently seen first. */
export const chatLocalFolderOptions = (
  readiness: ChatLocalRunReadiness | undefined,
): ChatLocalFolderOption[] =>
  readiness?.status === "enabled"
    ? readiness.runners.flatMap((runner) =>
        runner.linkedFolders.map((linked): ChatLocalFolderOption => ({
          folder: {
            desktopId: runner.desktopId,
            linkId: linked.id,
            name: linked.name,
          },
          state: runner.connected ? linked.state : "computer_offline",
          approval: linked.approval,
        })),
      )
    : [];

/** The option of the folder a target works in; `undefined` once unlinked. */
export const chatLocalFolderOption = (
  readiness: ChatLocalRunReadiness | undefined,
  folder: ChatLocalRunFolder,
): ChatLocalFolderOption | undefined =>
  chatLocalFolderOptions(readiness).find(
    (option) =>
      option.folder.desktopId === folder.desktopId &&
      option.folder.linkId === folder.linkId,
  );

/** Why a target's linked folder cannot take a turn now. */
export type LocalRunFolderProblem =
  | Exclude<
      ChatLocalFolderOption["state"],
      typeof DESKTOP_RUNNER_LINKED_FOLDER_STATE.available
    >
  | "unlinked";

/**
 * Whether the member's computers can take a turn on `target` now, read as
 * the Run on menu reads them (the harness option a send is routed by, on
 * the linked folder's computer when the target names one):
 * `ready`; why its harness cannot (offline, signed out); `model_unavailable`
 * when the ready harness no longer offers the model, which the API would
 * refuse; `not_allowed` when the member may not run turns on a computer;
 * a harness state of `organization_off` when the organization keeps AI off
 * members' computers.
 */
export type LocalRunTargetState =
  | { type: "ready" }
  | {
      type: "harness";
      option: Exclude<ChatLocalHarnessOption, { state: "ready" }>;
    }
  | { type: "model_unavailable" }
  | { type: "not_allowed" }
  /** The target's linked folder cannot take a turn now. */
  | { type: "folder"; problem: LocalRunFolderProblem }
  /** The member has not yet let turns work in the target's linked folder. */
  | { type: "folder_pending" };

const folderState = (
  readiness: ChatLocalRunReadiness,
  folder: ChatLocalRunFolder,
): LocalRunTargetState => {
  const option = chatLocalFolderOption(readiness, folder);
  if (option === undefined) {
    return { type: "folder", problem: "unlinked" };
  }
  if (option.state !== DESKTOP_RUNNER_LINKED_FOLDER_STATE.available) {
    return { type: "folder", problem: option.state };
  }
  return option.approval === "approved"
    ? { type: "ready" }
    : { type: "folder_pending" };
};

export const localRunTargetState = (
  readiness: ChatLocalRunReadiness,
  target: ChatLocalRunTarget,
): LocalRunTargetState => {
  if (readiness.status === "organization_off") {
    // The API refuses the send, so the composer says why before it is sent.
    return {
      type: "harness",
      option: { harness: target.harness, state: "organization_off" },
    };
  }
  if (readiness.status !== "enabled") {
    return { type: "not_allowed" };
  }
  // A turn in a linked folder runs only on the folder's computer: a folder
  // that cannot take one (unlinked, away, its computer offline) says so
  // first, and only that computer's harness and models count.
  const folder =
    target.folder === undefined ? null : folderState(readiness, target.folder);
  if (folder?.type === "folder") {
    return folder;
  }
  const option = chatLocalHarnessOptionsFor(readiness, target)?.find(
    ({ harness }) => harness === target.harness,
  );
  if (option === undefined) {
    return { type: "not_allowed" };
  }
  if (option.state !== "ready") {
    return { type: "harness", option };
  }
  if (!option.models.some(({ id }) => id === target.model)) {
    return { type: "model_unavailable" };
  }
  return folder ?? { type: "ready" };
};

/**
 * Why a new chat started in the cloud rather than on the member's last
 * choice on their computer: that harness cannot take a turn now, or the
 * member's computers could not be read.
 */
export type ChatCloudStart = {
  harness: ChatLocalRunHarness;
  why:
    | {
        type: "unavailable";
        state: Exclude<
          LocalRunTargetState,
          { type: "ready" | "model_unavailable" }
        >;
      }
    | { type: "check_failed" };
};

/**
 * What the member's computers say about a new chat the server started in the
 * cloud although its member last chose `remembered`. `null` when they report
 * nothing amiss: they have come back since.
 */
export const chatCloudStart = (
  remembered: ChatLocalRunTarget,
  readiness: ChatLocalRunReadiness | "check_failed",
): ChatCloudStart | null => {
  const { harness } = remembered;
  if (readiness === "check_failed") {
    return { harness, why: { type: "check_failed" } };
  }
  const state = localRunTargetState(readiness, remembered);
  return state.type === "ready" || state.type === "model_unavailable"
    ? null
    : { harness, why: { type: "unavailable", state } };
};

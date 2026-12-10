import { panic } from "better-result";

import {
  SHAREPOINT_FILE_LINK_FAILURE,
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_SYNC_AVAILABILITY,
  type SharepointFileLinkFailure,
  type SharepointFileLinkStatus,
  type SharepointSyncAvailability,
} from "@stll/api-contract/sharepoint";

import {
  SHAREPOINT_CONNECTION_STATE,
  type SharepointConnectionState,
} from "@/features/sharepoint/sharepoint-access.logic";
import type { SharepointLink } from "@/features/sharepoint/sharepoint-queries";
import type { TranslationKey } from "@/i18n/types";

export const SHAREPOINT_LINK_KEEPING = {
  /** Copied once; nothing checks the file. */
  snapshot: "snapshot",
  viewer: "viewer",
  member: "member",
  /** Synced, but its member left; nothing checks it until someone takes over. */
  nobody: "nobody",
} as const;

export type SharepointLinkKeeping =
  | { type: typeof SHAREPOINT_LINK_KEEPING.snapshot }
  | { type: typeof SHAREPOINT_LINK_KEEPING.viewer }
  | { type: typeof SHAREPOINT_LINK_KEEPING.member; userId: string }
  | { type: typeof SHAREPOINT_LINK_KEEPING.nobody };

export const SHAREPOINT_LINK_ACTION = {
  keepUpToDate: "keep-up-to-date",
  checkNow: "check-now",
  takeOver: "take-over",
  reconnect: "reconnect",
  stopKeeping: "stop-keeping",
  unlink: "unlink",
} as const;

export type SharepointLinkAction =
  (typeof SHAREPOINT_LINK_ACTION)[keyof typeof SHAREPOINT_LINK_ACTION];

const STATUS_KEY = {
  [SHAREPOINT_FILE_LINK_STATUS.inSync]: "sharepoint.link.status.inSync",
  [SHAREPOINT_FILE_LINK_STATUS.remoteAhead]:
    "sharepoint.link.status.remoteAhead",
  [SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable]:
    "sharepoint.link.status.remoteUnavailable",
  [SHAREPOINT_FILE_LINK_STATUS.accessLost]: "sharepoint.link.status.accessLost",
  [SHAREPOINT_FILE_LINK_STATUS.pushBlocked]:
    "sharepoint.link.status.pushBlocked",
  [SHAREPOINT_FILE_LINK_STATUS.pushRefused]:
    "sharepoint.link.status.pushRefused",
} as const satisfies Record<
  Exclude<
    SharepointFileLinkStatus,
    typeof SHAREPOINT_FILE_LINK_STATUS.pullFailed
  >,
  TranslationKey
>;

const FAILURE_KEY = {
  [SHAREPOINT_FILE_LINK_FAILURE.notAFile]: "sharepoint.link.failure.notAFile",
  [SHAREPOINT_FILE_LINK_FAILURE.fileTooLarge]:
    "sharepoint.link.failure.fileTooLarge",
  [SHAREPOINT_FILE_LINK_FAILURE.fileRejected]:
    "sharepoint.link.failure.fileRejected",
  [SHAREPOINT_FILE_LINK_FAILURE.fileUnreadable]:
    "sharepoint.link.failure.fileUnreadable",
  [SHAREPOINT_FILE_LINK_FAILURE.documentUnavailable]:
    "sharepoint.link.failure.documentUnavailable",
} as const satisfies Record<SharepointFileLinkFailure, TranslationKey>;

type SharepointLinkSummaryArgs = {
  link: Pick<SharepointLink, "mode" | "syncUserId" | "status" | "failureCode">;
  viewerUserId: string;
  /** The viewer's own Microsoft connection. */
  connection: SharepointConnectionState;
  sync: SharepointSyncAvailability;
};

/** The tones `ListItemStatus` draws; the message carries the meaning. */
type SharepointLinkTone = "neutral" | "success" | "warning" | "destructive";

type SharepointLinkStatusLine = {
  key: TranslationKey;
  tone: SharepointLinkTone;
};

export type SharepointLinkSummary = {
  keeping: SharepointLinkKeeping;
  /** What the last check found; `null` for a snapshot, which nothing checks. */
  status: SharepointLinkStatusLine | null;
  actions: readonly SharepointLinkAction[];
};

const keepingOf = ({
  link: { mode, syncUserId },
  viewerUserId,
}: SharepointLinkSummaryArgs): SharepointLinkKeeping => {
  switch (mode) {
    case SHAREPOINT_FILE_LINK_MODE.snapshot:
      return { type: SHAREPOINT_LINK_KEEPING.snapshot };
    case SHAREPOINT_FILE_LINK_MODE.synced:
      if (syncUserId === null) {
        return { type: SHAREPOINT_LINK_KEEPING.nobody };
      }
      return syncUserId === viewerUserId
        ? { type: SHAREPOINT_LINK_KEEPING.viewer }
        : { type: SHAREPOINT_LINK_KEEPING.member, userId: syncUserId };
    default:
      mode satisfies never;
      return panic("Unhandled SharePoint link mode");
  }
};

const STATUS_TONE = {
  [SHAREPOINT_FILE_LINK_STATUS.inSync]: "success",
  [SHAREPOINT_FILE_LINK_STATUS.remoteAhead]: "neutral",
  [SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable]: "destructive",
  [SHAREPOINT_FILE_LINK_STATUS.accessLost]: "destructive",
  [SHAREPOINT_FILE_LINK_STATUS.pullFailed]: "destructive",
  [SHAREPOINT_FILE_LINK_STATUS.pushBlocked]: "warning",
  [SHAREPOINT_FILE_LINK_STATUS.pushRefused]: "warning",
} as const satisfies Record<SharepointFileLinkStatus, SharepointLinkTone>;

const foundLine = ({
  status,
  failureCode,
}: SharepointLinkSummaryArgs["link"]): SharepointLinkStatusLine => {
  const tone = STATUS_TONE[status];
  if (status !== SHAREPOINT_FILE_LINK_STATUS.pullFailed) {
    return { key: STATUS_KEY[status], tone };
  }
  return failureCode === null
    ? panic("A failed SharePoint pull carries no failure code")
    : { key: FAILURE_KEY[failureCode], tone };
};

const statusOf = (
  args: SharepointLinkSummaryArgs,
  keeping: SharepointLinkKeeping,
): SharepointLinkStatusLine | null => {
  if (keeping.type === SHAREPOINT_LINK_KEEPING.snapshot) {
    return null;
  }
  if (args.sync === SHAREPOINT_SYNC_AVAILABILITY.unavailable) {
    return {
      key: "errors.apiCodes.sharepointSyncUnavailable",
      tone: "neutral",
    };
  }
  const waiting =
    args.link.status === SHAREPOINT_FILE_LINK_STATUS.inSync ||
    args.link.status === SHAREPOINT_FILE_LINK_STATUS.remoteAhead;
  // The checks run with the keeper's own connection; only the viewer's own
  // is readable here, so only their own link can show as paused.
  if (
    waiting &&
    keeping.type === SHAREPOINT_LINK_KEEPING.viewer &&
    args.connection !== SHAREPOINT_CONNECTION_STATE.connected
  ) {
    return { key: "sharepoint.link.status.paused", tone: "warning" };
  }
  if (waiting && keeping.type === SHAREPOINT_LINK_KEEPING.nobody) {
    return { key: "sharepoint.link.status.nobody", tone: "warning" };
  }
  return foundLine(args.link);
};

const actionsOf = (
  { connection, sync }: SharepointLinkSummaryArgs,
  keeping: SharepointLinkKeeping,
): SharepointLinkAction[] => {
  const available = sync === SHAREPOINT_SYNC_AVAILABILITY.available;
  const connected = connection === SHAREPOINT_CONNECTION_STATE.connected;
  switch (keeping.type) {
    case SHAREPOINT_LINK_KEEPING.snapshot:
      return [
        ...(available && connected
          ? [SHAREPOINT_LINK_ACTION.keepUpToDate]
          : []),
        SHAREPOINT_LINK_ACTION.unlink,
      ];
    case SHAREPOINT_LINK_KEEPING.viewer:
      return [
        ...(available
          ? [
              connected
                ? SHAREPOINT_LINK_ACTION.checkNow
                : SHAREPOINT_LINK_ACTION.reconnect,
            ]
          : []),
        SHAREPOINT_LINK_ACTION.stopKeeping,
        SHAREPOINT_LINK_ACTION.unlink,
      ];
    case SHAREPOINT_LINK_KEEPING.member:
    case SHAREPOINT_LINK_KEEPING.nobody:
      return [
        ...(available && connected ? [SHAREPOINT_LINK_ACTION.takeOver] : []),
        SHAREPOINT_LINK_ACTION.stopKeeping,
        SHAREPOINT_LINK_ACTION.unlink,
      ];
    default:
      keeping satisfies never;
      return panic("Unhandled SharePoint link keeper");
  }
};

/** Who keeps a linked document up to date, what the last check found, and what the viewer can do. */
export const sharepointLinkSummary = (
  args: SharepointLinkSummaryArgs,
): SharepointLinkSummary => {
  const keeping = keepingOf(args);
  return {
    keeping,
    status: statusOf(args, keeping),
    actions: actionsOf(args, keeping),
  };
};

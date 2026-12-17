import { panic } from "better-result";

import type { Microsoft365Capability } from "@stll/api-contract/microsoft365";
import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_AVAILABILITY,
  SHAREPOINT_SYNC_CONFLICT_DECISION,
  SHAREPOINT_SYNC_CONFLICT_REASON,
  type SharepointFileLinkMode,
  type SharepointSyncAvailability,
  type SharepointSyncConflictDecision,
  type SharepointSyncConflictReason,
} from "@stll/api-contract/sharepoint";

import {
  SHAREPOINT_WRITE_ACCESS,
  sharepointWriteAccess,
  sharepointWriteAllowed,
} from "@/features/sharepoint/sharepoint-access.logic";
import type {
  SharepointConnection,
  SharepointLink,
} from "@/features/sharepoint/sharepoint-queries";
import type { TranslationKey } from "@/i18n/types";

export const SHAREPOINT_PUSH_PLAN = {
  push: "push",
  skip: "skip",
} as const;

export type SharepointPushPlan =
  (typeof SHAREPOINT_PUSH_PLAN)[keyof typeof SHAREPOINT_PUSH_PLAN];

/**
 * Whether a version just published is written back to the document's
 * SharePoint file: only for a synced link, only where the organization allows
 * saving (a grant given earlier outlives that permission), and only with the
 * member's own Microsoft grant to write files. Anything else leaves
 * SharePoint alone.
 */
export const sharepointPushPlan = ({
  sync,
  connection,
  enabledCapabilities,
  linkMode,
}: {
  sync: SharepointSyncAvailability;
  connection: {
    status: SharepointConnection["status"];
    capabilities: readonly Microsoft365Capability[];
  } | null;
  /** What the organization lets its members grant. */
  enabledCapabilities: readonly Microsoft365Capability[];
  /** Null for a document without a link. */
  linkMode: SharepointFileLinkMode | null;
}): SharepointPushPlan =>
  sync === SHAREPOINT_SYNC_AVAILABILITY.available &&
  sharepointWriteAllowed(enabledCapabilities) &&
  sharepointWriteAccess(connection) === SHAREPOINT_WRITE_ACCESS.granted &&
  linkMode === SHAREPOINT_FILE_LINK_MODE.synced
    ? SHAREPOINT_PUSH_PLAN.push
    : SHAREPOINT_PUSH_PLAN.skip;

export const SHAREPOINT_PUSH_REFUSAL = {
  /** SharePoint's file changed first: a conflict waits for a decision. */
  conflict: "conflict",
  /** The file is locked in SharePoint; a later push may land. */
  locked: "locked",
  failed: "failed",
} as const;

export type SharepointPushRefusal =
  (typeof SHAREPOINT_PUSH_REFUSAL)[keyof typeof SHAREPOINT_PUSH_REFUSAL];

/** What a refused push asks of the person who published the version. */
export const sharepointPushRefusal = (
  code: string | undefined,
): SharepointPushRefusal => {
  if (code === SHAREPOINT_REFUSAL_CODE.remoteChanged) {
    return SHAREPOINT_PUSH_REFUSAL.conflict;
  }
  return code === SHAREPOINT_REFUSAL_CODE.remoteLocked
    ? SHAREPOINT_PUSH_REFUSAL.locked
    : SHAREPOINT_PUSH_REFUSAL.failed;
};

/** The one wording for a file SharePoint keeps locked, wherever it shows. */
export const SHAREPOINT_LOCKED_KEY =
  "sharepoint.conflict.locked" satisfies TranslationKey;

type SharepointConflictChoice = {
  decision: SharepointSyncConflictDecision;
  labelKey: TranslationKey;
  descriptionKey: TranslationKey;
};

const CHOICE = {
  [SHAREPOINT_SYNC_CONFLICT_DECISION.compared]: {
    decision: SHAREPOINT_SYNC_CONFLICT_DECISION.compared,
    labelKey: "fileDetail.compare",
    descriptionKey: "sharepoint.conflict.compareDescription",
  },
  [SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth]: {
    decision: SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth,
    labelKey: "sharepoint.conflict.keepBoth",
    descriptionKey: "sharepoint.conflict.keepBothDescription",
  },
  [SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed]: {
    decision: SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed,
    labelKey: "sharepoint.conflict.dismiss",
    descriptionKey: "sharepoint.conflict.dismissDescription",
  },
} as const satisfies Record<
  SharepointSyncConflictDecision,
  SharepointConflictChoice
>;

/**
 * While SharePoint's changed file is still to come, a decision does not stop
 * it: the document takes that file once nobody edits it.
 */
const WAITING_CHOICE = {
  ...CHOICE,
  [SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth]: {
    ...CHOICE[SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth],
    descriptionKey: "sharepoint.conflict.keepBothWaitingDescription",
  },
  [SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed]: {
    ...CHOICE[SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed],
    descriptionKey: "sharepoint.conflict.dismissWaitingDescription",
  },
} as const satisfies Record<
  SharepointSyncConflictDecision,
  SharepointConflictChoice
>;

/** Comparing comes first: it is the one choice that shows what differs. */
const CHOICE_ORDER = [
  SHAREPOINT_SYNC_CONFLICT_DECISION.compared,
  SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth,
  SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed,
] as const satisfies readonly SharepointSyncConflictDecision[];

/** Where keeping both versions also puts the copy. */
export const SHAREPOINT_KEPT_COPY = {
  /** A new document in the matter only. */
  matter: "matter",
  /** Also a new file in the SharePoint folder holding the original. */
  besideOriginal: "beside_original",
} as const;

export type SharepointKeptCopy =
  (typeof SHAREPOINT_KEPT_COPY)[keyof typeof SHAREPOINT_KEPT_COPY];

type SharepointConflictPrompt = {
  messageKey: TranslationKey;
  choices: readonly SharepointConflictChoice[];
};

/** What the dialog says happened, and what each decision then does. */
const PROMPT_BY_STATE = {
  /** SharePoint's version is a version of the document. */
  changed: { messageKey: "sharepoint.conflict.changed", choice: CHOICE },
  /** SharePoint's changed file is still to become a version. */
  waiting: {
    messageKey: "sharepoint.conflict.waiting",
    choice: WAITING_CHOICE,
  },
  /** SharePoint's file was locked; it did not change. */
  locked: { messageKey: SHAREPOINT_LOCKED_KEY, choice: CHOICE },
} as const satisfies Record<
  string,
  {
    messageKey: TranslationKey;
    choice: Record<SharepointSyncConflictDecision, SharepointConflictChoice>;
  }
>;

const promptState = (
  reason: SharepointSyncConflictReason,
  remoteVersionId: string | null,
): keyof typeof PROMPT_BY_STATE => {
  if (remoteVersionId !== null) {
    return "changed";
  }
  switch (reason) {
    case SHAREPOINT_SYNC_CONFLICT_REASON.remoteChanged:
      return "waiting";
    case SHAREPOINT_SYNC_CONFLICT_REASON.remoteLocked:
      return "locked";
    default:
      reason satisfies never;
      return panic("Unhandled SharePoint sync conflict reason");
  }
};

/**
 * What the dialog offers for an open conflict: what happened, and the
 * decisions the API takes on it now, in a fixed order. Comparing waits
 * until SharePoint's file is a version of the document.
 */
export const sharepointConflictPrompt = ({
  reason,
  remoteVersionId,
  decisions,
}: {
  reason: SharepointSyncConflictReason;
  remoteVersionId: string | null;
  decisions: readonly SharepointSyncConflictDecision[];
}): SharepointConflictPrompt => {
  const { messageKey, choice } =
    PROMPT_BY_STATE[promptState(reason, remoteVersionId)];
  return {
    messageKey,
    choices: CHOICE_ORDER.filter((decision) =>
      decisions.includes(decision),
    ).map((decision) => choice[decision]),
  };
};

export const SHAREPOINT_EDITOR_NOTICE = {
  none: "none",
  /** SharePoint holds a newer file the document takes once editing ends. */
  changed: "changed",
  /** A version saved here did not reach SharePoint and waits for a decision. */
  conflict: "conflict",
} as const;

export type SharepointEditorNotice =
  (typeof SHAREPOINT_EDITOR_NOTICE)[keyof typeof SHAREPOINT_EDITOR_NOTICE];

/** What the editor tells about a linked file while the document is open. */
export const sharepointEditorNotice = ({
  status,
  openConflicts,
}: {
  status: SharepointLink["status"];
  openConflicts: number;
}): SharepointEditorNotice => {
  if (openConflicts > 0) {
    return SHAREPOINT_EDITOR_NOTICE.conflict;
  }
  return status === SHAREPOINT_FILE_LINK_STATUS.remoteAhead ||
    status === SHAREPOINT_FILE_LINK_STATUS.pushRefused
    ? SHAREPOINT_EDITOR_NOTICE.changed
    : SHAREPOINT_EDITOR_NOTICE.none;
};

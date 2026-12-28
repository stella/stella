/**
 * The refusals one read can end with while the connection holds: Microsoft
 * Graph's own, and this API's for a cursor or an item it does not take.
 * Writing a file back answers with the write refusals as well.
 */
export const SHAREPOINT_GRAPH_REFUSAL_CODE = {
  /** Microsoft refused the caller access to the requested site, drive or item. */
  accessDenied: "sharepoint_access_denied",
  /** The site, drive or item does not exist or is not visible to the caller. */
  notFound: "sharepoint_not_found",
  /** Microsoft Graph is throttling the caller; retry after the advised delay. */
  throttled: "sharepoint_throttled",
  /** A pagination cursor that this API did not issue. */
  invalidCursor: "sharepoint_invalid_cursor",
  /** Only files can be imported; folders and notebooks cannot. */
  notAFile: "sharepoint_not_a_file",
  /** The file is larger than a stella document may be. */
  fileTooLarge: "sharepoint_file_too_large",
} as const;
export type SharepointGraphRefusalCode =
  (typeof SHAREPOINT_GRAPH_REFUSAL_CODE)[keyof typeof SHAREPOINT_GRAPH_REFUSAL_CODE];

/**
 * Refusal codes of the SharePoint / OneDrive connection. A client localizes a
 * refusal by its code; the English message and hint are for agents and logs.
 */
export const SHAREPOINT_REFUSAL_CODE = {
  ...SHAREPOINT_GRAPH_REFUSAL_CODE,
  /** The caller has not connected a Microsoft account in this organization. */
  notConnected: "sharepoint_not_connected",
  /** The stored grant was revoked or expired; connect the account again. */
  reconnectRequired: "sharepoint_reconnect_required",
  /** SharePoint refused the signed-in Microsoft account even though the token has not expired. */
  accountRefused: "sharepoint_account_refused",
  /** This deployment does not keep SharePoint files up to date. */
  syncUnavailable: "sharepoint_sync_unavailable",
  /** The document was not imported from SharePoint, or was unlinked. */
  notLinked: "sharepoint_not_linked",
  /** Only a document kept up to date with its file (a synced link) is written back to it. */
  notSynced: "sharepoint_not_synced",
  /** The document's current version holds no file, or an empty one: nothing to write. */
  noFileContent: "sharepoint_no_file_content",
  /** The linked file was deleted in SharePoint, or the caller can no longer see it. */
  remoteDeleted: "sharepoint_remote_deleted",
  /** The link changed while the request ran; read it and send it again. */
  linkChanged: "sharepoint_link_changed",
  /** The file changed in SharePoint since the document last took it; the version was not confirmed written. */
  remoteChanged: "sharepoint_remote_changed",
  /** The file is locked in SharePoint, for example checked out or open for editing. */
  remoteLocked: "sharepoint_remote_locked",
  /** The caller's Microsoft account has not granted writing files back to SharePoint. */
  writeNotGranted: "sharepoint_write_not_granted",
  /** The SharePoint site or OneDrive has no room for the file. */
  quotaExceeded: "sharepoint_quota_exceeded",
  /** The document has no such sync conflict. */
  conflictNotFound: "sharepoint_conflict_not_found",
  /** SharePoint's file is not in the document yet, so there is nothing to decide. */
  conflictAwaitingPull: "sharepoint_conflict_awaiting_pull",
  /** A version the conflict names was deleted from the document's history. */
  conflictVersionDeleted: "sharepoint_conflict_version_deleted",
  /** Only two unencrypted Word documents in one file property are compared. */
  conflictNotComparable: "sharepoint_conflict_not_comparable",
  /** The document's current version is not the one its synced file holds. */
  localVersionUnsynced: "sharepoint_local_version_unsynced",
  /** The document is linked to a SharePoint file already. */
  alreadyLinked: "sharepoint_already_linked",
  /** SharePoint does not accept the file name. */
  invalidFileName: "sharepoint_invalid_file_name",
  /** The destination folder holds a file of that name; nothing was written. */
  nameTaken: "sharepoint_name_taken",
  /** The caller may not add files to the destination folder. */
  destinationDenied: "sharepoint_destination_denied",
  /** The caller started no such write to SharePoint in this matter. */
  writeRunNotFound: "sharepoint_write_run_not_found",
} as const;

/**
 * Whether a linked document follows its SharePoint file. A `snapshot` link
 * only records where an import came from; a `synced` link is checked in the
 * background as the member who chose to keep it up to date.
 */
export const SHAREPOINT_FILE_LINK_MODE = {
  snapshot: "snapshot",
  synced: "synced",
} as const;
export type SharepointFileLinkMode =
  (typeof SHAREPOINT_FILE_LINK_MODE)[keyof typeof SHAREPOINT_FILE_LINK_MODE];

/**
 * What the last check of a linked file found, against the bytes the document
 * last took from it. A snapshot link is never checked and stays `in_sync`.
 */
export const SHAREPOINT_FILE_LINK_STATUS = {
  inSync: "in_sync",
  /** SharePoint holds a newer file than the document. */
  remoteAhead: "remote_ahead",
  /**
   * Graph answers that the checking member has no such file: it was deleted,
   * moved out of their reach, or no longer shared with them. One answer cannot
   * tell which, so nothing may treat it as a deletion.
   */
  remoteUnavailable: "remote_unavailable",
  /** The checking member can no longer read the file. */
  accessLost: "access_lost",
  /**
   * The newer file cannot become a document version (too large, rejected by
   * the scan, unreadable). Tried again once SharePoint holds another version.
   */
  pullFailed: "pull_failed",
  /**
   * The document's newer version could not be written: the file was locked
   * or Graph asked to wait. The next push writes it.
   */
  pushBlocked: "push_blocked",
  /**
   * The document's newer version was not confirmed written because the file
   * changed first. A check for changes or a re-import resolves it: the file
   * becomes the newest version, unless it holds the content the document
   * last took (a rename or a move), which leaves the newer version to push.
   */
  pushRefused: "push_refused",
} as const;
export type SharepointFileLinkStatus =
  (typeof SHAREPOINT_FILE_LINK_STATUS)[keyof typeof SHAREPOINT_FILE_LINK_STATUS];

/**
 * Whether the last check of a synced link read its file. After a missed one
 * the link's status is what an earlier check found, and may no longer hold.
 */
export const SHAREPOINT_LINK_LAST_CHECK = {
  read: "read",
  missed: "missed",
} as const;
export type SharepointLinkLastCheck =
  (typeof SHAREPOINT_LINK_LAST_CHECK)[keyof typeof SHAREPOINT_LINK_LAST_CHECK];

/** Why a newer SharePoint file could not become a document version. */
export const SHAREPOINT_FILE_LINK_FAILURE = {
  notAFile: "not_a_file",
  fileTooLarge: "file_too_large",
  fileRejected: "file_rejected",
  fileUnreadable: "file_unreadable",
  /** The document was deleted, made read-only, or its matter archived. */
  documentUnavailable: "document_unavailable",
} as const;
export type SharepointFileLinkFailure =
  (typeof SHAREPOINT_FILE_LINK_FAILURE)[keyof typeof SHAREPOINT_FILE_LINK_FAILURE];

/**
 * Why writing a document's version to its SharePoint file was not confirmed.
 * No kind proves the file is as it was. A write whose commit answer was lost
 * starts again and reports what the new attempt is refused with: most often
 * `remote_changed`, or `upstream` when the write gives up, but any kind can
 * follow bytes that landed.
 */
export const SHAREPOINT_WRITE_REFUSAL = {
  /** The file changed since the version the write was based on. */
  remoteChanged: "remote_changed",
  /** The file is checked out or locked by an open editing session. */
  remoteLocked: "remote_locked",
  /** The writing member has no such file: deleted, moved or no longer shared. */
  remoteUnavailable: "remote_unavailable",
  /** The writing member may not change the file. */
  accessDenied: "access_denied",
  /** The site or drive has no room for the file. */
  quotaExceeded: "quota_exceeded",
  /** The writing member's grant was revoked or expired. */
  reconnectRequired: "reconnect_required",
  /** Graph asked to wait before writing again. */
  throttled: "throttled",
  /**
   * Graph failed in a way the write cannot name, or the connection gave the
   * write no access for another reason than its grant.
   */
  upstream: "upstream",
  /** A new file was to be created, and the folder holds one of that name. */
  nameTaken: "name_taken",
} as const;
export type SharepointWriteRefusalKind =
  (typeof SHAREPOINT_WRITE_REFUSAL)[keyof typeof SHAREPOINT_WRITE_REFUSAL];

/**
 * Why SharePoint did not take a document version that a person has to
 * decide about: the file changed there first, or it was locked.
 */
export const SHAREPOINT_SYNC_CONFLICT_REASON = {
  remoteChanged: SHAREPOINT_WRITE_REFUSAL.remoteChanged,
  remoteLocked: SHAREPOINT_WRITE_REFUSAL.remoteLocked,
} as const;
export type SharepointSyncConflictReason =
  (typeof SHAREPOINT_SYNC_CONFLICT_REASON)[keyof typeof SHAREPOINT_SYNC_CONFLICT_REASON];

/** Whether a sync conflict still waits for a decision. */
export const SHAREPOINT_SYNC_CONFLICT_STATUS = {
  open: "open",
  resolved: "resolved",
} as const;
export type SharepointSyncConflictStatus =
  (typeof SHAREPOINT_SYNC_CONFLICT_STATUS)[keyof typeof SHAREPOINT_SYNC_CONFLICT_STATUS];

/** How a person closes a sync conflict. Both versions stay either way. */
export const SHAREPOINT_SYNC_CONFLICT_DECISION = {
  /** The person compared the two versions. */
  compared: "compared",
  /** The refused version became a new document beside the linked one. */
  keptBoth: "kept_both",
  /** The person closed it without changing the document. */
  dismissed: "dismissed",
} as const;
export type SharepointSyncConflictDecision =
  (typeof SHAREPOINT_SYNC_CONFLICT_DECISION)[keyof typeof SHAREPOINT_SYNC_CONFLICT_DECISION];

/** How a sync conflict was closed. */
export const SHAREPOINT_SYNC_CONFLICT_RESOLUTION = {
  ...SHAREPOINT_SYNC_CONFLICT_DECISION,
  /**
   * A later push wrote the refused version itself before SharePoint's
   * version replaced it: nothing is left to decide.
   */
  pushed: "pushed",
} as const;
export type SharepointSyncConflictResolution =
  (typeof SHAREPOINT_SYNC_CONFLICT_RESOLUTION)[keyof typeof SHAREPOINT_SYNC_CONFLICT_RESOLUTION];

/**
 * Who keeps a synced link up to date after an update: `current` leaves the
 * member who keeps it now (the caller when nobody does), `caller` takes it
 * over.
 */
export const SHAREPOINT_LINK_KEEPER = {
  current: "current",
  caller: "caller",
} as const;

/** What a pull of one linked file did, as `sharepoint.links.sync` answers it. */
export const SHAREPOINT_LINK_SYNC_RESULT = {
  /** A new document version holds SharePoint's current file. */
  pulled: "pulled",
  /** The document already held these bytes; the link now names the new tags. */
  inSync: "in_sync",
  /**
   * The document cannot take a version now: it is open for editing,
   * read-only, or changed meanwhile. Nothing was written; the next check
   * pulls again.
   */
  deferred: "deferred",
  /** Another write moved the link first; its record stands. */
  superseded: "superseded",
} as const;

/** Whether an organization lets its members use SharePoint; off by default. */
export const SHAREPOINT_ORGANIZATION_ACCESS = {
  disabled: "disabled",
  enabled: "enabled",
} as const;

/** Whether this deployment keeps linked files up to date (`FEATURE_SHAREPOINT_SYNC`). */
export const SHAREPOINT_SYNC_AVAILABILITY = {
  available: "available",
  unavailable: "unavailable",
} as const;

export type SharepointSyncAvailability =
  (typeof SHAREPOINT_SYNC_AVAILABILITY)[keyof typeof SHAREPOINT_SYNC_AVAILABILITY];

/** What pushing a document to its linked file did. */
export const SHAREPOINT_LINK_PUSH_RESULT = {
  /** The file now holds the document's current version. */
  pushed: "pushed",
  /** The link already names the current version; nothing was written. */
  inSync: "in_sync",
  /** Another write or push moved the link first; its record stands. */
  superseded: "superseded",
} as const;

/** What a background write to SharePoint does with the document. */
export const SHAREPOINT_WRITE_RUN_KIND = {
  /** Saves it as a new file and links it to that file. */
  create: "create",
  /** Writes its current version to the file it is linked to. */
  update: "update",
} as const;
export type SharepointWriteRunKind =
  (typeof SHAREPOINT_WRITE_RUN_KIND)[keyof typeof SHAREPOINT_WRITE_RUN_KIND];
export const SHAREPOINT_WRITE_RUN_KINDS = [
  SHAREPOINT_WRITE_RUN_KIND.create,
  SHAREPOINT_WRITE_RUN_KIND.update,
] as const;

/** Where a background write to SharePoint stands. */
export const SHAREPOINT_WRITE_RUN_STATUS = {
  /** Not started; nothing was sent. */
  queued: "queued",
  running: "running",
  /** It ended as intended; `outcome` says how. */
  completed: "completed",
  /** It ended without a confirmed write; `error` says why. */
  refused: "refused",
  /**
   * It stopped without an answer, so the file may or may not hold the
   * version. It is never sent again by itself.
   */
  unknown: "unknown",
} as const;
export type SharepointWriteRunStatus =
  (typeof SHAREPOINT_WRITE_RUN_STATUS)[keyof typeof SHAREPOINT_WRITE_RUN_STATUS];

/** What a completed background write to SharePoint did. */
/**
 * How long a run can go on. The server ends a run past `queued` or `running`;
 * `closing` is the time its sweep may take to do so. A reader that waits for
 * all three has waited for as long as the server may still be writing.
 */
export const SHAREPOINT_WRITE_RUN_LIMIT_MS = {
  queued: 60 * 60_000,
  running: 25 * 60_000,
  closing: 15 * 60_000,
} as const;

export const SHAREPOINT_WRITE_RUN_OUTCOME = {
  /** The new file holds the version, and the document is linked to it. */
  created: "created",
  ...SHAREPOINT_LINK_PUSH_RESULT,
} as const;
export type SharepointWriteRunOutcome =
  (typeof SHAREPOINT_WRITE_RUN_OUTCOME)[keyof typeof SHAREPOINT_WRITE_RUN_OUTCOME];

/**
 * Where a document saved to SharePoint for the first time goes: a folder the
 * caller picked, or the folder holding another linked document's file.
 */
export const SHAREPOINT_LINK_DESTINATION = {
  folder: "folder",
  besideLinkedDocument: "beside_linked_document",
} as const;

/** What a decision on a sync conflict did. */
export const SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT = {
  /** The decision closed the conflict. */
  resolved: "resolved",
  /** The conflict was already closed; nothing changed. */
  alreadyResolved: "already_resolved",
} as const;

/** How many files one SharePoint import request may name. */
export const SHAREPOINT_IMPORT_MAX_ITEMS = 10;

/** The folder id that names a drive's top level. */
export const SHAREPOINT_ROOT_ITEM_ID = "root";

/**
 * What a drive item is to a picker. `other` covers items that are neither a
 * plain file nor a folder (OneNote notebooks and other packages); they are
 * listed so a folder reads as Microsoft shows it, but cannot be imported.
 */
export const SHAREPOINT_ITEM_KIND = {
  file: "file",
  folder: "folder",
  other: "other",
} as const;

export type SharepointItemKind =
  (typeof SHAREPOINT_ITEM_KIND)[keyof typeof SHAREPOINT_ITEM_KIND];

export type SharepointRefusalCode =
  (typeof SHAREPOINT_REFUSAL_CODE)[keyof typeof SHAREPOINT_REFUSAL_CODE];

/**
 * Why the Microsoft consent callback did not connect, carried as the `reason`
 * query parameter of the redirect back to the web app.
 */
export const SHAREPOINT_OAUTH_CALLBACK_REASONS = [
  "not-enabled",
  "consent-denied",
  "missing-code",
  "expired-state",
  "user-mismatch",
  "not-configured",
  "token-exchange",
  "invalid-secret",
  "capability-not-granted",
  "unexpected",
] as const;

export type SharepointOAuthCallbackReason =
  (typeof SHAREPOINT_OAUTH_CALLBACK_REASONS)[number];

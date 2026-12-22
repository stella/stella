/**
 * Why the file changes since a message cannot be undone (the read's
 * `unavailable`, the request's 409): a turn or run of the thread is still
 * going; no saved copy of the folder from before the message's turn is kept;
 * later turns worked on another computer or in another folder; another chat
 * worked in the same linked folder since; an earlier undo already took these
 * changes away; the computer is offline, or runs a desktop app too old to
 * undo.
 */
export const CHAT_LOCAL_FILES_UNDO_REFUSALS = [
  "thread_busy",
  "no_checkpoint",
  "several_folders",
  "folder_shared",
  "already_undone",
  "desktop_offline",
  "desktop_update_required",
] as const;

export type ChatLocalFilesUndoRefusal =
  (typeof CHAT_LOCAL_FILES_UNDO_REFUSALS)[number];

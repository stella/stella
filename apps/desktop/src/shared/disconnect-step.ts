/** Where disconnecting this computer stands: `filesLeft` once it left the
 *  account but could not delete all of the account's files. */
export type DisconnectStep = "idle" | "asking" | "filesLeft";

/** The step after native code answered what became of the account's files
 *  (`LocalAccountFiles`). */
export const disconnectStepAfter = (files: unknown): DisconnectStep =>
  files === "erased" ? "idle" : "filesLeft";

export const disconnectNeedsSpace = (cause: unknown): boolean =>
  (cause instanceof Error ? cause.message : cause) ===
  "disconnect_storage_full";

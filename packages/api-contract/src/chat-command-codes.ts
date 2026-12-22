export const CHAT_COMMAND_ERROR_CODE = {
  /**
   * The command was accepted earlier: the turn header names the turn it
   * started or continued. Not a refusal: the client reads the thread and
   * joins that turn.
   */
  replayed: "chat_command_replayed",
  /** The id is a receipt of another thread or of another kind of command. */
  conflict: "chat_command_conflict",
  /** The command id is not a UUID. */
  invalidId: "chat_command_id_invalid",
} as const;

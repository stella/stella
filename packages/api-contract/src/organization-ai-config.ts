/** The `revision` of an organization that has stored no AI configuration. */
export const ABSENT_AI_CONFIG_REVISION = "none";

/**
 * The `revision` of a stored AI configuration the server cannot read. Reading
 * it fails, so a client names this state from that failure; the only write it
 * allows is the removal.
 */
export const UNREADABLE_AI_CONFIG_REVISION = "unreadable";

/** New law-change suggestions per organization and UTC day, independent of drafting attempts. */
export const MAX_NEW_LAW_SUGGESTIONS_PER_DAY = 3;

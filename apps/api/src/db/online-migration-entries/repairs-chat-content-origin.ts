import { CHAT_CONTENT_ORIGIN_REPAIRS } from "../chat-content-origin-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-chat-content-origin",
  introducedBy: "20261231233511_chat_content_origin",
  lifecycle: "pending",
  type: "repairs",
  values: CHAT_CONTENT_ORIGIN_REPAIRS,
} satisfies OnlineMigrationEntry;

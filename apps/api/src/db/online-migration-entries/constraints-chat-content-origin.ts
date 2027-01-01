import { CHAT_CONTENT_ORIGIN_CONSTRAINTS } from "../chat-content-origin-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-chat-content-origin",
  introducedBy: "20261231233511_chat_content_origin",
  lifecycle: "pending",
  type: "constraints",
  values: CHAT_CONTENT_ORIGIN_CONSTRAINTS,
} satisfies OnlineMigrationEntry;

import { LIST_COMMENT_MOVE } from "../list-comment-move";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-list-comment-move",
  introducedBy: "20261226024042_comments",
  lifecycle: "pending",
  type: "repairs",
  values: [LIST_COMMENT_MOVE],
} satisfies OnlineMigrationEntry;

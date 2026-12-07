import { LIBRARY_LAST_EDITOR_BACKFILLS } from "../library-last-editor-backfill";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-library-last-editor-backfills",
  revision: 1649,
  lifecycle: "pending",
  type: "repairs",
  values: [...LIBRARY_LAST_EDITOR_BACKFILLS],
} satisfies OnlineMigrationEntry;

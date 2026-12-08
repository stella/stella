import { LIBRARY_LAST_EDITOR_CONSTRAINTS } from "../library-last-editor-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-library-last-editor-constraints",
  revision: 1650,
  lifecycle: "pending",
  type: "constraints",
  values: [...LIBRARY_LAST_EDITOR_CONSTRAINTS],
} satisfies OnlineMigrationEntry;

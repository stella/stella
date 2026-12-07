import { LIBRARY_LAST_EDITOR_CONSTRAINT_VALIDATIONS } from "../library-last-editor-constraints";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-library-last-editor-constraint-validations",
  revision: 1647,
  lifecycle: "pending",
  type: "repairs",
  values: [...LIBRARY_LAST_EDITOR_CONSTRAINT_VALIDATIONS],
} satisfies OnlineMigrationEntry;

import { CORPUS_PROJECTION_REVISION_SPACE_MAINTENANCE } from "../corpus-projection-revision-space-maintenance";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "maintenance-corpus-projection-revision-space",
  revision: 1630,
  lifecycle: "pending",
  type: "maintenance",
  values: [CORPUS_PROJECTION_REVISION_SPACE_MAINTENANCE],
} satisfies OnlineMigrationEntry;

import { LIBRARY_SHARED_ACT_NAMES_CONSTRAINTS } from "../library-stated-citations-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-library-shared-act-names-constraints",
  introducedBy: "20261223131636_library_shared_act_names",
  lifecycle: "pending",
  type: "constraints",
  values: LIBRARY_SHARED_ACT_NAMES_CONSTRAINTS,
} satisfies OnlineMigrationEntry;

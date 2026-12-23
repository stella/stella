import { LIBRARY_SHARED_ACT_NAMES_CONSTRAINT_VALIDATIONS } from "../library-stated-citations-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-library-shared-act-names-constraint-validation",
  introducedBy: "20261223131636_library_shared_act_names",
  lifecycle: "pending",
  type: "repairs",
  values: LIBRARY_SHARED_ACT_NAMES_CONSTRAINT_VALIDATIONS,
} satisfies OnlineMigrationEntry;

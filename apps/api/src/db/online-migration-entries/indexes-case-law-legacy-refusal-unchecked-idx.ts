import { CASE_LAW_LEGACY_REFUSAL_UNCHECKED_INDEX } from "../case-law-parsed-input-state";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-case-law-legacy-refusal-unchecked-idx",
  revision: 1644,
  lifecycle: "pending",
  type: "indexes",
  values: [CASE_LAW_LEGACY_REFUSAL_UNCHECKED_INDEX],
} satisfies OnlineMigrationEntry;

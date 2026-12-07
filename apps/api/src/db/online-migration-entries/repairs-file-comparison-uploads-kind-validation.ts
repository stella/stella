import { FILE_DELIVERY_KIND_CONSTRAINT_VALIDATION } from "../file-delivery-kind-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "repairs-file-comparison-uploads-kind-validation",
  revision: 1646,
  lifecycle: "pending",
  type: "repairs",
  values: [FILE_DELIVERY_KIND_CONSTRAINT_VALIDATION],
} satisfies OnlineMigrationEntry;

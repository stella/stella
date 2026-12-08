import { FILE_DELIVERY_KIND_CONSTRAINT } from "../file-delivery-kind-constraint-validation";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-file-comparison-uploads-kind-check",
  revision: 1645,
  lifecycle: "pending",
  type: "constraints",
  values: [FILE_DELIVERY_KIND_CONSTRAINT],
} satisfies OnlineMigrationEntry;

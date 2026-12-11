import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SPACE_RECLAIM_MAINTENANCE } from "../space-reclaim-maintenance";

export default {
  id: "maintenance-space-reclaim",
  introducedBy: "20261211040254_case_law_corpus_raw_pack_member",
  lifecycle: "pending",
  type: "maintenance",
  values: [SPACE_RECLAIM_MAINTENANCE],
} satisfies OnlineMigrationEntry;

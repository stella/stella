import { SITEMAP_CONTENT_MONTH_INDEX } from "../case-law-sitemap-indexes";
import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-case-law-decisions-sitemap-content-month-idx",
  introducedBy: "20261217111140_case_law_sitemap_content_month_index",
  lifecycle: "finalized",
  type: "indexes",
  values: [SITEMAP_CONTENT_MONTH_INDEX],
} satisfies OnlineMigrationEntry;

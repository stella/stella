import type { OnlineMigrationEntry } from "../online-migration-entry";
import { ONLINE_UNIQUE_INDEX_NAMES } from "../online-unique-indexes";

const introducedBy = "20261227175921_invoice_live_replacement_index";

export default {
  id: "replacements-invoices-corrects-invoice-idx",
  introducedBy,
  lifecycle: "pending",
  type: "replacements",
  // The older index also counted voided replacements. It is dropped once the
  // narrower one is valid and ready, so a live replacement stays unique
  // throughout.
  values: [
    {
      introducedBy,
      legacyName: "invoices_corrects_invoice_idx",
      replacementNames: [
        ONLINE_UNIQUE_INDEX_NAMES.INVOICES_LIVE_REPLACEMENT_UIDX,
      ],
    },
  ],
} satisfies OnlineMigrationEntry;

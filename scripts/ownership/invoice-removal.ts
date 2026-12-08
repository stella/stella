import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "invoice-removal",
  capability:
    "Deleting or correcting an issued invoice and releasing its number",
  owner: ["apps/api/src/lib/billing/invoice-removal.ts"],
  summary:
    "`readInvoiceRemoval` decides whether an invoice is deleted outright, " +
    "deleted with a reason (never delivered, or delivered by a seller that " +
    "is not a VAT payer), only corrected by a credit note and a linked " +
    "replacement, or blocked with the step that clears it. The invoice " +
    "detail, delete and correction handlers read that one result, so the " +
    "web app, MCP and the CLI agree. Releasing an issued number (and " +
    "stepping its series counter back) happens only in the owner's delete.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/billing/number-series"],
    names: ["releaseInvoiceNumber", "previewNumberRelease"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;

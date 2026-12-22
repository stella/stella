import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-invoice-amount-credits",
  introducedBy: "20261218161500_invoice_amount_credits",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "invoice_lines",
      constraintName: "invoice_lines_amount_credited_line_fk",
    },
    {
      tableName: "invoice_lines",
      constraintName: "invoice_lines_amount_credit_source_check",
    },
  ],
} satisfies OnlineMigrationEntry;

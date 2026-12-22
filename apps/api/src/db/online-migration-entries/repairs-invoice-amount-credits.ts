import { constraintRepairs } from "../constraint-repairs";
import type { OnlineMigrationEntry } from "../online-migration-entry";
import constraints from "./constraints-invoice-amount-credits";

export default {
  id: "repairs-invoice-amount-credits",
  introducedBy: "20261218161500_invoice_amount_credits",
  lifecycle: "pending",
  type: "repairs",
  values: constraintRepairs(constraints.introducedBy, constraints.values),
} satisfies OnlineMigrationEntry;

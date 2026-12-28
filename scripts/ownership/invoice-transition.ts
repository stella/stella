import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "invoice-transition",
  capability: "Changing an invoice's status in the web app",
  owner: ["apps/web/src/lib/workspaces/mutations/invoices.ts"],
  summary:
    "`transitionInvoice` sends one status change and answers an unclear reply by reading the invoice back; `useInvoiceTransition` runs one at a time per invoice, and `InvoiceTransitionButton` shows it.",
  enforcement: {
    kind: "literal-pattern",
    pattern: "^invoices\\.transition$",
    within: ["apps/web/src/"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;

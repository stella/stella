# Changing an invoice's status in the web app

Generated from `scripts/ownership/invoice-transition.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                         | Owner                                               | Enforcement                              | Summary                                                                                                                                                                                              |
| ------------------------------------------------------------------ | --------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invoice-transition` — Changing an invoice's status in the web app | `apps/web/src/lib/workspaces/mutations/invoices.ts` | literal pattern `^invoices\.transition$` | `transitionInvoice` sends one status change and answers an unclear reply by reading the invoice back; `useInvoiceTransition` runs one at a time per invoice, and `InvoiceTransitionButton` shows it. |

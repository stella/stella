import type { McpDefaultResourceScope } from "@stll/api-contract";

/** Every scope a token needs to call each capability that delivers a file. */
export const DELIVERY_CAPABILITY_SCOPES = {
  "chat.export.create": ["stella:chat"],
  "contacts.business-registries.filings.deliveries.create": ["stella:read"],
  "documents.compare": ["stella:documents_write"],
  "invoice-reports.monthly.export": ["stella:billing_write"],
  "invoices.export": ["stella:billing_write"],
  "invoices.pdf.export": ["stella:billing_write"],
  "reports.exports.get": ["stella:matters_write"],
  "skills.export": ["stella:skills"],
  "style-sets.download": ["stella:templates"],
  "templates.fill": ["stella:templates"],
  "templates.fills.download": ["stella:templates"],
  "templates.get": ["stella:templates"],
  "templates.versions.get": ["stella:templates"],
  "time-entries.csv.export": ["stella:read"],
  "time-entries.ledes.export": ["stella:read"],
} as const satisfies Record<
  string,
  readonly [McpDefaultResourceScope, ...McpDefaultResourceScope[]]
>;

export type DeliveringCapability = keyof typeof DELIVERY_CAPABILITY_SCOPES;

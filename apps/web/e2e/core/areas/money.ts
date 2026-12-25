import * as v from "valibot";

import type { ApiOk } from "../../helpers/route-mock";
import { identifier, responseId, type WorkflowArea } from "./area";

const tags = {
  timeApproval: "@core-time-approval",
  invoiceIssue: "@core-invoice-issue",
  invoicePayment: "@core-invoice-payment",
  invoiceCorrection: "@core-invoice-correction",
  expenseToInvoice: "@core-expense-to-invoice",
  rateApplies: "@core-rate-applies",
  invoiceExport: "@core-invoice-export",
  clientInvoice: "@core-client-invoice",
  ratesAndCodes: "@core-rates-and-codes",
  billingSettings: "@core-billing-settings",
  invoiceClientLink: "@core-invoice-client-link",
  draftInvoiceEdit: "@core-draft-invoice-edit",
  timeTimer: "@core-time-timer",
  timeCosts: "@core-time-costs",
  usageCounted: "@core-usage-counted",
} as const;

const reportedMatters = v.object({
  rows: v.array(v.object({ rowId: v.string() })),
});
const expenseList = v.object({ items: v.array(v.object({ id: v.string() })) });

export const moneyArea = {
  tags,
  covers: {
    [tags.timeApproval]: { screens: ["/time", "/time/approvals"] },
    [tags.rateApplies]: { screens: ["/workspaces/$workspaceId/timesheets"] },
    [tags.invoiceIssue]: {
      screens: [
        "/workspaces/$workspaceId/invoices/new",
        "/workspaces/$workspaceId/invoices/$invoiceId",
      ],
    },
    [tags.billingSettings]: {
      screens: ["/admin/number-series", "/settings/organization/number-series"],
    },
    [tags.invoiceClientLink]: { screens: ["/invoice-link"] },
    [tags.draftInvoiceEdit]: {
      screens: ["/workspaces/$workspaceId/invoices"],
    },
    [tags.timeCosts]: {
      screens: ["/workspaces/$workspaceId/expenses", "/time/report"],
    },
    [tags.usageCounted]: { screens: ["/settings/organization/usage"] },
  },
  required: {
    [tags.usageCounted]: [
      "usage",
      "send",
      "navigation",
      "usage",
      "navigation",
      "usage",
    ],
    [tags.timeApproval]: [
      "log-time",
      "time-entry",
      "submit-time",
      "time-entry",
      "approve-time",
      "navigation",
      "time-entry",
    ],
    // The issuing reply is lost on purpose, so no response can stand for it.
    // The journey reads the issued status and amounts back instead.
    [tags.invoiceIssue]: ["create-invoice", "invoice", "navigation", "invoice"],
    // The first reply to the first payment is lost, so its replay stands for it.
    [tags.invoicePayment]: [
      "record-payment",
      "invoice",
      "void-payment",
      "invoice",
      "record-payment",
      "navigation",
      "invoice",
    ],
    [tags.invoiceCorrection]: [
      "correct-invoice",
      "navigation",
      "invoice",
      "invoice-status",
      "navigation",
      "invoice",
    ],
    [tags.expenseToInvoice]: [
      "record-expense",
      "expenses",
      "update-expense",
      "expenses",
      "create-invoice",
      "navigation",
      "invoice",
      "expenses",
    ],
    [tags.rateApplies]: [
      "add-rate",
      "rates",
      "log-time",
      "navigation",
      "time-entry",
    ],
    [tags.invoiceExport]: [
      "export-invoice-pdf",
      "export-invoice",
      "download",
      "export-invoice",
      "download",
      "navigation",
      "export-month",
      "download",
      "invoice",
    ],
    // The first reply is lost, so its replay stands for it.
    [tags.clientInvoice]: [
      "create-client-invoice",
      "invoice-status",
      "invoice",
      "navigation",
      "invoice",
    ],
    [tags.ratesAndCodes]: [
      "create-team-code",
      "create-rate-card",
      "add-rate",
      "time-entry",
      "create-code",
      "matter-codes",
      "set-arrangement",
      "arrangement",
      "create-rate-table",
      "add-matter-rate",
      "delete-matter-rate",
      "navigation",
      "arrangement",
      "time-entry",
    ],
    [tags.billingSettings]: [
      "update-org-settings",
      "org-settings",
      "create-vat-rate",
      "vat-rates",
      "create-number-series",
      "default-number-series",
      "default-seller",
      "start-logo-upload",
      "save-logo",
      "navigation",
      "seller-profiles",
      "number-series",
      "create-invoice",
      "invoice-status",
      "navigation",
      "export-invoice-pdf",
      "invoice",
    ],
    [tags.invoiceClientLink]: [
      "send-invoice-link",
      "invoice-sends",
      "open-invoice-link",
      "navigation",
      "invoice-sends",
      "revoke-invoice-link",
      "navigation",
      "invoice-sends",
    ],
    // The reply to the first correction is lost on purpose; the later ones count.
    [tags.draftInvoiceEdit]: [
      "edit-invoice-line",
      "remove-invoice-line",
      "invoice",
      "navigation",
      "time-entry",
      "navigation",
      "invoice",
    ],
    [tags.timeTimer]: [
      "start-timer",
      "timers",
      "navigation",
      "timers",
      "discard-timer",
      "timers",
      "confirm-timer",
      "timers",
      "time-entry",
      "navigation",
      "save-narrative",
      "saved-narratives",
      "navigation",
      "time-entry",
    ],
    // Two first replies are lost, so their replays stand for them.
    [tags.timeCosts]: [
      "accept-suggestion",
      "navigation",
      "time-entry",
      "navigation",
      "record-expense",
      "expenses",
      "update-expense",
      "navigation",
      "expenses",
      "navigation",
      "time-report",
    ],
  },
  writes: {
    "log-time": {
      pattern: /^PUT \/v1\/time-entries\/(?<workspaceId>[^/]+)$/u,
      domain: "time-entries",
      creates: {
        target: "timeEntryId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/time-entries/:workspaceId", "put">,
        ),
      },
    },
    // Only an accepted suggestion becomes a time entry, which its reply names.
    "accept-suggestion": {
      pattern:
        /^POST \/v1\/time-entries\/(?<workspaceId>[^/]+)\/suggestions\/decisions$/u,
      domain: "time-entries",
      body: v.pipe(
        v.object({ decision: v.object({ type: v.literal("accept") }) }),
        v.transform(() => ({})),
      ),
      creates: {
        target: "timeEntryId",
        id: responseId(
          "timeEntryId" satisfies keyof ApiOk<
            "v1/time-entries/:workspaceId/suggestions/decisions",
            "post"
          >,
        ),
      },
    },
    "submit-time": {
      pattern: /^POST \/v1\/time-entries\/me\/submissions$/u,
      domain: "time-entries",
      moves: { target: "timeEntryId", status: "submitted" },
    },
    "approve-time": {
      pattern: /^POST \/v1\/time-entries\/approve$/u,
      domain: "time-entries",
      moves: { target: "timeEntryId", status: "approved" },
    },
    "create-invoice": {
      pattern: /^PUT \/v1\/invoices\/(?<workspaceId>[^/]+)$/u,
      domain: "invoices",
      creates: {
        target: "invoiceId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/invoices/:workspaceId", "put">,
        ),
      },
    },
    // A correction leaves its original as it is; the replacement is the work.
    "correct-invoice": {
      pattern:
        /^POST \/v1\/invoices\/(?<workspaceId>[^/]+)\/[^/]+\/corrections$/u,
      domain: "invoices",
      creates: {
        target: "invoiceId",
        id: responseId(
          "replacementInvoiceId" satisfies keyof ApiOk<
            "v1/invoices/:workspaceId/:invoiceId/corrections",
            "post"
          >,
        ),
      },
    },
    "invoice-status": {
      pattern:
        /^POST \/v1\/invoices\/(?<workspaceId>[^/]+)\/(?<invoiceId>[^/]+)\/transition$/u,
      domain: "invoices",
    },
    "record-payment": {
      pattern:
        /^POST \/v1\/invoices\/(?<workspaceId>[^/]+)\/(?<invoiceId>[^/]+)\/payments$/u,
      domain: "invoices",
    },
    "void-payment": {
      pattern:
        /^POST \/v1\/invoices\/(?<workspaceId>[^/]+)\/(?<invoiceId>[^/]+)\/payments\/[^/]+\/void$/u,
      domain: "invoices",
    },
    "record-expense": {
      pattern: /^PUT \/v1\/expenses\/(?<workspaceId>[^/]+)$/u,
      domain: "expenses",
      creates: {
        target: "expenseId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/expenses/:workspaceId", "put">,
        ),
      },
    },
    "update-expense": {
      pattern: /^PATCH \/v1\/expenses\/(?<workspaceId>[^/]+)$/u,
      domain: "expenses",
      body: v.pipe(
        v.object({ id: identifier }),
        v.transform(({ id }) => ({ expenseId: id })),
      ),
    },
    "send-invoice-link": {
      pattern:
        /^POST \/v1\/invoices\/(?<workspaceId>[^/]+)\/(?<invoiceId>[^/]+)\/sends$/u,
      domain: "invoices",
    },
    "revoke-invoice-link": {
      pattern:
        /^POST \/v1\/invoices\/(?<workspaceId>[^/]+)\/(?<invoiceId>[^/]+)\/sends\/[^/]+\/revoke$/u,
      domain: "invoices",
    },
    "edit-invoice-line": {
      pattern:
        /^PATCH \/v1\/invoices\/(?<workspaceId>[^/]+)\/(?<invoiceId>[^/]+)\/lines\/[^/]+$/u,
      domain: "invoices",
    },
    "remove-invoice-line": {
      pattern:
        /^DELETE \/v1\/invoices\/(?<workspaceId>[^/]+)\/(?<invoiceId>[^/]+)\/lines\/[^/]+$/u,
      domain: "invoices",
    },
    "start-timer": {
      pattern: /^POST \/v1\/time-timers\/start$/u,
      domain: "time-timers",
    },
    "discard-timer": {
      pattern: /^DELETE \/v1\/time-timers\/[^/]+$/u,
      domain: "time-timers",
    },
    // A confirmed timer turns into the time entry its reply names.
    "confirm-timer": {
      pattern: /^POST \/v1\/time-timers\/[^/]+\/confirm$/u,
      domain: "time-timers",
      creates: {
        target: "timeEntryId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/time-timers/:id/confirm", "post">,
        ),
      },
    },
    "save-narrative": {
      pattern: /^POST \/v1\/saved-time-narratives$/u,
      domain: "saved-time-narratives",
    },
    "add-rate": {
      pattern: /^PUT \/v1\/rate-cards\/(?<rateTableId>[^/]+)\/entries$/u,
      domain: "rates",
    },
    "create-client-invoice": {
      pattern: /^PUT \/v1\/client-invoices\/[^/]+$/u,
      domain: "client-invoices",
      creates: {
        target: "invoiceId",
        id: responseId(
          "id" satisfies keyof ApiOk<"v1/client-invoices/:clientId", "put">,
        ),
      },
    },
    "create-team-code": {
      pattern: /^PUT \/v1\/firm-billing-codes$/u,
      domain: "billing-codes",
    },
    "create-code": {
      pattern: /^PUT \/v1\/billing-codes\/(?<workspaceId>[^/]+)$/u,
      domain: "billing-codes",
    },
    "create-rate-card": {
      pattern: /^PUT \/v1\/rate-cards$/u,
      domain: "rates",
    },
    "create-rate-table": {
      pattern: /^PUT \/v1\/rates\/(?<workspaceId>[^/]+)$/u,
      domain: "rates",
    },
    "add-matter-rate": {
      pattern:
        /^PUT \/v1\/rates\/(?<workspaceId>[^/]+)\/(?<matterTableId>[^/]+)\/entries$/u,
      domain: "rates",
    },
    "delete-matter-rate": {
      pattern:
        /^DELETE \/v1\/rates\/(?<workspaceId>[^/]+)\/(?<matterTableId>[^/]+)\/entries$/u,
      domain: "rates",
    },
    "set-arrangement": {
      pattern: /^PUT \/v1\/rates\/(?<workspaceId>[^/]+)\/arrangement$/u,
      domain: "rates",
    },
    "create-vat-rate": {
      pattern: /^POST \/v1\/vat-rates$/u,
      domain: "vat-rates",
    },
    "create-number-series": {
      pattern: /^POST \/v1\/number-series$/u,
      domain: "number-series",
      creates: {
        target: "numberSeriesId",
        id: responseId("id" satisfies keyof ApiOk<"v1/number-series", "post">),
      },
    },
    "default-number-series": {
      pattern: /^POST \/v1\/number-series\/(?<numberSeriesId>[^/]+)\/default$/u,
      domain: "number-series",
    },
    "default-seller": {
      pattern:
        /^POST \/v1\/seller-profiles\/(?<sellerProfileId>[^/]+)\/default$/u,
      domain: "seller-profiles",
    },
    "start-logo-upload": {
      pattern:
        /^POST \/v1\/seller-profiles\/(?<sellerProfileId>[^/]+)\/logo\/uploads$/u,
      domain: "seller-profiles",
    },
    "save-logo": {
      pattern: /^PUT \/v1\/seller-profiles\/(?<sellerProfileId>[^/]+)\/logo$/u,
      domain: "seller-profiles",
    },
    // Both store the file they offer, which the journey downloads and reads.
    "export-invoice-pdf": {
      pattern:
        /^POST \/v1\/invoices\/(?<workspaceId>[^/]+)\/(?<invoiceId>[^/]+)\/pdf$/u,
      domain: "invoices",
    },
    "export-month": {
      pattern: /^POST \/v1\/invoice-reports\/monthly\/export$/u,
      domain: "invoice-reports",
    },
  },
  asks: {
    "open-invoice-link": {
      pattern: /^POST \/public\/invoice-links\/view$/u,
    },
    "export-invoice": {
      pattern: /^POST \/v1\/invoices\/(?<workspaceId>[^/]+)\/export$/u,
    },
  },
  reads: {
    "time-entry": {
      pattern:
        /^GET \/v1\/time-entries\/(?<workspaceId>[^/]+)\/(?<timeEntryId>[^/]+)$/u,
    },
    "time-report": {
      pattern: /^GET \/v1\/time-entries\/report$/u,
      accepts: ({ value, targets }) => {
        const report = v.safeParse(reportedMatters, value);
        return (
          report.success &&
          report.output.rows.some(
            ({ rowId }) => rowId === targets.get("workspaceId"),
          )
        );
      },
    },
    invoice: {
      pattern:
        /^GET \/v1\/invoices\/(?<workspaceId>[^/]+)\/(?<invoiceId>[^/]+)$/u,
    },
    "invoice-sends": {
      pattern:
        /^GET \/v1\/invoices\/(?<workspaceId>[^/]+)\/(?<invoiceId>[^/]+)\/sends$/u,
    },
    timers: {
      pattern: /^GET \/v1\/time-timers$/u,
    },
    "saved-narratives": {
      pattern: /^GET \/v1\/saved-time-narratives$/u,
    },
    expenses: {
      pattern: /^GET \/v1\/expenses\/(?<workspaceId>[^/]+)$/u,
      accepts: ({ value, targets }) => {
        const page = v.safeParse(expenseList, value);
        return (
          page.success &&
          page.output.items.some(({ id }) => id === targets.get("expenseId"))
        );
      },
    },
    rates: {
      pattern: /^GET \/v1\/rate-cards\/(?<rateTableId>[^/]+)\/entries$/u,
    },
    "matter-codes": {
      pattern: /^GET \/v1\/billing-codes\/(?<workspaceId>[^/]+)$/u,
    },
    arrangement: {
      pattern: /^GET \/v1\/rates\/(?<workspaceId>[^/]+)\/arrangement$/u,
    },
    "number-series": { pattern: /^GET \/v1\/number-series$/u },
    usage: { pattern: /^GET \/v1\/usage\/entitlement$/u },
  },
} as const satisfies WorkflowArea<typeof tags>;

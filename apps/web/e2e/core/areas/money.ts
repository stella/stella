import type { ApiOk } from "../../helpers/route-mock";
import { responseId, type WorkflowArea } from "./area";

const tags = {
  timeApproval: "@core-time-approval",
  invoiceIssue: "@core-invoice-issue",
  invoicePayment: "@core-invoice-payment",
  invoiceCorrection: "@core-invoice-correction",
} as const;

export const moneyArea = {
  tags,
  required: {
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
  },
  asks: {},
  reads: {
    "time-entry": {
      pattern:
        /^GET \/v1\/time-entries\/(?<workspaceId>[^/]+)\/(?<timeEntryId>[^/]+)$/u,
    },
    invoice: {
      pattern:
        /^GET \/v1\/invoices\/(?<workspaceId>[^/]+)\/(?<invoiceId>[^/]+)$/u,
    },
  },
} as const satisfies WorkflowArea<typeof tags>;

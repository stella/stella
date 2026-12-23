import type { ApiOk } from "../../helpers/route-mock";
import { responseId, type WorkflowArea } from "./area";

const tags = {
  timeApproval: "@core-time-approval",
  invoiceIssue: "@core-invoice-issue",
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
  },
  covers: {
    [tags.timeApproval]: {
      screens: [
        "/time",
        "/time/approvals",
        "/workspaces/$workspaceId/timesheets",
      ],
    },
    [tags.invoiceIssue]: {
      screens: [
        "/workspaces/$workspaceId/invoices/$invoiceId",
        "/workspaces/$workspaceId/invoices/new",
      ],
    },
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
  },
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
} as const satisfies WorkflowArea;

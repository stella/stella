import { getAnalytics } from "@/lib/analytics/provider";
import { ACTION_FAILURE_EVENT } from "@/lib/analytics/recoverable-error-event";
import { ClientTelemetryError } from "@/lib/errors/telemetry";

// Only static operation names cross the boundary. Toast copy, document
// content and vendor exceptions may all contain user data.
export type ActionFailure =
  | "chat-send"
  | "clause-import"
  | "consent"
  | "contact-edit"
  | "desktop-connect"
  | "dev-seed"
  | "document-translation"
  | "docx-collaboration"
  | "docx-editor"
  | "docx-open"
  | "docx-review"
  | "entity-open"
  | "inspector-transfer"
  | "mcp-setup"
  | "memory"
  | "missing-cause"
  | "query"
  | "mutation"
  | "public-law-open"
  | "reader-annotations"
  | "report-export"
  | "sharepoint-connect"
  | "template-discovery"
  | "template-edit"
  | "template-install"
  | "template-save"
  | "workflow-start";

export const reportActionFailure = (area: ActionFailure | "reported"): void => {
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(ACTION_FAILURE_EVENT, { detail: area }),
    );
  }
  if (area === "reported") {
    return;
  }
  getAnalytics().captureError(
    new ClientTelemetryError({ area, message: "Action failed" }),
    {
      fingerprintKey: `action:${area}`,
      scope: { type: "handler", handlerId: area },
    },
  );
};

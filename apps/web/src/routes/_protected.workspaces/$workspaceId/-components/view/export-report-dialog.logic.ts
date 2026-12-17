import { ACTION_ADMISSION_CODES } from "@stll/api-contract/action-admission";

import type { TranslationKey } from "@/i18n/types";
import type { WebApiRoutes } from "@/lib/api-contract";
import { keysOf } from "@/lib/arrays";
import { actionAdmissionOutcome } from "@/lib/errors/action-admission";

export type ReportExportRequest =
  WebApiRoutes["workspaces"][":workspaceId"]["reports"]["export"]["post"]["body"];

export type ReportFormat = NonNullable<ReportExportRequest["format"]>;

const REPORT_FORMAT_LABEL_KEYS = {
  docx: "workspaces.views.reportExport.formatDocx",
  pdf: "workspaces.views.reportExport.formatPdf",
} as const satisfies Record<ReportFormat, TranslationKey>;

export const REPORT_FORMATS = keysOf(REPORT_FORMAT_LABEL_KEYS).map(
  (format) => ({
    format,
    labelKey: REPORT_FORMAT_LABEL_KEYS[format],
  }),
);

export type ReportExportSubmission =
  | { type: "ready" }
  | { type: "submitting" }
  | { type: "refused"; request: ReportExportRequest; error: unknown };

// The narrative is the only model work in an export: a refusal that retrying
// will not clear offers the export without it.
export const reportExportWithoutAi = (
  request: ReportExportRequest,
  error: unknown,
) => {
  const code = actionAdmissionOutcome(error)?.code;
  if (
    request.aiNarrative !== true ||
    (code !== ACTION_ADMISSION_CODES.notEnabled &&
      code !== ACTION_ADMISSION_CODES.featureDisabled)
  ) {
    return undefined;
  }
  return { ...request, aiNarrative: false };
};

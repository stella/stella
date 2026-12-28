import { VISIBLE_PDF_REFUSAL } from "@/api/lib/files/pdf-worker-protocol";

export const PDF_HIDDEN_TEXT_STATUS = {
  noneFound: "none_found",
  found: "found",
  notChecked: "not_checked",
} as const;

export const PDF_HIDDEN_TEXT_STATUSES = [
  PDF_HIDDEN_TEXT_STATUS.noneFound,
  PDF_HIDDEN_TEXT_STATUS.found,
  PDF_HIDDEN_TEXT_STATUS.notChecked,
] as const;

/** Why a check could not run: the file refused it, or it did not finish. */
export const PDF_NOT_CHECKED_REASON = {
  ...VISIBLE_PDF_REFUSAL,
  unfinished: "unfinished",
} as const;

export const PDF_NOT_CHECKED_REASONS = [
  PDF_NOT_CHECKED_REASON.encrypted,
  PDF_NOT_CHECKED_REASON.tooComplex,
  PDF_NOT_CHECKED_REASON.unreadable,
  PDF_NOT_CHECKED_REASON.unfinished,
] as const;

export type PdfNotCheckedReason = (typeof PDF_NOT_CHECKED_REASONS)[number];

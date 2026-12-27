import { TaggedError } from "better-result";

export type OutlookErrorCode =
  /** The host has the attachment API, but it failed or is missing here. */
  | "attachment-read-unavailable"
  /** This Outlook version has no API for the attachments (before Mailbox 1.8). */
  | "attachment-requirement-unsupported"
  /** Outlook has no message selected. */
  | "nothing-selected"
  /** Outlook has another message selected than the one acted on. */
  | "selection-moved"
  /** Outlook did not answer a call in time. */
  | "unanswered";

export class OutlookError extends TaggedError("OutlookError")<{
  cause?: unknown;
  code?: OutlookErrorCode;
  message: string;
}> {}

export const isAttachmentReadError = (
  error: unknown,
): error is OutlookError & { code: "attachment-read-unavailable" } =>
  error instanceof OutlookError && error.code === "attachment-read-unavailable";

export const isAttachmentRequirementError = (
  error: unknown,
): error is OutlookError & { code: "attachment-requirement-unsupported" } =>
  error instanceof OutlookError &&
  error.code === "attachment-requirement-unsupported";

export const isNothingSelectedError = (error: unknown): boolean =>
  error instanceof OutlookError && error.code === "nothing-selected";

export const isSelectionMovedError = (error: unknown): boolean =>
  error instanceof OutlookError && error.code === "selection-moved";

export const isUnansweredError = (error: unknown): boolean =>
  error instanceof OutlookError && error.code === "unanswered";

import { TaggedError } from "better-result";

export type OutlookErrorCode =
  /** The host has the attachment API, but it failed or is missing here. */
  | "attachment-read-unavailable"
  /** This Outlook version has no API for the attachments (before Mailbox 1.8). */
  | "attachment-requirement-unsupported";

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

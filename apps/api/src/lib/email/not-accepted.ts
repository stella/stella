import { AwsRequestError } from "@/api/lib/aws/sigv4";
import { ConfigurationError } from "@/api/lib/errors/tagged-errors";
import { isRecord } from "@/api/lib/type-guards";

/**
 * Whether a failed send certainly left no message with the mail service, so
 * sending it again cannot deliver a second copy. A lost connection or a
 * server error leaves that open, and answers false.
 */
export const emailWasNotAccepted = (error: unknown): boolean => {
  if (ConfigurationError.is(error)) {
    return true;
  }
  if (AwsRequestError.is(error)) {
    return error.reason === "http-error"
      ? error.status !== undefined && error.status < 500
      : error.reason !== "transport";
  }
  if (!(error instanceof Error) || !isRecord(error)) {
    return false;
  }
  // What nodemailer adds to its errors: the relay's own refusal, an envelope
  // nodemailer refused itself before any SMTP command (an address that is
  // none; the same code also reports a refused DATA, after recipients were
  // accepted), or a connection that was never made.
  return (
    typeof error["responseCode"] === "number" ||
    (error["code"] === "EENVELOPE" && error["command"] === "API") ||
    error["code"] === "EDNS" ||
    error["syscall"] === "connect"
  );
};

import { TaggedError } from "better-result";

export class SbirkaInvalidIcoError extends TaggedError("invalid_ico")<{
  message: string;
}> {}

export class SbirkaInvalidFilingIdError extends TaggedError(
  "invalid_filing_id",
)<{
  message: string;
}> {}

export class SbirkaCompanyNotFoundError extends TaggedError(
  "company_not_found",
)<{
  message: string;
}> {}

export class SbirkaNoFilingsError extends TaggedError("no_filings")<{
  message: string;
}> {}

export class SbirkaFilingNotFoundError extends TaggedError("filing_not_found")<{
  message: string;
}> {}

export class SbirkaNoDigitalCopyError extends TaggedError("no_digital_copy")<{
  message: string;
}> {}

export class SbirkaUnsupportedFormatError extends TaggedError(
  "unsupported_format",
)<{
  message: string;
}> {}

export class SbirkaTooLargeError extends TaggedError("too_large")<{
  message: string;
  maxBytes: number;
}> {}

export class SbirkaUpstreamUnavailableError extends TaggedError(
  "upstream_unavailable",
)<{
  message: string;
  retryAfterSeconds: number;
}> {}

export type SbirkaError =
  | SbirkaInvalidIcoError
  | SbirkaInvalidFilingIdError
  | SbirkaCompanyNotFoundError
  | SbirkaNoFilingsError
  | SbirkaFilingNotFoundError
  | SbirkaNoDigitalCopyError
  | SbirkaUnsupportedFormatError
  | SbirkaTooLargeError
  | SbirkaUpstreamUnavailableError;

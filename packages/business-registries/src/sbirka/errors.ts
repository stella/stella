import { TaggedError, type TaggedErrorClass } from "better-result";

const SbirkaInvalidIcoErrorBase: TaggedErrorClass<"invalid_ico"> =
  TaggedError("invalid_ico");

export class SbirkaInvalidIcoError extends SbirkaInvalidIcoErrorBase<{
  message: string;
}> {}

const SbirkaInvalidFilingIdErrorBase: TaggedErrorClass<"invalid_filing_id"> =
  TaggedError("invalid_filing_id");

export class SbirkaInvalidFilingIdError extends SbirkaInvalidFilingIdErrorBase<{
  message: string;
}> {}

const SbirkaCompanyNotFoundErrorBase: TaggedErrorClass<"company_not_found"> =
  TaggedError("company_not_found");

export class SbirkaCompanyNotFoundError extends SbirkaCompanyNotFoundErrorBase<{
  message: string;
}> {}

const SbirkaNoFilingsErrorBase: TaggedErrorClass<"no_filings"> =
  TaggedError("no_filings");

export class SbirkaNoFilingsError extends SbirkaNoFilingsErrorBase<{
  message: string;
}> {}

const SbirkaFilingNotFoundErrorBase: TaggedErrorClass<"filing_not_found"> =
  TaggedError("filing_not_found");

export class SbirkaFilingNotFoundError extends SbirkaFilingNotFoundErrorBase<{
  message: string;
}> {}

const SbirkaNoDigitalCopyErrorBase: TaggedErrorClass<"no_digital_copy"> =
  TaggedError("no_digital_copy");

export class SbirkaNoDigitalCopyError extends SbirkaNoDigitalCopyErrorBase<{
  message: string;
}> {}

const SbirkaUnsupportedFormatErrorBase: TaggedErrorClass<"unsupported_format"> =
  TaggedError("unsupported_format");

export class SbirkaUnsupportedFormatError extends SbirkaUnsupportedFormatErrorBase<{
  message: string;
}> {}

const SbirkaTooLargeErrorBase: TaggedErrorClass<"too_large"> =
  TaggedError("too_large");

export class SbirkaTooLargeError extends SbirkaTooLargeErrorBase<{
  message: string;
  maxBytes: number;
}> {}

const SbirkaUnreadablePageErrorBase: TaggedErrorClass<"unreadable_page"> =
  TaggedError("unreadable_page");

/** The register served a page this adapter cannot read; a retry reads it again. */
export class SbirkaUnreadablePageError extends SbirkaUnreadablePageErrorBase<{
  message: string;
}> {}

const SbirkaUpstreamUnavailableErrorBase: TaggedErrorClass<"upstream_unavailable"> =
  TaggedError("upstream_unavailable");

export class SbirkaUpstreamUnavailableError extends SbirkaUpstreamUnavailableErrorBase<{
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
  | SbirkaUnreadablePageError
  | SbirkaUpstreamUnavailableError;

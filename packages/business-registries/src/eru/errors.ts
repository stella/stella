import { RegistryError } from "../shared/errors.js";
import type { EruLicenceStatus } from "./types.js";

export class EruError extends RegistryError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EruError";
  }
}

/** The register answered, but not with the page this call needs. */
export class EruAPIError extends EruError {
  readonly httpStatus: number;

  constructor({
    cause,
    message,
    httpStatus,
  }: {
    cause?: unknown;
    message: string;
    httpStatus: number;
  }) {
    super(message, { cause });
    this.name = "EruAPIError";
    this.httpStatus = httpStatus;
  }
}

/** The register declined the request (403 or another 4xx). */
export class EruSourceRefusedError extends EruAPIError {
  constructor(httpStatus: number) {
    super({ httpStatus, message: `ERÚ ${httpStatus}: request refused` });
    this.name = "EruSourceRefusedError";
  }
}

/** The register asked the caller to slow down (429). */
export class EruRateLimitedError extends EruAPIError {
  readonly retryAfterMs: number | null;

  constructor(retryAfterMs: number | null) {
    super({ httpStatus: 429, message: "ERÚ 429: rate limited" });
    this.name = "EruRateLimitedError";
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * The register could not serve this call: a 5xx (`retryable`), or a page this
 * adapter does not recognise, such as one without the expected tables or a
 * list that does not echo the filter sent. Retrying cannot fix the markup, so
 * an unrecognised page is not retryable.
 */
export class EruUnavailableError extends EruAPIError {
  readonly retryable: boolean;

  constructor(
    httpStatus: number,
    message: string,
    { retryable, cause }: { retryable: boolean; cause?: unknown },
  ) {
    super({ httpStatus, message: `ERÚ ${httpStatus}: ${message}`, cause });
    this.name = "EruUnavailableError";
    this.retryable = retryable;
  }
}

/** A page this adapter does not recognise; retrying cannot fix it. */
export const unrecognisedEruPage = (
  problem: string,
  httpStatus = 200,
): EruUnavailableError =>
  new EruUnavailableError(httpStatus, problem, { retryable: false });

export class EruRequestError extends EruError {
  readonly url: string;

  constructor(url: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EruRequestError";
    this.url = url;
  }
}

export class EruValidationError extends EruError {
  constructor(message: string) {
    super(message);
    this.name = "EruValidationError";
  }
}

export type EruMatchedLicence = {
  licenceNumber: string;
  status: EruLicenceStatus;
};

/**
 * More licences match than one call reads. `licences` lists the matches the
 * register's first list page shows, so a caller can narrow or pick one.
 */
export class EruTooBroadError extends EruError {
  readonly matched: number;
  readonly licences: readonly EruMatchedLicence[];
  readonly limit: number;

  constructor({
    matched,
    licences,
    limit,
  }: {
    matched: number;
    licences: readonly EruMatchedLicence[];
    limit: number;
  }) {
    super(`ERÚ matched ${matched} licences; one call reads at most ${limit}`);
    this.name = "EruTooBroadError";
    this.matched = matched;
    this.licences = licences;
    this.limit = limit;
  }
}

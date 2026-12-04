import { RegistryError } from "../shared/errors.js";

export class OrsrError extends RegistryError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OrsrError";
  }
}

export class OrsrAPIError extends OrsrError {
  readonly httpStatus: number;
  readonly upstreamMessage: string | null;

  constructor({
    cause,
    message,
    httpStatus,
    upstreamMessage,
  }: {
    cause?: unknown;
    message: string;
    httpStatus: number;
    upstreamMessage?: string | null;
  }) {
    super(message, { cause });
    this.name = "OrsrAPIError";
    this.httpStatus = httpStatus;
    this.upstreamMessage = upstreamMessage ?? null;
  }
}

/** The upstream declined this request or served a page instead of registry data. */
export class OrsrSourceRefusedError extends OrsrAPIError {
  constructor(httpStatus: number) {
    super({
      httpStatus,
      message: `ORSR ${httpStatus}: registry response unavailable`,
    });
    this.name = "OrsrSourceRefusedError";
  }
}

export class OrsrValidationError extends OrsrError {
  constructor(message: string) {
    super(message);
    this.name = "OrsrValidationError";
  }
}

export class OrsrRequestError extends OrsrError {
  readonly url: string;

  constructor(url: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OrsrRequestError";
    this.url = url;
  }
}

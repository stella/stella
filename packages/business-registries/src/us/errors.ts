import { RegistryError } from "../shared/errors.js";

export class NyDosError extends RegistryError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NyDosError";
  }
}

export class NyDosAPIError extends NyDosError {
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
    this.name = "NyDosAPIError";
    this.httpStatus = httpStatus;
    this.upstreamMessage = upstreamMessage ?? null;
  }
}

export class NyDosValidationError extends NyDosError {
  constructor(message: string) {
    super(message);
    this.name = "NyDosValidationError";
  }
}

export class NyDosRequestError extends NyDosError {
  readonly url: string;

  constructor(url: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NyDosRequestError";
    this.url = url;
  }
}

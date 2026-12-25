import { RegistryError } from "../shared/errors.js";

export class BodaccError extends RegistryError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BodaccError";
  }
}

export class BodaccAPIError extends BodaccError {
  readonly httpStatus: number;

  constructor(message: string, httpStatus: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "BodaccAPIError";
    this.httpStatus = httpStatus;
  }
}

export class BodaccValidationError extends BodaccError {
  constructor(message: string) {
    super(message);
    this.name = "BodaccValidationError";
  }
}

export class BodaccRequestError extends BodaccError {
  readonly url: string;

  constructor(url: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BodaccRequestError";
    this.url = url;
  }
}

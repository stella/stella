import { RegistryError, RegistryUnavailableError } from "../shared/errors.js";

export class FdicValidationError extends RegistryError {
  constructor(message: string) {
    super(message);
    this.name = "FdicValidationError";
  }
}

export class FdicUnavailableError extends RegistryUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = "FdicUnavailableError";
  }
}

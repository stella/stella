import {
  RegistryUnavailableError,
  RegistryValidationError,
} from "../shared/errors.js";

export class GleifValidationError extends RegistryValidationError {
  constructor(field: "LEI" | "GLEIF company name" | "GLEIF jurisdiction") {
    super(field);
    this.name = "GleifValidationError";
  }
}

export class GleifUnavailableError extends RegistryUnavailableError {
  readonly httpStatus: number | null;

  constructor(httpStatus: number | null = null) {
    super("Could not read the public GLEIF register");
    this.httpStatus = httpStatus;
    this.name = "GleifUnavailableError";
  }
}

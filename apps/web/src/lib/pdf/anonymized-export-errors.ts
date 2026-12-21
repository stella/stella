import { TaggedError } from "better-result";

export class UnsupportedAnonymizedExportError extends TaggedError(
  "UnsupportedAnonymizedExportError",
)<{ message: string; pageNumbers: readonly number[] }> {}

/** The file has no text to anonymize, so there is no copy to make of it. */
export class AnonymizedExportNoTextError extends TaggedError(
  "AnonymizedExportNoTextError",
)<{ message: string }> {}

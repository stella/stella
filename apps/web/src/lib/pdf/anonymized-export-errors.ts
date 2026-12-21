import { TaggedError } from "better-result";

export type BlockedExportPages = {
  readonly pageCount: number;
  readonly pageNumbers: readonly number[];
};

export class AnonymizedExportPagesChangedError extends TaggedError(
  "AnonymizedExportPagesChangedError",
)<{ message: string }> {}

export class UnsupportedAnonymizedExportError extends TaggedError(
  "UnsupportedAnonymizedExportError",
)<BlockedExportPages & { message: string }> {}

/** The file has no text to anonymize, so there is no copy to make of it. */
export class AnonymizedExportNoTextError extends TaggedError(
  "AnonymizedExportNoTextError",
)<{ message: string }> {}

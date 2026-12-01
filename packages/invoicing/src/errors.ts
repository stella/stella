import { Result, TaggedError } from "better-result";

export class InvoicingInputError extends TaggedError("InvoicingInputError")<{
  message: string;
}> {}

export type InvoicingResult<T> = Result<T, InvoicingInputError>;

export const invalidInput = (message: string) =>
  Result.err(new InvoicingInputError({ message }));

/** The export formats that refuse a document they cannot express. */
export type InvoiceExportFormat = "pohoda" | "money_s3" | "flexibee" | "ledes";

/** Why a format refuses a document: content the format cannot carry. */
export type InvoiceExportUnsupportedReason = "advance_deduction";

/**
 * A document the format cannot express faithfully. Refused rather than
 * written, so no accounting file states different totals than the document.
 */
export class InvoiceExportUnsupportedError extends TaggedError(
  "InvoiceExportUnsupportedError",
)<{
  message: string;
  invoiceNumber: string;
  format: InvoiceExportFormat;
  reason: InvoiceExportUnsupportedReason;
}> {}

export type InvoiceExportError =
  InvoicingInputError | InvoiceExportUnsupportedError;

export type InvoiceExportResult<T> = Result<T, InvoiceExportError>;

type AdvanceDeductionRefusalOptions = {
  records: readonly { number: string; advanceDeductions: readonly unknown[] }[];
  format: InvoiceExportFormat;
  formatName: string;
};

/**
 * The refusal of the first final invoice that deducts paid advances, for a
 * format whose import stella cannot state them in; null when none does.
 */
export const refuseAdvanceDeductions = ({
  records,
  format,
  formatName,
}: AdvanceDeductionRefusalOptions) => {
  const deducting = records.find(
    (record) => record.advanceDeductions.length > 0,
  );
  return deducting === undefined
    ? null
    : Result.err(
        new InvoiceExportUnsupportedError({
          message: `Invoice ${deducting.number} deducts paid advances, which the ${formatName} export cannot state yet; export it as ISDOC or UBL, or use the PDF`,
          invoiceNumber: deducting.number,
          format,
          reason: "advance_deduction",
        }),
      );
};

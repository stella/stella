import { sql } from "drizzle-orm";
import * as v from "valibot";

import type { InvoiceDocumentType } from "@stll/invoicing";

import { ONLINE_UNIQUE_INDEX_NAMES } from "@/api/db/online-unique-indexes";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";

/**
 * A seller uses an invoice number once for each document type, whether it was
 * typed or given by a series. Upper and lower case A to Z and white space do
 * not make two numbers different.
 */

type TakenInvoiceNumbersOptions = {
  sellerProfileId: SafeId<"sellerProfile">;
  documentType: InvoiceDocumentType;
  numbers: readonly string[];
};

const takenNumberRows = v.array(v.object({ number: v.string() }));

/**
 * Which of these numbers an issued invoice of the seller already holds, in
 * matters the caller cannot open too. Ask under the seller's issue lock
 * (`lockSellerProfileForIssue`), in a statement after it: only then does the
 * answer hold until the issue commits.
 */
export const readTakenInvoiceNumbers = async (
  tx: Transaction,
  { sellerProfileId, documentType, numbers }: TakenInvoiceNumbersOptions,
): Promise<ReadonlySet<string>> => {
  const result = await tx.execute(
    sql`SELECT taken.number FROM public.stella_taken_invoice_numbers(${sellerProfileId}::uuid, ${documentType}, ARRAY[${sql.join(
      numbers.map((number) => sql`${number}`),
      sql`, `,
    )}]::text[]) AS taken(number)`,
  );
  return new Set(
    v.parse(takenNumberRows, executedRows(result)).map(({ number }) => number),
  );
};

const otherInvoiceRows = v.tuple([v.object({ held: v.boolean() })]);

/**
 * Whether another issued invoice of the same seller also has this invoice's
 * number, in a matter the caller cannot open too: never which one or where.
 * Refused unless the caller can read the invoice asked about.
 */
export const isNumberOnOtherInvoice = async (
  tx: Transaction,
  invoiceId: SafeId<"invoice">,
): Promise<boolean> => {
  const result = await tx.execute(
    sql`SELECT public.stella_invoice_number_on_other(${invoiceId}::uuid) AS held`,
  );
  return v.parse(otherInvoiceRows, executedRows(result))[0].held;
};

const INVOICE_NUMBER_TAKEN_HINT =
  "Set another invoiceNumber with invoices.update, or set it to null to get the next one from the number series, then finalize again.";

export const invoiceNumberTaken = (number: string) =>
  new HandlerError({
    status: 409,
    code: "invoice_number_taken",
    message: `Invoice number ${number} is already used by this seller`,
    hint: INVOICE_NUMBER_TAKEN_HINT,
  });

export const invoiceNumberInOtherSeries = (number: string) =>
  new HandlerError({
    status: 409,
    code: "invoice_number_in_other_series",
    message: `Another number series has already given the number ${number}`,
    hint: "Set a different invoiceNumber for this invoice with invoices.update, then finalize again.",
  });

export const nextInvoiceNumbersTaken = () =>
  new HandlerError({
    status: 409,
    code: "invoice_series_numbers_taken",
    message: "The next numbers in this series are already used",
    hint: "Set an invoiceNumber for this invoice with invoices.update, then finalize again.",
  });

/** Each refuses a number where it stands; a server also starts without them. */
const INVOICE_NUMBER_INDEXES = [
  "invoices_ws_number_uidx",
  "invoices_client_number_uidx",
];

const violates = (error: unknown, index: string) =>
  isPgConstraintError(error, PG_ERROR.UNIQUE_VIOLATION, index);

/**
 * An issue whose number an index refuses: another invoice of the same matter or
 * client holds it, or a server that does not ask first gave it to this seller.
 */
export const invoiceNumberConflict = (error: unknown): HandlerError | null => {
  if (violates(error, ONLINE_UNIQUE_INDEX_NAMES.INVOICES_SELLER_NUMBER_UIDX)) {
    return new HandlerError({
      status: 409,
      code: "invoice_number_taken",
      message: "This invoice number is already used by this seller",
      hint: INVOICE_NUMBER_TAKEN_HINT,
    });
  }
  return INVOICE_NUMBER_INDEXES.some((index) => violates(error, index))
    ? new HandlerError({
        status: 409,
        code: "invoice_number_taken_in_matter",
        message:
          "Another invoice in this matter or for this client already has this number",
        hint: "Set a different invoiceNumber with invoices.update, then finalize again.",
      })
    : null;
};

import type { CentsAmount } from "@stll/money";

export type InvoiceDocumentType = "invoice" | "advance" | "credit_note";

export type VatTreatment =
  | "domestic_vat"
  | "not_vat_payer"
  | "reverse_charge"
  | "outside_scope"
  | "exempt";

export type InvoiceParty = {
  name: string;
  registrationNumber?: string;
  taxId?: string;
  vatId?: string;
  addressLine1?: string;
  addressLine2?: string;
  city?: string;
  postalCode?: string;
  country?: string;
  email?: string;
};

export type BankPaymentDetails = {
  iban?: string;
  bic?: string;
  accountNumber?: string;
  bankCode?: string;
  variableSymbol?: string;
  constantSymbol?: string;
  specificSymbol?: string;
  dueDate?: string;
  message?: string;
};

export type InvoiceLineMeasurement = {
  /** Unsigned decimal quantity, including on credit notes. */
  quantity: string;
  unit: string;
  unitPriceMinor: CentsAmount;
};

export type InvoiceLineInput = {
  /** Omitted for a lump sum. When supplied, must explain the unsigned net. */
  measurement?: InvoiceLineMeasurement;
  description: string;
  netAmountMinor: CentsAmount;
  vatRateBps: number;
  vatTreatment: VatTreatment;
};

export type InvoiceLine = InvoiceLineInput & {
  vatAmountMinor: CentsAmount;
  grossAmountMinor: CentsAmount;
};

export type VatBreakdownLine = {
  vatRateBps: number;
  vatTreatment: VatTreatment;
  netAmountMinor: CentsAmount;
  vatAmountMinor: CentsAmount;
  grossAmountMinor: CentsAmount;
};

/**
 * One VAT bucket of a paid advance taken off a final invoice: its share of
 * the advance's own net, VAT and gross in that treatment and rate. Amounts
 * are non-negative; the final invoice subtracts them.
 */
export type AdvanceDeductionAmounts = VatBreakdownLine;

/** A paid advance reference shared by its deducted VAT buckets. */
export type InvoiceAdvanceDeduction = AdvanceDeductionAmounts & {
  advanceNumber: string;
  /** `YYYY-MM-DD` the advance was issued. */
  advanceIssueDate: string;
};

/** Totals after any advance deductions: what the document taxes and asks for now. */
export type InvoiceTotals = {
  netAmountMinor: CentsAmount;
  vatAmountMinor: CentsAmount;
  grossAmountMinor: CentsAmount;
  vatBreakdown: VatBreakdownLine[];
};

export type InvoiceDocumentInput = {
  documentType: InvoiceDocumentType;
  number: string;
  issueDate: string;
  taxableSupplyDate?: string;
  dueDate?: string;
  currency: string;
  seller: InvoiceParty;
  buyer: InvoiceParty;
  lines: InvoiceLineInput[];
  /** One row per VAT bucket of each paid advance on a final invoice. */
  advanceDeductions?: readonly InvoiceAdvanceDeduction[];
  payment?: BankPaymentDetails;
  notes?: string;
};

export type InvoiceDocument = Omit<InvoiceDocumentInput, "lines"> & {
  lines: InvoiceLine[];
  totals: InvoiceTotals;
};

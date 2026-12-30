import { entityContextProjection } from "@/api/db/entity-feature-policies";
import {
  expenses,
  invoices,
  sellerProfiles,
  timeEntries,
} from "@/api/db/schema";
import {
  ADVANCE_DEDUCTION_COLUMNS,
  ADVANCE_DEDUCTION_ORDER,
} from "@/api/lib/billing/invoice-advance-deductions";
import { INVOICE_LINE_COLUMNS } from "@/api/lib/billing/invoice-lines";
import {
  INVOICE_PAYMENT_COLUMNS,
  INVOICE_PAYMENT_ORDER,
} from "@/api/lib/billing/invoice-payments";

const timeEntryContext = entityContextProjection(timeEntries.workItemId);
const expenseContext = entityContextProjection(expenses.matterId);

/** Invoice document content shared by PDFs, e-invoice output, and exports. */
const INVOICE_DOCUMENT_RELATIONS = {
  lines: {
    columns: INVOICE_LINE_COLUMNS,
    with: { workspace: { columns: { id: true, name: true, color: true } } },
    orderBy: { position: "asc", id: "asc" },
  },
  // Bounded: at most ADVANCE_DEDUCTIONS_PER_INVOICE advances, one row per VAT bucket.
  advanceDeductions: {
    columns: ADVANCE_DEDUCTION_COLUMNS,
    orderBy: ADVANCE_DEDUCTION_ORDER,
  },
  timeEntries: {
    columns: {
      id: true,
      workspaceId: true,
      dateWorked: true,
      billedMinutes: true,
      rateAtEntry: true,
      currency: true,
      narrative: true,
      invoiceNarrative: true,
      noCharge: true,
      status: true,
      invoiceAttachment: true,
    },
    orderBy: { dateWorked: "asc", id: "asc" },
    extras: {
      workItemId: (table: typeof timeEntries) =>
        timeEntryContext.id(table.workItemId),
      workItemReference: (table: typeof timeEntries) =>
        timeEntryContext.reference(table.workItemId),
    },
    with: { workItem: { columns: { id: true, name: true } } },
  },
  expenses: {
    columns: {
      id: true,
      workspaceId: true,
      dateIncurred: true,
      amount: true,
      currency: true,
      category: true,
      description: true,
      invoiceDescription: true,
      billable: true,
      markup: true,
    },
    orderBy: { dateIncurred: "asc", id: "asc" },
    extras: {
      matterId: (table: typeof expenses) => expenseContext.id(table.matterId),
      matterReference: (table: typeof expenses) =>
        expenseContext.reference(table.matterId),
    },
    with: { matter: { columns: { id: true, name: true } } },
  },
} as const;

/** The line items and payment history loaded by an invoice detail read. */
export const INVOICE_DETAIL_RELATIONS = {
  ...INVOICE_DOCUMENT_RELATIONS,
  // Bounded by LIMITS.invoicePaymentsPerInvoice, enforced when one is recorded.
  payments: {
    columns: INVOICE_PAYMENT_COLUMNS,
    orderBy: INVOICE_PAYMENT_ORDER,
  },
} as const;

/** Only reads that distinguish settlements from payment evidence need this. */
export const PAYMENT_EVIDENCE_RELATION = {
  ...INVOICE_DETAIL_RELATIONS.payments,
  columns: { ...INVOICE_DETAIL_RELATIONS.payments.columns, origin: true },
} as const;

export const INVOICE_DOCUMENT_COLUMNS = {
  id: true,
  organizationId: true,
  workspaceId: true,
  clientId: true,
  sellerProfileId: true,
  originalInvoiceId: true,
  status: true,
  documentType: true,
  invoiceNumber: true,
  invoiceDate: true,
  dueDate: true,
  paymentInstruction: true,
  taxableSupplyDate: true,
  currency: true,
  language: true,
  reference: true,
  notes: true,
  vatExchangeRate: true,
  vatExchangeRateSource: true,
  vatExchangeRateDate: true,
  vatExchangeRateReference: true,
  vatExchangeRateTaxPoint: true,
  buyerName: true,
  buyerRegistrationId: true,
  buyerTaxId: true,
  buyerVatId: true,
  buyerAddressLine1: true,
  buyerAddressLine2: true,
  buyerCity: true,
  buyerPostalCode: true,
  buyerCountry: true,
  netAmount: true,
  totalAmount: true,
  paidAt: true,
} as const;

export const INVOICE_DOCUMENT_PROJECTION = {
  id: invoices.id,
  organizationId: invoices.organizationId,
  workspaceId: invoices.workspaceId,
  clientId: invoices.clientId,
  sellerProfileId: invoices.sellerProfileId,
  originalInvoiceId: invoices.originalInvoiceId,
  status: invoices.status,
  documentType: invoices.documentType,
  invoiceNumber: invoices.invoiceNumber,
  invoiceDate: invoices.invoiceDate,
  dueDate: invoices.dueDate,
  paymentInstruction: invoices.paymentInstruction,
  taxableSupplyDate: invoices.taxableSupplyDate,
  currency: invoices.currency,
  language: invoices.language,
  reference: invoices.reference,
  notes: invoices.notes,
  vatExchangeRate: invoices.vatExchangeRate,
  vatExchangeRateSource: invoices.vatExchangeRateSource,
  vatExchangeRateDate: invoices.vatExchangeRateDate,
  vatExchangeRateReference: invoices.vatExchangeRateReference,
  vatExchangeRateTaxPoint: invoices.vatExchangeRateTaxPoint,
  buyerName: invoices.buyerName,
  buyerRegistrationId: invoices.buyerRegistrationId,
  buyerTaxId: invoices.buyerTaxId,
  buyerVatId: invoices.buyerVatId,
  buyerAddressLine1: invoices.buyerAddressLine1,
  buyerAddressLine2: invoices.buyerAddressLine2,
  buyerCity: invoices.buyerCity,
  buyerPostalCode: invoices.buyerPostalCode,
  buyerCountry: invoices.buyerCountry,
  netAmount: invoices.netAmount,
  totalAmount: invoices.totalAmount,
  paidAt: invoices.paidAt,
} as const satisfies Record<keyof typeof INVOICE_DOCUMENT_COLUMNS, unknown>;

export const INVOICE_SELLER_COLUMNS = {
  id: true,
  legalName: true,
  registrationId: true,
  taxId: true,
  vatId: true,
  registerEntry: true,
  barRegistration: true,
  vatPayer: true,
  addressLine1: true,
  addressLine2: true,
  city: true,
  postalCode: true,
  country: true,
  iban: true,
  bic: true,
  accountNumber: true,
  defaultCurrency: true,
  footerNotes: true,
  invoiceLayout: true,
  logoS3Key: true,
  logoFormat: true,
} as const;

export const INVOICE_SELLER_PROJECTION = {
  id: sellerProfiles.id,
  legalName: sellerProfiles.legalName,
  registrationId: sellerProfiles.registrationId,
  taxId: sellerProfiles.taxId,
  vatId: sellerProfiles.vatId,
  registerEntry: sellerProfiles.registerEntry,
  barRegistration: sellerProfiles.barRegistration,
  vatPayer: sellerProfiles.vatPayer,
  addressLine1: sellerProfiles.addressLine1,
  addressLine2: sellerProfiles.addressLine2,
  city: sellerProfiles.city,
  postalCode: sellerProfiles.postalCode,
  country: sellerProfiles.country,
  iban: sellerProfiles.iban,
  bic: sellerProfiles.bic,
  accountNumber: sellerProfiles.accountNumber,
  defaultCurrency: sellerProfiles.defaultCurrency,
  footerNotes: sellerProfiles.footerNotes,
  invoiceLayout: sellerProfiles.invoiceLayout,
  logoS3Key: sellerProfiles.logoS3Key,
  logoFormat: sellerProfiles.logoFormat,
} as const satisfies Record<keyof typeof INVOICE_SELLER_COLUMNS, unknown>;

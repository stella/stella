/** Maximum stored task or activity code length. */
export const BILLING_CODE_MAX_LENGTH = 20;

export const INVOICE_NOTES_MAX_LENGTH = 10_000;

export const INVOICED_WORK = {
  timeEntry: "time_entry_invoiced",
  expense: "expense_invoiced",
} as const;
export type InvoicedWorkCode =
  (typeof INVOICED_WORK)[keyof typeof INVOICED_WORK];

/** A timer's description becomes the work narrative when the timer is confirmed. */
export const TIME_ENTRY_NARRATIVE_MAX_LENGTH = 10_000;

/** What a firm's billing code classifies: the task or the activity. */
export const BILLING_CODE_TYPES = ["task", "activity"] as const;

/**
 * Who owns a rate table. A time entry's rate resolves from the matter's table,
 * then the matter client's table, then the firm-wide (organization) table.
 */
export const RATE_TABLE_SCOPES = ["organization", "client", "matter"] as const;
export type RateTableScope = (typeof RATE_TABLE_SCOPES)[number];

/** Who owns a billing code: the whole firm, or one matter. */
export const BILLING_CODE_SCOPES = ["organization", "matter"] as const;
export type BillingCodeScope = (typeof BILLING_CODE_SCOPES)[number];

export const TIME_ENTRY_ACTIVITY_GROUPS = ["client", "internal"] as const;
export type TimeEntryActivityGroup =
  (typeof TIME_ENTRY_ACTIVITY_GROUPS)[number];
export const TIME_ENTRY_ACTIVITY_GROUP = {
  CLIENT: "client",
  INTERNAL: "internal",
} as const satisfies Record<string, TimeEntryActivityGroup>;

type MissingTimeEntryActivityGroup = Exclude<
  TimeEntryActivityGroup,
  (typeof TIME_ENTRY_ACTIVITY_GROUP)[keyof typeof TIME_ENTRY_ACTIVITY_GROUP]
>;
true satisfies MissingTimeEntryActivityGroup extends never ? true : never;

/**
 * Billed minutes for worked minutes under the organization's minimum billing
 * unit: every commenced unit bills in full. The one rounding rule the server
 * stores and the desktop previews.
 */
export const roundToBillingIncrement = (
  minutes: number,
  minimumUnitMinutes: number,
): number => Math.ceil(minutes / minimumUnitMinutes) * minimumUnitMinutes;

/** ISO 4217 code for an entry whose financial value has not been configured. */
export const UNPRICED_TIME_ENTRY_CURRENCY = "XXX";

/**
 * An entry's review lifecycle: a timekeeper's draft is submitted for review,
 * approved (or returned to draft with a reason), then billed or written off.
 */
export const TIME_ENTRY_STATUSES = [
  "draft",
  "submitted",
  "approved",
  "billed",
  "written_off",
] as const;

export type TimeEntryStatus = (typeof TIME_ENTRY_STATUSES)[number];

export const BILLING_STATUS = {
  DRAFT: "draft",
  SUBMITTED: "submitted",
  APPROVED: "approved",
  BILLED: "billed",
  WRITTEN_OFF: "written_off",
} as const satisfies Record<string, TimeEntryStatus>;

type MissingBillingStatus = Exclude<
  TimeEntryStatus,
  (typeof BILLING_STATUS)[keyof typeof BILLING_STATUS]
>;

true satisfies MissingBillingStatus extends never ? true : never;

export const EXPENSE_MARKUP_PERCENT_MAX = 100;

export const EXPENSE_CATEGORIES = [
  "filing_fee",
  "expert_witness",
  "travel",
  "printing",
  "courier",
  "other",
] as const;

/** What one emailed invoice send may carry. */
export const INVOICE_SEND_LIMITS = {
  minRecipients: 1,
  maxRecipients: 10,
  messageMaxChars: 1000,
} as const;

/** Languages in which Stella can render an invoice document. */
export const INVOICE_LANGUAGES = [
  "ar",
  "cs",
  "de",
  "en",
  "es",
  "et",
  "fr",
  "hu",
  "lt",
  "lv",
  "pl",
  "pt-BR",
  "sk",
] as const;
export type InvoiceLanguage = (typeof INVOICE_LANGUAGES)[number];

export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export const TIME_ENTRY_SOURCES = [
  "manual",
  "timer",
  "suggested",
  "activity",
] as const;

export type TimeEntrySource = (typeof TIME_ENTRY_SOURCES)[number];

export const TIME_ENTRY_SOURCE = {
  MANUAL: "manual",
  TIMER: "timer",
  SUGGESTED: "suggested",
  ACTIVITY: "activity",
} as const satisfies Record<string, TimeEntrySource>;

type MissingTimeEntrySource = Exclude<
  TimeEntrySource,
  (typeof TIME_ENTRY_SOURCE)[keyof typeof TIME_ENTRY_SOURCE]
>;

true satisfies MissingTimeEntrySource extends never ? true : never;

/**
 * Whether a new client entry bills when its author has not said otherwise.
 * Every form that opens an empty entry, and the API when a create omits the
 * flag, start from it. It never applies to an existing entry, nor to a
 * suggestion, which carries its own default.
 */
export const TIME_ENTRY_BILLABLE_DEFAULT = true;

/**
 * What the timekeeper did with a suggested entry. A suggestion that was not
 * acted on has no row: it is recomputed from activity on every read.
 */
export const TIME_ENTRY_SUGGESTION_STATUSES = [
  "accepted",
  "dismissed",
] as const;

export type TimeEntrySuggestionStatus =
  (typeof TIME_ENTRY_SUGGESTION_STATUSES)[number];

export const TIME_ENTRY_SUGGESTION_STATUS = {
  ACCEPTED: "accepted",
  DISMISSED: "dismissed",
} as const satisfies Record<string, TimeEntrySuggestionStatus>;

type MissingTimeEntrySuggestionStatus = Exclude<
  TimeEntrySuggestionStatus,
  (typeof TIME_ENTRY_SUGGESTION_STATUS)[keyof typeof TIME_ENTRY_SUGGESTION_STATUS]
>;

true satisfies MissingTimeEntrySuggestionStatus extends never ? true : never;

export const MINUTES_PER_HOUR = 60;
export const TIME_MINIMUM_UNIT_MINUTES = {
  min: 1,
  max: MINUTES_PER_HOUR,
} as const;

export const isValidTimeMinimumUnit = (minutes: number) =>
  Number.isInteger(minutes) &&
  minutes >= TIME_MINIMUM_UNIT_MINUTES.min &&
  MINUTES_PER_HOUR % minutes === 0;

export const VAT_RATE_LIMITS = {
  codeMaxLength: 64,
  nameMaxLength: 128,
  maxBps: 2_147_483_647,
} as const;

export const NUMBER_SERIES_LIMITS = {
  nameMaxLength: 128,
  patternMinLength: 5,
  patternMaxLength: 128,
  paddingMin: 1,
  paddingMax: 6,
} as const;

export const NUMBER_SERIES_DOCUMENT_TYPES = [
  "invoice",
  "advance",
  "credit_note",
] as const;

/**
 * Why an invoice cannot be issued yet, keyed by the refusal `code` issuing
 * answers with. Each names the record that supplies what is missing and its
 * field: `settings` is the organization's billing setup, `seller` the seller
 * profile, `buyer` the client contact the buyer is copied from, `invoice` the
 * invoice itself. The `@stll/invoicing` issue evaluator is the one producer:
 * issuing refuses with its blockers and the prefill reports the same list, so
 * the composer withholds "Issue invoice" for exactly the reasons issuing
 * refuses.
 */
export const INVOICE_ISSUE_BLOCKERS = {
  invoice_seller_profile_missing: { party: "settings", field: "sellerProfile" },
  invoice_number_series_missing: { party: "settings", field: "numberSeries" },
  invoice_seller_name_missing: { party: "seller", field: "name" },
  invoice_seller_address_missing: { party: "seller", field: "address" },
  invoice_seller_registration_id_missing: {
    party: "seller",
    field: "registrationId",
  },
  invoice_seller_tax_id_missing: { party: "seller", field: "taxId" },
  invoice_seller_vat_id_missing: { party: "seller", field: "vatId" },
  invoice_seller_register_entry_missing: {
    party: "seller",
    field: "registerEntry",
  },
  invoice_buyer_name_missing: { party: "buyer", field: "name" },
  invoice_buyer_address_missing: { party: "buyer", field: "address" },
  invoice_buyer_vat_id_missing: { party: "buyer", field: "vatId" },
  invoice_taxable_supply_date_missing: {
    party: "invoice",
    field: "taxableSupplyDate",
  },
  invoice_original_missing: { party: "invoice", field: "originalInvoice" },
  invoice_exemption_reason_missing: {
    party: "invoice",
    field: "exemptionReason",
  },
} as const satisfies Record<
  string,
  { party: "settings" | "seller" | "buyer" | "invoice"; field: string }
>;

export type InvoiceIssueBlockerCode = keyof typeof INVOICE_ISSUE_BLOCKERS;

/**
 * The provisions that require an invoice particular. The citation each names
 * lives beside the country profiles in `@stll/invoicing`.
 */
export const INVOICE_ISSUE_RULES = [
  "cz_vat_act_s29",
  "cz_vat_act_s45",
  "cz_civil_code_s435",
  "cz_accounting_act_s11",
  "sk_vat_act_s71",
  "sk_vat_act_s74",
  "sk_commercial_code_s3a",
  "pl_vat_act_art106e",
  "pl_vat_act_art106j",
  "eu_vat_directive_art219",
  "eu_vat_directive_art226",
] as const;

export type InvoiceIssueRule = (typeof INVOICE_ISSUE_RULES)[number];

type InvoiceIssueBlockerOf<TCode extends InvoiceIssueBlockerCode> =
  TCode extends InvoiceIssueBlockerCode
    ? (typeof INVOICE_ISSUE_BLOCKERS)[TCode] extends {
        party: "settings";
        field: infer TField;
      }
      ? { code: TCode; party: "settings"; field: TField }
      : (typeof INVOICE_ISSUE_BLOCKERS)[TCode] extends {
            party: infer TParty;
            field: infer TField;
          }
        ? {
            code: TCode;
            party: TParty;
            field: TField;
            /** The provision that requires the particular. */
            rule: InvoiceIssueRule;
          }
        : never
    : never;

/** One reason issuing would be refused, discriminated by `code`. */
export type InvoiceIssueBlocker =
  InvoiceIssueBlockerOf<InvoiceIssueBlockerCode>;

/** A particular the law requires on the document that it does not carry. */
export type InvoiceParticularBlocker = Exclude<
  InvoiceIssueBlocker,
  { party: "settings" }
>;

export type InvoiceParticularCode = InvoiceParticularBlocker["code"];

export const INVOICE_STATUSES = [
  "draft",
  "finalized",
  "sent",
  "paid",
  "void",
] as const;

export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const INVOICE_STATUS = {
  DRAFT: "draft",
  FINALIZED: "finalized",
  SENT: "sent",
  PAID: "paid",
  VOID: "void",
} as const satisfies Record<string, InvoiceStatus>;

type MissingInvoiceStatus = Exclude<
  InvoiceStatus,
  (typeof INVOICE_STATUS)[keyof typeof INVOICE_STATUS]
>;

true satisfies MissingInvoiceStatus extends never ? true : never;

/**
 * Where an invoice line's amount comes from. A `credited_line` sits on a credit
 * note and mirrors one line of its original in full; issuing the credit note
 * makes the work that line billed billable again.
 */
export const INVOICE_LINE_SOURCES = [
  "manual",
  "time_entry",
  "expense",
  "credited_line",
] as const;

export type InvoiceLineSource = (typeof INVOICE_LINE_SOURCES)[number];

export const INVOICE_LINE_SOURCE = {
  MANUAL: "manual",
  TIME_ENTRY: "time_entry",
  EXPENSE: "expense",
  CREDITED_LINE: "credited_line",
} as const satisfies Record<string, InvoiceLineSource>;

/** The unit of a line that bills time: the symbol for the hour, the same in
 *  every language. */
export const INVOICE_HOUR_UNIT = "h";

type MissingInvoiceLineSource = Exclude<
  InvoiceLineSource,
  (typeof INVOICE_LINE_SOURCE)[keyof typeof INVOICE_LINE_SOURCE]
>;

true satisfies MissingInvoiceLineSource extends never ? true : never;

/**
 * How a credit note credits one line of its original: `full` mirrors the
 * line and makes its work billable again once issued; `amount` corrects part
 * of it and leaves the work billed.
 */
export const INVOICE_LINE_CREDIT_TYPES = ["full", "amount"] as const;

export type InvoiceLineCreditType = (typeof INVOICE_LINE_CREDIT_TYPES)[number];

/**
 * Why an invoice can be neither deleted nor corrected right now. Each one
 * comes with the step that clears it, where one exists.
 */
export const INVOICE_REMOVAL_BLOCKERS = [
  "active_payments",
  "draft_credit_note",
  "issued_credit_note",
  // The replacement was voided, and the invoice may be credited in full.
  "voided_replacement",
  // The replacement was voided, and credit notes that can be voided credit
  // the invoice without making its work billable again.
  "credit_note_keeps_work",
  // A credit note that cannot be voided credits recorded work by its whole
  // amount: the client owes nothing for it, and it stays billed here for good.
  "credited_work_kept",
  "live_replacement",
  "advance_deducted",
  "credit_note_document",
  "deducts_advances",
  "client_invoice",
  "voided_tax_document",
  "negative_lines",
  "nothing_to_correct",
  "foreign_currency_credit_note",
] as const;

export type InvoiceRemovalBlocker = (typeof INVOICE_REMOVAL_BLOCKERS)[number];

/**
 * What deleting an issued invoice does to its number:
 * - `next_reuses`: the next invoice gets it.
 * - `later_reuses`: it is free again, and the series may give it later: a free
 *   number comes before it, another seller of a shared series steps over it, or
 *   its period is not the current one.
 * - `still_used`: another invoice of the seller has it too, so the series
 *   steps over it.
 * - `gap`: a later number was already issued, so the series does not go back.
 * - `manual`: it was typed by hand and no series holds it.
 */
export const INVOICE_NUMBER_RELEASES = [
  "next_reuses",
  "later_reuses",
  "still_used",
  "gap",
  "manual",
] as const;

export type InvoiceNumberRelease = (typeof INVOICE_NUMBER_RELEASES)[number];

/**
 * What a user may do to take an invoice back, decided in one place for the
 * API, the web app, MCP and the CLI:
 * - `deletable-draft`: never issued; delete it outright.
 * - `deletable-unsent`: issued with no delivery recorded in stella; delete
 *   it with a reason.
 * - `deletable-sent-non-vat`: delivered, and issued as the document of a
 *   seller that is not a VAT payer; delete it with a reason, knowing the
 *   client already has it.
 * - `correct-only`: a delivered tax document of a VAT payer; only a credit
 *   note and a new invoice can change it.
 * - `blocked`: neither, until `nextStep` is done.
 */
export type InvoiceRemoval =
  | { type: "deletable-draft" }
  | {
      type: "deletable-unsent" | "deletable-sent-non-vat";
      invoiceNumber: string | null;
      numberRelease: InvoiceNumberRelease;
    }
  | { type: "correct-only" }
  | { type: "blocked"; reason: InvoiceRemovalBlocker; nextStep: string };

export type InvoiceRemovalType = InvoiceRemoval["type"];

/** The deletions that need a reason and the caller's confirmation of which one it is. */
export type ConfirmedInvoiceRemovalType = Extract<
  InvoiceRemovalType,
  "deletable-unsent" | "deletable-sent-non-vat"
>;

export const CONFIRMED_INVOICE_REMOVAL_TYPES = [
  "deletable-unsent",
  "deletable-sent-non-vat",
] as const satisfies readonly ConfirmedInvoiceRemovalType[];

true satisfies [ConfirmedInvoiceRemovalType] extends [
  (typeof CONFIRMED_INVOICE_REMOVAL_TYPES)[number],
]
  ? true
  : never;

/**
 * What deleting or voiding an invoice does to the time entries and expenses
 * it stands for. An invoice that replaces a corrected one leaves its work
 * billed on that original, named here with the credit note that decides:
 * - `freed`: the work returns to unbilled.
 * - `freed_when_credited`: it stays billed on the original until the draft
 *   credit note is issued, then returns to unbilled.
 * - `freed_when_reissued`: the original's credit note was issued and reverted
 *   to draft. Issued again before this invoice goes, it returns what it
 *   credits in full to unbilled; issued and then voided, it leaves the work
 *   billed on the original.
 * - `partly_freed`: what is credited in full returns to unbilled, now or once
 *   the draft credit note is issued; the rest stays billed on the original.
 * - `stays_billed`: no credit note credits any of it in full, so it all stays
 *   billed on the original.
 */
export type InvoiceWorkOnRemoval =
  | { type: "freed" }
  | {
      type: "freed_when_credited";
      invoiceId: string;
      invoiceNumber: string | null;
      creditNoteId: string;
    }
  | {
      type: "freed_when_reissued" | "partly_freed" | "stays_billed";
      invoiceId: string;
      invoiceNumber: string | null;
    };

/**
 * What a draft replacement waits for before it can be issued: its original is
 * credited in full, or voided, first.
 * - `ready`: nothing.
 * - `issue_credit_note`: this draft credit note is issued first.
 * - `credit_the_rest`: the drafts would not credit the original in full, so
 *   another credit note is needed for what is left of it.
 * - `correct_the_vat`: the credit notes state other VAT than the original, so
 *   one of them is voided and issued again.
 * - `vat_is_final`: those that can no longer be voided state other VAT by
 *   themselves, so this draft is deleted and the work billed on a new invoice.
 */
export type InvoiceReplacementIssue =
  | { type: "ready" }
  | { type: "issue_credit_note"; creditNoteId: string }
  | { type: "credit_the_rest"; invoiceId: string }
  | { type: "correct_the_vat" | "vat_is_final"; invoiceId: string };

/**
 * The invoice that replaces the one a credit note credits, voided ones aside.
 * - `waiting`: never issued; the original is not credited in full yet.
 * - `waiting_for_vat`: never issued; the credit notes state other VAT than the
 *   original, so one of them is voided and issued again.
 * - `vat_is_final`: never issued; credit notes that can no longer be voided
 *   state other VAT, so it is deleted and the work billed on a new invoice.
 * - `ready`: never issued; it is issued next.
 * - `issued`: issued, perhaps back in draft since, and it holds the credit
 *   note where it is until it is voided.
 */
export type CreditNoteReplacement = {
  type: "waiting" | "waiting_for_vat" | "vat_is_final" | "ready" | "issued";
  invoiceId: string;
  invoiceNumber: string | null;
};

/** The longest reason a deletion of an issued invoice records. */
export const INVOICE_REMOVAL_REASON_MAX_CHARS = 1000;

/** Optional instructions to the client. Never evidence of money received. */
export const INVOICE_PAYMENT_INSTRUCTIONS = ["cash", "card"] as const;
export type InvoicePaymentInstruction =
  (typeof INVOICE_PAYMENT_INSTRUCTIONS)[number];

/** How a client settled (part of) an invoice. */
export const INVOICE_PAYMENT_METHODS = [
  "bank_transfer",
  "card",
  "cash",
  "other",
] as const;

export type InvoicePaymentMethod = (typeof INVOICE_PAYMENT_METHODS)[number];

/** Persisted payment text bounds shared by HTTP schemas and the payment form. */
export const INVOICE_PAYMENT_INPUT_LIMITS = {
  referenceMaxChars: 140,
  noteMaxChars: 1000,
} as const;

/** Payment terms the invoice composer offers as one-click choices. */
export const INVOICE_DUE_DAY_PRESETS = [7, 14, 30] as const;

/** Payment term used when neither the client nor the caller sets one. */
export const DEFAULT_INVOICE_DUE_DAYS = 14;

/** Persisted invoice-line input bounds shared by HTTP schemas and bill editors. */
export const INVOICE_LINE_INPUT_LIMITS = {
  descriptionMinChars: 1,
  descriptionMaxChars: 10_000,
  exemptionReasonMaxChars: 500,
  quantityPrecision: 18,
  quantityScale: 4,
  unitMaxChars: 32,
  unitPriceMinMinor: 0,
} as const;

export const INVOICE_LINE_QUANTITY_PATTERN = `^(0|[1-9][0-9]{0,${INVOICE_LINE_INPUT_LIMITS.quantityPrecision - INVOICE_LINE_INPUT_LIMITS.quantityScale - 1}})(\\.[0-9]{1,${INVOICE_LINE_INPUT_LIMITS.quantityScale}})?$`;

/** Basis points represented by one percentage point of a billing cap. */
export const BPS_PER_PERCENTAGE_POINT = 100;

/** Largest minute cap representable by the persisted PostgreSQL integer column. */
export const BILLING_CAP_MINUTES_MAX = 2_147_483_647;

/** A write against an empty arrangement must still check that no one created it first. */
export const EMPTY_ARRANGEMENT_REVISION = 0;

/** Supported routing schemes for operating settlement accounts. */
export const SETTLEMENT_ACCOUNT_SCHEMES = [
  "iban",
  "uk_domestic",
  "us_domestic",
] as const;
export type SettlementAccountScheme =
  (typeof SETTLEMENT_ACCOUNT_SCHEMES)[number];

/** Account types for US domestic bank routing. */
export const US_BANK_ACCOUNT_TYPES = ["checking", "savings"] as const;
export type UsBankAccountType = (typeof US_BANK_ACCOUNT_TYPES)[number];

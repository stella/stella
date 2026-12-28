import { panic, Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { calculateDocumentTotals, standardVatRateOn } from "@stll/invoicing";
import type {
  InvoiceTotals,
  VatRatePeriod,
  VatTreatment,
} from "@stll/invoicing";
import { applyMarkupCents, cents, timeEntryAmount } from "@stll/money";
import type { CentsAmount } from "@stll/money";
import { parsePlainDate } from "@stll/time";

/** A time entry the composer can bill, as `invoices.prefill` returns it. */
export type ComposerEntry = {
  id: string;
  dateWorked: string;
  billedMinutes: number;
  rateAtEntry: number;
  noCharge: boolean;
  currency: string;
};

/** An expense the composer can bill, as `invoices.prefill` returns it. */
export type ComposerExpense = {
  id: string;
  dateIncurred: string;
  amount: number;
  markup: number;
  currency: string;
};

/** How one entry is billed. */
export type EntryChoice = {
  included: boolean;
  billedMinutes: number;
  noCharge: boolean;
};

/**
 * What was decided per entry, and only that: anything not decided follows the
 * entry as recorded, also when it is changed elsewhere meanwhile. An entry
 * without a decision is listed but not included.
 */
export type EntryChoices = ReadonlyMap<string, Partial<EntryChoice>>;

type ComposerVat = {
  vatTreatment: VatTreatment;
  vatRateBps: number;
};

/**
 * The decisions a composer opens with: every entry offered then is included.
 * Work a later refresh adds has none, so it waits for the person's tick.
 */
export const openingEntryChoices = (
  entries: readonly ComposerEntry[],
): EntryChoices =>
  new Map(entries.map((entry) => [entry.id, { included: true }]));

export const entryChoice = (
  choices: EntryChoices,
  entry: ComposerEntry,
): EntryChoice => ({
  included: false,
  billedMinutes: entry.billedMinutes,
  noCharge: entry.noCharge,
  ...choices.get(entry.id),
});

/** `choices` with one decision added for each of the entries. */
export const withEntryChoice = (
  choices: EntryChoices,
  entries: readonly ComposerEntry[],
  change: Partial<EntryChoice>,
): EntryChoices => {
  const next = new Map(choices);
  for (const { id } of entries) {
    next.set(id, { ...next.get(id), ...change });
  }
  return next;
};

/**
 * The currency an invoice being prepared is in: the one it was opened in for
 * as long as work in it is offered, so other work growing larger never
 * switches the invoice.
 */
export const heldCurrency = <TPreferred extends string | null | undefined>({
  held,
  offered,
  preferred,
}: {
  held: string | null;
  offered: readonly string[];
  preferred: TPreferred;
}): string | TPreferred =>
  held !== null && offered.includes(held) ? held : preferred;

/** The amount an entry bills with the person's choices applied. */
export const entryAmount = (
  entry: ComposerEntry,
  choice: Pick<EntryChoice, "billedMinutes" | "noCharge">,
): CentsAmount =>
  timeEntryAmount({
    billedMinutes: choice.billedMinutes,
    rateAtEntry: cents(entry.rateAtEntry),
    noCharge: choice.noCharge,
  });

export const expenseAmount = (expense: ComposerExpense): CentsAmount =>
  applyMarkupCents({
    amountCents: cents(expense.amount),
    markupPercent: expense.markup,
  });

type ComposeOptions = {
  entries: readonly ComposerEntry[];
  choices: EntryChoices;
  expenses: readonly ComposerExpense[];
  includedExpenseIds: ReadonlySet<string>;
  vat: ComposerVat;
  /** A flat-fee matter bills its agreed fee as the only line. */
  flatFeeAmount?: number | null;
};

/**
 * The totals the draft will have, from the same calculation the API runs on
 * its lines (`calculateDocumentTotals`, one line per entry and expense), so the
 * composer and the issued invoice agree to the minor unit.
 */
export const composeTotals = ({
  entries,
  choices,
  expenses,
  includedExpenseIds,
  vat,
  flatFeeAmount = null,
}: ComposeOptions): InvoiceTotals | null => {
  const amounts = flatFeeAmount === null ? null : [cents(flatFeeAmount)];
  const lines = (
    amounts ?? [
      ...entries
        .map((entry) => ({ entry, choice: entryChoice(choices, entry) }))
        .filter(({ choice }) => choice.included)
        .map(({ entry, choice }) => entryAmount(entry, choice)),
      ...expenses
        .filter((expense) => includedExpenseIds.has(expense.id))
        .map(expenseAmount),
    ]
  ).map((netAmountMinor) => ({
    description: "-",
    netAmountMinor,
    ...vat,
  }));
  // A new invoice deducts no advances yet; those are added on its draft.
  const calculated = calculateDocumentTotals({
    documentType: "invoice",
    lines,
    advanceDeductions: [],
  });
  return calculated.isOk() ? calculated.value.totals : null;
};

/**
 * Whether the invoice has anything to bill: a flat-fee matter always bills
 * its agreed fee, with or without entries; otherwise at least one included
 * entry or expense.
 */
/**
 * The selected expenses that are still offered. A refresh drops an expense
 * billed elsewhere meanwhile, so its stale selection is never submitted.
 */
export const includedExpenseIdsOf = (
  expenses: readonly ComposerExpense[],
  includedExpenseIds: ReadonlySet<string>,
): string[] =>
  expenses
    .filter((expense) => includedExpenseIds.has(expense.id))
    .map((expense) => expense.id);

/**
 * The currencies the billable items are recorded in, the one with the largest
 * unbilled amount first. An invoice has one currency, so these are the
 * invoices the items can go on. Equal amounts keep the order the matters list
 * their items in, so the first matter's currency wins a tie.
 */
export const billableCurrencies = (
  prefills: readonly {
    timeEntries: readonly ComposerEntry[];
    expenses: readonly ComposerExpense[];
  }[],
): string[] => {
  const amounts = new Map<string, number>();
  const add = (currency: string, amount: number) =>
    amounts.set(currency, (amounts.get(currency) ?? 0) + amount);
  for (const { timeEntries, expenses } of prefills) {
    for (const entry of timeEntries) {
      add(entry.currency, entryAmount(entry, entry));
    }
    for (const expense of expenses) {
      add(expense.currency, expenseAmount(expense));
    }
  }
  return [...amounts]
    .toSorted(([, left], [, right]) => right - left)
    .map(([currency]) => currency);
};

export const hasBillableItems = ({
  flatFeeAmount,
  includedEntryCount,
  includedExpenseCount,
}: {
  flatFeeAmount: number | null;
  includedEntryCount: number;
  includedExpenseCount: number;
}) =>
  flatFeeAmount !== null || includedEntryCount > 0 || includedExpenseCount > 0;

/** Billed minutes of the included entries. */
export const includedMinutes = (
  entries: readonly ComposerEntry[],
  choices: EntryChoices,
) => {
  let total = 0;
  for (const entry of entries) {
    const choice = entryChoice(choices, entry);
    if (choice.included) {
      total += choice.billedMinutes;
    }
  }
  return total;
};

/** The last day any included work happened: the taxable supply date. */
export const lastIncludedWorkDate = ({
  entries,
  choices,
  expenses,
  includedExpenseIds,
}: Omit<ComposeOptions, "vat" | "flatFeeAmount">): string | null => {
  let latest: string | null = null;
  const dates = [
    ...entries
      .filter((entry) => entryChoice(choices, entry).included)
      .map((entry) => entry.dateWorked),
    ...expenses
      .filter((expense) => includedExpenseIds.has(expense.id))
      .map((expense) => expense.dateIncurred),
  ];
  for (const date of dates) {
    if (latest === null || date > latest) {
      latest = date;
    }
  }
  return latest;
};

/** The adjustments to send: only entries whose billing the person changed. */
export const entryAdjustments = (
  entries: readonly ComposerEntry[],
  choices: EntryChoices,
) =>
  entries.flatMap((entry) => {
    const choice = entryChoice(choices, entry);
    if (
      !choice.included ||
      (choice.billedMinutes === entry.billedMinutes &&
        choice.noCharge === entry.noCharge)
    ) {
      return [];
    }
    return [
      {
        timeEntryId: entry.id,
        billedMinutes: choice.billedMinutes,
        noCharge: choice.noCharge,
      },
    ];
  });

const HOURS_PATTERN = /^(?<whole>\d{1,4})(?:[.,](?<fraction>\d{1,4}))?$/u;

/**
 * Minutes for hours a person typed ("1.5", "1,25", "2"), rounded to the
 * minute, or null when the text is not a number of hours.
 */
/**
 * Billed hours as editable text that `parseHoursInput` reads back unchanged:
 * the locale's decimal separator, but Latin digits and no grouping, so
 * "1,000" hours never re-parses as one hour and Arabic-Indic digits never
 * revert an edit.
 */
export const editableHoursText = (minutes: number, locale: string) =>
  new Intl.NumberFormat(locale, {
    maximumFractionDigits: 2,
    numberingSystem: "latn",
    useGrouping: false,
  }).format(minutes / 60);

export const parseHoursInput = (text: string): number | null => {
  const match = HOURS_PATTERN.exec(text.trim());
  const whole = match?.groups?.["whole"];
  if (whole === undefined) {
    return null;
  }
  const fraction = match?.groups?.["fraction"] ?? "";
  const wholeHours = parseIntegerToken(whole, { sign: "unsigned" }).unwrap(
    "Hours grammar admits at most four decimal digits",
  );
  const fractionalHours = parseIntegerToken(fraction.padEnd(4, "0"), {
    sign: "unsigned",
  }).unwrap("Hours grammar admits at most four fractional decimal digits");
  const hundredThousandths = wholeHours * 10_000 + fractionalHours;
  return Math.round((hundredThousandths * 60) / 10_000);
};

/** The issue date plus a payment term, as an ISO date. */
/**
 * What a client invoice states from the composed body: everything a matter
 * invoice states except its sources, which the client invoice groups per
 * matter. Removing only those keeps every other detail (language, dates,
 * seller) on both paths.
 */
export const clientInvoiceDetails = <
  TBody extends {
    timeEntryIds?: unknown;
    expenseIds?: unknown;
    entryAdjustments?: unknown;
    documentType?: unknown;
    originalInvoiceId?: unknown;
    creditLines?: unknown;
    invoiceNumber?: unknown;
  },
>({
  timeEntryIds: _timeEntryIds,
  expenseIds: _expenseIds,
  entryAdjustments: _entryAdjustments,
  documentType: _documentType,
  originalInvoiceId: _originalInvoiceId,
  creditLines: _creditLines,
  invoiceNumber: _invoiceNumber,
  ...details
}: TBody) => details;

export const dueDateFor = (invoiceDate: string, days: number) =>
  parsePlainDate(invoiceDate)?.add({ days }).toString() ?? null;

export type ComposerVatDecision<TReason extends string> = {
  vatTreatment: VatTreatment;
  vatRateBps: number;
  reason: TReason;
};

/**
 * The prefill's VAT decision re-resolved for the supply date of the current
 * selection: billing fewer items can move that date into another rate period.
 * Only a domestic rate depends on the date, and the rule matches the server's.
 */
export const vatOnSupplyDate = <TReason extends string>(
  vat: ComposerVatDecision<TReason>,
  periods: readonly VatRatePeriod[],
  supplyDate: string,
): ComposerVatDecision<TReason | "no_vat_rate" | "domestic_rate"> => {
  if (
    vat.vatTreatment !== "domestic_vat" ||
    vat.reason === "no_seller_profile"
  ) {
    return vat;
  }
  const rateBps = standardVatRateOn(periods, supplyDate);
  if (rateBps === null) {
    return {
      vatTreatment: "domestic_vat",
      vatRateBps: 0,
      reason: "no_vat_rate",
    };
  }
  return {
    vatTreatment: "domestic_vat",
    vatRateBps: rateBps,
    reason: vat.reason === "no_vat_rate" ? "domestic_rate" : vat.reason,
  };
};

/**
 * What the composer ended with, once the draft exists. `invoice` is the
 * invoice read back, null when only that read failed.
 */
export type ComposedInvoiceOutcome<TCreated, TInvoice> =
  | { type: "draft"; created: TCreated; invoice: TInvoice | null }
  | { type: "issued"; created: TCreated; invoice: TInvoice | null }
  /** The API refused to issue it and named why. */
  | { type: "refused"; created: TCreated; error: unknown }
  /** Read back after an unclear reply, it is still a draft. */
  | { type: "not_issued"; created: TCreated; error: unknown }
  /** Nobody could say whether it was issued. */
  | { type: "unconfirmed"; created: TCreated };

type FinalizeOutcome<TInvoice> =
  | { type: "applied"; invoice: TInvoice }
  /** Issued, but not read back yet. */
  | { type: "applied_unread" }
  | { type: "not_applied"; error: unknown }
  | { type: "unconfirmed" };

/**
 * Creates the draft, then issues it when asked and reads it back. Once the
 * draft exists the composer is done with it: a failed issue or read is an
 * outcome instead of a failure, so the person opens the saved invoice rather
 * than submitting the composer again, which would create a second invoice or
 * leave later edits unsaved.
 */
export const submitComposedInvoice = async <
  TCreated extends { id: string },
  TInvoice,
>({
  issue,
  create,
  finalize,
  read,
}: {
  issue: boolean;
  create: () => Promise<TCreated>;
  finalize: (id: string) => Promise<FinalizeOutcome<TInvoice>>;
  read: (id: string) => Promise<TInvoice>;
}): Promise<ComposedInvoiceOutcome<TCreated, TInvoice>> => {
  const created = await create();
  const readBack = async () => {
    const result = await Result.tryPromise({
      try: async () => await read(created.id),
      catch: (cause) => cause,
    });
    return Result.isError(result) ? null : result.value;
  };
  if (!issue) {
    return { type: "draft", created, invoice: await readBack() };
  }
  const finalized = await Result.tryPromise({
    try: async () => await finalize(created.id),
    catch: (cause) => cause,
  });
  if (Result.isError(finalized)) {
    return { type: "refused", created, error: finalized.error };
  }
  const outcome = finalized.value;
  switch (outcome.type) {
    case "applied":
      return { type: "issued", created, invoice: outcome.invoice };
    case "applied_unread":
      return { type: "issued", created, invoice: await readBack() };
    case "not_applied":
      return { type: "not_issued", created, error: outcome.error };
    case "unconfirmed":
      return { type: "unconfirmed", created };
    default:
      outcome satisfies never;
      return panic("Unknown invoice issue outcome");
  }
};

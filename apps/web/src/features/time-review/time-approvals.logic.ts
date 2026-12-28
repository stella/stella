import { UNPRICED_TIME_ENTRY_CURRENCY } from "@stll/api-contract";
import { roundToBillingIncrement } from "@stll/api-contract/billing";
import { compareByLocale } from "@stll/collation";
import { type CentsAmount, timeEntryAmount } from "@stll/money";

import type { TimeEntryReviewTarget } from "@/lib/workspaces/mutations/time-entries";

/** What a reviewer sees of one entry, whichever list it came from. */
export type TimeReviewRowData = TimeEntryReviewTarget & {
  timekeeperName: string | null;
  matterName: string | null;
  dateWorked: string;
  durationMinutes: number;
  billedMinutes: number;
  rateAtEntry: CentsAmount | null;
  currency: string;
  billable: boolean;
  noCharge: boolean;
  narrative: string;
  returnComment: string | null;
};

export type ReviewRowWithPerson = TimeReviewRowData & {
  timekeeperId: string | null;
};

export type PersonReview = {
  timekeeperId: string | null;
  timekeeperName: string | null;
  billedMinutes: number;
  /** Amounts by currency; unpriced time counts in minutes only. */
  amounts: { currency: string; amount: number }[];
  days: { date: string; rows: ReviewRowWithPerson[] }[];
};

type LoggedAndBilled = Pick<
  TimeReviewRowData,
  "billedMinutes" | "durationMinutes"
>;

/**
 * What a row would bill: nothing to price for unpriced or non-billable time,
 * which never reaches an invoice, and zero for no-charge time.
 */
export const reviewAmount = (row: TimeReviewRowData): CentsAmount | null =>
  row.rateAtEntry === null ||
  row.currency === UNPRICED_TIME_ENTRY_CURRENCY ||
  !row.billable
    ? null
    : timeEntryAmount({ ...row, rateAtEntry: row.rateAtEntry });

/**
 * Why a row bills other minutes than were logged: the organization's billing
 * unit rounded them up, or someone changed them. Null while the two agree.
 */
export const loggedTimeReason = (
  { billedMinutes, durationMinutes }: LoggedAndBilled,
  /** Null while the unit is not known. */
  billingUnitMinutes: number | null,
): "rounded_up" | "changed" | null => {
  if (billedMinutes === durationMinutes) {
    return null;
  }
  return billingUnitMinutes !== null &&
    roundToBillingIncrement(durationMinutes, billingUnitMinutes) ===
      billedMinutes
    ? "rounded_up"
    : "changed";
};

const totalsOf = (rows: readonly ReviewRowWithPerson[]) => {
  let billedMinutes = 0;
  const amounts = new Map<string, number>();
  for (const row of rows) {
    billedMinutes += row.billedMinutes;
    const amount = reviewAmount(row);
    if (amount !== null) {
      amounts.set(row.currency, (amounts.get(row.currency) ?? 0) + amount);
    }
  }
  return {
    billedMinutes,
    amounts: [...amounts].map(([currency, amount]) => ({ currency, amount })),
  };
};

/**
 * Rows grouped the way an approver reads them: by person (in name order),
 * then by work date, with each person's billed time and amounts.
 */
export const groupForReview = (
  rows: readonly ReviewRowWithPerson[],
  locale: string,
): PersonReview[] => {
  const compareNames = compareByLocale(locale);
  return [...Map.groupBy(rows, (row) => row.timekeeperId ?? "")]
    .map(([, personRows]) => {
      const first = personRows[0];
      return {
        timekeeperId: first === undefined ? null : first.timekeeperId,
        timekeeperName: first === undefined ? null : first.timekeeperName,
        ...totalsOf(personRows),
        days: [...Map.groupBy(personRows, (row) => row.dateWorked)]
          .map(([date, dayRows]) => ({ date, rows: dayRows }))
          .toSorted((a, b) => (a.date < b.date ? -1 : 1)),
      };
    })
    .toSorted((a, b) =>
      compareNames(a.timekeeperName ?? "", b.timekeeperName ?? ""),
    );
};

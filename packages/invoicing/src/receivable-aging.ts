import { cents, MoneyTotals } from "@stll/money";
import { parsePlainDate } from "@stll/time";

import {
  invoiceReceivableTotals,
  type OpenReceivable,
} from "./invoice-payment-amounts";

const periods = [
  { key: "through30", through: 30 },
  { key: "through60", through: 60 },
  { key: "through90", through: 90 },
  { key: "over90", through: Number.POSITIVE_INFINITY },
] as const;

/**
 * Group open amounts by whole calendar days past due on the billing day.
 * Keep the original invoice order within each period. A missing due date
 * still contributes to the balance, but has no age.
 */
export const invoiceReceivableAging = <T extends OpenReceivable>(
  balances: readonly T[],
  today: string,
) => {
  const asOf = parsePlainDate(today);
  if (!asOf || asOf.year < 1 || asOf.toString() !== today) {
    return null;
  }
  // An age band is a subset of a checked sum of positive balances.
  const totals = invoiceReceivableTotals(balances, today);
  if (!totals) {
    return null;
  }
  type Group = { items: T[]; amounts: MoneyTotals };
  const group = (): Group => ({ items: [], amounts: new MoneyTotals() });
  const dueToday = group();
  const dueLater = group();
  const withoutDueDate = group();
  const periodsWithTotals = periods.map((period) => ({
    ...period,
    ...group(),
  }));
  const groupFor = (dueDate: string | null) => {
    if (dueDate === null) {
      return withoutDueDate;
    }
    const due = parsePlainDate(dueDate);
    if (!due || due.year < 1 || due.toString() !== dueDate) {
      return null;
    }
    const days = due.until(asOf, { largestUnit: "day" }).days;
    if (days < 0) {
      return dueLater;
    }
    return days === 0
      ? dueToday
      : periodsWithTotals.find(({ through }) => days <= through);
  };
  for (const balance of balances) {
    const period = groupFor(balance.dueDate);
    if (!period) {
      return null;
    }
    period.items.push(balance);
    period.amounts.add(balance.currency, cents(balance.outstandingAmount));
  }
  const summary = ({ items, amounts }: Group) => ({
    items,
    amounts: amounts.entries(),
  });
  const bands = periodsWithTotals
    .filter(({ items }) => items.length > 0)
    .map((period) => ({ key: period.key, ...summary(period) }));
  return {
    ...totals,
    dueToday: summary(dueToday),
    dueLater: summary(dueLater),
    withoutDueDate: summary(withoutDueDate),
    bands,
  };
};

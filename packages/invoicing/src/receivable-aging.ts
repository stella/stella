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
  const dueToday: { items: T[]; amounts: MoneyTotals } = {
    items: [],
    amounts: new MoneyTotals(),
  };
  const periodsWithTotals = periods.map(({ key, through }) => {
    const items: T[] = [];
    return { key, through, items, amounts: new MoneyTotals() };
  });
  for (const balance of balances) {
    if (balance.dueDate === null) {
      continue;
    }
    const due = parsePlainDate(balance.dueDate);
    if (!due || due.year < 1 || due.toString() !== balance.dueDate) {
      return null;
    }
    const days = due.until(asOf, { largestUnit: "day" }).days;
    if (days < 0) {
      continue;
    }
    const period =
      days === 0
        ? dueToday
        : periodsWithTotals.find(({ through }) => days <= through);
    if (!period) {
      return null;
    }
    period.items.push(balance);
    period.amounts.add(balance.currency, cents(balance.outstandingAmount));
  }
  const bands = periodsWithTotals
    .filter(({ items }) => items.length > 0)
    .map(({ key, items, amounts }) => ({
      key,
      items,
      amounts: amounts.entries(),
    }));
  return {
    ...totals,
    dueToday: { items: dueToday.items, amounts: dueToday.amounts.entries() },
    bands,
  };
};

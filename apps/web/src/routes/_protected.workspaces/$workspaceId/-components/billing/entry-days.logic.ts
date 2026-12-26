type EntryDay<TEntry> = {
  /** YYYY-MM-DD. */
  date: string;
  entries: TEntry[];
};

/**
 * The entries by day, the latest day first and the latest entry first in it.
 * The API lists both the other way round.
 */
export const entriesByDay = <TEntry>(
  entries: readonly TEntry[],
  dateOf: (entry: TEntry) => string,
): EntryDay<TEntry>[] => {
  const days = new Map<string, TEntry[]>();
  for (const entry of entries.toReversed()) {
    const date = dateOf(entry);
    const day = days.get(date);
    if (day === undefined) {
      days.set(date, [entry]);
    } else {
      day.push(entry);
    }
  }
  return Array.from(days, ([date, dayEntries]) => ({
    date,
    entries: dayEntries,
  })).toSorted((a, b) => (a.date < b.date ? 1 : -1));
};

type Amount = { amount: number; currency: string };

/** One total per currency, always in the same order. */
export const totalsByCurrency = (amounts: readonly Amount[]): Amount[] => {
  const totals = new Map<string, number>();
  for (const { amount, currency } of amounts) {
    totals.set(currency, (totals.get(currency) ?? 0) + amount);
  }
  return Array.from(totals, ([currency, amount]) => ({
    currency,
    amount,
  })).toSorted((a, b) => (a.currency < b.currency ? -1 : 1));
};

import { panic } from "better-result";

import { corpusEngineMutationBase } from "@/api/tests/helpers/corpus-engine-publication";

const METRICS_TIMEOUT_MS = 10_000;

/**
 * The engine's count of splits its root searches were sent to, after tags and
 * time ranges ruled the others out, and of the searches themselves. A split
 * outside the count is never assigned to a searcher, so never opened.
 */
const TARGETED_SPLITS = "quickwit_search_root_search_targeted_splits";

type SearchCounters = { requests: number; splits: number };

const counterValue = (exposition: string, series: string): number => {
  const line =
    exposition.split("\n").find((entry) => entry.startsWith(`${series} `)) ??
    panic(`The engine exposes no ${series}`);
  const value = Number(line.slice(series.length + 1));
  return Number.isSafeInteger(value) && value >= 0
    ? value
    : panic(`Unreadable engine counter: ${line}`);
};

const readSearchCounters = async (): Promise<SearchCounters> => {
  const response = await fetch(`${corpusEngineMutationBase()}/metrics`, {
    signal: AbortSignal.timeout(METRICS_TIMEOUT_MS),
  });
  if (!response.ok) {
    return panic(`engine metrics ${String(response.status)}`);
  }
  const exposition = await response.text();
  return {
    requests: counterValue(
      exposition,
      `${TARGETED_SPLITS}_count{status="success"}`,
    ),
    splits: counterValue(
      exposition,
      `${TARGETED_SPLITS}_sum{status="success"}`,
    ),
  };
};

/**
 * Runs a read and reports the engine searches it made and the splits they
 * were sent to. A missing counter is a failure, never a zero: an engine that
 * renamed it would otherwise pass every bound.
 */
export const meterCorpusEngineSearches = async <T>(
  read: () => Promise<T>,
): Promise<SearchCounters & { value: T }> => {
  const before = await readSearchCounters();
  const value = await read();
  const after = await readSearchCounters();
  return {
    value,
    requests: after.requests - before.requests,
    splits: after.splits - before.splits,
  };
};

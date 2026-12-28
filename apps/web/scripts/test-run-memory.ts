const BYTES_PER_GIB = 1024 ** 3;

/**
 * A run this close to its limit is stopped after a little more growth, often
 * in a pull request that did not cause it, so it is reported while it passes.
 */
const NEAR_LIMIT_RATIO = 0.85;

const gib = (bytes: number): string => (bytes / BYTES_PER_GIB).toFixed(2);

type TestRunMemory = {
  readonly label: string;
  readonly peakBytes: number;
  readonly limitBytes: number;
};

/** What a finished run prints about its memory: its peak, and a warning near the limit. */
export const testRunMemoryLines = ({
  label,
  peakBytes,
  limitBytes,
}: TestRunMemory): readonly string[] => {
  const peak = `peak ${gib(peakBytes)} of ${gib(limitBytes)} GiB`;
  const summary = `web test suite: ${label}, ${peak}`;
  return peakBytes < limitBytes * NEAR_LIMIT_RATIO
    ? [summary]
    : [
        summary,
        `::warning title=Web test run near its memory limit::${label}: ${peak} ` +
          `(${String(Math.floor((peakBytes / limitBytes) * 100))}%). Find which test files hold ` +
          "the memory, or raise SUITE_PARTS in apps/web/scripts/run-tests.ts.",
      ];
};

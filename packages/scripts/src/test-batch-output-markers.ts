// What the API test runner prints and exits with, read back by the CI failure
// digest and the changed-test gate. Kept free of imports: the digest runs from
// sparse checkouts without an install.

/** The first line of a batch's replayed output when its head was cut. */
export const TRUNCATED_BATCH_OUTPUT =
  "[API batch output truncated; see rolling raw logs]";

type ApiProcessStart = {
  identity: {
    kind: string;
    label: string;
    lane: number;
    files: readonly string[];
  };
  pid: number;
  startedAt: string;
};

export const apiProcessStart = ({
  identity,
  pid,
  startedAt,
}: ApiProcessStart) =>
  `${startedAt} API ${identity.kind} start: ${identity.label}; ` +
  `lane ${identity.lane}; PID ${pid}; files: ${identity.files.join(", ")}`;

type ApiBatchFinish = {
  label: string;
  elapsedSeconds: string;
  exitCode: number;
};

export const apiBatchFinish = ({
  label,
  elapsedSeconds,
  exitCode,
}: ApiBatchFinish) =>
  `${label} finished in ${elapsedSeconds}s with exit code ${exitCode}`;

/**
 * The runner's exit status when every test passed and only a batch's peak
 * memory failed the run. Any other failure has another status.
 */
export const OVER_MEMORY_EXIT_CODE = 87;

export type ApiBatchPeak = { peakMb: number; budgetMb: number };

type ApiBatchPeakLineOptions = ApiBatchPeak & {
  executionMode: "isolated" | "shared-process";
  fileCount: number;
};

export const apiBatchPeakLine = ({
  executionMode,
  fileCount,
  peakMb,
  budgetMb,
}: ApiBatchPeakLineOptions) =>
  `${executionMode} batch (${fileCount} files) peak RSS: ${peakMb} MB (budget ${budgetMb} MB)`;

/**
 * The peak of a run of one batch, from its standard output. The runner prints
 * it after everything the tests printed, so the last line counts.
 */
export const readApiBatchPeak = (stdout: string): ApiBatchPeak | undefined => {
  const peak = [
    ...stdout.matchAll(
      /^(?:isolated|shared-process) batch \(\d+ files\) peak RSS: (?<peakMb>\d+) MB \(budget (?<budgetMb>\d+) MB\)$/gmu,
    ),
  ].at(-1)?.groups;
  return peak === undefined
    ? undefined
    : { peakMb: Number(peak["peakMb"]), budgetMb: Number(peak["budgetMb"]) };
};

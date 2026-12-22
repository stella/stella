// Lines the API test runner prints around a batch's replayed output, read
// back by the CI failure digest. Kept free of imports: the digest runs from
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

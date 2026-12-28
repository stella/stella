/**
 * How each batch of an API test run ended, for callers that must know whether
 * failed tests alone explain the exit code of the run.
 */
import { panic } from "better-result";
import * as v from "valibot";

const BATCH_OUTCOMES_FLAG = "--batch-outcomes=";
/** Bun's status for a run that ended and had failed tests. */
const FAILED_TESTS_EXIT_CODE = 1;

export const batchOutcomesSchema = v.array(
  v.object({
    files: v.array(v.string()),
    /** What ended or failed the batch apart from its failed tests. */
    incomplete: v.nullable(v.string()),
  }),
);
export type BatchOutcome = v.InferOutput<typeof batchOutcomesSchema>[number];

/** The argument that makes the runner write its batch outcomes to a file. */
export const batchOutcomesArgument = (file: string): string =>
  `${BATCH_OUTCOMES_FLAG}${file}`;

/** The outcomes file a caller asks for, apart from the other arguments. */
export const takeBatchOutcomesPath = (arguments_: readonly string[]) => {
  const requested = arguments_.find((argument) =>
    argument.startsWith(BATCH_OUTCOMES_FLAG),
  );
  if (requested === undefined) {
    return { outcomesPath: undefined, rest: [...arguments_] };
  }
  return {
    outcomesPath:
      requested.slice(BATCH_OUTCOMES_FLAG.length) ||
      panic(`${BATCH_OUTCOMES_FLAG} requires a path.`),
    rest: arguments_.filter((argument) => argument !== requested),
  };
};

type IncompleteBatchOptions = {
  readonly exitCode: number;
  readonly hasFailedTest: boolean;
  readonly isOverMemory: boolean;
  /** A check of the runner itself that the batch did not pass. */
  readonly failedCheck: string | undefined;
};

export const incompleteBatch = ({
  exitCode,
  hasFailedTest,
  isOverMemory,
  failedCheck,
}: IncompleteBatchOptions): string | null => {
  const explained =
    exitCode === 0 || (exitCode === FAILED_TESTS_EXIT_CODE && hasFailedTest);
  const reasons = [
    ...(explained
      ? []
      : [`exit ${exitCode}${hasFailedTest ? "" : " without a failed test"}`]),
    ...(isOverMemory ? ["over its memory budget"] : []),
    ...(failedCheck === undefined ? [] : [failedCheck]),
  ];
  return reasons.length === 0 ? null : reasons.join("; ");
};

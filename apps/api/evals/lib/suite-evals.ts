/**
 * The evals the suite command runs, keyed by eval id, in the order it runs
 * them. Every eval file that calls `runEvalCli` is listed here; a test fails
 * when one is missing.
 */

export const SUITE_EVAL_TYPE = {
  /** Runs on each model in `--models`. */
  tested: "tested",
  /** Runs on each model in `--models` and asks the judge. */
  judged: "judged",
  /** Measures the judge itself: runs once, on the judge model. */
  judgeCheck: "judge-check",
} as const;
type SuiteEvalType = (typeof SUITE_EVAL_TYPE)[keyof typeof SUITE_EVAL_TYPE];

type SuiteEval = {
  /** The entry file, directly under `apps/api/evals/`. */
  file: string;
  /** Commands to run first, from `apps/api`, each as its arguments. */
  before: readonly (readonly string[])[];
  type: SuiteEvalType;
};

/** How an eval file is started from `apps/api`, before its own flags. The
 *  evals inherit the environment the suite's own script sets, which is the
 *  one every eval script sets for itself. */
export const suiteEvalCommand = (file: string): string[] => [
  "bun",
  "--env-file=.env",
  `evals/${file}`,
];

// The judge check runs first: its row says how far the judge behind the
// judged rows of the same suite run can be relied on.
export const SUITE_EVALS = {
  "judge-cases": {
    file: "judge-cases.ts",
    before: [],
    type: SUITE_EVAL_TYPE.judgeCheck,
  },
  extraction: {
    file: "extraction.ts",
    before: [],
    type: SUITE_EVAL_TYPE.tested,
  },
  "suggest-changes": {
    file: "suggest-changes-precision.ts",
    before: [],
    type: SUITE_EVAL_TYPE.tested,
  },
  "document-review-routing": {
    file: "document-review-routing.ts",
    before: [],
    type: SUITE_EVAL_TYPE.tested,
  },
  "sharepoint-refusal": {
    file: "sharepoint-refusal.ts",
    before: [],
    type: SUITE_EVAL_TYPE.tested,
  },
  "graph-tools": {
    file: "graph-tools.ts",
    before: [],
    type: SUITE_EVAL_TYPE.tested,
  },
  "statute-coverage": {
    file: "statute-coverage.ts",
    before: [],
    type: SUITE_EVAL_TYPE.tested,
  },
  "template-fill": {
    file: "template-fill.ts",
    before: [],
    type: SUITE_EVAL_TYPE.judged,
  },
  "create-document": {
    file: "create-document-drafting.ts",
    before: [],
    type: SUITE_EVAL_TYPE.tested,
  },
  "playbook-clause": {
    file: "playbook-clause-extraction.ts",
    before: [],
    type: SUITE_EVAL_TYPE.tested,
  },
  "playbook-authoring": {
    file: "playbook-authoring.ts",
    before: [],
    type: SUITE_EVAL_TYPE.tested,
  },
  "playbook-builder": {
    file: "playbook-builder.ts",
    before: [],
    type: SUITE_EVAL_TYPE.judged,
  },
  "template-authoring": {
    file: "template-authoring.ts",
    before: [],
    type: SUITE_EVAL_TYPE.tested,
  },
  "agent-orientation": {
    file: "agent-orientation.ts",
    before: [["bun", "run", "generate:runtime"]],
    type: SUITE_EVAL_TYPE.tested,
  },
} as const satisfies Record<string, SuiteEval>;

export type SuiteEvalId = keyof typeof SUITE_EVALS;

export const isSuiteEvalId = (id: string): id is SuiteEvalId =>
  Object.hasOwn(SUITE_EVALS, id);

export const SUITE_EVAL_IDS = Object.keys(SUITE_EVALS).filter(isSuiteEvalId);

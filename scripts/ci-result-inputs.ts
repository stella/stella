import { panic } from "better-result";
import { readFileSync } from "node:fs";

// ci-result reads job results and plan outputs from files a short step writes
// before the outcome step (see .github/workflows/ci.yml): an environment value
// above Linux's 128 KiB limit stops a step before it starts. The outcome step
// runs a script file, where no expression is evaluated. Tests render the inputs
// step the way GitHub does and run it before the outcome script.

// Built, not written literally: a `${...}` in a plain string reads as a
// broken template literal to the linter.
const EXPRESSION_OPEN = ["$", "{{"].join("");
const expression = (value: string) => `${EXPRESSION_OPEN} ${value} }}`;

export const NEEDS_EXPRESSION = expression("toJSON(needs)");
export const PLAN_EXPRESSION = expression("toJSON(needs.ci-plan.outputs)");

/** GitHub's limit on one expression, which a string embedding one becomes. */
export const GITHUB_EXPRESSION_LIMIT = 21_000;

/** Whether a workflow string embeds an expression. */
export const embedsExpression = (value: string): boolean =>
  value.includes(EXPRESSION_OPEN);

export const RESULT_INPUTS_STEP = "Write CI outcome inputs";
const NEEDS_FILE = '"$RUNNER_TEMP/ci-result-needs.json"';
const PLAN_FILE = '"$RUNNER_TEMP/ci-result-plan.json"';

/** The inputs step's script, exactly as ci.yml declares it. */
export const RESULT_INPUTS_RUN = [
  `cat > ${NEEDS_FILE} <<'CI_RESULT_NEEDS_JSON'`,
  NEEDS_EXPRESSION,
  "CI_RESULT_NEEDS_JSON",
  `cat > ${PLAN_FILE} <<'CI_RESULT_PLAN_JSON'`,
  PLAN_EXPRESSION,
  "CI_RESULT_PLAN_JSON",
  "",
].join("\n");

/** The script that decides ci-result's verdict. */
export const OUTCOME_SCRIPT = "scripts/ci/evaluate-outcome.sh";

/** How ci.yml runs it: from the checkout of the workflow revision. */
export const OUTCOME_RUN = `bash "$GITHUB_WORKSPACE/.workflow-tooling/${OUTCOME_SCRIPT}"`;

/** The commands the outcome step runs, once it is seen to run that script. */
export const readOutcomeScript = (run: string | undefined): string =>
  run?.trim() === OUTCOME_RUN
    ? readFileSync(new URL(`../${OUTCOME_SCRIPT}`, import.meta.url), "utf-8")
    : panic(`Evaluate CI outcome must run ${OUTCOME_SCRIPT}`);

/** The inputs step then the outcome script, as GitHub runs them for these job results and plan outputs. */
export const renderResultInputs = (
  run: string,
  inputs: { needs: string; plan: string },
): string => {
  if (
    run.includes(EXPRESSION_OPEN) ||
    !run.includes(NEEDS_FILE) ||
    !run.includes(PLAN_FILE)
  ) {
    return panic(
      "the outcome script must read its inputs from the inputs step's files and embed no expression",
    );
  }
  const inputsStep = RESULT_INPUTS_RUN.replace(
    NEEDS_EXPRESSION,
    () => inputs.needs,
  ).replace(PLAN_EXPRESSION, () => inputs.plan);
  // The script sets its own exit trap, so it runs in a subshell and the folder is removed after it.
  return `RUNNER_TEMP=$(mktemp -d)\ntrap 'rm -rf "$RUNNER_TEMP"' EXIT\n(\n${inputsStep}${run}\n)`;
};

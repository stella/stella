import { deepStrictEqual } from "node:assert";

type StepRunner<Step extends string> = <Answer>(
  step: Step,
  work: () => Promise<Answer>,
) => Promise<Answer>;

/**
 * Runs a scenario and fails it unless each of its steps ran to its end first.
 * A step nobody started, awaited or let succeed leaves nothing proven.
 */
export const withCompletedSteps = async <Step extends string>(
  steps: readonly Step[],
  scenario: (run: StepRunner<Step>) => Promise<void>,
) => {
  const missing = new Set(steps);
  let open = 0;
  await scenario(async (step, work) => {
    open += 1;
    const answer = await work();
    open -= 1;
    missing.delete(step);
    return answer;
  });
  deepStrictEqual(
    { missing: [...missing], open },
    { missing: [], open: 0 },
    "await each step of the scenario to its end",
  );
};

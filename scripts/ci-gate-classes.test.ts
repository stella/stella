import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  CI_GATES,
  CONTINUE_ON_ERROR,
  CORRECTNESS_GUARDS,
} from "./ci-gate-classes";
import { flattenWorkflowSteps } from "./workflow-steps";

const Step = v.object({
  name: v.optional(v.string()),
  "continue-on-error": v.optional(v.union([v.boolean(), v.string()])),
});
const Workflow = v.object({
  jobs: v.record(v.string(), v.looseObject({ steps: v.optional(v.unknown()) })),
});

const parsed = v.parse(
  Workflow,
  Bun.YAML.parse(
    await Bun.file(
      new URL("../.github/workflows/ci.yml", import.meta.url),
    ).text(),
  ),
);
// Checks a pool step runs (.github/ci-checks/<job>.yml) count as its job's
// steps: they carry their own continue-on-error.
const workflow = {
  jobs: Object.fromEntries(
    Object.entries(parsed.jobs).map(([job, spec]) => [
      job,
      {
        steps:
          spec.steps === undefined
            ? undefined
            : flattenWorkflowSteps(spec.steps).map((step) =>
                v.parse(Step, step),
              ),
      },
    ]),
  ),
};

test("every CI Checks job has a gate class and every classed job exists", () => {
  const jobs = Object.keys(workflow.jobs).toSorted();
  expect(Object.keys(CI_GATES).toSorted()).toEqual(jobs);
});

test("classed steps exist and carry the continue-on-error their class implies", () => {
  for (const [job, gate] of Object.entries(CI_GATES)) {
    const steps = workflow.jobs[job]?.steps ?? [];
    for (const [name, step] of Object.entries(gate.steps ?? {})) {
      const matches = steps.filter((candidate) => candidate.name === name);
      expect(matches.length, `${job} / ${name}`).toBe(1);
      expect(step.owner.length, `${job} / ${name} owner`).toBeGreaterThan(0);
      if (step.enforcedBy !== undefined) {
        continue;
      }
      expect(
        matches[0]?.["continue-on-error"],
        `${job} / ${name} continue-on-error`,
      ).toBe(CONTINUE_ON_ERROR[step.class]);
    }
  }
});

test("only classed steps soften failures, so no step is lenient by accident", () => {
  for (const [job, spec] of Object.entries(workflow.jobs)) {
    const classed = CI_GATES[job]?.steps ?? {};
    for (const step of spec.steps ?? []) {
      const lenience = step["continue-on-error"];
      if (lenience === undefined || lenience === false) {
        continue;
      }
      expect(
        step.name !== undefined && step.name in classed,
        `${job} / ${step.name ?? "(unnamed)"} sets continue-on-error without a gate class`,
      ).toBe(true);
    }
  }
});

test("correctness guards are never classed or softened in any job", () => {
  for (const [job, spec] of Object.entries(workflow.jobs)) {
    for (const step of spec.steps ?? []) {
      if (step.name === undefined || !(step.name in CORRECTNESS_GUARDS)) {
        continue;
      }
      expect(CI_GATES[job]?.steps?.[step.name], `${job} / ${step.name}`).toBe(
        undefined,
      );
      expect(step["continue-on-error"], `${job} / ${step.name}`).toBe(
        undefined,
      );
    }
  }
  for (const name of Object.keys(CORRECTNESS_GUARDS)) {
    expect(
      Object.values(workflow.jobs).some((spec) =>
        (spec.steps ?? []).some((step) => step.name === name),
      ),
      name,
    ).toBe(true);
  }
});

/** How late a limit ends a connection, and the checkout's wait before the next. */
const CONNECTION_END_SECONDS = 3;
const LONGEST_WAIT_SECONDS = 20;
/** A whole healthy checkout; half of them take 22 seconds or less. */
const HEALTHY_DOWNLOAD_SECONDS = 30;

test("checkout retries read the same source and fail the job on a second failure", () => {
  const LIMIT = "first-attempt-timeout-seconds";
  const SECOND_LIMIT = "second-attempt-timeout-seconds";
  for (const [job, gate] of Object.entries(CI_GATES)) {
    if (!gate.steps?.["Checkout"]) {
      continue;
    }
    const definition = v.parse(
      v.looseObject({ "runs-on": v.string() }),
      parsed.jobs[job],
    );
    const [first, retry, ...rest] = v.parse(
      v.array(v.looseObject({})),
      definition["steps"],
    );
    // The shared checkout ends slow downloads on Linux only.
    const limited = definition["runs-on"].startsWith("ubuntu-");
    const source = Object.fromEntries(
      Object.entries(v.parse(v.looseObject({}), first?.["with"])).filter(
        ([name]) => name !== LIMIT && name !== SECOND_LIMIT,
      ),
    );
    expect(source, job).toMatchObject({
      "persist-credentials": false,
      // Everything in one download, as the plain checkout does.
      ...(limited && { filter: "" }),
    });
    expect(first, job).toEqual({
      name: "Checkout",
      id: "checkout",
      "timeout-minutes": 3,
      "continue-on-error": true,
      uses: expect.stringMatching(
        limited
          ? /^stella\/\.github\/actions\/partial-clone-checkout@/u
          : /^actions\/checkout@/u,
      ),
      with: {
        ...source,
        ...(limited && { [LIMIT]: "50", [SECOND_LIMIT]: "50" }),
      },
    });
    expect(retry, job).toEqual({
      name: "Retry checkout",
      id: "checkout-retry",
      if: `\${{ !cancelled() && steps.checkout.outcome != 'success' }}`,
      "timeout-minutes": 3,
      uses: first?.["uses"],
      with: { ...source, ...(limited && { [LIMIT]: "100" }) },
    });
    if (limited) {
      // The limit counts for each connection. The last one still has time for a
      // healthy download when the others were ended and every wait was long.
      for (const [step, connections] of [
        [first, 3],
        [retry, 2],
      ] as const) {
        const inputs = v.parse(
          v.looseObject({ [LIMIT]: v.string() }),
          step?.["with"],
        );
        const ended = Number(inputs[LIMIT]) + CONNECTION_END_SECONDS;
        expect(
          (connections - 1) * (ended + LONGEST_WAIT_SECONDS) +
            HEALTHY_DOWNLOAD_SECONDS,
          `${job}: ${String(step?.["name"])}`,
        ).toBeLessThanOrEqual(Number(step?.["timeout-minutes"]) * 60);
      }
    }
    for (const step of rest) {
      const condition = step["if"];
      if (
        typeof condition === "string" &&
        condition.includes("steps.checkout.outcome")
      ) {
        expect(condition, job).toContain(
          "(steps.checkout.outcome == 'success' || steps.checkout-retry.outcome == 'success')",
        );
      }
    }
  }
});

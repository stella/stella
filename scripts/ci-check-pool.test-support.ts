import { poolContext } from "./ci-check-pool";
import type { Value } from "./github-expression";

// The expression context a pooled check sees in a pull request or merge
// group run, shared by the pool's fixture tests and its registry guards.

type ContextExtra = {
  inputs?: Value;
  outputs?: Record<string, string>;
};
export const context = (
  event: string,
  rootChecks: string,
  steps = {},
  { inputs = null, outputs = {} }: ContextExtra = {},
) =>
  poolContext({
    github: {
      event_name: event,
      base_ref: event === "pull_request" ? "main" : "",
      repository: "owner/name",
      token: "token",
      event:
        event === "pull_request"
          ? { pull_request: { number: 7, base: { sha: "base" } } }
          : { merge_group: { base_sha: "queue", head_ref: "refs/x" } },
    },
    needs: {
      "ci-plan": {
        outputs: {
          package_checks_required: "true",
          root_checks: rootChecks,
          ...outputs,
        },
      },
    },
    steps: {
      checkout: { outcome: "success", outputs: {} },
      install: { outcome: "success", outputs: {} },
      affected: { outcome: "success", outputs: { flag: "--affected" } },
      ...steps,
    },
    inputs,
  });

export const EXPRESSION = (body: string) => `\${{ ${body} }}`;

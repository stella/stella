import { expect, test } from "bun:test";

import { isGuardedBy, journeysBuiltWith } from "./journey-free-surfaces";

const SWITCH = "VITE_NEW_PAGES";
const WEB_BUILD = "bun --filter @stll/web build";
const build = ({
  workflow = {},
  job = {},
  step = {},
  run = WEB_BUILD,
  before = "echo ready",
}: {
  workflow?: Record<string, string>;
  job?: Record<string, string>;
  step?: Record<string, string>;
  run?: string;
  before?: string;
}) =>
  JSON.stringify({
    env: workflow,
    jobs: { e2e: { env: job, steps: [{ run: before }, { run, env: step }] } },
  });
const ON = { [SWITCH]: "true" };
const OFF = { [SWITCH]: "false" };

test.each([
  ["the step", { step: ON }],
  ["the job", { job: ON }],
  ["the workflow", { workflow: ON }],
  ["the step over the job", { job: OFF, step: ON }],
])("the build of the journeys has a switch on by %s", (_, parts) => {
  expect(journeysBuiltWith(SWITCH, build(parts))).toBe(true);
});

test.each([
  ["nobody sets it", {}],
  ["the step turns it off", { workflow: ON, job: ON, step: OFF }],
  ["another step has it", { step: ON, run: "bun --filter @stll/api build" }],
  ["the command sets it", { step: ON, run: `${SWITCH}=false ${WEB_BUILD}` }],
  [
    "an earlier command sets it",
    { step: ON, before: `echo "${SWITCH}=false" >> "$GITHUB_ENV"` },
  ],
])("the build of the journeys has a switch off when %s", (_, parts) => {
  expect(journeysBuiltWith(SWITCH, build(parts))).toBe(false);
});

test("only a guard that ends the visit takes a page away", () => {
  const route = (body: string) =>
    `export const Route = createFileRoute("/old")({ beforeLoad: () => { ${body} } });`;
  const guarded = (body: string) =>
    isGuardedBy("oldPagesServed", "route.tsx", route(body));
  expect(guarded("if (!oldPagesServed()) { throw notFound(); }")).toBe(true);
  expect(guarded("if (!oldPagesServed()) { log(); }")).toBe(false);
  expect(guarded("if (oldPagesServed()) { throw notFound(); }")).toBe(false);
});

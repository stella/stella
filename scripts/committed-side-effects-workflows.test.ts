import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const GUARD = "scripts/ci/guard-committed-side-effects.sh";
// Whatever starts an API whose log a job can read afterwards. The production
// setup wraps the stack for its callers, so the check is theirs.
const STARTS_API =
  /uses: \.\/\.github\/actions\/setup-(?:e2e-stack|production-e2e)$|served-mcp-journeys\.sh/mu;
const PRODUCTION_SETUP = ".github/actions/setup-production-e2e/action.yml";
const DRIVES_API =
  /run-in-image\.sh|served-mcp-journeys\.sh|playbook-journey\.ts|e2e\/agent\/drive\.ts/u;
// The check waits for the API to start and for nothing else.
const CONDITION =
  /^\$\{\{ !cancelled\(\) && steps\.(?<gate>[\w-]+)\.outcome == 'success' \}\}$/u;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The step lists of a workflow's jobs, or of a composite action. */
const stepLists = (document: unknown): Record<string, unknown>[][] => {
  if (!isRecord(document)) {
    return [];
  }
  const owners = isRecord(document["jobs"])
    ? Object.values(document["jobs"])
    : [document["runs"]];
  return owners.flatMap((owner) =>
    isRecord(owner) && Array.isArray(owner["steps"])
      ? [owner["steps"].filter(isRecord)]
      : [],
  );
};

const text = (step: Record<string, unknown> | undefined): string =>
  [
    typeof step?.["uses"] === "string" ? `uses: ${step["uses"]}` : "",
    typeof step?.["run"] === "string" ? step["run"] : "",
  ].join("\n");

const condition = (step: Record<string, unknown> | undefined): string =>
  typeof step?.["if"] === "string" ? step["if"] : "";

/** What keeps a job that starts the API from checking its log, if anything. */
const problem = (steps: readonly Record<string, unknown>[]): string | null => {
  const start = steps.findIndex((step) => STARTS_API.test(text(step)));
  if (start === -1) {
    return null;
  }
  const guard = steps.findIndex((step) => text(step).includes(GUARD));
  if (guard < start) {
    return `never runs ${GUARD}`;
  }
  if (steps.findLastIndex((step) => DRIVES_API.test(text(step))) > guard) {
    return `runs ${GUARD} before its last browser step`;
  }
  const { "continue-on-error": tolerated } = steps[guard] ?? {};
  if (tolerated !== undefined) {
    return `ignores the result of ${GUARD}`;
  }
  const groups = CONDITION.exec(condition(steps[guard]))?.groups;
  const gate = steps.findIndex(({ id }) => id === groups?.["gate"]);
  return groups === undefined ||
    gate === -1 ||
    gate > start ||
    DRIVES_API.test(text(steps[gate]))
    ? `runs ${GUARD} on another condition than a started API`
    : null;
};

const stack = { id: "stack", uses: "./.github/actions/setup-e2e-stack" };
const browser = { id: "browser", run: "bash run-in-image.sh bun test:e2e" };
const guardAfter = (gate: string) => ({
  if: `\${{ !cancelled() && steps.${gate}.outcome == 'success' }}`,
  run: `bash ${GUARD}`,
});
const guard = guardAfter("stack");

test("fixtures prove which jobs fail the check", () => {
  expect(problem([browser])).toBeNull();
  expect(problem([stack, browser, guard])).toBeNull();
  expect(problem([stack, browser])).toBe(`never runs ${GUARD}`);
  expect(problem([stack, guard, browser])).toBe(
    `runs ${GUARD} before its last browser step`,
  );
  const agent = { run: "bun apps/web/e2e/agent/drive.ts census" };
  expect(problem([stack, guard, agent])).toBe(
    `runs ${GUARD} before its last browser step`,
  );
  const served = { id: "served", run: "bash scripts/served-mcp-journeys.sh" };
  const services = { id: "services", run: "docker compose up" };
  expect(problem([services, served, guardAfter("services")])).toBeNull();
  const misgated = `runs ${GUARD} on another condition than a started API`;
  expect(problem([stack, browser, { run: guard.run }])).toBe(misgated);
  expect(
    problem([stack, browser, { ...guard, if: `\${{ !cancelled() }}` }]),
  ).toBe(misgated);
  expect(problem([stack, browser, guardAfter("browser")])).toBe(misgated);
  expect(problem([stack, browser, guardAfter("missing")])).toBe(misgated);
  expect(problem([services, served, guardAfter("served")])).toBe(misgated);
  // A leg left out of the check would go unread.
  const { if: started, run } = guard;
  const others = started.replace(" }}", " && matrix.shard != 'network' }}");
  expect(problem([stack, browser, { if: others, run }])).toBe(misgated);
  expect(problem([stack, { ...guard, "continue-on-error": true }])).toBe(
    `ignores the result of ${GUARD}`,
  );
});

test("every job that starts the API checks its log", () => {
  const lists = [".github/workflows/*.yml", ".github/actions/*/action.yml"]
    .flatMap((files) => [
      ...new Bun.Glob(files).scanSync({ cwd: root, dot: true }),
    ])
    .filter((file) => file !== PRODUCTION_SETUP)
    .toSorted()
    .flatMap((file) =>
      stepLists(
        Bun.YAML.parse(readFileSync(path.join(root, file), "utf-8")),
      ).map((steps) => ({ file, steps })),
    );
  expect(
    lists.filter(({ steps }) =>
      steps.some((step) => STARTS_API.test(text(step))),
    ).length,
  ).toBeGreaterThan(0);
  expect(
    lists.flatMap(({ file, steps }) => {
      const found = problem(steps);
      return found === null ? [] : [`${file} ${found}`];
    }),
  ).toEqual([]);
});

const runGuard = (log: string) => {
  const directory = mkdtempSync(path.join(tmpdir(), "committed-side-effects-"));
  try {
    const file = path.join(directory, "api.log");
    writeFileSync(file, log);
    const { exitCode, stdout } = Bun.spawnSync(
      ["bash", path.join(root, GUARD), file],
      { timeout: 10_000 },
    );
    return { exitCode, output: stdout.toString() };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const record = (fields: Record<string, string>) =>
  `${JSON.stringify({ severity: "ERROR", ...fields })}\n`;
const EVENT = "commit_effects.uncommitted_side_effect";

test("the check names each operation that started early", () => {
  const early = (operation: string) => record({ message: EVENT, operation });
  const { exitCode, output } = runGuard(
    `Started server\n${early("bullmq.first.add")}${early("email.send")}${early("bullmq.first.add")}`,
  );
  expect(exitCode).toBe(1);
  expect(output).toContain("::error::bullmq.first.add started before");
  expect(output).toContain("(2x)");
  expect(output).toContain("::error::email.send started before");
});

test("the check passes a log without the event and refuses an empty one", () => {
  expect(
    runGuard(
      `Started server\n${record({ message: "failure.observed", "failure.sink": EVENT })}`,
    ).exitCode,
  ).toBe(0);
  expect(runGuard("").exitCode).toBe(1);
});

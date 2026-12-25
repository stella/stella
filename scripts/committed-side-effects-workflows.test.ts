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
  /run-in-image\.sh|served-mcp-journeys\.sh|playbook-journey\.ts/u;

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

const text = (step: Record<string, unknown>): string =>
  [
    typeof step["uses"] === "string" ? `uses: ${step["uses"]}` : "",
    typeof step["run"] === "string" ? step["run"] : "",
  ].join("\n");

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
  const { if: condition, "continue-on-error": tolerated } = steps[guard] ?? {};
  if (typeof condition !== "string" || !condition.includes("!cancelled()")) {
    return `skips ${GUARD} once a step has failed`;
  }
  return tolerated === undefined ? null : `ignores the result of ${GUARD}`;
};

const stack = { uses: "./.github/actions/setup-e2e-stack" };
const browser = { run: "bash run-in-image.sh bun test:e2e" };
const guard = { if: `\${{ !cancelled() }}`, run: `bash ${GUARD}` };

test("fixtures prove which jobs fail the check", () => {
  expect(problem([browser])).toBeNull();
  expect(problem([stack, browser, guard])).toBeNull();
  expect(problem([stack, browser])).toBe(`never runs ${GUARD}`);
  expect(problem([stack, guard, browser])).toBe(
    `runs ${GUARD} before its last browser step`,
  );
  expect(problem([stack, browser, { run: guard.run }])).toBe(
    `skips ${GUARD} once a step has failed`,
  );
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

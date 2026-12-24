import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  alertDetail,
  checkSchedules,
  type GithubRead,
  lastDue,
  schedulesOf,
} from "./missed-schedules";

const workflowDirectory = path.resolve(import.meta.dir, "../.github/workflows");
const workflowFiles = readdirSync(workflowDirectory)
  .filter((name) => /\.ya?ml$/u.test(name))
  .map((name) => ({
    name,
    source: readFileSync(path.join(workflowDirectory, name), "utf-8"),
  }));

const at = (time: string) => new Date(time);
const due = (cron: string, moment: string) =>
  lastDue(cron, at(moment))?.toISOString();

const workflow = (...crons: string[]) =>
  Bun.YAML.stringify({ on: { schedule: crons.map((cron) => ({ cron })) } });

type GithubState = {
  state?: string;
  createdAt?: string;
  /** Start of the newest scheduled run. */
  run?: string;
};

const LISTING = "workflows?per_page=100";
const RUNS = "workflows/7/runs?event=schedule&per_page=1";

const record = (fields: Record<string, unknown> = {}) => ({
  id: 7,
  path: ".github/workflows/nightly.yml",
  state: "active",
  created_at: "2026-01-01T00:00:00Z",
  ...fields,
});

/** The workflow list, which GitHub answers in pages. */
const listed = (workflows: readonly unknown[]): GithubRead => ({
  status: "read",
  value: [{ workflows: [] }, { workflows }],
});

/** GitHub's answers for one workflow file, `nightly.yml`. */
const github =
  ({
    state = "active",
    createdAt = "2026-01-01T00:00:00Z",
    run,
  }: GithubState) =>
  async (request: string): Promise<GithubRead> => {
    if (request === LISTING) {
      return listed([record({ state, created_at: createdAt })]);
    }
    expect(request).toBe(RUNS);
    return {
      status: "read",
      value: { workflow_runs: run === undefined ? [] : [{ created_at: run }] },
    };
  };

type CheckOptions = GithubState & { crons?: string[]; now: string };

const check = async ({ crons = ["17 4 * * *"], now, ...state }: CheckOptions) =>
  await checkSchedules({
    files: [{ name: "nightly.yml", source: workflow(...crons) }],
    now: at(now),
    read: github(state),
  });

const nothing = { missed: [], unknown: [], stopped: [], inactive: [] };

test("every schedule in the repository has a due time", () => {
  const scheduled = workflowFiles.filter(({ source }) =>
    /^\s+schedule:/mu.test(source),
  );
  expect(scheduled.length).toBeGreaterThan(30);
  const now = at("2026-12-23T08:37:00Z");
  for (const { name, source } of scheduled) {
    const schedules = schedulesOf(source);
    if (schedules.status !== "read") {
      expect.unreachable(`${name}: ${schedules.status}`);
    }
    // One entry per cron line in the text, so none is dropped.
    expect(schedules.crons, name).toHaveLength(
      source.match(/^\s+- cron:/gmu)?.length ?? 0,
    );
    for (const cron of schedules.crons) {
      const time = lastDue(cron, now) ?? panic(`${name}: ${cron} is never due`);
      expect(time.getTime(), `${name}: ${cron}`).toBeLessThanOrEqual(
        now.getTime(),
      );
      // The due time matches the line's own minute and hour fields.
      const [minute = "", hour = ""] = cron.split(" ");
      if (/^\d+$/u.test(minute)) {
        expect(time.getUTCMinutes(), `${name}: ${cron}`).toBe(Number(minute));
      }
      if (/^\d+$/u.test(hour)) {
        expect(time.getUTCHours(), `${name}: ${cron}`).toBe(Number(hour));
      }
    }
  }
});

test("a schedule form that is not read is reported, never skipped", async () => {
  for (const source of [
    "on:\n  schedule: []",
    "on:\n  schedule:\n    cron: 17 4 * * *",
    "on: [",
    'on:\n  schedule:\n    - cron: "17 4 * * *"\n      timezone: Europe/Prague',
  ]) {
    expect(schedulesOf(source).status, source).toBe("unsupported");
    const findings = await checkSchedules({
      files: [{ name: "nightly.yml", source }],
      now: at("2026-12-23T08:37:00Z"),
      read: github({}),
    });
    expect(alertDetail(findings)).toContain("nightly.yml");
  }
  expect(() => lastDue("every night", at("2026-12-23T08:37:00Z"))).toThrow(
    "Invalid cron expression",
  );
  // A date that never comes is reported as well.
  expect(
    (await check({ crons: ["0 0 30 2 *"], now: "2026-12-23T08:37:00Z" }))
      .unknown,
  ).toHaveLength(1);
});

describe("the last due time", () => {
  test("counts a run that is due exactly now", () => {
    expect(due("17 4 * * *", "2026-12-23T04:17:00Z")).toBe(
      "2026-12-23T04:17:00.000Z",
    );
    expect(due("17 4 * * *", "2026-12-23T04:16:59Z")).toBe(
      "2026-12-22T04:17:00.000Z",
    );
  });

  test("goes back to the weekday of a weekly schedule", () => {
    // 2026-12-23 is a Wednesday.
    expect(due("20 7 * * 1", "2026-12-23T08:00:00Z")).toBe(
      "2026-12-21T07:20:00.000Z",
    );
    expect(due("41 6 * * 4", "2026-12-23T08:00:00Z")).toBe(
      "2026-12-17T06:41:00.000Z",
    );
  });

  test("crosses the end of a month and of a year", () => {
    expect(due("17 4 * * *", "2027-01-01T01:00:00Z")).toBe(
      "2026-12-31T04:17:00.000Z",
    );
    expect(due("17 4 * * *", "2028-03-01T01:00:00Z")).toBe(
      "2028-02-29T04:17:00.000Z",
    );
    expect(due("0 9 1 * *", "2027-01-01T08:00:00Z")).toBe(
      "2026-12-01T09:00:00.000Z",
    );
  });
});

describe("the last due time of", () => {
  // 2026-12-23 is a Wednesday, 2026-12-15 a Tuesday.
  test.each([
    [
      "a list of days",
      "0 5 * * 1,3,5",
      "2026-12-22T09:00Z",
      "2026-12-21T05:00",
    ],
    [
      "a list of hours",
      "0 6,18 * * *",
      "2026-12-23T17:59Z",
      "2026-12-23T06:00",
    ],
    ["steps", "*/15 * * * *", "2026-12-23T09:14Z", "2026-12-23T09:00"],
    [
      "steps from a start",
      "7/20 * * * *",
      "2026-12-23T09:46Z",
      "2026-12-23T09:27",
    ],
    ["a range of days", "0 5 * * 1-5", "2026-12-20T09:00Z", "2026-12-18T05:00"],
    // Either day field is enough when both are set.
    ["a day of month", "0 4 15 * 1", "2026-12-16T09:00Z", "2026-12-15T04:00"],
    [
      "a weekday beside it",
      "0 4 15 * 1",
      "2026-12-23T09:00Z",
      "2026-12-21T04:00",
    ],
  ])("%s", (_, cron, moment, expected) => {
    expect(due(cron, moment)).toBe(`${expected}:00.000Z`);
  });
});

describe("a scheduled workflow", () => {
  test("is missed once its due time is two hours old and nothing started", async () => {
    const run = "2026-12-22T04:23:00Z";
    expect(await check({ now: "2026-12-23T06:16:59Z", run })).toEqual(nothing);
    const missed = {
      ...nothing,
      missed: ["nightly.yml (due 2026-12-23 04:17 UTC)"],
    };
    expect(await check({ now: "2026-12-23T06:17:00Z", run })).toEqual(missed);
    expect(await check({ now: "2026-12-23T06:17:00Z" })).toEqual(missed);
    expect(
      await check({ now: "2026-12-23T06:17:00Z", run: "2026-12-23T04:17:00Z" }),
    ).toEqual(nothing);
  });

  test("answers for the latest of its schedules", async () => {
    expect(
      (
        await check({
          crons: ["20 7 * * 1", "17 4 * * *"],
          now: "2026-12-23T08:37:00Z",
          run: "2026-12-21T07:24:00Z",
        })
      ).missed,
    ).toEqual(["nightly.yml (due 2026-12-23 04:17 UTC)"]);
  });

  test("owes nothing before its first due time", async () => {
    const createdAt = "2026-12-23T05:00:00Z";
    expect(await check({ now: "2026-12-23T08:37:00Z", createdAt })).toEqual(
      nothing,
    );
    expect(
      (await check({ now: "2026-12-24T08:37:00Z", createdAt })).missed,
    ).toHaveLength(1);
  });

  test("that GitHub switched off for inactivity alerts", async () => {
    const findings = await check({
      now: "2026-12-23T08:37:00Z",
      state: "disabled_inactivity",
    });
    expect(findings).toEqual({ ...nothing, stopped: ["nightly.yml"] });
    expect(alertDetail(findings)).toBe("Switched off by GitHub: nightly.yml");
  });

  test("that a person switched off is named without an alert", async () => {
    const findings = await check({
      now: "2026-12-23T08:37:00Z",
      state: "disabled_manually",
    });
    expect(findings).toEqual({
      ...nothing,
      inactive: ["nightly.yml"],
    });
    expect(alertDetail(findings)).toBe("");
  });

  test("in any other state alerts", async () => {
    for (const state of ["disabled_fork", "paused", ""]) {
      const findings = await check({ now: "2026-12-23T08:37:00Z", state });
      expect(alertDetail(findings)).toBe(
        `Could not check: nightly.yml (state ${state})`,
      );
    }
  });
});

test("an answer that cannot be read alerts", async () => {
  const now = at("2026-12-23T08:37:00Z");
  const detail = async (
    read: (request: string) => GithubRead,
    names = ["nightly.yml"],
  ) =>
    alertDetail(
      await checkSchedules({
        files: names.map((name) => ({ name, source: workflow("17 4 * * *") })),
        now,
        read: async (request) => read(request),
      }),
    );
  for (const broken of [
    { status: "failed" },
    { status: "read", value: { message: "Not Found" } },
    { status: "read", value: [{}] },
    listed([{}]),
    listed([record({ id: undefined })]),
    listed([record({ created_at: "soon" })]),
  ] satisfies GithubRead[]) {
    expect(await detail(() => broken)).toBe(
      "Could not check: the workflow list",
    );
  }
  for (const broken of [
    { status: "failed" },
    { status: "read", value: {} },
    { status: "read", value: { workflow_runs: [{ created_at: "soon" }] } },
  ] satisfies GithubRead[]) {
    // The other workflows are still checked.
    expect(
      await detail(
        (request) => {
          if (request === LISTING) {
            return listed([
              record(),
              record({ id: 8, path: ".github/workflows/weekly.yml" }),
            ]);
          }
          return request === RUNS
            ? broken
            : { status: "read", value: { workflow_runs: [] } };
        },
        ["nightly.yml", "weekly.yml"],
      ),
    ).toBe(
      "Did not start: weekly.yml (due 2026-12-23 04:17 UTC). Could not check: nightly.yml",
    );
  }
});

test("the alert text stays on one line", async () => {
  const findings = await check({
    crons: ["every night\nsend=false\r\n"],
    now: "2026-12-23T08:37:00Z",
  });
  expect(alertDetail(findings)).toBe(
    'Could not check: nightly.yml (no due time for "every night send=false ")',
  );
});

test("a file answers for its own active record only", async () => {
  const run = "2026-12-22T04:23:00Z";
  const deleted = record({ id: 3, state: "deleted" });
  const elsewhere = record({ id: 4, path: "dynamic/other/nightly.yml" });
  const detail = async (records: readonly unknown[]) =>
    alertDetail(
      await checkSchedules({
        files: [{ name: "nightly.yml", source: workflow("17 4 * * *") }],
        now: at("2026-12-23T08:37:00Z"),
        read: async (request) =>
          request === LISTING
            ? listed(records)
            : await github({ run })(request),
      }),
    );
  const missed = "Did not start: nightly.yml (due 2026-12-23 04:17 UTC)";
  expect(await detail([record(), deleted, elsewhere])).toBe(missed);
  expect(await detail([elsewhere, deleted, record()])).toBe(missed);
  // A file GitHub does not know cannot be held to a due time.
  for (const records of [[], [deleted], [elsewhere]]) {
    expect(await detail(records)).toBe(
      "Could not check: nightly.yml (not registered)",
    );
  }
  expect(await detail([record(), record({ id: 8 })])).toBe(
    "Could not check: nightly.yml (registered more than once)",
  );
});

test("a cron line without a due time is named beside one that has it", async () => {
  for (const cron of ["0 0 30 2 *", "every night"]) {
    const findings = await check({
      crons: ["17 4 * * *", cron],
      now: "2026-12-23T08:37:00Z",
    });
    expect(findings, cron).toEqual({
      ...nothing,
      missed: ["nightly.yml (due 2026-12-23 04:17 UTC)"],
      unknown: [`nightly.yml (no due time for "${cron}")`],
    });
  }
});

test("the alert workflow sends what the check finds", () => {
  const source = readFileSync(
    path.join(workflowDirectory, "scheduled-run-alerts.yml"),
    "utf-8",
  );
  expect(source).toContain(
    "bun .gh-retry/scripts/missed-schedules.ts .gh-retry/.github/workflows",
  );
  expect(source).toContain("|| steps.schedules.outputs.send == 'true'");
  expect(source).toContain("|| steps.schedules.outputs.detail }}");

  const directory = mkdtempSync(path.join(tmpdir(), "missed-schedules-"));
  try {
    const gh = path.join(directory, "gh.sh");
    const output = path.join(directory, "output");
    const run = (answer: string) => {
      writeFileSync(output, "");
      writeFileSync(gh, answer);
      chmodSync(gh, 0o755);
      return Bun.spawnSync(
        [
          process.execPath,
          path.join(import.meta.dir, "missed-schedules.ts"),
          workflowDirectory,
        ],
        {
          env: {
            ...process.env,
            GH_RETRY_SCRIPT: gh,
            GITHUB_OUTPUT: output,
            GITHUB_REPOSITORY: "stella/stella",
            GITHUB_STEP_SUMMARY: "",
          },
        },
      ).exitCode;
    };
    expect(run("exit 1")).toBe(0);
    expect(readFileSync(output, "utf-8")).toBe(
      "send=true\ndetail=Could not check: the workflow list\n",
    );
    const workflows = workflowFiles.map(({ name }, index) => ({
      id: index + 1,
      path: `.github/workflows/${name}`,
      state: "active",
      created_at: "2020-01-01T00:00:00Z",
    }));
    // An empty and a cut answer each cost only their own workflow.
    const nightly =
      workflows.find((entry) => entry.path.endsWith("/nightly-test.yml"))?.id ??
      panic("nightly-test.yml is missing");
    for (const cut of ["", '{"workflow_runs":[{']) {
      expect(
        run(`case "$*" in
  *"workflows?"*) printf '%s' '${JSON.stringify([{ workflows }])}' ;;
  *"workflows/${String(nightly)}/"*) printf '%s' '${cut}' ;;
  *) printf '%s' '{"workflow_runs":[{"created_at":"2999-01-01T00:00:00Z"}]}' ;;
esac`),
      ).toBe(0);
      expect(readFileSync(output, "utf-8")).toBe(
        "send=true\ndetail=Could not check: nightly-test.yml\n",
      );
    }
    const answers = (createdAt: string) => `case "$*" in
  *"workflows?"*) printf '%s' '${JSON.stringify([{ workflows }])}' ;;
  *) printf '%s' '{"workflow_runs":[{"created_at":"${createdAt}"}]}' ;;
esac`;
    expect(run(answers("2999-01-01T00:00:00Z"))).toBe(0);
    expect(readFileSync(output, "utf-8")).toBe("send=false\ndetail=\n");
    expect(run(answers("2020-01-01T00:00:00Z"))).toBe(0);
    expect(readFileSync(output, "utf-8")).toMatch(
      /^send=true\ndetail=Did not start: .*nightly-test\.yml \(due /u,
    );
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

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

/** GitHub's answers for one workflow file, `nightly.yml`. */
const github =
  ({
    state = "active",
    createdAt = "2026-01-01T00:00:00Z",
    run,
  }: GithubState) =>
  (request: string): GithubRead =>
    request.startsWith("workflows?")
      ? {
          status: "read",
          value: [
            { workflows: [] },
            {
              workflows: [
                {
                  path: ".github/workflows/nightly.yml",
                  state,
                  created_at: createdAt,
                },
              ],
            },
          ],
        }
      : {
          status: "read",
          value: {
            workflow_runs: run === undefined ? [] : [{ created_at: run }],
          },
        };

type CheckOptions = GithubState & { crons?: string[]; now: string };

const check = ({ crons = ["17 4 * * *"], now, ...state }: CheckOptions) =>
  checkSchedules({
    files: [{ name: "nightly.yml", source: workflow(...crons) }],
    now: at(now),
    read: github(state),
  });

const nothing = { missed: [], unknown: [], inactive: [] };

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

test("a schedule form that is not read is reported, never skipped", () => {
  for (const source of [
    "on:\n  schedule: []",
    "on:\n  schedule:\n    cron: 17 4 * * *",
    'on:\n  schedule:\n    - cron: "17 4 * * *"\n      timezone: Europe/Prague',
  ]) {
    expect(schedulesOf(source).status, source).toBe("unsupported");
    const findings = checkSchedules({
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
    check({ crons: ["0 0 30 2 *"], now: "2026-12-23T08:37:00Z" }).unknown,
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

describe("a scheduled workflow", () => {
  test("is missed once its due time is two hours old and nothing started", () => {
    const run = "2026-12-22T04:23:00Z";
    expect(check({ now: "2026-12-23T06:16:59Z", run })).toEqual(nothing);
    const missed = {
      ...nothing,
      missed: ["nightly.yml (due 2026-12-23 04:17 UTC)"],
    };
    expect(check({ now: "2026-12-23T06:17:00Z", run })).toEqual(missed);
    expect(check({ now: "2026-12-23T06:17:00Z" })).toEqual(missed);
    expect(
      check({ now: "2026-12-23T06:17:00Z", run: "2026-12-23T04:17:00Z" }),
    ).toEqual(nothing);
  });

  test("answers for the latest of its schedules", () => {
    expect(
      check({
        crons: ["20 7 * * 1", "17 4 * * *"],
        now: "2026-12-23T08:37:00Z",
        run: "2026-12-21T07:24:00Z",
      }).missed,
    ).toEqual(["nightly.yml (due 2026-12-23 04:17 UTC)"]);
  });

  test("owes nothing before its first due time", () => {
    const createdAt = "2026-12-23T05:00:00Z";
    expect(check({ now: "2026-12-23T08:37:00Z", createdAt })).toEqual(nothing);
    expect(
      check({ now: "2026-12-24T08:37:00Z", createdAt }).missed,
    ).toHaveLength(1);
  });

  test("that GitHub does not list as active is named without an alert", () => {
    const findings = check({
      now: "2026-12-23T08:37:00Z",
      state: "disabled_manually",
    });
    expect(findings).toEqual({
      ...nothing,
      inactive: ["nightly.yml (disabled_manually)"],
    });
    expect(alertDetail(findings)).toBe("");
  });
});

test("an answer that cannot be read alerts", () => {
  const files = [{ name: "nightly.yml", source: workflow("17 4 * * *") }];
  const now = at("2026-12-23T08:37:00Z");
  const listed = github({})("workflows?per_page=100");
  for (const broken of [
    { status: "failed" },
    { status: "read", value: { message: "Not Found" } },
    { status: "read", value: [{}] },
    { status: "read", value: [{ workflows: [{}] }] },
  ] satisfies GithubRead[]) {
    expect(
      alertDetail(checkSchedules({ files, now, read: () => broken })),
    ).toBe("Could not check: the workflow list");
  }
  for (const broken of [
    { status: "failed" },
    { status: "read", value: {} },
    { status: "read", value: { workflow_runs: [{ created_at: "soon" }] } },
  ] satisfies GithubRead[]) {
    expect(
      alertDetail(
        checkSchedules({
          files,
          now,
          read: (request) =>
            request.startsWith("workflows?") ? listed : broken,
        }),
      ),
    ).toBe("Could not check: nightly.yml");
  }
  // A workflow GitHub does not know has no due time to hold it to.
  expect(
    alertDetail(
      checkSchedules({
        files: [{ name: "other.yml", source: workflow("17 4 * * *") }],
        now,
        read: () => listed,
      }),
    ),
  ).toBe("Could not check: other.yml (not registered)");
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
    const workflows = workflowFiles.map(({ name }) => ({
      path: `.github/workflows/${name}`,
      state: "active",
      created_at: "2020-01-01T00:00:00Z",
    }));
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

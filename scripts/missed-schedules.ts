// bun scripts/missed-schedules.ts <workflow directory>
//
// Names the scheduled workflows whose last due run never started. The due time
// comes from the cron lines of the workflow files, so there is no second list.
// Runs in the alert job without installed packages.
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";

/** GitHub starts scheduled runs late when it is busy. */
const GRACE_MS = 2 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Short windows first: a frequent schedule has many due times in a long one. */
const LOOKBACK_DAYS = [1, 8, 32, 366] as const;

type Schedules =
  | { status: "none" }
  | { status: "read"; crons: string[] }
  | { status: "unsupported" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The cron lines of a workflow; any other schedule form is unsupported. */
export const schedulesOf = (source: string): Schedules => {
  const workflow: unknown = Bun.YAML.parse(source);
  const triggers = isRecord(workflow) ? workflow["on"] : undefined;
  if (!isRecord(triggers) || !("schedule" in triggers)) {
    return { status: "none" };
  }
  const entries = triggers["schedule"];
  if (!Array.isArray(entries) || entries.length === 0) {
    return { status: "unsupported" };
  }
  const crons: string[] = [];
  for (const entry of entries) {
    const cron = isRecord(entry) ? entry["cron"] : undefined;
    if (
      !isRecord(entry) ||
      typeof cron !== "string" ||
      Object.keys(entry).length !== 1
    ) {
      return { status: "unsupported" };
    }
    crons.push(cron);
  }
  return { status: "read", crons };
};

/** The last time a cron line was due at or before `moment`, in UTC. */
export const lastDue = (cron: string, moment: Date): Date | undefined => {
  for (const days of LOOKBACK_DAYS) {
    let last: Date | undefined;
    let next = Bun.cron.parse(cron, moment.getTime() - days * DAY_MS, {
      tz: "UTC",
    });
    while (next !== null && next.getTime() <= moment.getTime()) {
      last = next;
      next = Bun.cron.parse(cron, next, { tz: "UTC" });
    }
    if (last !== undefined) {
      return last;
    }
  }
  return undefined;
};

export type GithubRead =
  { status: "read"; value: unknown } | { status: "failed" };

type CheckSchedulesOptions = {
  /** Workflow file names with their content. */
  files: readonly { name: string; source: string }[];
  now: Date;
  read: (path: string) => GithubRead;
};

type ScheduleFindings = {
  /** Nothing started since the last due time. */
  missed: string[];
  /** No answer: neither started nor missed. */
  unknown: string[];
  /** Not active on GitHub, so nothing is due. */
  inactive: string[];
};

type RegisteredWorkflow = { state: string; createdAt: number };

const registeredWorkflows = (pages: unknown) => {
  if (!Array.isArray(pages)) {
    return undefined;
  }
  const registered = new Map<string, RegisteredWorkflow>();
  for (const page of pages) {
    const workflows = isRecord(page) ? page["workflows"] : undefined;
    if (!Array.isArray(workflows)) {
      return undefined;
    }
    for (const workflow of workflows) {
      if (
        !isRecord(workflow) ||
        typeof workflow["path"] !== "string" ||
        typeof workflow["state"] !== "string" ||
        typeof workflow["created_at"] !== "string"
      ) {
        return undefined;
      }
      registered.set(nodePath.basename(workflow["path"]), {
        state: workflow["state"],
        createdAt: Date.parse(workflow["created_at"]),
      });
    }
  }
  return registered;
};

type LatestRun =
  | { status: "none" }
  | { status: "unreadable" }
  | { status: "found"; createdAt: number };

const latestRun = (answer: GithubRead): LatestRun => {
  const runs =
    answer.status === "read" && isRecord(answer.value)
      ? answer.value["workflow_runs"]
      : undefined;
  if (!Array.isArray(runs)) {
    return { status: "unreadable" };
  }
  if (runs.length === 0) {
    return { status: "none" };
  }
  const run: unknown = runs[0];
  const createdAt =
    isRecord(run) && typeof run["created_at"] === "string"
      ? Date.parse(run["created_at"])
      : Number.NaN;
  return Number.isNaN(createdAt)
    ? { status: "unreadable" }
    : { status: "found", createdAt };
};

const utcMinute = (date: Date) =>
  `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;

export const checkSchedules = ({
  files,
  now,
  read,
}: CheckSchedulesOptions): ScheduleFindings => {
  const findings: ScheduleFindings = { missed: [], unknown: [], inactive: [] };
  const listing = read("workflows?per_page=100");
  const registered =
    listing.status === "read" ? registeredWorkflows(listing.value) : undefined;
  if (registered === undefined) {
    findings.unknown.push("the workflow list");
    return findings;
  }
  const settled = new Date(now.getTime() - GRACE_MS);
  for (const { name, source } of files) {
    const schedules = schedulesOf(source);
    if (schedules.status === "none") {
      continue;
    }
    if (schedules.status === "unsupported") {
      findings.unknown.push(`${name} (unsupported schedule form)`);
      continue;
    }
    const workflow = registered.get(name);
    if (workflow === undefined) {
      findings.unknown.push(`${name} (not registered)`);
      continue;
    }
    if (workflow.state !== "active") {
      findings.inactive.push(`${name} (${workflow.state})`);
      continue;
    }
    const times = schedules.crons.map((cron) => lastDue(cron, settled));
    const due = times
      .filter((time) => time !== undefined)
      .toSorted((left, right) => right.getTime() - left.getTime())
      .at(0);
    if (due === undefined) {
      findings.unknown.push(`${name} (no due time in the last year)`);
      continue;
    }
    // Registered after its last due time, so its first run is still to come.
    if (due.getTime() < workflow.createdAt) {
      continue;
    }
    const run = latestRun(
      read(`workflows/${name}/runs?event=schedule&per_page=1`),
    );
    if (run.status === "unreadable") {
      findings.unknown.push(name);
    } else if (run.status === "none" || run.createdAt < due.getTime()) {
      findings.missed.push(`${name} (due ${utcMinute(due)})`);
    }
  }
  return findings;
};

export const alertDetail = ({ missed, unknown }: ScheduleFindings) =>
  [
    ...(missed.length === 0 ? [] : [`Did not start: ${missed.join(", ")}`]),
    ...(unknown.length === 0 ? [] : [`Could not check: ${unknown.join(", ")}`]),
  ].join(". ");

const githubRead =
  (script: string, repository: string) =>
  (path: string): GithubRead => {
    const paged = path.startsWith("workflows?");
    const result = Bun.spawnSync(
      [
        "bash",
        script,
        "api",
        ...(paged ? ["--paginate", "--slurp"] : []),
        `repos/${repository}/actions/${path}`,
      ],
      { stderr: "inherit" },
    );
    return result.exitCode === 0
      ? { status: "read", value: JSON.parse(result.stdout.toString()) }
      : { status: "failed" };
  };

if (import.meta.main) {
  const directory = process.argv[2] ?? ".github/workflows";
  const findings = checkSchedules({
    files: readdirSync(directory)
      .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
      .toSorted()
      .map((name) => ({
        name,
        source: readFileSync(nodePath.join(directory, name), "utf-8"),
      })),
    now: new Date(),
    read: githubRead(
      process.env["GH_RETRY_SCRIPT"] ?? "scripts/gh-retry.sh",
      process.env["GITHUB_REPOSITORY"] ?? "",
    ),
  });
  const detail = alertDetail(findings);
  const lines = [
    detail || "Every due schedule started.",
    ...(findings.inactive.length === 0
      ? []
      : [`Not active on GitHub: ${findings.inactive.join(", ")}`]),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  if (summary) {
    appendFileSync(summary, `## Schedules\n\n${lines.join("\n\n")}\n`);
  }
  const output = process.env["GITHUB_OUTPUT"];
  if (output) {
    appendFileSync(output, `send=${String(detail !== "")}\ndetail=${detail}\n`);
  }
}

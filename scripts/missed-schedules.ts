// bun scripts/missed-schedules.ts <workflow directory>
//
// Names the scheduled workflows whose last due run never started. The due time
// comes from the cron lines of the workflow files, so there is no second list.
// Runs in the alert job without installed packages.
// An answer or a cron line that cannot be read is reported, never passed over.
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";

/** GitHub starts scheduled runs late when it is busy. */
const GRACE_MS = 2 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** GitHub switches schedules off by itself in a repository without activity. */
const DISABLED_BY_GITHUB = "disabled_inactivity";

/** The only state in which nothing is due: a person chose it. */
const DISABLED_BY_PERSON = "disabled_manually";

/** GitHub keeps the records of deleted files, also when the path is used again. */
const DELETED = "deleted";

/** Requests at a time: one after the other can outlast the step. */
const PARALLEL_READS = 8;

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
  let workflow: unknown;
  try {
    workflow = Bun.YAML.parse(source);
  } catch {
    return { status: "unsupported" };
  }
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

/** `undefined` also for a line that is not a cron expression. */
const readableDue = (cron: string, moment: Date): Date | undefined => {
  try {
    return lastDue(cron, moment);
  } catch {
    return undefined;
  }
};

export type GithubRead =
  { status: "read"; value: unknown } | { status: "failed" };

type CheckSchedulesOptions = {
  /** Workflow file names with their content. */
  files: readonly { name: string; source: string }[];
  now: Date;
  read: (path: string) => Promise<GithubRead>;
};

type ScheduleFindings = {
  /** Nothing started since the last due time. */
  missed: string[];
  /** No answer: neither started nor missed. */
  unknown: string[];
  /** Switched off by GitHub, which nobody chose. */
  stopped: string[];
  /** Switched off by a person, so nothing is due. */
  inactive: string[];
};

type RegisteredWorkflow = { id: number; state: string; createdAt: number };

/** The workflows GitHub has under each path, without the deleted ones. */
const registeredWorkflows = (pages: unknown) => {
  if (!Array.isArray(pages)) {
    return undefined;
  }
  const registered = new Map<string, RegisteredWorkflow[]>();
  for (const page of pages) {
    const workflows = isRecord(page) ? page["workflows"] : undefined;
    if (!Array.isArray(workflows)) {
      return undefined;
    }
    for (const workflow of workflows) {
      if (
        !isRecord(workflow) ||
        typeof workflow["id"] !== "number" ||
        typeof workflow["path"] !== "string" ||
        typeof workflow["state"] !== "string" ||
        typeof workflow["created_at"] !== "string"
      ) {
        return undefined;
      }
      const { id, path, state } = workflow;
      if (state === DELETED) {
        continue;
      }
      const createdAt = Date.parse(workflow["created_at"]);
      if (Number.isNaN(createdAt)) {
        return undefined;
      }
      registered.set(path, [
        ...(registered.get(path) ?? []),
        { id, state, createdAt },
      ]);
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

type DueWorkflow = { name: string; id: number; due: Date };

export const checkSchedules = async ({
  files,
  now,
  read,
}: CheckSchedulesOptions): Promise<ScheduleFindings> => {
  const findings: ScheduleFindings = {
    missed: [],
    unknown: [],
    stopped: [],
    inactive: [],
  };
  const listing = await read("workflows?per_page=100");
  const registered =
    listing.status === "read" ? registeredWorkflows(listing.value) : undefined;
  if (registered === undefined) {
    findings.unknown.push("the workflow list");
    return findings;
  }
  const settled = new Date(now.getTime() - GRACE_MS);
  const expected: DueWorkflow[] = [];
  for (const { name, source } of files) {
    const schedules = schedulesOf(source);
    if (schedules.status === "none") {
      continue;
    }
    if (schedules.status === "unsupported") {
      findings.unknown.push(`${name} (unsupported schedule form)`);
      continue;
    }
    const [workflow, ...others] =
      registered.get(`.github/workflows/${name}`) ?? [];
    if (workflow === undefined) {
      findings.unknown.push(`${name} (not registered)`);
      continue;
    }
    if (others.length > 0) {
      findings.unknown.push(`${name} (registered more than once)`);
      continue;
    }
    if (workflow.state === DISABLED_BY_GITHUB) {
      findings.stopped.push(name);
      continue;
    }
    if (workflow.state === DISABLED_BY_PERSON) {
      findings.inactive.push(name);
      continue;
    }
    if (workflow.state !== "active") {
      findings.unknown.push(`${name} (state ${workflow.state})`);
      continue;
    }
    let due: Date | undefined;
    for (const cron of schedules.crons) {
      const time = readableDue(cron, settled);
      if (time === undefined) {
        findings.unknown.push(`${name} (no due time for "${cron}")`);
      } else if (due === undefined || time.getTime() > due.getTime()) {
        due = time;
      }
    }
    // Registered after its last due time, so its first run is still to come.
    // GitHub does not say when a schedule was added to an older workflow: that
    // one is reported until its first run starts.
    if (due !== undefined && due.getTime() >= workflow.createdAt) {
      expected.push({ name, id: workflow.id, due });
    }
  }
  for (let start = 0; start < expected.length; start += PARALLEL_READS) {
    const checked = await Promise.all(
      expected.slice(start, start + PARALLEL_READS).map(async (workflow) => ({
        ...workflow,
        run: latestRun(
          await read(
            `workflows/${String(workflow.id)}/runs?event=schedule&per_page=1`,
          ),
        ),
      })),
    );
    for (const { name, due, run } of checked) {
      if (run.status === "unreadable") {
        findings.unknown.push(name);
      } else if (run.status === "none" || run.createdAt < due.getTime()) {
        findings.missed.push(`${name} (due ${utcMinute(due)})`);
      }
    }
  }
  return findings;
};

/** One line, as a step output is `name=value` up to the line break. */
export const alertDetail = ({ missed, stopped, unknown }: ScheduleFindings) =>
  [
    ...(missed.length === 0 ? [] : [`Did not start: ${missed.join(", ")}`]),
    ...(stopped.length === 0
      ? []
      : [`Switched off by GitHub: ${stopped.join(", ")}`]),
    ...(unknown.length === 0 ? [] : [`Could not check: ${unknown.join(", ")}`]),
  ]
    .join(". ")
    .replaceAll(/\s+/gu, " ");

const githubRead =
  (script: string, repository: string) =>
  async (path: string): Promise<GithubRead> => {
    const paged = path.startsWith("workflows?");
    const child = Bun.spawn(
      [
        "bash",
        script,
        "api",
        ...(paged ? ["--paginate", "--slurp"] : []),
        `repos/${repository}/actions/${path}`,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    const [answer, exitCode] = await Promise.all([
      child.stdout.text(),
      child.exited,
    ]);
    if (exitCode !== 0) {
      return { status: "failed" };
    }
    try {
      return { status: "read", value: JSON.parse(answer) };
    } catch {
      return { status: "failed" };
    }
  };

if (import.meta.main) {
  const directory = process.argv[2] ?? ".github/workflows";
  const findings = await checkSchedules({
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
      : [`Switched off by a person: ${findings.inactive.join(", ")}`]),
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
